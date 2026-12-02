import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyDemandPlan, geminiAllowsNexusContact, geminiMediaNote, geminiReply, geminiSocialSilence, humanDemandProgress, loadGeminiPrompt,
  pendingFromReply, withoutGeminiIntroduction } from '../gemini.mjs';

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

test('eco sem referência fecha só o único item confirmado de um resumo recente', () => {
  const now = Date.parse('2026-12-02T21:16:39Z');
  const book = { id: 'book', text: 'Emprestar um livro', status: 'confirmed' };
  const prior = { items: [book], summary: '1. Emprestar um livro', confirmedAt: now - 300000,
    delivered: true, deliveredRef: 'ref', awaiting: false, version: 2 };
  const text = 'Resolvi tudo que você pediu.';
  const next = humanDemandProgress(prior, text, undefined, now);
  assert.equal(next.items[0].status, 'resolved');
  assert.equal(next.summary, '');
  assert.equal(next.version, 3);
  assert.equal(humanDemandProgress(prior, text, 'outra-referencia', now), prior);
  assert.equal(humanDemandProgress(prior, text, undefined, now + 3600000), prior);
  const multiple = { ...prior, items: [book, { id: 'meal', text: 'Ajustar jantar', status: 'confirmed' }] };
  assert.equal(humanDemandProgress(multiple, text, undefined, now), multiple);
  assert.deepEqual(humanDemandProgress(multiple, text, 'ref', now).items.map(item => item.status), ['resolved', 'resolved']);
  assert.deepEqual(humanDemandProgress(multiple, 'Já emprestei o livro.', undefined, now).items.map(item => item.status),
    ['resolved', 'confirmed']);
  assert.equal(humanDemandProgress(multiple, 'Já emprestei o livro, jantar ainda falta.', undefined, now), multiple);
});

test('preserva resposta e itens válidos, corrige IDs seguros localmente e não consulta novamente', async t => {
  const item = (id, text) => ({ id, text, category: 'support', needsDetails: false });
  const changes = [item('almoço-inventado', 'Revisar almoço'), item('jantar-inventado', 'Ajustar jantar'),
    item('', 'Conferir lanche'), item('', 'conferir lanche.')];
  const flags = { askConfirmation: true, confirmed: false };
  const answer = () => Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{
    text: JSON.stringify({ decision: { category: 'support', action: 'reply' }, publicReply: 'Posso organizar esses pedidos?',
      demandPlan: { ...flags, changes } }),
  }] } }] });
  const calls = queue(t, [answer]);
  let plan, report;
  const bubbles = await geminiReply({ ...input, onDemandPlan: value => { plan = value; },
    onDemandValidation: value => { report = value; } });
  assert.equal(calls.length, 1);
  assert.equal(bubbles[1], 'Posso organizar esses pedidos?');
  assert.equal(plan.changes.length, 3);
  assert.ok(plan.changes.every(change => change.id === ''));
  assert.deepEqual(report.issues, { unknown_id: 2, duplicate_item: 1 });
});

test('reparo é limitado, mantém itens válidos e bloqueia atualização ambígua e confirmação parcial', async t => {
  const item = (id, text) => ({ id, text, category: 'support', needsDetails: false });
  const flags = { askConfirmation: true, confirmed: true };
  const payload = body => () => Response.json({ candidates: [{ finishReason: 'STOP',
    content: { parts: [{ text: JSON.stringify(body) }] } }] });
  const known = { id: 'stored', text: 'Revisar almoço', status: 'confirmed' };
  const calls = queue(t, [
    payload({ decision: { category: 'support', action: 'reply' }, publicReply: 'Qual o detalhe do lanche?',
      demandPlan: { ...flags, changes: [item('stored', 'Texto incorreto'), item('stored', 'Outro texto'),
        item('', '{texto inválido}'), item('', 'Ajustar jantar')] } }),
    payload({ ...flags, changes: [item('stored', 'Tentativa de sobrescrever'), item('', 'Conferir lanche')] }),
  ]);
  let plan, report;
  const bubbles = await geminiReply({ ...input, demands: { items: [known] },
    onDemandPlan: value => { plan = value; }, onDemandValidation: value => { report = value; } });
  assert.equal(calls.length, 2);
  assert.doesNotMatch(calls[1].options.body, /\{texto inválido\}/);
  assert.equal(bubbles[1], 'Qual o detalhe do lanche?');
  assert.equal(plan.askConfirmation, false);
  assert.equal(plan.confirmed, false);
  assert.equal(plan.incomplete, true);
  assert.equal(report.recovered, 1);
  assert.deepEqual(report.issues, { duplicate_id_conflict: 2, invalid_text: 1 });
  assert.deepEqual(applyDemandPlan({ items: [known] }, plan, input.text, ['event']).items.map(x => x.text),
    ['Revisar almoço', 'Ajustar jantar', 'Conferir lanche']);
});

test('plano privado registra pedido isolado independentemente da resposta pública', async t => {
  const change = { id: '', text: 'Pedir que Felipe verifique se pode participar da reunião', category: 'personal', needsDetails: true };
  const plan = { changes: [change], askConfirmation: false, confirmed: false };
  const sample = publicReply => () => Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{
    text: JSON.stringify({ decision: { category: 'personal', action: 'reply' }, publicReply, demandPlan: plan }),
  }] } }] });
  queue(t, ['Pra qual dia?', 'Pode me contar em que horário?', 'Qual reunião você quis dizer?'].map(sample));
  for (const [i, text] of ['Avisa do encontro?', 'Se puder, veja com ele sobre a reunião', 'Tenho um pedido pro Felipe'].entries()) {
    let saved;
    const bubbles = await geminiReply({ ...input, text, onDemandPlan: value => { saved = applyDemandPlan(undefined, value, text, ['event-' + i]); } });
    assert.equal(saved.items[0].status, 'awaiting_details');
    assert.equal(bubbles.length, 2);
    assert.doesNotMatch(bubbles.join(' '), /demandPlan|needsDetails/);
  }
  const first = applyDemandPlan(undefined, plan, input.text, ['evt']);
  const revise = { changes: [{ ...change, id: first.items[0].id, text: 'Verificar reunião de quinta-feira', needsDetails: false }],
    askConfirmation: true, confirmed: false };
  const second = applyDemandPlan(first, revise, 'Quinta-feira', ['evt2']);
  assert.equal(second.items.length, 1);
  assert.equal(second.items[0].id, first.items[0].id);
  assert.equal(second.awaiting, true);
  const confirm = { changes: [], askConfirmation: false, confirmed: true };
  assert.equal(applyDemandPlan({ ...second, delivered: true }, confirm, 'Obrigado!', ['evt3']), undefined);
  const confirmed = applyDemandPlan({ ...second, delivered: true }, confirm, 'Sim, é isso', ['evt4']);
  assert.equal(confirmed.items[0].status, 'confirmed');
  assert.equal(humanDemandProgress(confirmed, 'Resolvi tudo', undefined), confirmed);
  const closed = humanDemandProgress({ ...confirmed, delivered: true, deliveredRef: 'correlation' }, 'Resolvi tudo', 'correlation');
  assert.equal(closed.items[0].status, 'resolved');
  const compound = { ...confirmed, items: [
    { ...confirmed.items[0], text: 'Revisar almoço, jantar e lanche' },
  ] };
  assert.equal(humanDemandProgress(compound, 'Já ajustei almoço e jantar'), compound);
  assert.equal(humanDemandProgress(compound, 'Já ajustei almoço, jantar e lanche').items[0].status, 'resolved');
});

test('V2.2 limita o silêncio, a aceitação de contato e o tratamento de mídia', () => {
  assert.equal(geminiSocialSilence('Tá chovendo muito aqui na Freguesia'), true);
  assert.equal(geminiSocialSilence('kkkk'), true);
  assert.equal(geminiSocialSilence('Tá chovendo. Pode remarcar?'), false);
  assert.equal(geminiSocialSilence('kkkk estou com falta de ar'), false);
  assert.equal(geminiAllowsNexusContact('Sim, manda', 'Quer o contato pra ver se rola?'), true);
  assert.equal(geminiAllowsNexusContact('Sim', 'Quer marcar presencial?'), false);
  assert.equal(geminiAllowsNexusContact('Me manda o número da Nexus'), true);
  assert.equal(geminiAllowsNexusContact('Não quero o contato da Nexus'), false);
  assert.match(geminiMediaNote({ data: { media: [{ type: 'audio', id: 'PRIVATE' }] } }), /por escrito/);
  assert.doesNotMatch(geminiMediaNote({ data: { media: [{ type: 'image', url: 'PRIVATE' }] } }), /PRIVATE/);
  assert.equal(withoutGeminiIntroduction('Opa! Sou assistente do Felipe por aqui. É pra quinta?', 'Vai à festa?'), 'É pra quinta?');
  assert.equal(withoutGeminiIntroduction('Sou assistente do Felipe.', 'Você é o Felipe?'), 'Sou assistente do Felipe.');
});

test('V2.2 confirma apenas pergunta entregue e preserva pendências anteriores', () => {
  const list = '1. Acesso ao aplicativo\n2. Conferir o treino';
  const summary = 'Resumo para o Felipe:\n' + list;
  const draft = pendingFromReply(undefined, 'Preciso dessas duas coisas', list + '\nÉ isso?', ['evt-1'], 'support');
  assert.equal(draft.items.length, 2);
  assert.equal(pendingFromReply(draft, 'sim', summary, ['evt-2'], 'support'), undefined);
  const delivered = { ...draft, delivered: true };
  assert.equal(pendingFromReply(delivered, 'kkkk', summary, ['evt-3'], 'support'), undefined);
  const confirmed = pendingFromReply(delivered, 'sim, é isso', summary, ['evt-4'], 'support');
  assert.ok(confirmed.items.every(item => item.status === 'confirmed'));
  assert.equal(pendingFromReply(delivered, 'sim', 'Entendido.', ['evt-4'], 'support').items.length, 2);
  const inline = pendingFromReply(undefined, 'Vai treinar? Vai à festa? Me empresta 100?',
    'Deixo na conversa seus três pedidos. É isso?', ['evt-5'], 'personal');
  assert.equal(inline.items.length, 3);
  const mixed = pendingFromReply(undefined, 'Treino e dieta não vieram, paguei ontem',
    'Quer que eu deixe esse pedido resumido para o Felipe?', ['evt-5'], 'support');
  assert.deepEqual(mixed.items.map(item => item.category), ['support', 'support', 'finance']);
  const expanded = pendingFromReply(confirmed, 'Mais uma solicitação', list + '\n3. Verificar pagamento\nÉ isso?', ['evt-5'], 'finance');
  assert.deepEqual(expanded.items.map(item => item.status), ['confirmed', 'confirmed', 'awaiting_confirmation']);
  assert.deepEqual(expanded.items.map(item => item.category), ['support', 'support', 'finance']);
});

test('lê o prompt privado integral, recarrega alterações e sinaliza indisponibilidade', async t => {
  const prompt = '\uFEFF' + 'Instruções de teste.\r\n'.repeat(11000) + '\n';
  const changed = prompt + 'Uma revisão.';
  const calls = queue(t, [() => new Response(prompt), ok, () => new Response(changed), fail(403)]);
  const url = 'https://example.test';
  const read = () => loadGeminiPrompt(url, 'sb_secret_fake');
  assert.equal(await read(), prompt);
  await geminiReply({ ...input, prompt });
  assert.equal(JSON.parse(calls[1].options.body).systemInstruction.parts[0].text, prompt);
  assert.equal(await read(), changed);
  await assert.rejects(read(), /gemini_prompt_unavailable/);
  assert.equal(calls[0].url.href, url + '/storage/v1/object/authenticated/felipe-gemini/prompt.md');
  assert.equal(calls[0].options.headers.apikey, 'sb_secret_fake');
  assert.equal(calls[0].options.redirect, 'error');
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
