import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { appendFile, readFile } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { greetingFor, withoutOpeningGreeting } from '../daily-greeting.mjs';
import { SupabaseState } from '../supabase-state.mjs';
import { dailyBudget, monthlyBudget, openAICost, reserveOpenAICost } from '../relay-limits.mjs';

const url = 'https://relay-test.supabase.co';
const secretKey = 'sb_secret_test_only';
const encryptionSecret = '4a'.repeat(32);
const appSecret = 'fake-webhook-secret';
const sql = await readFile(new URL('../supabase/migrations/001_relay_state.sql', import.meta.url), 'utf8');
const recoverySql = await readFile(new URL('../supabase/migrations/004_writer_recovery.sql', import.meta.url), 'utf8');
const rlsSql = await readFile(new URL('../supabase/migrations/003_contacts_rls.sql', import.meta.url), 'utf8');
const retentionSql = await readFile(new URL('../supabase/migrations/002_retention.sql', import.meta.url), 'utf8');
let instance = 0;

async function database(t) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec('create role anon; create role authenticated; create role service_role bypassrls;');
  await db.exec(sql);
  await db.exec(rlsSql);
  await db.exec(recoverySql);
  const parameters = {
    acquire: ['p_owner'],
    write: ['p_owner', 'p_upserts', 'p_deletes'],
    release: ['p_owner'],
  };
  async function rpc(target, options) {
    assert.equal(options.headers.apikey, secretKey);
    assert.equal(options.redirect, 'error');
    const name = new URL(target).pathname.split('/').at(-1).replace('felipe_relay_', '');
    const keys = parameters[name];
    assert.ok(keys);
    const body = JSON.parse(options.body);
    const placeholders = keys.map((_, index) => '$' + (index + 1)).join(', ');
    const args = keys.map(key => key === 'p_owner' ? body[key] : JSON.stringify(body[key]));
    const result = await db.query('select public.felipe_relay_' + name + '(' + placeholders + ') as result', args);
    return Response.json(result.rows[0].result);
  }
  const expireWriter = () => db.exec("update relay_private.writer set expires_at = '-infinity'");
  return { db, rpc, expireWriter };
}

function useFetch(t, mock) {
  const original = globalThis.fetch;
  globalThis.fetch = mock;
  t.after(() => { globalThis.fetch = original; });
  return original;
}

function state(overrides = {}) {
  return new SupabaseState({ url, secretKey, encryptionSecret, log: () => {}, ...overrides });
}

test('cotas OpenAI são atômicas e sobrevivem a reinício, virada do dia e do mês', async t => {
  const { rpc } = await database(t);
  useFetch(t, rpc);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-14T02:50:00Z') });
  const first = state();
  await first.maintain();
  const phone = 'whatsapp:99:fictional';
  const parallel = await Promise.all(Array.from({ length: 42 }, () => first.reserveGeneration(phone, 1000)));
  assert.equal(parallel.filter(result => !result.blocked).length, 40);
  assert.equal(parallel.filter(result => result.blocked === 'contact_daily').length, 2);
  await first.close();
  let resumed = state();
  await resumed.maintain();
  assert.deepEqual(await resumed.reserveGeneration(phone, 1000), { blocked: 'contact_daily' });
  const otherChannel = await resumed.reserveGeneration('instagram:500:fictional', dailyBudget - 40000);
  assert.equal(otherChannel.blocked, undefined);
  assert.deepEqual(await resumed.reserveGeneration('instagram:500:fictional', 1), { blocked: 'budget_daily' });
  await resumed.settleGeneration(otherChannel, 10000);
  assert.equal((await resumed.reserveGeneration('instagram:500:fictional', 1)).blocked, undefined);
  async function advance(date) {
    await resumed.close();
    t.mock.timers.setTime(Date.parse(date));
    resumed = state();
    await resumed.maintain();
  }
  await advance('2026-12-14T03:10:00Z');
  assert.equal((await resumed.reserveGeneration(phone, dailyBudget)).blocked, undefined);
  for (let day = 15; day <= 27; day++) {
    await advance('2026-12-' + day + 'T03:10:00Z');
    assert.equal((await resumed.reserveGeneration(phone, dailyBudget)).blocked, undefined);
  }
  await advance('2026-12-28T03:10:00Z');
  assert.equal((await resumed.reserveGeneration(phone, monthlyBudget - 14 * dailyBudget - 50001)).blocked, undefined);
  assert.deepEqual(await resumed.reserveGeneration(phone, 1), { blocked: 'budget_monthly' });
  await advance('2027-01-01T03:10:00Z');
  assert.equal((await resumed.reserveGeneration(phone, dailyBudget)).blocked, undefined);
  await resumed.close();
});

test('mídia usa orçamento compartilhado, limite por canal e deduplicação persistente', async t => {
  const { rpc } = await database(t);
  useFetch(t, rpc);
  const key = 'whatsapp:99:fixture';
  let relay = state();
  await relay.maintain();
  for (const [id, seconds] of [['a',120], ['b',120], ['c',60]]) {
    assert.equal((await relay.reserveGeneration(key, 1000, { type: 'audio', id, seconds })).blocked, undefined);
  }
  await relay.close();
  relay = state();
  await relay.maintain();
  assert.equal((await relay.reserveGeneration(key, 1000, { type: 'audio', id: 'a', seconds: 120 })).blocked, 'media_duplicate');
  assert.equal((await relay.reserveGeneration(key, 1000, { type: 'audio', id: 'd', seconds: 1 })).blocked, 'media_daily');
  for (let i = 0; i < 5; i++) assert.equal((await relay.reserveGeneration(key, 1000, { type: 'image', id: String(i) })).blocked, undefined);
  assert.equal((await relay.reserveGeneration(key, 1000, { type: 'image', id: 'six' })).blocked, 'media_daily');
  assert.equal((await relay.reserveGeneration('instagram:55:fixture', 1000, { type: 'audio', id: 'a', seconds: 120 })).blocked, undefined);
  assert.equal((await relay.reserveGeneration(key, dailyBudget - 9000)).blocked, undefined);
  assert.equal((await relay.reserveGeneration('instagram:55:fixture', 1, { type: 'image', id: 'budget' })).blocked, 'budget_daily');
  await relay.close();
});

test('pendências V2.2 atravessam reinício além da retenção do histórico e por canal', async t => {
  const { db, rpc } = await database(t);
  useFetch(t, rpc);
  const original = state();
  const conversation = 'whatsapp:99:fixture';
  await original.maintain();
  await original.accept('evt-demand', { channel: 'whatsapp', account: { phone_number_id: '99' },
    data: { from: 'fixture' } }, Date.now(), conversation);
  await original.consume(['evt-demand'], 'fixture-history', 'Mensagem fictícia', 'lote-demand');
  await original.saveDemands(conversation, { version: 1, updatedAt: Date.now() - 2 * 86400000,
    awaiting: true, delivered: false, items: [{ id: 'evt-demand:0', text: 'Pendência fictícia' }] });
  await original.markDemandDelivery(conversation, 1, true);
  await original.close();
  await db.exec("update relay_private.records set expires_at = now() - interval '1 second' where kind = 'history'");
  assert.doesNotMatch(JSON.stringify((await db.query("select ciphertext from relay_private.records where kind='contact'")).rows), /Pendência/);
  const restored = state();
  await restored.maintain();
  assert.deepEqual(restored.history('fixture-history'), []);
  assert.equal(restored.demands(conversation).items[0].text, 'Pendência fictícia');
  assert.equal(restored.demands(conversation).delivered, true);
  assert.equal(restored.demands('instagram:99:fixture'), undefined);
  await restored.close();
});

test('SQL efetivo isola as credenciais e cerca o escritor anterior mesmo em concorrência', async t => {
  const { db, rpc, expireWriter } = await database(t);
  useFetch(t, rpc);
  await db.exec(sql);
  await db.exec(rlsSql);
  await db.exec(recoverySql);
  const flags = await db.query(`select
    has_function_privilege('anon', 'public.felipe_relay_acquire(uuid)', 'execute') as anon_rpc,
    has_function_privilege('authenticated', 'public.felipe_relay_write(uuid,jsonb,jsonb)', 'execute') as auth_rpc,
    has_function_privilege('service_role', 'public.felipe_relay_write(uuid,jsonb,jsonb)', 'execute') as relay_rpc,
    has_schema_privilege('service_role', 'relay_private', 'usage') as relay_schema`);
  assert.deepEqual(flags.rows[0], { anon_rpc: false, auth_rpc: false, relay_rpc: true, relay_schema: false });
  const rls = await db.query("select count(*)::int as n from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'relay_private' and c.relrowsecurity");
  assert.equal(rls.rows[0].n, 2);
  await db.exec('set role service_role');
  await assert.rejects(db.query('select * from relay_private.records'), /permission denied/);
  const rpcViaBackendRole = await db.query(
    "select public.felipe_relay_acquire('2141b3e4-7460-47ff-b543-752e8801f076') as acquired",
  );
  assert.equal(rpcViaBackendRole.rows[0].acquired.acquired, true);
  await db.exec("select public.felipe_relay_release('2141b3e4-7460-47ff-b543-752e8801f076'); reset role;");
  assert.throws(() => state({ url: 'https://other.invalid' }), /invalid_supabase_relay_url/);
  assert.throws(() => state({ secretKey: 'sb_publishable_test' }), /invalid_supabase_relay_secret_key/);

  const candidates = [state(), state()];
  await Promise.all(candidates.map(candidate => candidate.maintain()));
  const [owner] = candidates.filter(candidate => candidate.healthy);
  const [standby] = candidates.filter(candidate => !candidate.healthy);
  assert.ok(owner);
  assert.ok(standby);
  const lease = await db.query('select extract(epoch from expires_at - clock_timestamp())::float as seconds from relay_private.writer');
  assert.ok(lease.rows[0].seconds > 39 && lease.rows[0].seconds <= 45);
  await owner.accept('evt', { message: 'Conteúdo sigiloso fictício' }, Date.now());
  await owner.consume(['evt'], 'chat', 'Histórico fictício do cliente', 'lote');
  await owner.setSession('chat', { id: 'sessao-privada', choices: ['Manhã', 'Tarde'] });
  await owner.setPause('outro-chat', Infinity);
  assert.equal(await owner.accept('evt', {}, Date.now()), false);

  const contents = await db.query('select kind, ref, ciphertext, expires_at from relay_private.records');
  assert.deepEqual(contents.rows.map(row => row.kind).sort(), ['event', 'history', 'pause', 'session']);
  assert.doesNotMatch(JSON.stringify(contents.rows), /Histórico|sigiloso|sessao-privada/);
  await assert.rejects(db.query('select public.felipe_relay_write($1, $2::jsonb, $3::jsonb)', [
    owner.owner, JSON.stringify([{ kind: 'invalid', ref: 'invalid', ciphertext: 'invalid' }]),
    JSON.stringify([{ kind: 'event', ref: 'evt' }]),
  ]));
  assert.equal((await db.query("select count(*)::int as n from relay_private.records where ref = 'evt'")).rows[0].n, 1);
  await expireWriter();
  await standby.maintain();
  await assert.rejects(owner.fence(), /relay_state_write_failed/);
  assert.equal(owner.healthy, false);
  assert.equal(standby.healthy, true);
  assert.equal(await standby.accept('evt', {}, Date.now()), false);
  assert.equal(standby.history('chat')[0].text, 'Histórico fictício do cliente');
  assert.deepEqual(standby.sessions.get('chat').choices, ['Manhã', 'Tarde']);
  assert.equal(standby.pauses.get('outro-chat'), Infinity);
  await standby.close();

  const wrongKey = state({ encryptionSecret: 'ab'.repeat(32) });
  await wrongKey.maintain();
  assert.equal(wrongKey.healthy, false);
  const oldRecords = await db.query('select count(*)::int as count from relay_private.records');
  assert.equal(oldRecords.rows[0].count, 4);
});

test('retenção SQL apaga registros expirados e não apaga uma pausa sem prazo', async t => {
  const { db, rpc } = await database(t);
  useFetch(t, rpc);
  const backend = state();
  await backend.maintain();
  await backend.accept('evt', { message: 'contexto' }, Date.now());
  await backend.consume(['evt'], 'chat', 'texto', 'lote');
  await backend.setSession('chat', { id: 'sessao', choices: [] });
  const contactEvent = { channel: 'whatsapp', account: { phone_number_id: '99' }, data: { from: '5521000000001' } };
  await backend.accept('contact-event', contactEvent, Date.now(), 'whatsapp:99:5521000000001');
  const contacts = await db.query("select ref, ciphertext from relay_private.records where kind = 'contact'");
  assert.equal(contacts.rows.length, 1);
  assert.doesNotMatch(JSON.stringify(contacts.rows), /5521000000001/);
  await backend.setPause('timed', Date.now() + 3600000);
  await backend.setPause('manual', Infinity);
  await db.exec("update relay_private.records set expires_at = clock_timestamp() - interval '1 minute' where ref <> 'manual'");
  // PGlite runs the actual prune function. The hosted pg_cron daemon is not
  // present in PGlite, so substitute only its scheduling entry point here.
  await db.exec(`create schema cron;
    create function cron.schedule(job text, timetable text, command text) returns bigint
    language plpgsql as $$ begin
      if timetable <> '* * * * *' then raise exception 'unexpected schedule'; end if;
      execute command;
      return 1;
    end $$;`);
  await db.exec(retentionSql);
  const kept = await db.query('select kind, ref from relay_private.records');
  assert.deepEqual(kept.rows, [{ kind: 'pause', ref: 'manual' }]);
  await backend.close();
  const restored = state();
  await restored.maintain();
  assert.equal(restored.events.size, 0);
  assert.equal(restored.sessions.size, 0);
  assert.equal(restored.pauses.get('manual'), Infinity);
  await restored.close();
});

test('um commit com ACK perdido é recuperado e não reaplicado', async t => {
  const { rpc, expireWriter } = await database(t);
  let loseAck = true;
  useFetch(t, async (target, options) => {
    const result = await rpc(target, options);
    if (target.endsWith('_write') && loseAck) {
      loseAck = false;
      throw new TypeError('fake timeout after commit');
    }
    return result;
  });
  const original = state();
  await original.maintain();
  await assert.rejects(original.accept('same', { text: 'ack perdido' }, Date.now()), /relay_state_write_failed/);
  assert.equal(original.healthy, false);
  const replacement = state();
  await replacement.maintain();
  assert.equal(replacement.healthy, false);
  await expireWriter();
  await replacement.maintain();
  assert.equal(replacement.events.get('same').event.text, 'ack perdido');
  assert.equal(await replacement.accept('same', {}, Date.now()), false);
  await replacement.close();
});

test('falha na conciliação de custo preserva lote e histórico até a tentativa de envio', async t => {
  const { rpc, expireWriter } = await database(t);
  let loseSettlementAck = false;
  useFetch(t, async (target, options) => {
    const result = await rpc(target, options);
    if (target.endsWith('_write') && loseSettlementAck) {
      loseSettlementAck = false;
      throw new TypeError('timeout simulado na conciliação');
    }
    return result;
  });
  const original = state();
  await original.maintain();
  const due = Date.now();
  const event = { channel: 'instagram', data: { text: 'Como funciona o acompanhamento?' } };
  await original.accept('dm', event, due);
  await original.consume(['dm'], 'history', event.data.text, 'batch', true);
  const reservation = await original.reserveGeneration('ig-contact', 1000);
  loseSettlementAck = true;
  await assert.rejects(original.settleGeneration(reservation, 500), /relay_state_write_failed/);
  assert.equal(original.healthy, false);

  await expireWriter();
  const recovered = state();
  await recovered.maintain();
  assert.deepEqual(recovered.events.get('dm').event, event);
  assert.equal(recovered.events.get('dm').due, due);
  await recovered.consume(['dm'], 'history', event.data.text, 'batch', true);
  assert.equal(recovered.history('history').length, 1);
  await recovered.consume(['dm']);
  await recovered.close();

  const restarted = state();
  await restarted.maintain();
  assert.equal(restarted.events.get('dm').event, undefined);
  assert.equal(await restarted.accept('dm', event, due), false);
  assert.equal(restarted.history('history').length, 1);
  await restarted.close();
});

async function eventually(check) {
  for (let tries = 0; tries < 500; tries++) {
    const result = await check();
    if (result) return result;
    await setImmediate();
  }
  assert.fail('evento simulado não ocorreu');
}

test('relay restaura fila e sessões no Postgres e separa WhatsApp de Instagram durante reinício', async t => {
  const { db, rpc } = await database(t);
  const sender = '5521998000001';
  Object.assign(process.env, {
    PORT: '0', SUPABASE_RELAY_URL: url, SUPABASE_RELAY_SECRET_KEY: secretKey,
    RELAY_STATE_ENCRYPTION_KEY: encryptionSecret, RELAY_STATE_PATH: '', SESSION_STATE_PATH: '', PAUSE_STATE_PATH: '',
    ALLOW_ALL_CONTACTS: 'false', INSTAGRAM_ALLOW_ALL_CONTACTS: 'false', HANDOFF_ENABLED: 'false',
    NOTIFICATION_DRY_RUN: 'true', DEBOUNCE_MS: '', SEND_DELAY_MS: '0',
    WHATSAPP_PROVIDER: 'meta', TEST_PHONE: sender, META_PHONE_NUMBER_ID: '99', META_ACCESS_TOKEN: 'fake-wa',
    META_APP_SECRET: appSecret, INSTAGRAM_ACCOUNT_ID: '500', INSTAGRAM_ACCESS_TOKEN: 'fake-ig',
    INSTAGRAM_TEST_USERS: sender, TYPEBOT_API: 'https://typebot.invalid/api', TYPEBOT_REQUIRE_CONTROL: 'true',
    CONVERSATION_ADMIN_TOKEN: 'fake-admin-secret', OPENAI_API_KEY: 'fake-openai-key',
  });
  const modelCalls = [];
  const outputs = [];
  let transcriptions = 0;
  let releaseMedia;
  const firstMedia = new Promise(resolve => { releaseMedia = resolve; });
  const http = useFetch(t, async (target, options) => {
    const address = new URL(target);
    if (address.origin === url) return rpc(target, options);
    if (address.pathname.endsWith('/mock-audio-id')) {
      return Response.json({ url: 'https://lookaside.fbsbx.com/mock', mime_type: 'audio/mpeg' });
    }
    if (address.hostname === 'lookaside.fbsbx.com') return new Response('áudio simulado');
    if (address.hostname === 'api.openai.com') {
      transcriptions++;
      if (transcriptions === 1) await firstMedia;
      return Response.json({ text: 'Áudio retomado' });
    }
    if (address.hostname === 'graph.instagram.com' && address.search) return Response.json({ username: 'testador' });
    const body = JSON.parse(options.body);
    if (address.hostname === 'graph.facebook.com' || address.hostname === 'graph.instagram.com') {
      outputs.push({ provider: address.hostname, body });
      return Response.json(address.hostname === 'graph.facebook.com' ?
        { messages: [{ id: 'wa-' + outputs.length }] } : { message_id: 'ig-' + outputs.length });
    }
    assert.equal(address.hostname, 'typebot.invalid');
    modelCalls.push({ path: address.pathname, text: body.message.text });
    const channel = body.prefilledVariables?.channel || (address.pathname.includes('local-instagram') ? 'instagram' : 'whatsapp');
    return Response.json({
      sessionId: 'local-' + channel, input: { type: 'text input' },
      messages: ['[[RELAY_V1]]{"category":"lead","action":"reply"}', 'Boa noite! Primeiro bloco', 'Primeiro bloco', 'Segundo bloco']
        .map(markdown => ({ type: 'text', content: { markdown } })),
    });
  });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  let server;
  let base;
  async function boot() {
    ({ server } = await import('../relay.mjs?supabase-test=' + (++instance)));
    if (!server.listening) await once(server, 'listening');
    base = 'http://127.0.0.1:' + server.address().port;
  }
  async function stop() {
    if (!server) return;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    server = undefined;
    await eventually(async () => (await db.query('select owner from relay_private.writer')).rows[0].owner === null);
  }
  t.after(stop);
  async function post(channel, mid, text, from = sender, target = base, kind = 'text') {
    const wa = channel === 'whatsapp';
    const now = Date.now();
    const body = JSON.stringify(wa ? {
      object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: {
        metadata: { phone_number_id: '99', display_phone_number: '5521998000000' },
        messages: [{
          id: mid, from, timestamp: Math.floor(now / 1000), type: kind,
          ...(kind === 'audio' ? { audio: { id: 'mock-audio-id' } } : { text: { body: text } }),
        }],
      } }] }],
    } : {
      object: 'instagram', entry: [{ id: '500', messaging: [{
        sender: { id: from }, recipient: { id: '500' }, timestamp: now, message: { mid, text },
      }] }],
    });
    const mac = createHmac('sha256', appSecret).update(body).digest('hex');
    const response = await http(target + '/webhook/' + (wa ? 'meta' : 'instagram'), {
      method: 'POST', body, headers: { 'x-hub-signature-256': 'sha256=' + mac },
    });
    await response.text();
    return response.status;
  }
  async function admin(channel, action) {
    const response = await http(base + '/admin/conversation', {
      method: 'POST', headers: { 'x-relay-token': 'fake-admin-secret' },
      body: JSON.stringify({ channel, contact: sender, action, ...(action === 'pause' ? { durationMs: 0 } : {}) }),
    });
    assert.equal(response.status, 200);
    return response.json();
  }
  await boot();
  const health = await http(base + '/').then(response => response.json());
  assert.equal(health.integrations.storageBackend, 'supabase');
  assert.equal(health.integrations.queuePersistence, true);
  assert.equal(health.integrations.sessionPersistence, true);
  assert.equal(health.debounceMs, 20000);
  const { server: standby } = await import('../relay.mjs?supabase-standby=' + (++instance));
  if (!standby.listening) await once(standby, 'listening');
  const standbyBase = 'http://127.0.0.1:' + standby.address().port;
  assert.equal(await post('whatsapp', 'standby', 'Não pode confirmar a fila', sender, standbyBase), 503);
  standby.closeAllConnections();
  await new Promise(resolve => standby.close(resolve));

  assert.equal(await post('whatsapp', 'same-id', 'Turno WA'), 200);
  assert.equal(await post('instagram', 'same-id', 'Turno IG'), 200);
  assert.equal(await post('instagram', 'blocked', 'Não autorizado', '12345'), 200);
  assert.equal(modelCalls.length, 0);
  await stop();
  await boot();
  t.mock.timers.tick(20001);
  await eventually(() => outputs.length === 2);
  assert.deepEqual(new Set(outputs.map(item => item.provider)), new Set(['graph.instagram.com', 'graph.facebook.com']));
  const opening = greetingFor(Date.now()).phrase + '!\n\n';
  assert.ok(outputs.every(call => (call.body.text?.body || call.body.message?.text) === opening + 'Primeiro bloco\n\nSegundo bloco'));
  assert.deepEqual(modelCalls.map(call => call.text).sort(), ['Turno IG', 'Turno WA']);
  const contacts = await db.query("select ref, ciphertext from relay_private.records where kind = 'contact'");
  assert.equal(contacts.rows.length, 2, 'o mesmo identificador em canais distintos cria dois contatos');
  assert.ok(contacts.rows.every(row => !row.ref.includes(sender) && !row.ciphertext.includes(sender)));
  await stop();
  await boot();

  await post('whatsapp', 'same-id', 'Turno WA');
  await post('instagram', 'same-id', 'Turno IG');
  await post('whatsapp', 'next-id', 'Continuação WA');
  await post('instagram', 'next-id', 'Continuação IG');
  t.mock.timers.tick(20001);
  await eventually(() => outputs.length === 4);
  assert.equal(modelCalls.length, 4);
  assert.ok(outputs.slice(2, 4).every(call => (call.body.text?.body || call.body.message?.text) === 'Primeiro bloco\n\nSegundo bloco'));
  assert.match(modelCalls.find(call => call.text === 'Continuação WA').path, /sessions\/local-whatsapp\/continueChat$/);
  assert.match(modelCalls.find(call => call.text === 'Continuação IG').path, /sessions\/local-instagram\/continueChat$/);
  assert.equal((await admin('instagram', 'pause')).indefinite, true);
  assert.equal((await admin('whatsapp', 'status')).paused, false);
  await stop();
  await boot();
  assert.equal((await admin('instagram', 'status')).indefinite, true);
  assert.equal((await admin('instagram', 'resume')).paused, false);

  assert.equal(await post('whatsapp', 'audio-recovery', '', sender, base, 'audio'), 200);
  t.mock.timers.tick(20001);
  await eventually(() => transcriptions === 1);
  const closed = once(server, 'close');
  const stopping = stop();
  await closed;
  releaseMedia();
  await stopping;
  assert.equal(outputs.length, 4);
  await boot();
  t.mock.timers.tick(1);
  await eventually(() => outputs.length === 5);
  assert.equal(transcriptions, 2);
  assert.match(modelCalls.at(-1).text, /Áudio retomado/);
  await stop();
  t.mock.timers.tick(86400000);
  await boot();
  assert.equal(await post('whatsapp', 'standby', 'Não pode confirmar a fila'), 200);
  t.mock.timers.tick(20001);
  await eventually(() => outputs.length === 6);
  assert.equal(outputs.at(-1).body.text.body, greetingFor(Date.now()).phrase + '!\n\nPrimeiro bloco\n\nSegundo bloco');
  assert.equal(modelCalls.at(-1).text, 'Não pode confirmar a fila');
  await stop();
});

test('saudação do dia civil em São Paulo usa os limites 06h, 12h e 18h', () => {
  const examples = [
    ['2026-12-01T02:59:59Z', '2026-11-30', 'Boa noite'],
    ['2026-12-01T03:00:00Z', '2026-12-01', 'Boa noite'],
    ['2026-12-01T08:59:59Z', '2026-12-01', 'Boa noite'],
    ['2026-12-01T09:00:00Z', '2026-12-01', 'Bom dia'],
    ['2026-12-01T14:59:59Z', '2026-12-01', 'Bom dia'],
    ['2026-12-01T15:00:00Z', '2026-12-01', 'Boa tarde'],
    ['2026-12-01T20:59:59Z', '2026-12-01', 'Boa tarde'],
    ['2026-12-01T21:00:00Z', '2026-12-01', 'Boa noite'],
  ];
  for (const [utc, day, phrase] of examples) {
    assert.deepEqual(greetingFor(Date.parse(utc)), { day, phrase });
  }
  assert.equal(withoutOpeningGreeting('Olá, **Boa tarde!** Como posso ajudar?'), 'Como posso ajudar?');
});

test('Gemini usa apenas fixtures e memória Supabase isolada, sem fallback para OpenAI', async t => {
  const { db, rpc } = await database(t);
  const sender = '5521998000001';
  const prompt = 'Prompt fictício copiado\nSem alterações.';
  Object.assign(process.env, {
    AI_PROVIDER: 'gemini', GEMINI_API_KEY: 'fake-gemini-key', GEMINI_SYSTEM_PROMPT: prompt,
    PORT: '0', SUPABASE_RELAY_URL: url, SUPABASE_RELAY_SECRET_KEY: secretKey,
    RELAY_STATE_ENCRYPTION_KEY: encryptionSecret, CONVERSATION_ADMIN_TOKEN: '',
    RELAY_STATE_PATH: '', SESSION_STATE_PATH: '', PAUSE_STATE_PATH: '',
    ALLOW_ALL_CONTACTS: 'false', INSTAGRAM_ALLOW_ALL_CONTACTS: 'false', HANDOFF_ENABLED: 'false',
    NOTIFICATION_DRY_RUN: 'true', DEBOUNCE_MS: '', SEND_DELAY_MS: '0',
    WHATSAPP_PROVIDER: 'meta', TEST_PHONE: sender, META_PHONE_NUMBER_ID: '99', META_ACCESS_TOKEN: 'fake-wa',
    META_APP_SECRET: appSecret, INSTAGRAM_ACCOUNT_ID: '500', INSTAGRAM_ACCESS_TOKEN: 'fake-ig',
    INSTAGRAM_TEST_USERS: sender, TYPEBOT_API: 'https://typebot.invalid/api', TYPEBOT_PUBLIC_ID: 'test-bot',
    OPENAI_API_KEY: 'fake-openai-key',
  });
  const calls = [];
  const sends = [];
  const unexpected = [];
  const livePrompt = process.env.FELIPE_LIVE_PROMPT;
  const liveKey = process.env.FELIPE_LIVE_GEMINI_KEY;
  const modules = process.env.FELIPE_LIVE_MODULES
    ? JSON.parse(await readFile(process.env.FELIPE_LIVE_MODULES, 'utf8')) : undefined;
  let liveCase = false;
  let openAILive = false;
  let paidCalls = 0;
  let spent = Number(process.env.FELIPE_OPENAI_PRIOR_SPENT || 0);
  let metered = Number(process.env.FELIPE_OPENAI_PRIOR_METERED || 0);
  let providerResult;
  let status = 200;
  let output = {decision: {category: 'support', action: 'reply'}, publicReply: 'Resposta do teste'};
  const http = useFetch(t, async (target, options) => {
    const address = new URL(target);
    if (address.origin === url && address.pathname.endsWith('/prompt-v32-openai.md'))
      return new Response(openAILive ? process.env.FELIPE_OPENAI_PROMPT : prompt);
    if (address.origin === url) return rpc(target, options);
    if (address.origin === 'https://api.openai.com') {
      if (openAILive) {
        assert.equal(options.headers.Authorization, 'Bearer ' + process.env.FELIPE_OPENAI_KEY);
        const payload = typeof options.body === 'string' ? JSON.parse(options.body) : null;
        const structured = payload?.text?.format?.strict;
        if (structured) calls.push(JSON.parse(payload.input));
        const reservation = payload
          ? reserveOpenAICost(options.body.replace(/base64,[A-Za-z0-9+/=]+/u, 'base64,'),
            payload.max_output_tokens) + (structured ? 0 : openAICost(4000, 0))
          : 38_000_000;
        if (spent + reservation > dailyBudget) throw Error('live_budget_exhausted');
        spent += reservation;
        paidCalls++;
        await appendFile(process.env.FELIPE_OPENAI_ARTIFACT, JSON.stringify({ paidCalls, spent, metered, reserved: true }) + '\n', { mode: 0o600 });
        const result = await http(target, options);
        const value = await result.clone().json().catch(() => ({}));
        const usage = value.usage;
        let cost;
        if (result.ok && payload && Number.isSafeInteger(usage?.input_tokens) && Number.isSafeInteger(usage?.output_tokens)) {
          cost = openAICost(usage.input_tokens, usage.output_tokens, usage.input_tokens_details?.cached_tokens || 0);
          spent += cost - reservation;
          metered += cost;
        }
        providerResult = { status: result.status, calls: paidCalls, meteredNanoUSD: metered, heldOrSpentNanoUSD: spent };
        await appendFile(process.env.FELIPE_OPENAI_ARTIFACT, JSON.stringify({ paidCalls, spent, metered, status: result.status }) + '\n', { mode: 0o600 });
        return result;
      }
      const request = JSON.parse(options.body);
      assert.equal(address.pathname, '/v1/responses');
      assert.equal(options.headers.Authorization, 'Bearer fake-openai-relay-key');
      assert.equal(request.model, 'gpt-5.4-mini-2026-03-17');
      assert.equal(request.store, false);
      assert.equal(request.text.format.strict, true);
      assert.equal(request.text.format.schema.properties.demandPlan.additionalProperties, false);
      assert.ok(request.instructions.startsWith(prompt));
      assert.match(request.instructions, /exigem avaliação e revisão de Felipe/);
      assert.doesNotMatch(options.body, /5521998000001|fake-wa|fake-ig/);
      calls.push(JSON.parse(request.input));
      return Response.json({ status: 'completed', output: [{ type: 'message', role: 'assistant',
        content: [{ type: 'output_text', text: JSON.stringify(output) }] }] });
    }
    if (openAILive && address.hostname === 'graph.facebook.com' && !address.pathname.endsWith('/messages')) {
      const kind = address.pathname.endsWith('fake-image') ? 'image' : 'audio';
      return Response.json({ url: 'https://lookaside.fbsbx.com/' + kind });
    }
    if (openAILive && address.hostname === 'lookaside.fbsbx.com') {
      const image = address.pathname === '/image';
      return new Response(await readFile(image ? process.env.FELIPE_OPENAI_IMAGE : process.env.FELIPE_OPENAI_AUDIO), {
        headers: { 'content-type': image ? 'image/jpeg' : 'audio/wav' },
      });
    }
    if (address.hostname === 'generativelanguage.googleapis.com') {
      if (liveCase) {
        assert.ok(liveKey && livePrompt);
        const body = JSON.parse(options.body);
        assert.equal(body.systemInstruction.parts[0].text, livePrompt);
        const context = JSON.parse(body.contents[0].parts[0].text);
        calls.push(context);
        let selected;
        if (modules) {
          const words = [context.mensagemAtual, context.historico.at(-1)?.cliente,
            ...(context.avisosDeMidiaDoCanal || [])].filter(Boolean).join(' ');
          const tags = [
            ['lead', /consulta|nutri|emagrec|indica|or[cç]amento|presencial|online|plano|valor|pre[cç]o/iu],
            ['support', /dieta|almo[cç]o|jantar|arroz|lanch|trein|dor|webdiet|mfit|foto|imagem|exerc[ií]cio/iu],
            ['finance', /pagamento|paguei|comprovante|cr[eé]dito|pix|custa|pre[cç]o|valor/iu],
            ['scheduling', /marcar|agenda|hor[aá]rio|quinta|amanh[aã]|nexus|presencial|online/iu],
            ['personal', /felipe|recado|festa|clube|oi\b|ol[aá]\b|obrigad|chuva|chovendo/iu],
            ['followup', /janeiro|dezembro|depois|retomar|voltar/iu],
            ['knowledge', /consult[oó]rio|cl[ií]nica|endere[cç]o|webdiet|mfit|equipe/iu],
          ].filter(([, pattern]) => pattern.test(words)).map(([tag]) => tag);
          selected = tags.length ? ['core', ...tags] : ['fallback-integral'];
          body.systemInstruction.parts[0].text = modules.filter(chunk => !tags.length ||
            chunk.tags.some(tag => selected.includes(tag))).map(chunk => chunk.text).join('');
        }
        assert.equal(options.headers['x-goog-api-key'], liveKey);
        assert.match(address.pathname, /gemini-3\.5-flash-lite:/);
        const result = await http(target, modules ? { ...options, body: JSON.stringify(body) } : options);
        const payload = await result.clone().json().catch(() => ({}));
        providerResult = { status: result.status, usage: payload.usageMetadata, modules: selected };
        console.log('V23_PROVIDER ' + result.status);
        return result;
      }
      assert.match(address.pathname, /gemini-3\.1-flash-lite:generateContent$/);
      assert.equal(options.headers['x-goog-api-key'], 'fake-gemini-key');
      assert.equal(address.search, '');
      const body = JSON.parse(options.body);
      assert.equal(body.systemInstruction.parts[0].text, prompt);
      calls.push(JSON.parse(body.contents[0].parts[0].text));
      return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(output) }] } }] }, { status });
    }
    if (!['graph.facebook.com', 'graph.instagram.com'].includes(address.hostname)) {
      unexpected.push(address.hostname);
      throw new Error('serviço inesperado em modo Gemini');
    }
    assert.ok(address.pathname.endsWith('/messages'), 'sem consulta de mídia ou perfil');
    const body = JSON.parse(options.body);
    sends.push(body.text?.body || body.message?.text);
    return Response.json(address.hostname === 'graph.instagram.com'
      ? { message_id: 'ig-' + sends.length } : { messages: [{ id: 'wa-' + sends.length }] });
  });

  // Seed a prior, separate history under the same test contact.
  const prior = state();
  const priorKey = createHmac('sha256', encryptionSecret)
    .update(JSON.stringify(['typebot', 'https://typebot.invalid/api', 'test-bot', 'whatsapp:99:552198000001'])).digest('hex');
  await prior.maintain();
  await prior.accept('old', {}, Date.now());
  await prior.consume(['old'], priorKey, 'Histórico fixture exclusivo do Typebot', 'prior');
  await prior.close();

  let server;
  let base;
  async function boot() {
    ({ server } = await import('../relay.mjs?gemini-test=' + (++instance)));
    if (!server.listening) await once(server, 'listening');
    base = 'http://127.0.0.1:' + server.address().port;
  }
  async function stop() {
    if (!server) return;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    server = undefined;
    await eventually(async () => (await db.query('select owner from relay_private.writer')).rows[0].owner === null);
  }
  t.after(stop);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });

  async function post(id, text, channel = 'whatsapp', type = 'text', from = sender, profile) {
    const wa = channel === 'whatsapp';
    const body = JSON.stringify(wa ? {
      object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: {
        metadata: { phone_number_id: '99', display_phone_number: '5521998000000' },
        ...(profile ? { contacts: [{ wa_id: from, profile: { name: profile } }] } : {}),
        messages: [{ id, from, type, timestamp: Math.floor(Date.now() / 1000),
          ...(type === 'text' ? { text: { body: text } } : { [type]: { id: 'fake-' + type, caption: text } }) }],
      } }] }],
    } : {
      object: 'instagram', entry: [{ id: '500', messaging: [{
        sender: { id: from }, recipient: { id: '500' }, timestamp: Date.now(), message: { mid: id, text },
      }] }],
    });
    const mac = createHmac('sha256', appSecret).update(body).digest('hex');
    const response = await http(base + (wa ? '/webhook/meta' : '/webhook/instagram'), {
      method: 'POST', body, headers: { 'x-hub-signature-256': 'sha256=' + mac },
    });
    assert.equal(response.status, 200);
    await response.text();
  }
  await boot();
  const health = await http(base + '/').then(response => response.json());
  assert.equal(health.integrations.aiProvider, 'gemini');
  assert.equal(health.integrations.media, false);
  await post('ordinary', 'Mensagem sem marca');
  await post('media', '', 'whatsapp', 'audio');
  await post('not-allowed', '[TESTE GEMINI] Outra conta', 'whatsapp', 'text', '5521998000008');
  t.mock.timers.tick(21000);
  assert.equal(calls.length, 0);
  assert.equal(sends.length, 0);

  await post('first', '[TESTE GEMINI] Meu cenário fictício é receber orçamentos.');
  t.mock.timers.tick(20001);
  await eventually(() => sends.length === 1);
  assert.deepEqual(calls[0], { canal: 'whatsapp', historico: [], mensagemAtual: 'Meu cenário fictício é receber orçamentos.' });
  assert.match(sends[0], /Resposta do teste$/);
  await eventually(async () => (await db.query("select count(*)::int as n from relay_private.records where kind = 'history'")).rows[0].n === 2);
  await stop();
  await boot();
  await post('second', '[TESTE GEMINI] O que falei anteriormente?');
  t.mock.timers.tick(20001);
  await eventually(() => sends.length === 2);
  assert.equal(calls[1].historico[0].cliente, 'Meu cenário fictício é receber orçamentos.');
  assert.ok(calls[1].historico[0].assistente.includes('Resposta do teste'));
  await post('ig', '[TESTE GEMINI] Cenário separado', 'instagram');
  t.mock.timers.tick(20001);
  await eventually(() => sends.length === 3);
  assert.deepEqual(calls[2].historico, []);
  assert.equal(calls[2].canal, 'instagram');

  status = 429;
  await post('quota', '[TESTE GEMINI] Simular limite');
  t.mock.timers.tick(20001);
  await eventually(() => sends.length === 4);
  assert.match(sends[3], /serviço de IA está temporariamente indisponível/);
  status = 200;
  output = {decision: {category: 'finance', action: 'handoff'}, publicReply: 'Confirmação indevida'};
  await post('invalid', '[TESTE GEMINI] Simular resposta inválida');
  t.mock.timers.tick(20001);
  await eventually(() => sends.length === 5);
  assert.match(sends[4], /serviço de IA está temporariamente indisponível/);
  assert.ok(!sends.some(text => /Confirmação indevida|Pode me explicar melhor/.test(text)));
  assert.deepEqual(unexpected, []);
  await stop();

  process.env.GEMINI_V22_ENABLED = 'true';
  await boot();
  const priorCalls = calls.length;
  const priorSends = sends.length;
  await post('social', '[TESTE GEMINI] Tá chovendo aqui');
  t.mock.timers.tick(20001);
  await eventually(async () => (await db.query("select count(*)::int n from relay_private.records where kind='pending'")).rows[0].n === 0);
  assert.equal(calls.length, priorCalls);
  assert.equal(sends.length, priorSends);
  output = { decision: { category: 'personal', action: 'reply' },
    publicReply: '1. Conferir presença no encontro fictício.\n2. Conferir empréstimo fictício.\nÉ isso?' };
  await post('v22-draft', '[TESTE GEMINI] Vai ao encontro fictício? Pode me emprestar um livro?');
  t.mock.timers.tick(20001);
  await eventually(() => sends.length === priorSends + 1);
  await stop();
  await boot();
  output = { decision: { category: 'personal', action: 'reply' },
    publicReply: 'Resumo para o Felipe:\n1. Conferir presença no encontro fictício.\n2. Conferir empréstimo fictício.' };
  await post('v22-confirm', '[TESTE GEMINI] Sim, é isso');
  t.mock.timers.tick(20001);
  await eventually(() => sends.length === priorSends + 2);
  assert.equal(calls.at(-1).pendencias.length, 2);
  assert.match(sends.at(-1), /Resumo para o Felipe/);
  output = { decision: { category: 'support', action: 'reply' }, publicReply: 'Consegue resumir por escrito?' };
  await post('v22-audio', '', 'whatsapp', 'audio');
  t.mock.timers.tick(20001);
  await eventually(() => sends.length === priorSends + 3);
  assert.match(calls.at(-1).avisosDeMidiaDoCanal[0], /sem transcrição/);
  assert.doesNotMatch(JSON.stringify(calls.at(-1)), /fake-audio/);
  await stop();
  delete process.env.GEMINI_V22_ENABLED;

  process.env.GEMINI_V23_ENABLED = 'true';
  await boot();
  const v23Sends = sends.length;
  const v23Calls = calls.length;
  async function turn(id, input, publicReply, category = 'support') {
    output = { decision: { category, action: 'reply' }, publicReply };
    const before = sends.length;
    await post(id, '[TESTE GEMINI] ' + input);
    t.mock.timers.tick(20001);
    await eventually(() => sends.length === before + 1);
    return sends.at(-1);
  }
  await turn('v23-hi', 'Olá', 'Oii, tudo bem?', 'personal');
  await turn('v23-draft', 'Quero ajustar almoço e jantar',
    '1. Ajustar o almoço.\n2. Ajustar o jantar.\nÉ isso?');
  await turn('v23-laugh', 'kkkk', 'Hahaha!', 'personal');
  await turn('v23-thanks', 'Obrigado', 'Por nada!', 'personal');
  assert.match(await turn('v23-confirm', 'Sim, é isso', 'Resumo para o Felipe:\n1. Ajustar o almoço.\n2. Ajustar o jantar.'),
    /almoço[\s\S]*jantar/);
  const expanded = await turn('v23-expand', 'Também queria rever o lanche',
    '1. Rever o lanche.\nÉ isso?');
  assert.match(expanded, /almoço[\s\S]*jantar[\s\S]*lanche/);
  assert.equal(calls.length, v23Calls + 6);
  assert.equal(sends.length, v23Sends + 6);

  const echo = async (id, bodyText, reference) => {
    const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ changes: [{
      field: 'smb_message_echoes', value: {
        metadata: { phone_number_id: '99', display_phone_number: '5521998000000' },
        message_echoes: [{ id, from: '5521998000000', to: sender, type: 'text',
          timestamp: Math.floor(Date.now() / 1000), text: { body: bodyText },
          ...(reference ? { context: { id: reference } } : {}) }],
      },
    }] }] });
    const mac = createHmac('sha256', appSecret).update(body).digest('hex');
    const response = await http(base + '/webhook/meta', { method: 'POST', body,
      headers: { 'x-hub-signature-256': 'sha256=' + mac } });
    assert.equal(response.status, 200);
    await response.text();
  };
  await echo('v23-manual', '[TESTE GEMINI] Já ajustei o almoço e o jantar');
  await echo('v23-manual', '[TESTE GEMINI] Já ajustei o almoço e o jantar');
  await post('v23-held', '[TESTE GEMINI] Recebido');
  t.mock.timers.tick(20001);
  await eventually(async () => (await db.query("select count(*)::int n from relay_private.records where kind='pending'")).rows[0].n === 0);
  assert.equal(calls.length, v23Calls + 6);
  assert.equal(sends.length, v23Sends + 6);
  await stop();
  const check = state();
  await check.maintain();
  const conversation = 'whatsapp:99:552198000001';
  const demand = check.demands(conversation);
  assert.deepEqual(demand.items.map(item => item.status), ['confirmed', 'confirmed', 'resolved', 'resolved', 'awaiting_confirmation']);
  const row = (await db.query("select expires_at, ciphertext from relay_private.records where kind='contact' and ref=$1",
    [check.contactRef(conversation)])).rows[0];
  assert.equal(row.expires_at, null);
  assert.doesNotMatch(row.ciphertext, /jantar|lanche/);
  await check.close();
  process.env.GEMINI_STRUCTURED_DEMANDS = 'true';
  t.mock.timers.tick(180000);
  await boot();
  const priorResolved = demand.items.find(item => item.status === 'resolved');
  output = { decision: { category: 'personal', action: 'reply' }, publicReply: 'Já avisei o Felipe. Qual dia fica melhor?',
    demandPlan: { changes: [
      { id: priorResolved.id, text: 'Reabrir item resolvido', category: 'support', needsDetails: false },
      { id: '', text: 'Pedir a Felipe que avalie o clube de leitura', category: 'personal', needsDetails: true },
    ], askConfirmation: true, confirmed: true } };
  const beforePartial = sends.length;
  await post('partial-repair', '[TESTE GEMINI] Pergunta ao Felipe se pode ir ao clube de leitura.');
  t.mock.timers.tick(20001);
  await eventually(() => sends.length === beforePartial + 1);
  assert.match(sends.at(-1), /Qual dia fica melhor\?/);
  assert.match(sends.at(-1), /Não consegui registrar todos/);
  assert.doesNotMatch(sends.at(-1), /Já avisei|Resumo para o Felipe/);
  await stop();
  const repaired = state();
  await repaired.maintain();
  const recoveredItems = repaired.demands(conversation).items;
  assert.equal(recoveredItems.find(item => item.id === priorResolved.id).status, 'resolved');
  assert.equal(recoveredItems.filter(item => /clube de leitura/.test(item.text)).length, 1);
  assert.equal(recoveredItems.length, demand.items.length + 1);
  await repaired.close();
  delete process.env.GEMINI_STRUCTURED_DEMANDS;
  await db.exec('delete from relay_private.records');
  process.env.GEMINI_V31_OPENING = 'true';
  await boot();
  output = { decision: { category: 'personal', action: 'reply' }, publicReply: 'Oi! Tudo bem? Como posso te ajudar?' };
  const countBeforeOpening = sends.length;
  const callsBeforeOpening = calls.length;
  await post('opening', '[TESTE GEMINI] Olá!', 'whatsapp', 'text', sender, 'Tamires Exemplo');
  t.mock.timers.tick(20001);
  await eventually(() => sends.length === countBeforeOpening + 1);
  assert.match(sends.at(-1), /^(?:Bom dia|Boa tarde|Boa noite), Tamires!\n\nTudo bem\?/);
  assert.equal(calls.length, callsBeforeOpening);
  await stop();
  await boot();
  output = { decision: { category: 'lead', action: 'reply' }, publicReply: 'A consulta começa com uma conversa sobre seu objetivo.' };
  await post('opening-followup', '[TESTE GEMINI] Como funciona a consulta?', 'whatsapp', 'text', sender, 'Tamires Exemplo');
  t.mock.timers.tick(20001);
  await eventually(() => sends.length === countBeforeOpening + 2);
  assert.equal(calls.at(-1).abertura, undefined);
  assert.doesNotMatch(JSON.stringify(calls.at(-1)), /Tamires/);
  assert.doesNotMatch(sends.at(-1), /Tamires|Como posso te ajudar/);
  await stop();
  await db.exec('delete from relay_private.records');
  await boot();
  await post('opening-specific', '[TESTE GEMINI] Como funciona a consulta?', 'whatsapp', 'text', sender, 'Lina Exemplo');
  t.mock.timers.tick(20001);
  await eventually(() => sends.length === countBeforeOpening + 3);
  assert.deepEqual(calls.at(-1).abertura, { nomeDisponivel: true, somenteCumprimento: false });
  assert.doesNotMatch(JSON.stringify(calls.at(-1)), /Lina/);
  assert.match(sends.at(-1), /Lina![\s\S]*consulta começa/);
  await stop();
  delete process.env.GEMINI_V31_OPENING;
  await db.exec('delete from relay_private.records');
  process.env.GEMINI_STRUCTURED_DEMANDS = 'true';
  process.env.GEMINI_V32_ENABLED = 'true';
  process.env.GEMINI_V31_OPENING = 'true';
  await boot();
  const commercialStart = sends.length;
  output = { decision: { category: 'lead', action: 'reply' },
    publicReply: 'A recepção informa os preços. Me conta, o que você quer melhorar?',
    demandPlan: { askConfirmation: true, confirmed: false, changes: [
      { id: 'NOVO', text: 'Contato solicita preço da consulta', category: 'support', needsDetails: false },
    ] } };
  await post('final-open-price', '[TESTE GEMINI] Oi! Quanto custa a consulta?', 'whatsapp', 'text', sender, 'Lina Exemplo');
  t.mock.timers.tick(20001);
  await eventually(() => sends.length === commercialStart + 1);
  assert.match(sends.at(-1), /^(?:Bom dia|Boa tarde|Boa noite), Lina![\s\S]*Tudo bem\?[\s\S]*o que você quer melhorar/);
  assert.doesNotMatch(sends.at(-1), /recepção|preços|confirmar os pedidos/iu);
  output = { decision: { category: 'lead', action: 'reply' }, publicReply: 'Quer que eu te passe o número da clínica?',
    demandPlan: { askConfirmation: false, confirmed: false, changes: [] } };
  await post('final-commercial-ready', '[TESTE GEMINI] Quero agendar na Estrada da Gávea.');
  t.mock.timers.tick(20001);
  await eventually(() => sends.length === commercialStart + 2);
  assert.doesNotMatch(sends.at(-1), /Tudo bem|Lina|97061/u);
  output.publicReply = 'Aqui vai: https://wa.me/5521970617018';
  await post('final-commercial-accept', '[TESTE GEMINI] Sim, pode passar o número.');
  t.mock.timers.tick(20001);
  await eventually(() => sends.length === commercialStart + 3);
  assert.equal(sends.at(-1), 'Pode chamar nesse número: (21) 97061-7018.');
  output.publicReply = 'Sim, também tem atendimento online.';
  await post('final-commercial-continuity', '[TESTE GEMINI] Também atende online?');
  t.mock.timers.tick(20001);
  await eventually(() => sends.length === commercialStart + 4);
  assert.match(sends.at(-1), /atendimento online/);
  assert.equal(calls.at(-1).pendencias?.length ?? 0, 0);
  await stop();
  delete process.env.GEMINI_V31_OPENING;
  await db.exec('delete from relay_private.records');
  await boot();
  const beforeV32 = sends.length;
  output = { decision: { category: 'support', action: 'reply' }, publicReply: 'Boa!',
    demandPlan: { askConfirmation: true, confirmed: false, changes: [
      { id: 'NOVO', text: 'Revisar a quantidade do almoço', category: 'support', needsDetails: true },
    ] } };
  await post('v32-before-restart', '[TESTE GEMINI] Peça ao Felipe que revise a quantidade do almoço.');
  t.mock.timers.tick(20001);
  await eventually(() => sends.length === beforeV32 + 1);
  assert.match(sends.at(-1), /Só pra confirmar os pedidos:/);
  await stop();
  await boot();
  const beforeDeterministic = calls.length;
  await post('v32-acknowledgment', '[TESTE GEMINI] kkkk');
  t.mock.timers.tick(20001);
  await eventually(() => sends.length === beforeV32 + 2);
  assert.doesNotMatch(sends.at(-1), /Resumo para o Felipe|reenviar/iu);
  await post('v32-deterministic', '[TESTE GEMINI] Sim, é isso.');
  t.mock.timers.tick(20001);
  await eventually(() => sends.length === beforeV32 + 3);
  assert.match(sends.at(-1), /Resumo para o Felipe:[\s\S]*almoço/);
  assert.equal(calls.length, beforeDeterministic);
  await stop();
  await boot();
  output = { decision: { category: 'support', action: 'reply' }, publicReply: 'Certo.',
    demandPlan: { askConfirmation: false, confirmed: false, changes: [
      { id: 'NOVO', text: 'Revisar o lanche da tarde', category: 'support', needsDetails: false },
    ] } };
  await post('v32-append-after-restart', '[TESTE GEMINI] Também quero que reveja o lanche da tarde.');
  t.mock.timers.tick(20001);
  await eventually(() => sends.length === beforeV32 + 4);
  assert.deepEqual(calls.at(-1).pendencias.map(item => item.id), ['P1']);
  assert.match(sends.at(-1), /almoço[\s\S]*lanche/);
  await stop();
  const v32Read = state();
  await v32Read.maintain();
  const v32Items = v32Read.demands(conversation).items;
  assert.deepEqual(v32Items.map(item => item.status), ['awaiting_details', 'awaiting_confirmation']);
  assert.ok(v32Items[0].scopeConfirmedAt);
  assert.notEqual(v32Items[0].id, v32Items[1].id);
  await v32Read.close();
  Object.assign(process.env, { AI_PROVIDER: 'openai-direct', OPENAI_RELAY_API_KEY: 'fake-openai-relay-key',
    OPENAI_RELAY_BILLING_AUTHORIZED: 'true' });
  await boot();
  const beforeOpenAI = sends.length;
  const beforeSpam = calls.length;
  await post('openai-spam', '[TESTE IA] Somos uma agência e oferecemos tráfego pago para sua empresa.');
  t.mock.timers.tick(20001);
  assert.equal(sends.length, beforeOpenAI);
  assert.equal(calls.length, beforeSpam);
  output = { decision: { category: 'support', action: 'reply' }, publicReply: 'Esse ajuste precisa da revisão do Felipe.',
    demandPlan: { confirmed: false, askConfirmation: false, changes: [] } };
  await post('openai-after-switch', '[TESTE IA] Como está o pedido de almoço?');
  t.mock.timers.tick(20001);
  await eventually(() => sends.length === beforeOpenAI + 1);
  assert.match(sends.at(-1), /^Aqui é o atendimento automatizado do Felipe\./);
  assert.equal(calls.at(-1).pendencias.length, 2);
  assert.ok(calls.at(-1).historico.some(turn => turn.cliente?.includes('lanche')));
  await post('openai-instagram', '[TESTE IA] Como está o pedido de almoço?', 'instagram');
  t.mock.timers.tick(20001);
  await eventually(() => sends.length === beforeOpenAI + 2);
  assert.equal(calls.at(-1).canal, 'instagram');
  assert.equal(calls.at(-1).pendencias, undefined);
  const ignoreInstagram = JSON.stringify({ object: 'instagram', entry: [{ id: '500', messaging: [
    { sender: { id: '500' }, recipient: { id: sender }, timestamp: Date.now(),
      message: { mid: 'instagram-own-echo', is_echo: true, text: '[TESTE IA] Já resolvi o treino.' } },
    { sender: { id: sender }, recipient: { id: '500' }, timestamp: Date.now(),
      reaction: { mid: 'reaction-only', action: 'react' } },
  ], changes: [{ field: 'comments', value: { text: '[TESTE IA] Comentário público' } }] }] });
  const ignored = await http(base + '/webhook/instagram', { method: 'POST', body: ignoreInstagram,
    headers: { 'x-hub-signature-256': 'sha256=' + createHmac('sha256', appSecret).update(ignoreInstagram).digest('hex') } });
  assert.equal(ignored.status, 200);
  await ignored.text();
  t.mock.timers.tick(20001);
  assert.equal(sends.length, beforeOpenAI + 2);
  await post('openai-next', '[TESTE IA] Entendi. E amanhã?');
  t.mock.timers.tick(20001);
  await eventually(() => sends.length === beforeOpenAI + 3);
  assert.doesNotMatch(sends.at(-1), /Sou o assistente de IA do Felipe|atendimento automatizado/);
  const beforeMediaCalls = calls.length;
  for (const [i, type] of ['audio', 'image', 'video'].entries()) {
    await post('openai-media-' + type, '', 'whatsapp', type);
    t.mock.timers.tick(20001);
    await eventually(() => sends.length === beforeOpenAI + 4 + i);
    assert.match(sends.at(-1), /assistente de IA do Felipe/);
    if (type === 'audio') {
      assert.match(sends.at(-1), /Felipe evita áudios/);
      assert.doesNotMatch(sends.at(-1), /registrar|posterior|vai ouvir/iu);
    } else assert.match(sends.at(-1), /Não consigo analisar essa mídia/);
  }
  assert.equal(calls.length, beforeMediaCalls);
  output = { decision: { category: 'lead', action: 'reply' },
    publicReply: 'A recepção informa os preços. Qual é seu objetivo com o acompanhamento?',
    demandPlan: { confirmed: false, askConfirmation: true, changes: [
      { id: 'NOVO', category: 'lead', text: 'Informar preço da consulta', needsDetails: false },
    ] } };
  await post('openai-replay-price', '[TESTE IA] Quanto custa a consulta?');
  t.mock.timers.tick(20001);
  await eventually(() => sends.length === beforeOpenAI + 7);
  assert.match(sends.at(-1), /Qual é seu objetivo/iu);
  assert.doesNotMatch(sends.at(-1), /recepção|preço|confirmar os pedidos|97061/iu);
  await post('openai-nexus-number', '[TESTE IA] Qual é o número da Clínica Nexus?');
  t.mock.timers.tick(20001);
  await eventually(() => sends.length === beforeOpenAI + 8);
  assert.equal(sends.at(-1), '(21) 97061-7018');
  assert.equal(calls.at(-1).pendencias.length, 2);
  const beforeThanks = calls.length;
  await post('openai-social-closing', '[TESTE IA] Obrigada, viu!');
  t.mock.timers.tick(20001);
  await eventually(async () => (await db.query("select count(*)::int as n from relay_private.records where kind='pending'")).rows[0].n === 0);
  assert.equal(calls.length, beforeThanks);
  assert.equal(sends.at(-1), '(21) 97061-7018');
  await stop();
  process.env.OPENAI_SELECTIVE_MEDIA = 'true';
  await boot();
  const beforeRandomImage = calls.length;
  await post('openai-unrelated-image', '', 'whatsapp', 'image');
  t.mock.timers.tick(20001);
  await eventually(async () => (await db.query("select count(*)::int as n from relay_private.records where kind='pending'")).rows[0].n === 0);
  assert.equal(calls.length, beforeRandomImage);
  assert.equal(sends.at(-1), '(21) 97061-7018');
  await stop();
  delete process.env.OPENAI_SELECTIVE_MEDIA;
  t.mock.timers.tick(24 * 60 * 60 * 1000);
  process.env.WHATSAPP_TEST_FIRST_NAME = 'Marina';
  await boot();
  output = { decision: { category: 'lead', action: 'reply' },
    publicReply: 'Oi! Me conta, você tá buscando emagrecer, ganhar massa ou tem outro objetivo?',
    demandPlan: { confirmed: false, askConfirmation: false, changes: [] } };
  const beforeDailyReturn = sends.length;
  await post('openai-next-day-return', '[TESTE IA] Quero saber como funciona a consulta.', 'whatsapp', 'text', sender, 'Mari Exemplo');
  t.mock.timers.tick(20001);
  await eventually(() => sends.length === beforeDailyReturn + 1);
  assert.equal(sends.at(-1), greetingFor(Date.now()).phrase +
    ', Marina! Tudo bem?\n\nMe conta, você tá buscando emagrecer, ganhar massa ou tem outro objetivo?');
  await stop();
  delete process.env.WHATSAPP_TEST_FIRST_NAME;
  if (process.env.FELIPE_OPENAI_KEY && process.env.FELIPE_OPENAI_PROMPT) {
    openAILive = true;
    Object.assign(process.env, { OPENAI_RELAY_API_KEY: process.env.FELIPE_OPENAI_KEY, OPENAI_SELECTIVE_MEDIA: 'true' });
    const cases = JSON.parse(await readFile(process.env.FELIPE_OPENAI_CASES ||
      new URL('./fixtures/openai-homologation.json', import.meta.url), 'utf8'));
    const delay = ms => new Promise(resolve => {
      const timer = setInterval(() => { clearInterval(timer); resolve(); }, ms);
    });
    for (const [name, turns] of cases) {
      await db.exec('delete from relay_private.records');
      await boot();
      for (const [index, spec] of turns.entries()) {
        const id = 'openai-live-' + name + '-' + index;
        const before = sends.length;
        providerResult = undefined;
        if (spec.restart) {
          await stop();
          await boot();
        } else if (spec.human) {
          await echo(id, '[TESTE IA] ' + spec.human, spec.replyToLast ? 'wa-' + sends.length : undefined);
          t.mock.timers.tick(180000);
        } else {
          await post(id, '[TESTE IA] ' + spec.text, 'whatsapp', spec.media || 'text', sender, 'Marina Exemplo');
          t.mock.timers.tick(20001);
          if (!spec.silent) {
            const deadline = performance.now() + 36000;
            while (sends.length === before && performance.now() < deadline) await delay(40);
          } else {
            await delay(100);
          }
        }
        await stop();
        const stored = state();
        await stored.maintain();
        const demands = stored.demands(conversation);
        await stored.close();
        await appendFile(process.env.FELIPE_OPENAI_ARTIFACT, JSON.stringify({ name, index, spec,
          replies: sends.slice(before), demands, provider: providerResult, paidCalls, spent, metered }) + '\n', { mode: 0o600 });
        if (index + 1 < turns.length) await boot();
      }
      console.log('OPENAI_SCENARIO', name);
    }
    delete process.env.OPENAI_SELECTIVE_MEDIA;
    openAILive = false;
  }
  process.env.AI_PROVIDER = 'gemini';
  delete process.env.OPENAI_RELAY_API_KEY;
  delete process.env.OPENAI_RELAY_BILLING_AUTHORIZED;
  delete process.env.GEMINI_STRUCTURED_DEMANDS;
  delete process.env.GEMINI_V32_ENABLED;
  if (liveKey && livePrompt) {
    liveCase = true;
    Object.assign(process.env, { GEMINI_SYSTEM_PROMPT: livePrompt, GEMINI_MODEL: 'gemini-3.5-flash-lite',
      GEMINI_API_KEY: liveKey, GEMINI_STRUCTURED_DEMANDS: 'true' });
    if (process.env.FELIPE_LIVE_V31 === 'true') process.env.GEMINI_V31_OPENING = 'true';
    if (process.env.FELIPE_LIVE_V32 === 'true') process.env.GEMINI_V32_ENABLED = 'true';
    const pause = ms => new Promise(resolve => {
      const timer = setInterval(() => { clearInterval(timer); resolve(); }, ms);
    });
    const cases = JSON.parse(await readFile(new URL('./fixtures/gemini-conversations.json', import.meta.url), 'utf8'));
    const selection = process.env.FELIPE_LIVE_SELECTION?.split(',');
    const artifact = process.env.FELIPE_LIVE_ARTIFACT;
    let lastRequest = 0;
    for (const scenario of cases.filter(entry => !selection || selection.includes(entry.id))) {
      await db.exec('delete from relay_private.records');
      await boot();
      const evidence = { scenario: scenario.id, turns: [] };
      let lastReply = '';
      let quota = false;
      for (const [index, spec] of scenario.turns.entries()) {
        const id = scenario.id + '-' + index;
        if (spec.restart) {
          await stop();
          await boot();
          evidence.turns.push({ restart: true });
          continue;
        }
        if (spec.human) {
          const before = sends.length;
          await echo(id, '[TESTE GEMINI] ' + spec.human, spec.replyToLast ? 'wa-' + sends.length : undefined);
          evidence.turns.push({ human: spec.human, sends: sends.length - before });
          if (process.env.FELIPE_LIVE_V31 === 'true') await stop();
          t.mock.timers.tick(180000);
          if (process.env.FELIPE_LIVE_V31 === 'true') await boot();
          continue;
        }
        const input = typeof spec === 'string' ? spec : spec.media ? '' :
          (spec.text ?? (new RegExp(spec.if, 'iu').test(lastReply) ? spec.then : spec.else));
        assert.equal(typeof input, 'string', 'cada turno deve enviar o texto previsto no roteiro');
        if (lastRequest) await pause(Math.max(0, Number(process.env.FELIPE_LIVE_PACE || 17000) - (performance.now() - lastRequest)));
        const before = sends.length;
        const beforeCalls = calls.length;
        providerResult = undefined;
        lastRequest = performance.now();
        await post(id, spec.media ? '' : '[TESTE GEMINI] ' + input, 'whatsapp', spec.media || 'text', sender, spec.profile);
        t.mock.timers.tick(20001);
        const deadline = performance.now() + 40000;
        while (sends.length === before && performance.now() < deadline) await pause(50);
        lastReply = sends.length > before ? sends.at(-1) : '';
        evidence.turns.push({ input, media: spec.media, context: calls.length > beforeCalls ? calls.at(-1) : undefined,
          response: lastReply, sends: sends.length - before, provider: providerResult });
        if (providerResult?.status === 429) {
          quota = true;
          break;
        }
      }
      await stop();
      const verified = state();
      await verified.maintain();
      evidence.persisted = verified.demands(conversation);
      await verified.close();
      const serialized = JSON.stringify(evidence);
      if (artifact) await appendFile(artifact, serialized + '\n', { mode: 0o600 });
      console.log('LIVE_SCENARIO ' + scenario.id + ' ' + evidence.turns.length + (quota ? ' quota' : ' completo'));
      if (quota) break;
    }
    liveCase = false;
    delete process.env.GEMINI_STRUCTURED_DEMANDS;
    delete process.env.GEMINI_V31_OPENING;
    delete process.env.GEMINI_V32_ENABLED;
  }
  delete process.env.GEMINI_V23_ENABLED;

  process.env.ALLOW_ALL_CONTACTS = 'true';
  await assert.rejects(import('../relay.mjs?gemini-unsafe=' + (++instance)), /gemini_requires_supabase_test_mode_prompt_and_key/);
  process.env.ALLOW_ALL_CONTACTS = 'false';
});
