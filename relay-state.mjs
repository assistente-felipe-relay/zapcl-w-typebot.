import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { basename, dirname, join } from 'node:path';

const retention = 7 * 86400000;
const historyRetention = 86400000;

// A loopback listener is an OS-owned, crash-released lease. It prevents a
// second process in the same network namespace from opening the same journal.
// Hosting must still restrict the durable volume to one service instance.
export async function acquireWriter(path) {
  const localPath = join(realpathSync(dirname(path)), basename(path));
  const hash = createHash('sha256').update(localPath).digest().readUInt32BE();
  const port = 20000 + hash % 30000;
  const writer = createServer(socket => socket.destroy());
  writer.listen({ host: '127.0.0.1', port, exclusive: true });
  try {
    await once(writer, 'listening');
    writer.unref();
    return writer;
  } catch (error) {
    throw new Error('relay_state_writer_unavailable', { cause: error });
  }
}

export function atomicWrite(path, content) {
  const temp = path + '.' + randomBytes(8).toString('hex') + '.tmp';
  try {
    const file = openSync(temp, 'wx', 0o600);
    try {
      writeFileSync(file, content);
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    renameSync(temp, path);
    const directory = openSync(dirname(path), 'r');
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
  } finally {
    try {
      unlinkSync(temp);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

export class RelayState {
  constructor(path, secret) {
    this.path = path;
    this.events = new Map();
    this.histories = new Map();
    this.sessions = undefined;
    this.healthy = false;
    if (!path) return;
    if (!secret) throw new Error('relay_state_requires_secret');
    this.key = createHash('sha256').update('relay-state-v1\0').update(secret).digest();
    try {
      const envelope = JSON.parse(readFileSync(path, 'utf8'));
      if (envelope.version !== 1) throw new Error('unsupported_relay_state');
      const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(envelope.iv, 'base64'));
      decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
      const plain = Buffer.concat([decipher.update(Buffer.from(envelope.data, 'base64')), decipher.final()]);
      const saved = JSON.parse(plain.toString());
      this.events = new Map(saved.events);
      this.histories = new Map(saved.histories);
      if (saved.sessions) this.sessions = new Map(saved.sessions);
      this.healthy = true;
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('relay_state_unreadable', { cause: error });
      this.save();
    }
  }

  save() {
    if (!this.path) return;
    try {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', this.key, iv);
      const plain = JSON.stringify({
        events: [...this.events], histories: [...this.histories], sessions: this.sessions ? [...this.sessions] : undefined,
      });
      const data = Buffer.concat([cipher.update(plain), cipher.final()]);
      atomicWrite(this.path, JSON.stringify({
        version: 1, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64'),
      }));
      this.healthy = true;
    } catch (error) {
      this.healthy = false;
      throw new Error('relay_state_write_failed', { cause: error });
    }
  }

  accept(id, event, due) {
    const now = Date.now();
    if (this.events.get(id)?.expires > now) return false;
    const previous = this.events.get(id);
    this.events.set(id, { expires: now + retention, event, due });
    try {
      this.save();
    } catch (error) {
      if (previous) this.events.set(id, previous);
      else this.events.delete(id);
      throw error;
    }
    return true;
  }

  // Commit before requesting Typebot. After a crash, a request with an unknown
  // outcome is never replayed automatically.
  consume(ids, historyKey, text, correlation, retainPending = false) {
    const changes = ids.map(id => [id, this.events.get(id)]).filter(([, row]) => row?.event);
    if (!changes.length) return;
    const previous = this.histories.get(historyKey);
    if (!retainPending) for (const [id, row] of changes) this.events.set(id, { expires: row.expires });
    if (text && !previous?.some(turn => turn.correlation === correlation)) {
      const recent = this.history(historyKey).slice(-5);
      this.histories.set(historyKey, [...recent, { at: Date.now(), text: text.slice(0, 800), correlation }]);
    }
    try {
      this.save();
    } catch (error) {
      for (const [id, row] of changes) this.events.set(id, row);
      if (previous) this.histories.set(historyKey, previous);
      else this.histories.delete(historyKey);
      throw error;
    }
  }

  history(key) {
    return (this.histories.get(key) || []).filter(turn => turn.at + historyRetention > Date.now());
  }

  initializeSessions(sessions) {
    this.sessions = new Map(sessions);
    this.save();
  }

  setSession(key, value) {
    const previous = this.sessions.get(key);
    if (value) this.sessions.set(key, { id: value.id, choices: value.choices });
    else this.sessions.delete(key);
    try {
      this.save();
    } catch (error) {
      if (previous) this.sessions.set(key, previous);
      else this.sessions.delete(key);
      throw error;
    }
  }

  confirmModel(key, correlation, replayed) {
    this.updateTurn(key, correlation, { confirmed: true }, replayed);
  }

  markSuperseded(key, correlation) {
    this.updateTurn(key, correlation, { superseded: true });
  }

  recordReply(key, correlation, text) {
    this.updateTurn(key, correlation, { reply: text.slice(0, 800) });
  }

  updateTurn(key, correlation, fields, replayed = []) {
    const previous = this.histories.get(key);
    if (!previous?.some(turn => turn.correlation === correlation || replayed.includes(turn.correlation))) return;
    this.histories.set(key, previous.map(turn => {
      if (turn.correlation === correlation) return { ...turn, ...fields };
      if (replayed.includes(turn.correlation)) return { ...turn, contextRestored: true };
      return turn;
    }));
    try {
      this.save();
    } catch (error) {
      this.histories.set(key, previous);
      throw error;
    }
  }

  prune() {
    const now = Date.now();
    let changed = false;
    for (const [id, row] of this.events) {
      if (row.expires > now) continue;
      this.events.delete(id);
      changed = true;
    }
    for (const [key, turns] of this.histories) {
      const active = this.history(key);
      if (active.length === turns.length) continue;
      if (active.length) this.histories.set(key, active);
      else this.histories.delete(key);
      changed = true;
    }
    if (changed || (this.path && !this.healthy)) this.save();
  }
}
