import assert from 'node:assert/strict';
import { test } from 'node:test';
import { geminiReply } from '../gemini.mjs';

const input = { apiKey: 'fake-key', prompt: 'Teste fictício', channel: 'whatsapp', history: [], text: 'Teste' };
const ok = () => Response.json({
  candidates: [{ finishReason: 'STOP', content: { parts: [{
    text: JSON.stringify({ decision: { category: 'support', action: 'reply' }, publicReply: 'Resposta fictícia.' }),
  }] } }],
});

function queue(t, responses) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    const next = responses.shift();
    if (!next) throw new Error('tentativa inesperada');
    return next();
  };
  t.after(() => { globalThis.fetch = original; });
  return calls;
}

const fail = (status, retryAfter) => () => new Response(null, {
  status, headers: retryAfter ? { 'Retry-After': retryAfter } : {},
});

test('503 tem uma retentativa no mesmo modelo, sem alterar o prompt, o lote ou a chave', async t => {
  const calls = queue(t, [fail(503, '0'), ok]);
  const retries = [];
  const result = await geminiReply({ ...input, model: 'gemini-3.5-flash-lite', onRetry: info => retries.push(info) });
  assert.equal(result[1], 'Resposta fictícia.');
  assert.equal(calls.length, 2);
  assert.ok(calls.every(call => call.url.endsWith('gemini-3.5-flash-lite:generateContent')));
  assert.equal(calls[0].options.body, calls[1].options.body);
  assert.equal(calls[1].options.headers['x-goog-api-key'], input.apiKey);
  assert.deepEqual(retries, [{ model: 'gemini-3.5-flash-lite', status: 503, attempt: 2, delayMs: 500 }]);
});

test('encerra após o segundo 503 e respeita Retry-After superior ao limite', async t => {
  const calls = queue(t, [fail(503, '0'), fail(503), fail(503, '90')]);
  await assert.rejects(geminiReply(input), /gemini_http_503/);
  assert.equal(calls.length, 2);
  await assert.rejects(geminiReply(input), /gemini_http_503/);
  assert.equal(calls.length, 3);
});

test('lote obsoleto cancela retentativa; 429 e modelo fora da lista não são reenviados', async t => {
  const calls = queue(t, [fail(503, '0'), fail(429), fail(400)]);
  let current = true;
  await assert.rejects(geminiReply({
    ...input, canRetry: () => current, onRetry: () => { current = false; },
  }), /gemini_http_503/);
  assert.equal(calls.length, 1);
  await assert.rejects(geminiReply(input), /gemini_http_429/);
  await assert.rejects(geminiReply(input), /gemini_http_400/);
  await assert.rejects(geminiReply({ ...input, model: 'modelo-pago-ficticio' }), /invalid_free_gemini_model/);
  assert.equal(calls.length, 3);
});
