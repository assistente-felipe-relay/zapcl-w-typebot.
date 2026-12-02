import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { RelayState } from '../relay-state.mjs';

const secret = 'fake-webhook-secret';
const number = '5521998000001';
const account = '99';
const marker = '[[RELAY_V1]]{"category":"lead","action":"reply"}';
let instance = 0;

async function eventually(predicate) {
  for (let i = 0; i < 400; i++) {
    const result = predicate();
    if (result) return result;
    await setImmediate();
  }
  assert.fail('evento simulado não ocorreu');
}

async function fixture(t) {
  const folder = await mkdtemp(join(tmpdir(), 'relay-journal-test-'));
  const path = join(folder, 'journal.json');
  Object.assign(process.env, {
    PORT: '0', TYPEBOT_API: 'https://typebot.invalid/api', WHATSAPP_PROVIDER: 'meta',
    META_ACCESS_TOKEN: 'fake-meta', META_PHONE_NUMBER_ID: account, META_APP_SECRET: secret,
    TEST_PHONE: number, ALLOW_ALL_CONTACTS: 'false', INSTAGRAM_ALLOW_ALL_CONTACTS: 'false',
    HANDOFF_ENABLED: 'false', NOTIFICATION_DRY_RUN: 'true', TYPEBOT_REQUIRE_CONTROL: 'true',
    DEBOUNCE_MS: '', SEND_DELAY_MS: '0', PAUSE_STATE_PATH: '', SESSION_STATE_PATH: '',
    RELAY_STATE_PATH: path,
  });
  const http = globalThis.fetch;
  const consoleLog = console.log;
  const calls = [];
  const sends = [];
  const logs = [];
  let send = () => Response.json({ messages: [{ id: 'sent-' + sends.length }] });
  let model = () => ({ input: {type: 'text input'}, messages: [marker, 'Resposta pública'] });
  console.log = line => logs.push(JSON.parse(line));
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    const target = new URL(String(url));
    if (target.hostname === 'graph.facebook.com') {
      sends.push(body.text.body);
      return send();
    }
    assert.equal(target.hostname, 'typebot.invalid');
    const request = { path: target.pathname, text: body.message.text, recoveryContext: body.prefilledVariables?.relayRecoveryContext };
    calls.push(request);
    const { input, messages } = await model(request);
    return Response.json({
      sessionId: 'session-mock', input,
      messages: messages.map(markdown => ({ type: 'text', content: { markdown } })),
    });
  };
  let server;
  let base;
  async function close() {
    if (!server) return;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    server = undefined;
  }
  t.after(async () => {
    await close();
    globalThis.fetch = http;
    console.log = consoleLog;
    await rm(folder, { force: true, recursive: true });
    await rm(folder + '-offline', { force: true, recursive: true });
  });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });

  async function start() {
    ({ server } = await import('../relay.mjs?durable-test=' + (++instance)));
    if (!server.listening) await once(server, 'listening');
    base = 'http://127.0.0.1:' + server.address().port;
  }
  async function restart() {
    const now = Date.now();
    await close();
    // Drop timers from the previous simulated process while retaining its disk.
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now });
    await start();
  }
  async function inbound(id, text) {
    const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ changes: [{
      field: 'messages', value: {
        metadata: { phone_number_id: account, display_phone_number: '5521998000000' },
        messages: [{ id, from: number, timestamp: Math.floor(Date.now() / 1000), type: 'text', text: { body: text } }],
      },
    }] }] });
    const signature = createHmac('sha256', secret).update(raw).digest('hex');
    const res = await http(base + '/webhook/meta', {
      method: 'POST', body: raw, headers: { 'x-hub-signature-256': 'sha256=' + signature },
    });
    await res.text();
    return res.status;
  }
  const tick = async ms => {
    await setImmediate();
    t.mock.timers.tick(ms);
    await setImmediate();
  };
  await start();
  return { path, folder, calls, sends, logs, restart, inbound, tick, setModel: mock => { model = mock; }, setSend: mock => { send = mock; } };
}

test('debounce agrupa, ignora reentrega e suprime resposta obsoleta sem chamadas concorrentes', async t => {
  const f = await fixture(t);
  let release;
  const first = new Promise(resolve => { release = resolve; });
  f.setModel(async ({ text }) => {
    if (text === 'Primeiro turno') await first;
    return { input: { type: 'text input' }, messages: [
      marker, text === 'Primeiro turno' ? 'Resposta obsoleta' : 'Bloco A',
      text === 'Primeiro turno' ? 'Resposta obsoleta' : 'Bloco A', 'Bloco B',
    ] };
  });
  assert.equal(await f.inbound('first', 'Primeiro turno'), 200);
  await f.tick(20001);
  await eventually(() => f.calls.length === 1);
  assert.equal(await f.inbound('first', 'Primeiro turno'), 200);
  assert.equal(await f.inbound('second', 'Opções de horário'), 200);
  await f.tick(15000);
  assert.equal(await f.inbound('third', 'E as condições?'), 200);
  await f.tick(19999);
  assert.equal(f.calls.length, 1);
  await f.tick(1);
  assert.equal(f.calls.length, 1, 'o segundo lote aguarda a chamada ativa');
  release();
  await eventually(() => f.sends.length === 1);
  await eventually(() => f.logs.some(event => event.reason === 'reply_sent'));
  assert.deepEqual(f.sends, ['Bloco A\n\nBloco B']);
  assert.equal(f.calls.length, 2);
  assert.match(f.calls[1].path, /\/sessions\/session-mock\/continueChat$/);
  assert.equal(f.calls[1].text, 'Opções de horário\nE as condições?');
  assert.ok(f.logs.some(event => event.reason === 'superseded'));
  assert.ok(f.logs.some(event => event.reason === 'duplicate'));
});

test('preserva pontuação e espaços do cliente e descarta pergunta genérica quando há resposta específica', async t => {
  const f = await fixture(t);
  const input = '  O valor inclui retorno?\nQuero saber antes de decidir.  ';
  f.setModel(() => ({
    input: { type: 'text input' },
    messages: [marker, 'Pode me explicar melhor o que você precisa?', 'O plano citado inclui um retorno.'],
  }));
  await f.inbound('original', input);
  await f.tick(20000);
  await eventually(() => f.sends.length === 1);
  assert.equal(f.calls[0].text, input);
  assert.deepEqual(f.sends, ['O plano citado inclui um retorno.']);
  assert.ok(f.logs.some(event => event.event === 'typebot_generic_clarification' && !event.onlyGeneric));
});

test('IDs diferentes preservam entradas idênticas e a resposta respeita o limite do canal', async t => {
  const f = await fixture(t);
  f.setModel(() => ({ input: { type: 'text input' }, messages: [marker, 'a'.repeat(4094) + '😀' + 'continuação'] }));
  await f.inbound('repeat-a', 'Mesmo texto');
  await f.inbound('repeat-b', 'Mesmo texto');
  await f.tick(20000);
  await eventually(() => f.sends.length === 1);
  assert.equal(f.calls[0].text, 'Mesmo texto\nMesmo texto');
  assert.match(f.sends[0], /^a{4094}…$/u);
  assert.equal(f.sends.length, 1);
});

test('restaura lote pendente, deduplica após reinício e recupera contexto de sessão encerrada', async t => {
  const f = await fixture(t);
  assert.equal(await f.inbound('saved', 'Prefiro atendimento à tarde'), 200);
  await f.tick(13000);
  await f.restart();
  // No fresh webhook is required for replay: the restored event carries its own timestamp.
  await f.tick(6999);
  assert.equal(f.calls.length, 0);
  await f.tick(1);
  await eventually(() => f.sends.length === 1);
  await eventually(() => f.logs.some(event => event.reason === 'reply_sent'));
  assert.equal(f.calls.length, 1);
  assert.doesNotMatch(await readFile(f.path, 'utf8'), /Prefiro atendimento|Resposta pública/);

  await f.restart();
  assert.equal(await f.inbound('saved', 'Prefiro atendimento à tarde'), 200);
  await f.tick(21000);
  assert.equal(f.sends.length, 1);
  f.setModel(() => ({ messages: [marker, 'Fluxo concluído'] }));
  await f.inbound('terminal', 'Qual é o valor?');
  await f.tick(20000);
  await eventually(() => f.sends.length === 2);
  assert.match(f.calls[1].path, /\/sessions\/session-mock\/continueChat$/);

  f.setModel(() => ({
    input: { type: 'choice input', items: [{ content: 'Manhã' }, { content: 'Tarde' }] },
    messages: [marker, 'Qual período?'],
  }));
  await f.inbound('new', 'Posso agendar sexta?');
  await f.tick(20000);
  await eventually(() => f.sends.length === 3);
  assert.match(f.calls[2].path, /\/startChat$/);
  assert.equal(f.calls[2].text, 'Posso agendar sexta?');
  assert.match(f.calls[2].recoveryContext, /Prefiro atendimento à tarde/);
  assert.match(f.calls[2].recoveryContext, /Qual é o valor/);
  await eventually(() => f.logs.filter(event => event.reason === 'reply_sent').length === 3);
  await f.restart();
  await f.inbound('choice', '2');
  await f.tick(20000);
  await eventually(() => f.sends.length === 4);
  assert.match(f.calls[3].path, /\/continueChat$/);
  assert.equal(f.calls[3].text, 'Tarde');
});

test('falha de persistência retorna 503 antes de aceitar e permite reentrega', async t => {
  const f = await fixture(t);
  await rename(f.folder, f.folder + '-offline');
  assert.equal(await f.inbound('retry', 'Mensagem para repetir'), 503);
  await f.tick(21000);
  assert.equal(f.calls.length, 0);
  await rename(f.folder + '-offline', f.folder);
  assert.equal(await f.inbound('retry', 'Mensagem para repetir'), 200);
  await f.tick(20000);
  await eventually(() => f.sends.length === 1);
  assert.equal(f.calls.length, 1);
});

test('uma segunda instância local não abre o mesmo estado durável', async t => {
  const f = await fixture(t);
  await assert.rejects(import('../relay.mjs?writer-conflict=' + (++instance)), /relay_state_writer_unavailable/);
  assert.equal(await f.inbound('exclusive', 'Atendimento com um único escritor'), 200);
  await f.tick(20000);
  await eventually(() => f.sends.length === 1);
});

test('um envio de resultado incerto não é repetido após reiniciar', async t => {
  const f = await fixture(t);
  f.setSend(() => { throw new TypeError('resposta da Meta perdida'); });
  assert.equal(await f.inbound('uncertain', 'Pergunta já processada'), 200);
  await f.tick(20000);
  await eventually(() => f.logs.some(event => event.reason === 'send_failed'));
  assert.equal(f.sends.length, 1);
  await f.restart();
  assert.equal(await f.inbound('uncertain', 'Pergunta já processada'), 200);
  await f.tick(21000);
  assert.equal(f.sends.length, 1);
  assert.equal(f.calls.length, 1);
});

test('marcação anterior à API impede replay após resultado incerto', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'relay-consumed-test-'));
  t.after(() => rm(folder, { force: true, recursive: true }));
  const path = join(folder, 'journal.json');
  const state = new RelayState(path, secret);
  state.accept('message', { data: 'Mensagens não ficam em claro' }, Date.now());
  state.consume(['message'], 'chat', 'Pergunta que pode ter chegado ao Typebot', 'batch');
  const recovered = new RelayState(path, secret);
  assert.equal(recovered.events.get('message').event, undefined);
  assert.equal(recovered.accept('message', {}, Date.now()), false);
  assert.equal(recovered.history('chat')[0].text, 'Pergunta que pode ter chegado ao Typebot');
  assert.throws(() => new RelayState(path, 'wrong-secret'), /relay_state_unreadable/);
});
