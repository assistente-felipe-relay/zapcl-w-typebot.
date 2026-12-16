import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isIrrelevantSolicitation } from '../relay-limits.mjs';
import { relevantMediaContext, resolveMediaContext } from '../media.mjs';
import { cleanCommercialFragments, withoutInlineDemandSummary } from '../gemini.mjs';

test('preserva frase comercial utilizável e remove lista duplicada da resposta do modelo', () => {
  assert.equal(cleanCommercialFragments('O acompanhamento é individualizado. Se fizer sentido pra você, eu'), 'O acompanhamento é individualizado.');
  assert.equal(withoutInlineDemandSummary('Entendi. Ficam dois pontos pro Felipe conferir: 1. Dieta. 2. Treino.'), 'Entendi.');
});

test('solicitação explícita de WebDiet torna confirmável o item existente mesmo sem flag do modelo', () => {
  const plan = { changes: [], askConfirmation: false, confirmed: false };
  const prior = { version: 1, items: [{ id: 'wd', text: 'WebDiet trava no login', status: 'awaiting_details' }] };
  const result = applyDemandPlan(prior, plan, 'O WebDiet trava no login. Peça ao Felipe para verificar.', ['fake'], 5, true);
  assert.equal(result.items[0].id, 'wd');
  assert.equal(result.items[0].status, 'awaiting_confirmation');
  assert.equal(result.awaiting, true);
});

test('mídia requer intenção escrita relevante e exclui propaganda e memes', () => {
  assert.equal(relevantMediaContext('Veja a foto do almoço fictício.'), true);
  assert.equal(relevantMediaContext('Enviei um áudio sobre meu treino.'), true);
  assert.equal(relevantMediaContext('Olha essa imagem.'), false);
  assert.equal(relevantMediaContext('Olha a foto do meme sobre treino.'), false);
});

test('imagem sem legenda usa apenas contexto recente e compatível', () => {
  const now = 360_000;
  const history = [{ at: now - 5000, text: 'O WebDiet trava no login.', reply: 'Pode mandar um print do erro?' }];
  assert.match(resolveMediaContext('', history, now, ['image']), /WebDiet/);
  assert.equal(resolveMediaContext('', history, now, ['audio']), '');
  assert.equal(resolveMediaContext('', history, now + 300_001, ['image']), '');
  assert.equal(resolveMediaContext('Veja esse meme.', history, now, ['image']), '');
  assert.equal(resolveMediaContext('', [{ ...history[0], humanReply: 'Obrigado' }], now, ['image']), '');
});
import { applyDemandPlan, geminiAllowsNexusContact, geminiMediaNote, geminiReply, geminiSocialSilence, humanDemandProgress, loadGeminiPrompt,
  confirmDeliveredDemandSummary, hasUnambiguousSummaryContext, pendingFromReply, withVerifiedCommercialLocations, withoutEarlyCommercialOffer,
  humanizedOpening, withoutInitialPriceDeflection, withoutGeminiIntroduction, withoutGeminiOperationalClaims, withoutGeminiSummaryQuestion } from '../gemini.mjs';

test('V3.2 acolhe e separa qualificação de pedidos reais em um lote misto', () => {
  assert.equal(humanizedOpening('Oi! Tudo bem? Qual seu objetivo?', 'Lina'), 'Tudo bem? Qual seu objetivo?');
  assert.equal(humanizedOpening('Me conta seu objetivo.', ''), 'Tudo bem? Como posso te chamar? Me conta seu objetivo.');
  assert.equal(withoutInitialPriceDeflection('A recepção informa os valores. Qual seu objetivo?', 'Quanto custa a consulta?', []), 'Qual seu objetivo?');
  assert.equal(geminiAllowsNexusContact('Sim, pode passar o número.', 'Quer que eu te passe o número da clínica?'), true);
  const plan = { publicCategory: 'lead', askConfirmation: true, confirmed: false, changes: [
    { id: '', category: 'support', text: 'Contato quer ganhar massa', needsDetails: false },
    { id: '', category: 'scheduling', text: 'Contato quer atendimento online', needsDetails: false },
  ] };
  assert.equal(applyDemandPlan(undefined, plan, 'Quero ganhar massa e prefiro online.', ['evt'], 1, true), undefined);
  const mixed = applyDemandPlan(undefined, { ...plan, changes: [...plan.changes,
    { id: '', category: 'support', text: 'Contato solicita revisão do treino de quatro dias', needsDetails: false },
  ] }, 'Prefiro online. Pode revisar o treino de quatro dias?', ['evt'], 2, true);
  assert.deepEqual(mixed.items.map(item => item.text), ['Revisar treino de quatro dias']);
  assert.equal(applyDemandPlan(mixed, { ...plan, publicCategory: 'support', changes: [
    { id: '', category: 'support', text: 'Contato relata que concluiu a revisão do treino', needsDetails: false },
  ] }, 'Concluí a revisão do treino e o ajuste da dieta.', ['report'], 3, true), undefined);
});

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

test('OpenAI direto encerra recusa ou limite sem expor conteúdo nem repetir a chamada', async t => {
  const calls = queue(t, [() => Response.json({ status: 'completed', output: [
    { type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: 'texto privado' }] },
  ] }), fail(429), () => { throw new DOMException('simulado', 'TimeoutError'); }]);
  const request = { ...input, provider: 'openai-direct' };
  await assert.rejects(geminiReply(request), { name: 'OpenAIError', message: 'openai_refusal' });
  await assert.rejects(geminiReply(request), { name: 'OpenAIError', message: 'openai_http_429' });
  await assert.rejects(geminiReply(request), { name: 'OpenAIError', message: 'openai_timeout' });
  assert.equal(calls.length, 3);
  assert.equal(String(calls[0].url), 'https://api.openai.com/v1/responses');
});

test('OpenAI recebe orientação comercial contextual sem substituir o prompt mestre', async t => {
  const calls = queue(t, [fail(429)]);
  await assert.rejects(geminiReply({ ...input, provider: 'openai-direct',
    text: 'Como funciona o acompanhamento?' }), /openai_http_429/);
  const request = JSON.parse(calls[0].options.body);
  assert.ok(request.instructions.startsWith(input.prompt));
  assert.match(request.instructions, /objetivo ainda for desconhecido/);
  assert.match(request.instructions, /Responda perguntas específicas diretamente/);
  assert.match(request.instructions, /uma pergunta relevante por vez/);
  assert.match(request.instructions, /faça essa pergunta brevemente e espere a resposta/);
  assert.equal(humanizedOpening('Como posso te chamar?', '', 'model'), 'Tudo bem? Como posso te chamar?');
  assert.equal(humanizedOpening('O acompanhamento inclui atendimento online.', '', 'model'),
    'Tudo bem? O acompanhamento inclui atendimento online.');

  assert.match(request.instructions, /Só avance para modalidade, horários ou agenda quando a pergunta ou o interesse concreto justificar/);
});

test('ofertas de fornecedores são filtradas sem bloquear o fluxo comercial ou suporte', () => {
  for (const text of [
    'Somos uma agência. Oferecemos tráfego pago para sua empresa.',
    'Gostaria de oferecer uma maquininha com desconto.',
    'Você foi sorteado! Clique para resgatar.',
  ]) assert.equal(isIrrelevantSolicitation(text), true);
  for (const text of [
    'Quanto custa a consulta?',
    'Trabalho com marketing e passo o dia sentado. Quero ganhar massa.',
    'Minha dieta não abre e o aplicativo mostra uma oferta exclusiva.',
    'Quero marcar uma consulta. Como funciona?',
  ]) assert.equal(isIrrelevantSolicitation(text), false);
});

test('OpenAI direto não chama o provedor se a reserva atingiu o limite', async t => {
  const calls = queue(t, []);
  await assert.rejects(geminiReply({ ...input, provider: 'openai-direct',
    reserve: async amount => {
      assert.ok(amount > 0);
      return { blocked: 'budget_monthly' };
    },
  }), /openai_limit_budget_monthly/);
  assert.equal(calls.length, 0);
});

test('V3.2 confirma escopo sem resolver e recusa aceite desvinculado', () => {
  const prior = { version: 4, awaiting: true, delivered: true, deliveredRef: 'sent',
    items: [{ id: 'one', text: 'Ajustar almoço', status: 'awaiting_confirmation' },
      { id: 'two', text: 'Rever jantar', status: 'awaiting_details' }] };
  assert.equal(confirmDeliveredDemandSummary(prior, 'kkkk'), undefined);
  assert.equal(confirmDeliveredDemandSummary({ ...prior, delivered: false }, 'Sim, é isso.'), undefined);
  const yes = confirmDeliveredDemandSummary(prior, 'Sim, é isso.', 500);
  assert.deepEqual(yes.items.map(item => item.status), ['confirmed', 'awaiting_details']);
  assert.equal(yes.items[1].scopeConfirmedAt, 500);
  const added = applyDemandPlan(yes, { confirmed: false, askConfirmation: false, changes: [
    { id: '', text: 'Rever lanche', category: 'support', needsDetails: false },
  ] }, 'Também rever lanche', ['new'], 600, true);
  assert.equal(added.awaiting, true);
  const initial = applyDemandPlan(undefined, { confirmed: false, askConfirmation: false, changes: [
    { id: '', text: 'Rever almoço', category: 'support', needsDetails: false },
    { id: '', text: 'Rever jantar', category: 'support', needsDetails: false },
  ] }, 'Rever almoço e jantar', ['first'], 600, true);
  assert.equal(initial.awaiting, true);
  assert.equal(initial.items.length, 2);
  const closed = { ...prior, items: [{ ...prior.items[0], status: 'resolved' }] };
  const sameRequest = { changes: [{ id: '', text: 'Ajustar almoço', category: 'support', needsDetails: false }],
    askConfirmation: true, confirmed: false };
  assert.equal(applyDemandPlan(closed, sameRequest, 'Ainda está pendente o ajuste do almoço?', ['evt'], 501, true), undefined);
  const reopened = applyDemandPlan(closed, sameRequest, 'Ainda está pendente o almoço? Também quero que ele refaça o ajuste.',
    ['evt'], 501, true);
  assert.deepEqual(reopened.items.map(item => item.status), ['resolved', 'awaiting_confirmation']);
  const history = [{ reply: 'Só pra confirmar os pedidos:\n1. Ajustar almoço\nÉ isso?' }];
  assert.equal(hasUnambiguousSummaryContext([...history, { text: 'kkk', reply: 'Hahaha, beleza.' }]), true);
  assert.equal(hasUnambiguousSummaryContext([...history, { reply: 'Quer que eu te mande o contato?' }]), false);
});

test('V3.2 usa aliases apenas no modelo e acrescenta item sem sobrescrever IDs persistidos', async t => {
  const known = { id: 'registro-opaco:0', text: 'Rever almoço', status: 'confirmed' };
  const calls = queue(t, [() => Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{
    text: JSON.stringify({ decision: { category: 'support', action: 'reply' }, publicReply: 'Boa!',
      demandPlan: { changes: [{ id: 'NOVO', text: 'Rever treino', category: 'support', needsDetails: false }],
        askConfirmation: true, confirmed: false } }),
  }] } }] })]);
  let plan;
  const previous = { items: [known], version: 2 };
  await geminiReply({ ...input, demands: previous, useDemandAliases: true, onDemandPlan: result => { plan = result; } });
  const body = JSON.parse(calls[0].options.body);
  assert.doesNotMatch(calls[0].options.body, /registro-opaco/);
  assert.deepEqual(body.generationConfig.responseSchema.properties.demandPlan.properties.changes.items.properties.id.enum, ['NOVO', 'P1']);
  const next = applyDemandPlan(previous, plan, 'Também quero rever o treino', ['new'], 500, true);
  assert.deepEqual(next.items.map(item => item.id), ['registro-opaco:0', 'new:0']);
  assert.equal(next.awaiting, true);
});

test('V3.2 bloqueia contato cedo e mantém interesse explícito, exceções e fechamento', () => {
  const offer = 'Quer que eu te mande o contato da clínica?';
  const first = [{ text: 'Quanto custa?', reply: 'Qual seu objetivo?' }];
  assert.equal(withoutEarlyCommercialOffer('A gente monta o plano junto. ' + offer, 'Perder gordura', first), 'A gente monta o plano junto.');
  assert.equal(withoutEarlyCommercialOffer('Faz sentido? Se quiser, posso te mandar o contato da recepção para ver os horários.', 'Perder gordura', first), 'Faz sentido?');
  assert.equal(withoutEarlyCommercialOffer('Faz sentido para você? Prefere atendimento presencial ou online?', 'Perder gordura', first), 'Faz sentido para você?');
  assert.equal(withoutEarlyCommercialOffer(offer, 'Quanto custa?', []), '');
  assert.equal(withoutEarlyCommercialOffer(offer, 'Quero só o preço', first), offer);
  assert.equal(withoutEarlyCommercialOffer(offer, 'Quero marcar', first), offer);
  const later = [...first, { text: 'Perder gordura', reply: 'A consulta encaixa na sua rotina. Faz sentido?' },
    { text: 'Sim, faz sentido.', reply: 'Prefere presencial ou online?' }];
  assert.equal(withoutEarlyCommercialOffer(offer, 'Prefiro presencial.', later), '');
  assert.equal(withoutEarlyCommercialOffer(offer, 'Prefiro presencial na Freguesia.', later), offer);
  assert.equal(withoutEarlyCommercialOffer(offer, 'Prefiro online.', later), offer);
  assert.equal(withoutEarlyCommercialOffer('Quer falar com a recepção?', 'Tem online?', later), '');
  assert.equal(withVerifiedCommercialLocations('Sábado não atendo. De segunda a sexta costuma ser bem tranquilo, mas os horários são com a clínica na Gávea.'),
    'Sábado não atendo. Os horários são com a clínica na Estrada da Gávea.');
  assert.equal(withVerifiedCommercialLocations('Os atendimentos presenciais e online acontecem de segunda a sexta-feira, já que não atendo no sábado. Quer o contato?'),
    'Felipe não atende aos sábados, domingos ou feriados. Os demais horários precisam ser conferidos com a clínica. Quer o contato?');
  assert.equal(applyDemandPlan(undefined, { changes: [{ id: '', text: 'Preferência por presencial na Estrada da Gávea',
    category: 'lead', needsDetails: false }], askConfirmation: true, confirmed: false },
  'Prefiro a Estrada da Gávea.', ['evt'], 600, true), undefined);
});

test('impede alegações flexionadas de gravação identificadas na homologação V3', () => {
  assert.equal(withoutGeminiOperationalClaims('Perfeito! Deixei os ajustes anotados aqui para o Felipe conferir.'), 'Perfeito!');
  assert.equal(withoutGeminiOperationalClaims('Deixei o resumo organizado aqui pro Felipe conferir.'), '');
  assert.equal(withoutGeminiOperationalClaims('Ficaram anotadas as mudanças. Qual exercício incomoda?'), 'Qual exercício incomoda?');
  assert.equal(withoutGeminiOperationalClaims('Que ajuste você gostaria no almoço?'), 'Que ajuste você gostaria no almoço?');
  assert.equal(withoutGeminiSummaryQuestion('Beleza! É isso? Tem mais alguma solicitação?'), 'Beleza!');
  assert.equal(withoutGeminiSummaryQuestion('Qual exercício incomoda?'), 'Qual exercício incomoda?');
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
  const calls = queue(t, [() => new Response(prompt), ok, () => new Response(changed), fail(403), () => new Response(prompt)]);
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
  assert.equal(await loadGeminiPrompt(url, 'sb_secret_fake', true, true), prompt);
  assert.equal(calls[4].url.href, url + '/storage/v1/object/authenticated/felipe-gemini/prompt-v32-final.md');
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
