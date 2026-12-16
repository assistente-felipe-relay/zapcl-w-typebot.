import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { RelayState } from './relay-state.mjs';
import { greetingFor } from './daily-greeting.mjs';
import { dailyBudget, dailyGenerations, monthlyBudget } from './relay-limits.mjs';

const DAY = 86400000;
const sessionRetention = 30 * DAY;
const contactRetention = 30 * DAY;
const pendingRetention = DAY;
const eventRetention = 7 * DAY;

function storageError(cause) {
  return new Error('relay_state_write_failed', { cause });
}

function copyState(source) {
  const state = new RelayState();
  state.events = new Map(source.events);
  state.histories = new Map(source.histories);
  state.sessions = new Map(source.sessions);
  state.sessionExpiry = new Map(source.sessionExpiry);
  state.pauses = new Map(source.pauses);
  state.contacts = new Map(source.contacts);
  return state;
}

function retainsOpen(contact) {
  return contact.demands?.retainOpen && contact.demands.items.some(item => !['resolved', 'cancelled'].includes(item.status));
}

function records(state) {
  const result = new Map();
  function add(kind, ref, value, expires) {
    result.set(kind + '/' + ref, {
      kind, ref, value: JSON.stringify(value),
      expires_at: Number.isFinite(expires) ? new Date(expires).toISOString() : null,
    });
  }
  for (const [id, row] of state.events) {
    add('event', id, { expires: row.expires }, row.expires);
    if (row.event) add('pending', id, { event: row.event, due: row.due }, row.expires - eventRetention + pendingRetention);
  }
  for (const [key, turns] of state.histories) {
    for (const [order, turn] of turns.entries()) add('history', key + ':' + turn.correlation, { key, turn, order }, turn.at + DAY);
  }
  for (const [key, value] of state.sessions) {
    const expires = state.sessionExpiry.get(key);
    add('session', key, { value, expires }, expires);
  }
  for (const [key, contact] of state.contacts) add('contact', key, contact, retainsOpen(contact) ? undefined : contact.expires);
  for (const [key, expires] of state.pauses) add('pause', key, Number.isFinite(expires) ? expires : null, expires);
  return result;
}

export class SupabaseState {
  constructor({ url, secretKey, encryptionSecret, log, keepUnresolved = false }) {
    const endpoint = new URL(url);
    if (endpoint.protocol !== 'https:' || !/^[a-z0-9-]+\.supabase\.co$/.test(endpoint.host) ||
        endpoint.pathname !== '/' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
      throw new Error('invalid_supabase_relay_url');
    }
    if (!/^sb_secret_[\w-]+$/.test(secretKey || '')) throw new Error('invalid_supabase_relay_secret_key');
    if (!/^[0-9a-f]{64}$/i.test(encryptionSecret || '')) throw new Error('invalid_relay_state_encryption_secret');
    this.endpoint = endpoint.origin + '/rest/v1/rpc/felipe_relay_';
    this.secretKey = secretKey;
    this.encryptionKey = createHash('sha256').update('assistente-felipe:supabase:v1\0')
      .update(Buffer.from(encryptionSecret, 'hex')).digest();
    this.log = log;
    this.keepUnresolved = keepUnresolved;
    this.state = copyState({ events: [], histories: [], sessions: [], sessionExpiry: [], pauses: [], contacts: [] });
    this.ready = false;
    this.closed = false;
    this.tail = Promise.resolve();
  }

  get healthy() { return this.ready && performance.now() < this.leaseUntil; }
  get sessions() { return this.state.sessions; }
  get pauses() { return this.state.pauses; }
  get events() { return this.state.events; }
  history(key) { return this.state.history(key); }

  serialize(run) {
    const task = this.tail.then(run);
    this.tail = task.catch(() => {});
    return task;
  }

  async rpc(name, body) {
    const response = await fetch(this.endpoint + name, {
      method: 'POST',
      headers: { apikey: this.secretKey, 'Content-Type': 'application/json' },
      body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(4000),
    });
    if (!response.ok) throw new Error('supabase_http_' + response.status);
    return response.json();
  }

  encrypt(kind, ref, value) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.encryptionKey, iv);
    cipher.setAAD(Buffer.from(kind + '/' + ref));
    const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
  }

  decrypt({ kind, ref, ciphertext }) {
    const bytes = Buffer.from(ciphertext, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', this.encryptionKey, bytes.subarray(0, 12));
    decipher.setAAD(Buffer.from(kind + '/' + ref));
    decipher.setAuthTag(bytes.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString());
  }

  restore(rows) {
    const state = copyState({ events: [], histories: [], sessions: [], sessionExpiry: [], pauses: [], contacts: [] });
    const queued = [];
    for (const row of rows) {
      const { kind, ref } = row;
      const value = this.decrypt(row);
      if (kind === 'event') state.events.set(ref, value);
      if (kind === 'pending') queued.push([ref, value]);
      if (kind === 'contact') state.contacts.set(ref, value);
      if (kind === 'pause') state.pauses.set(ref, value ?? Infinity);
      if (kind === 'session') {
        state.sessions.set(ref, value.value);
        state.sessionExpiry.set(ref, value.expires);
      }
      if (kind === 'history') {
        const turns = state.histories.get(value.key) || [];
        turns.push({ ...value.turn, order: value.order });
        state.histories.set(value.key, turns);
      }
    }
    for (const [ref, value] of queued) {
      const row = state.events.get(ref);
      if (row) state.events.set(ref, { ...row, ...value });
    }
    for (const [key, turns] of state.histories) {
      state.histories.set(key, turns.sort((a, b) => a.at - b.at || a.order - b.order)
        .map(({ order, ...turn }) => turn));
    }
    return state;
  }

  loseWriter(error) {
    if (this.ready) {
      this.ready = false;
      this.onLost?.();
    }
    this.owner = undefined;
    this.log('supabase_relay_unavailable', {
      reason: /^(?:supabase_http_\d{3}|writer_lease_lost|local_lease_expired)$/.test(error?.message) ? error.message :
        error?.name === 'TimeoutError' ? 'supabase_timeout' :
        error?.name === 'TypeError' ? 'supabase_transport' : 'supabase_unexpected',
    });
  }

  maintain() {
    return this.serialize(async () => {
      if (this.closed) return;
      if (this.ready) {
        await this.commit(this.state, true);
        return;
      }
      const owner = randomUUID();
      let acquired = false;
      try {
        const leaseUntil = performance.now() + 40000;
        const result = await this.rpc('acquire', { p_owner: owner });
        if (result?.acquired !== true) return;
        acquired = true;
        this.state = this.restore(result.records);
        this.owner = owner;
        this.leaseUntil = leaseUntil;
        this.ready = true;
        if (this.keepUnresolved) {
          const next = copyState(this.state);
          for (const [key, contact] of next.contacts) {
            if (contact.demands?.items.length && !contact.demands.retainOpen) {
              next.contacts.set(key, { ...contact, demands: { ...contact.demands, retainOpen: true } });
            }
          }
          await this.commit(next);
        }
        this.onAcquired?.();
        this.log('supabase_relay_writer_acquired');
      } catch (error) {
        if (acquired) await this.rpc('release', { p_owner: owner }).catch(() => {});
        this.loseWriter(error);
      }
    });
  }

  async commit(next, renew = false) {
    if (!this.healthy || this.closed) {
      if (this.ready && !this.closed) this.loseWriter(new Error('local_lease_expired'));
      throw storageError();
    }
    const before = records(this.state);
    const after = records(next);
    const upserts = [];
    const deletes = [];
    for (const [key, row] of after) {
      const previous = before.get(key);
      if (previous?.value === row.value && previous.expires_at === row.expires_at) continue;
      const { kind, ref, value, expires_at } = row;
      upserts.push({ kind, ref, ciphertext: this.encrypt(kind, ref, value), expires_at });
    }
    for (const [key, { kind, ref }] of before) {
      if (!after.has(key)) deletes.push({ kind, ref });
    }
    if (!renew && !upserts.length && !deletes.length) return;
    try {
      const leaseUntil = performance.now() + 40000;
      const written = await this.rpc('write', { p_owner: this.owner, p_upserts: upserts, p_deletes: deletes });
      if (written !== true) throw new Error('writer_lease_lost');
      this.state = next;
      this.leaseUntil = leaseUntil;
    } catch (error) {
      this.loseWriter(error);
      throw storageError(error);
    }
  }

  change(mutate, renew = false) {
    return this.serialize(async () => {
      if (!this.healthy || this.closed) {
        if (this.ready && !this.closed) this.loseWriter(new Error('local_lease_expired'));
        throw storageError();
      }
      const next = copyState(this.state);
      const result = mutate(next);
      await this.commit(next, renew);
      return result;
    });
  }

  contactRef(conversation) {
    return createHmac('sha256', this.encryptionKey).update('contact:').update(conversation).digest('hex');
  }

  reserveGeneration(conversation, amount, media) {
    if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error('invalid_generation_reservation');
    if (media && (!media.id || !['audio', 'image'].includes(media.type) ||
        (media.type === 'audio' && (!Number.isSafeInteger(media.seconds) || media.seconds < 1 || media.seconds > 120)))) {
      throw new Error('invalid_media_reservation');
    }
    const now = Date.now();
    const { day } = greetingFor(now);
    const dateKey = 'quota:openai:day:' + day;
    const monthKey = 'quota:openai:month:' + day.slice(0, 7);
    const contactKey = 'quota:openai:contact:' + day + ':' + this.contactRef(conversation);
    const mediaKey = media && contactKey + ':' + media.type;
    const mediaRef = media && 'quota:openai:media:' + this.contactRef(conversation + ':' + media.id);
    return this.change(state => {
      const dayTotal = state.sessions.get(dateKey) || 0;
      const monthTotal = state.sessions.get(monthKey) || 0;
      const contactTotal = state.sessions.get(contactKey) || 0;
      const usage = media && (state.sessions.get(mediaKey) || { count: 0, seconds: 0 });
      if (media && state.sessions.has(mediaRef)) return { blocked: 'media_duplicate' };
      if (media && (usage.count >= 5 || usage.seconds + (media.seconds || 0) > 300)) return { blocked: 'media_daily' };
      const generation = media?.type !== 'audio';
      if (generation && contactTotal >= dailyGenerations) return { blocked: 'contact_daily' };
      if (dayTotal + amount > dailyBudget) return { blocked: 'budget_daily' };
      if (monthTotal + amount > monthlyBudget) return { blocked: 'budget_monthly' };
      for (const [key, value, days] of [[dateKey, dayTotal + amount, 2], [monthKey, monthTotal + amount, 35],
        ...(generation ? [[contactKey, contactTotal + 1, 2]] : []),
        ...(media ? [[mediaKey, { count: usage.count + 1, seconds: usage.seconds + (media.seconds || 0) }, 2],
          [mediaRef, true, 7]] : [])]) {
        state.sessions.set(key, value);
        state.sessionExpiry.set(key, now + days * DAY);
      }
      return { dateKey, monthKey, amount };
    });
  }

  settleGeneration({ dateKey, monthKey, amount }, actual) {
    if (!Number.isSafeInteger(actual) || actual < 0 || actual === amount) return;
    return this.change(state => {
      for (const key of [dateKey, monthKey]) {
        if (state.sessions.has(key)) state.sessions.set(key, state.sessions.get(key) + actual - amount);
      }
    });
  }

  hasGreeted(conversation) {
    return !!this.state.contacts.get(this.contactRef(conversation))?.greetedOn;
  }

  hasDisclosedAutomation(conversation) {
    return this.state.contacts.get(this.contactRef(conversation))?.automationDisclosed === true;
  }

  reserveGreeting(conversation, day) {
    return this.change(state => {
      const ref = this.contactRef(conversation);
      const contact = state.contacts.get(ref);
      if (!contact || contact.greetedOn === day) return false;
      state.contacts.set(ref, { ...contact, greetedOn: day });
      return true;
    }, true);
  }

  cancelGreeting(conversation, day) {
    return this.change(state => {
      const ref = this.contactRef(conversation);
      const contact = state.contacts.get(ref);
      if (contact?.greetedOn !== day) return;
      const { greetedOn, ...rest } = contact;
      state.contacts.set(ref, rest);
    });
  }

  accept(id, event, due, conversation) {
    return this.change(state => {
      if (!state.accept(id, event, due)) return false;
      if (conversation) {
        const ref = this.contactRef(conversation);
        const now = Date.now();
        state.contacts.set(ref, {
          ...state.contacts.get(ref),
          channel: event.channel,
          accountId: String(event.account.phone_number_id),
          contactId: String(event.data.from),
          lastSeen: now,
          expires: now + contactRetention,
        });
      }
      return true;
    });
  }
  consume(...args) { return this.change(state => state.consume(...args)); }
  confirmModel(...args) { return this.change(state => state.confirmModel(...args)); }
  recordReply(key, correlation, text, disclosedContact) {
    return this.change(state => {
      state.recordReply(key, correlation, text);
      if (!disclosedContact) return;
      const ref = this.contactRef(disclosedContact);
      const contact = state.contacts.get(ref);
      if (contact) state.contacts.set(ref, { ...contact, automationDisclosed: true });
    });
  }
  demands(conversation) {
    const contact = this.state.contacts.get(this.contactRef(conversation));
    if (contact && (retainsOpen(contact) || contact.demands?.updatedAt + contactRetention > Date.now())) return contact.demands;
  }

  humanActive(conversation) {
    return this.state.contacts.get(this.contactRef(conversation))?.humanUntil > Date.now();
  }

  recordHuman(conversation, sessionKey, id, event, text, update) {
    return this.change(state => {
      if (!state.accept(id, event, Date.now())) return false;
      const key = this.contactRef(conversation);
      const now = Date.now();
      const previous = state.contacts.get(key);
      const contact = { ...previous, channel: 'whatsapp', accountId: String(event.account.phone_number_id),
        contactId: String(event.data.from), lastSeen: now, expires: now + contactRetention,
        humanUntil: Math.max(previous?.humanUntil || 0, event.data.timestamp + 120000) };
      state.consume([id], sessionKey, text ? '[Mensagem manual do Felipe]' : '', id);
      if (text) {
        state.updateTurn(sessionKey, id, { humanReply: text.slice(0, 800) });
        const next = update(previous?.demands);
        if (next) contact.demands = next;
      }
      state.contacts.set(key, contact);
      return true;
    });
  }

  saveDemands(conversation, next) {
    return this.change(state => {
      const ref = this.contactRef(conversation);
      const contact = state.contacts.get(ref);
      if (!contact || (next.retainOpen && contact.humanUntil > Date.now())) throw storageError();
      state.contacts.set(ref, { ...contact, demands: next });
    });
  }

  markDemandDelivery(conversation, version, awaiting, deliveredRef) {
    return this.change(state => {
      const ref = this.contactRef(conversation);
      const contact = state.contacts.get(ref);
      if (contact?.demands?.version !== version) return;
      state.contacts.set(ref, {
        ...contact, demands: { ...contact.demands, awaiting, delivered: true, ...(deliveredRef ? { deliveredRef } : {}) },
      });
    });
  }
  markSuperseded(...args) { return this.change(state => state.markSuperseded(...args)); }
  fence() {
    return this.serialize(() => this.commit(this.state, true));
  }

  setSession(key, value) {
    return this.change(state => {
      state.setSession(key, value);
      if (value) state.sessionExpiry.set(key, Date.now() + sessionRetention);
      else state.sessionExpiry.delete(key);
    });
  }

  setPause(key, until) {
    return this.change(state => {
      if (until) state.pauses.set(key, until);
      else state.pauses.delete(key);
    });
  }

  prune() {
    return this.change(state => {
      state.prune();
      const now = Date.now();
      for (const [id, row] of state.events) {
        if (row.event && row.expires - eventRetention + pendingRetention <= now) {
          state.events.set(id, { expires: row.expires });
        }
      }
      for (const [key, expiry] of state.sessionExpiry) {
        if (expiry <= now) {
          state.sessions.delete(key);
          state.sessionExpiry.delete(key);
        }
      }
      for (const [key, contact] of state.contacts) if (contact.expires <= now && !retainsOpen(contact)) state.contacts.delete(key);
      for (const [key, expiry] of state.pauses) if (expiry <= now) state.pauses.delete(key);
    });
  }

  close() {
    return this.serialize(async () => {
      this.closed = true;
      const owner = this.owner;
      if (owner) await this.rpc('release', { p_owner: owner }).catch(() => {});
      this.ready = false;
      this.owner = undefined;
    });
  }
}
