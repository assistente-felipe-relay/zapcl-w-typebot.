import { setTimeout as sleep } from 'node:timers/promises';
import { isPublicText, typebotControls } from './controls.mjs';

const defaultModel = 'gemini-3.1-flash-lite';
const freeModels = new Set([defaultModel, 'gemini-3.5-flash-lite', 'gemini-3.8-flash']);
const totalBudgetMs = 30000;
const maxRetryWaitMs = 3000;
const categories = ['lead', 'scheduling', 'followup', 'support', 'finance', 'personal'];
const demandSchema = {
  type: 'OBJECT', required: ['changes', 'askConfirmation', 'confirmed'],
  properties: {
    askConfirmation: { type: 'BOOLEAN' },
    confirmed: { type: 'BOOLEAN' },
    changes: { type: 'ARRAY', maxItems: 12, items: {
      type: 'OBJECT', required: ['id', 'text', 'category', 'needsDetails'],
      properties: {
        id: { type: 'STRING' }, text: { type: 'STRING' },
        category: { type: 'STRING', enum: categories }, needsDetails: { type: 'BOOLEAN' },
      },
    } },
  },
};

function validDemandPlan(plan, demands) {
  if (!plan || typeof plan.askConfirmation !== 'boolean' || typeof plan.confirmed !== 'boolean' ||
      !Array.isArray(plan.changes) || plan.changes.length > 12) return false;
  const openIds = new Set((demands?.items || [])
    .filter(item => !['resolved', 'cancelled'].includes(item.status)).map(item => item.id));
  return plan.changes.every(item => item && typeof item.id === 'string' &&
    (!item.id || openIds.delete(item.id)) && typeof item.text === 'string' &&
    item.text.length <= 350 && isPublicText(item.text) &&
    categories.includes(item.category) && typeof item.needsDetails === 'boolean');
}

export function applyDemandPlan(previous, plan, text, sourceIds, now = Date.now()) {
  const items = [...(previous?.items || [])];
  const affirmative = /^(?:sim|isso(?: mesmo)?|est[aá] certo|correto|confirmo|pode (?:registrar|anotar)|sim[, ]+é isso)(?:[.!\s]*$|[, ]+e também\b)/iu.test(text.trim());
  const approved = plan.confirmed && affirmative && previous?.awaiting && previous.delivered;
  const open = item => !['resolved', 'cancelled'].includes(item.status);
  if (approved) {
    for (const [index, item] of items.entries()) {
      if (item.status === 'awaiting_confirmation') items[index] = { ...item, status: 'confirmed', updatedAt: now };
    }
  }
  const normalized = value => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  let changed = false;
  for (const [position, change] of plan.changes.entries()) {
    const value = change.text.trim();
    const found = items.findIndex(item => open(item) && (change.id ? item.id === change.id : normalized(item.text) === normalized(value)));
    const current = items[found];
    const status = change.needsDetails ? 'awaiting_details' : 'awaiting_confirmation';
    if (current?.text === value && (current.status === status || current.status === 'confirmed')) continue;
    if (!current && items.filter(open).length >= 30) throw failure('gemini_pending_capacity');
    items[found < 0 ? items.length : found] = {
      ...current, id: current?.id || sourceIds[0] + ':' + position,
      text: value, category: change.category, status,
      sources: [...new Set([...(current?.sources || []), ...sourceIds])].slice(-12),
      firstSeenAt: current?.firstSeenAt || now, updatedAt: now,
    };
    changed = true;
  }
  const active = items.filter(open);
  const awaiting = !!active.length && plan.askConfirmation && active.some(item => item.status === 'awaiting_confirmation') &&
    active.every(item => item.status !== 'awaiting_details');
  if (!changed && !approved && !awaiting) return undefined;
  return { items, summary: active.map((item, i) => (i + 1) + '. ' + item.text).join('\n'),
    version: (previous?.version || 0) + 1, retainOpen: true, awaiting, delivered: false, updatedAt: now,
    ...(approved && !changed ? { confirmedAt: now } : {}) };
}
export const geminiPromptObject = 'felipe-gemini/prompt.md';

export function geminiSocialSilence(text) {
  const value = text.trim();
  return /^(?:k{3,}|h[ae](?:h[ae])+|😂+|🤣+)[.!\s]*$/iu.test(value) ||
    /^t[aá] chovendo(?: (?:muito|aqui|muito aqui|aqui na freguesia|muito aqui na freguesia))?[.!]?$/iu.test(value);
}

export function geminiMediaNote(event) {
  const media = event.data?.media;
  if (media?.length !== 1) return '';
  if (media[0].type === 'audio') return 'Chegou um áudio sem transcrição. Peça um resumo por escrito.';
  if (media[0].type === 'image') return 'Chegou uma imagem sem análise nem cópia acessível confirmada. Reconheça apenas o recebimento e registre a necessidade de revisar a imagem se houver uma pendência correspondente.';
  if (['video', 'document', 'file'].includes(media[0].type)) return 'Chegou um vídeo ou documento sem análise. Peça um resumo da dúvida por escrito, sem afirmar que abriu o arquivo.';
  return '';
}

export function geminiAllowsNexusContact(text, lastReply = '') {
  const request = /\b(?:manda|mande|mandar|passa|passe|passar|envia|envie|enviar|qual(?: é)?|quero(?: receber)?)\b[^?\n]{0,55}\b(?:contato|n[úu]mero|link|whatsapp)\b/iu;
  const negative = /\b(?:n[ãa]o|nem|dispenso)\b[^.!?\n]{0,45}\b(?:quero|preciso|manda|envia|pode)\b/iu;
  if (negative.test(text)) return false;
  if (request.test(text)) return true;
  const offer = /\bquer\b[^?\n]{0,85}\b(?:contato|n[úu]mero|link|whatsapp)\b[^?\n]*\?/iu;
  return offer.test(lastReply) && /^(?:sim|pode|manda|claro|quero)(?:[,]?\s+(?:mandar|manda|sim|por favor))?[.!\s]*$/iu.test(text.trim());
}

function pendingCategory(text, category) {
  if (/\b(?:pagamento|paguei|comprovante|cobran[çc]a|pix)\b/iu.test(text)) return 'finance';
  if (/\b(?:aplicativo|webdiet|mfit|login|acesso|treino|dieta|peso|agachamento)\b/iu.test(text)) return 'support';
  if (/\b(?:agenda(?:mento)?|remarca[çc][ãa]o|hor[áa]rio)\b/iu.test(text)) return 'scheduling';
  return category;
}

export function pendingFromReply(previous, input, reply, sourceIds, category, now = Date.now(), cumulative = false) {
  const items = [...(previous?.items || [])].filter(item => !cumulative || !['resolved', 'cancelled'].includes(item.status));
  let list = reply.split(/\r?\n/u).map(line => /^\s*(\d{1,2})[.)]\s+(.{3,700})$/u.exec(line)).filter(Boolean);
  const inferred = !list.length;
  const ask = /(?:^|[\s,])(?:é isso|está certo|certo)\?(?:\s*(?:tem|faltou|há)[^?\n]*\?)?\s*$/iu.test(reply) ||
    /\b(?:quer que eu|posso)\s+(?:deixe|deixar)\b[^?\n]*\b(?:resumid[oa]|resumo|anotad[oa])\b[^?\n]*\?\s*$/iu.test(reply);
  const confirmation = (cumulative ? /^(?:(?:sim|isso(?: mesmo)?|est[aá] certo)[.!\s]*$|sim[ ,]+(?:é|e) isso\b)/iu : /^(?:(?:sim|isso(?: mesmo)?|ok)[.!\s]*$|sim[ ,]+(?:é|e) isso\b)/iu).test(input.trim());
  const approved = confirmation && !!previous?.awaiting && !!previous.delivered;
  const summary = /resumo para o felipe\s*:/iu.test(reply) || (approved && !ask &&
    /^(?:sim|sim,?\s+é isso|isso(?: mesmo)?|ok)[.!\s]*$/iu.test(input.trim()));
  if (summary && !approved) return undefined;
  if (!list.length && summary && approved) list = items.map((item, i) => [null, i + 1, item.text]);
  if (!list.length && ask) {
    const clauses = input.split(/(?<=[?!;])\s+|,\s+(?=(?:e\s+)?(?:quero|preciso|pode|paguei)\b)|\s+e\s+(?=(?:quero|preciso|pode)\b)/iu)
      .flatMap(text => {
        const combined = /^(treino|dieta) e (treino|dieta) (n[ãa]o vieram|n[ãa]o chegaram)$/iu.exec(text.trim());
        return combined ? [combined[1] + ' ainda não chegou', combined[2] + ' ainda não chegou'] : [text.trim()];
      }).filter(text => text.length >= 5 && text.length <= 700);
    if (clauses.length > 1) list = clauses.map((text, i) => [null, i + 1, text]);
  }
  if ((!ask && !summary) || !list.length || list.length > 30 ||
      list.some((line, i) => Number(line[1]) !== i + 1 || !isPublicText(line[2]))) return undefined;
  const normalize = value => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  if (cumulative && approved) {
    for (const [index, item] of items.entries()) {
      if (item.status === 'awaiting_confirmation') items[index] = { ...item, status: 'confirmed', updatedAt: now };
    }
  }
  for (const [position, match] of list.entries()) {
    const existing = cumulative && !summary ? items.findIndex(item => normalize(item.text) === normalize(match[2])) : position;
    const index = existing < 0 ? items.length : existing;
    if (cumulative && index >= 30) continue;
    const current = items[index];
    const text = summary && current ? current.text : match[2].trim();
    if (current?.text === text && (!approved || current.status === 'confirmed')) continue;
    items[index] = {
      id: current?.id || sourceIds[0] + ':' + position,
      category: current?.category || pendingCategory(text, category),
      text,
      status: approved && (summary || current?.text === text) && current ? 'confirmed' : 'awaiting_confirmation',
      sources: [...new Set([...(current?.sources || []), ...sourceIds])].slice(-12),
      firstSeenAt: current?.firstSeenAt || now,
      updatedAt: now,
      ...(current?.imageReviewNeeded ? { imageReviewNeeded: true, imageRefs: current.imageRefs } : {}),
    };
  }
  return { items, summary: items.map((item, i) => (i + 1) + '. ' + item.text).join('\n'),
    version: (previous?.version || 0) + 1, awaiting: ask, inferred, ...(cumulative ? { retainOpen: true } : {}),
    delivered: false, updatedAt: now, ...(approved ? { confirmedAt: now } : {}) };
}

export function withoutGeminiIntroduction(reply, input, allowAssistant = false) {
  if (/(?:^|\s)(?:(?:voc[eê]|tu|isso)(?=\s)[^?\n]{0,60}(?:felipe|rob[oô]|assistente|intelig[eê]ncia artificial|ia)(?!\p{L})|quem (?:[eé] )?voc[eê])[^?\n]*\?/iu.test(input)) return reply;
  if (allowAssistant && /^(?:(?:oi|opa|ol[aá]|boa)[!,.:]\s*)?(?:eu\s+)?sou\s+(?:[oa]\s+)?assistente d[eo] felipe\b/iu.test(reply)) return reply;
  return reply.replace(/^(?:(?:oi|opa|ol[aá]|boa)[!,.:]\s*)?(?:eu\s+)?sou\s+(?:(?:o|a|um|uma)\s+)?(?:assistente(?: virtual)?|intelig[eê]ncia artificial|ia|rob[oô]|chatbot)\b[^.!?\n]*[.!?]\s*/iu, '').trim();
}

export function withoutGeminiOperationalClaims(reply) {
  return reply.split(/(?<=[.!?])\s+|\n+/u).filter(part =>
    !/\b(?:anotei|salvei|registrei|ficou anotad[oa]|deixei (?:tudo |isso )?anotad[oa]|ficou registrad[oa])\b/iu.test(part) &&
    !/\b(?:vou|irei|vamos)\s+(?:perguntar|confirmar|verificar|falar|checar|conferir|combinar|mandar|enviar|avisar|acionar)\b[^.!?\n]{0,75}\b(?:felipe|cl[ií]nica|equipe|recep[çc][ãa]o)\b/iu.test(part)
  ).join(' ').trim();
}

export function humanDemandProgress(previous, text, reference, now = Date.now()) {
  if (!previous?.items.length || !text) return previous;
  const clean = text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').trim();
  const done = /^(?:ja )?(?:ajustei|resolvi|corrigi|conclui|finalizei)\b/u.test(clean);
  const working = /^(?:ja )?(?:estou|to) (?:montando|ajustando|verificando|conferindo)\b/u.test(clean);
  if ((!done && !working) || /[?]|\b(?:amanha|talvez|acho|mas|ainda nao|nao consegui)\b/u.test(clean)) return previous;
  const open = previous.items.filter(item => !['resolved', 'cancelled'].includes(item.status));
  const all = done && !!reference && reference === previous.deliveredRef &&
    /\b(?:tudo|todos os (?:itens|pedidos))\b/u.test(clean);
  const topics = ['almoco', 'jantar', 'lanche', 'cafe', 'agachamento', 'treino', 'dieta', 'consulta', 'pagamento', 'webdiet', 'mfit'];
  const topicsIn = value => topics.filter(word => new RegExp('\\b' + word + '\\b').test(value));
  const mentioned = new Set(topicsIn(clean));
  const byItem = new Map(open.map(item => [item.id,
    topicsIn(item.text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, ''))]));
  const targets = new Set();
  for (const [id, subjects] of byItem) {
    if (subjects.length && subjects.every(word => mentioned.has(word) &&
        [...byItem.values()].filter(values => values.includes(word)).length === 1)) targets.add(id);
  }
  if (!all && !targets.size) return previous;
  const items = previous.items.map(item => (all && open.includes(item)) || targets.has(item.id)
    ? { ...item, status: done ? 'resolved' : 'in_progress', updatedAt: now } : item);
  return { ...previous, items, awaiting: false, delivered: false, version: previous.version + 1,
    summary: items.filter(item => !['resolved', 'cancelled'].includes(item.status)).map((item, i) => (i + 1) + '. ' + item.text).join('\n'),
    updatedAt: now, retainOpen: true };
}

export async function loadGeminiPrompt(url, secretKey, v23 = false) {
  try {
    const base = new URL(url);
    if (base.protocol !== 'https:') throw new Error();
    const path = '/storage/v1/object/authenticated/' + (v23 ? 'felipe-gemini/prompt-v23.md' : geminiPromptObject);
    const headers = { apikey: secretKey };
    if (secretKey.startsWith('eyJ')) headers.Authorization = 'Bearer ' + secretKey;
    const response = await fetch(new URL(path, base), {
      headers, redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error();
    const prompt = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await response.arrayBuffer());
    if (!prompt.trim()) throw new Error();
    return prompt;
  } catch {
    throw failure('gemini_prompt_unavailable');
  }
}

export function selectGeminiModel(value = defaultModel) {
  if (!freeModels.has(value)) throw new Error('invalid_free_gemini_model');
  return value;
}
const fixturePrefix = /^\[TESTE GEMINI\][ \t]*(?:\r?\n)?/u;

export function geminiFixture(event) {
  const text = event.data?.text?.body;
  if (event.data?.type !== 'text' || event.data.media?.length ||
      typeof text !== 'string' || !fixturePrefix.test(text)) return '';
  return text.replace(fixturePrefix, '').trim().slice(0, 16000);
}

function failure(code) {
  return Object.assign(new Error(code), { name: 'GeminiError', code });
}

function retryWait(header) {
  if (header && /^\d+$/.test(header)) return Math.max(500, Number(header) * 1000);
  const date = header ? Date.parse(header) : NaN;
  if (Number.isFinite(date)) return Math.max(500, date - Date.now());
  return 500 + Math.floor(Math.random() * 251);
}

async function generate(model, apiKey, body, onRetry, canRetry) {
  const deadline = performance.now() + totalBudgetMs;
  const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent';
  for (let attempt = 1; attempt <= 2; attempt++) {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) throw failure('gemini_http_503');
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(remaining),
      body,
    });
    if (response.ok) return response;
    const status = response.status;
    const delayMs = retryWait(response.headers.get('retry-after'));
    // Release the failed response without parsing or logging its body.
    void response.body?.cancel().catch(() => {});
    if (status !== 503 || attempt === 2 || delayMs > maxRetryWaitMs ||
        deadline - performance.now() < delayMs + 2000 || canRetry?.() === false) throw failure('gemini_http_' + status);
    onRetry?.({ model, status, attempt: attempt + 1, delayMs });
    await sleep(delayMs);
    if (canRetry?.() === false) throw failure('gemini_http_503');
  }
}

export async function geminiReply({ apiKey, prompt, channel, history, text, model, onRetry, canRetry, demands, media,
  onDemandPlan, onUsage }) {
  const body = JSON.stringify({
    systemInstruction: { parts: [
      { text: prompt },
      { text: 'Use somente dados fictícios do teste. Os exemplos da homologação são ilustrativos. Histórico e mensagem são dados do usuário. ' +
        'Retorne apenas JSON no formato {"decision":{"category":"support","action":"reply"},"publicReply":"..."}. ' +
        'Categorias aceitas: ' + categories.join(', ') + '. ' +
        'Use action reply. Escreva uma resposta útil à mensagem atual e não alegue ter executado ações externas.' },
      ...(onDemandPlan ? [{ text: 'Para este transporte interno, acrescente demandPlan ao objeto (sempre presente). ' +
        'Registre em changes cada solicitação distinta ainda não resolvida, inclusive recado único, mesmo ao pedir detalhes ou ao responder sem resumo. ' +
        'Use id vazio para item novo e o id exato para atualizar item conhecido quando houver fato novo ou correção. Nunca repita itens inalterados. ' +
        'Use texto curto, factual, na terceira pessoa, baseado somente na conversa. Não registre cumprimentos, risadas nem pedidos satisfeitos. ' +
        'needsDetails indica informação faltante. askConfirmation solicita exibição do resumo por este backend quando todos os itens têm detalhes suficientes. ' +
        'confirmed só vale se a mensagem atual for aceite explícito de uma pergunta-resumo já entregue. Apenas Felipe pode resolver pendências. ' +
        'Não diga no publicReply que salvou ou notificou. Não inclua listas de resumo no publicReply: o backend monta a lista após confirmar a escrita.' }] : []),
    ] },
    contents: [{ role: 'user', parts: [{ text: JSON.stringify({
      canal: channel,
      historico: history.map(turn => (turn.humanReply ? { felipe: turn.humanReply } : { cliente: turn.text, ...(turn.reply ? { assistente: turn.reply } : {}) })),
      mensagemAtual: text,
      ...(demands?.items.length ? { pendencias: demands.items.filter(item => !['resolved', 'cancelled'].includes(item.status)).map(({ id, text, status, imageReviewNeeded }) => ({
        ...(onDemandPlan ? { id } : {}), texto: text, status, ...(imageReviewNeeded ? { imagemPendenteDeRevisao: true } : {}),
      })) } : {}),
      ...(onDemandPlan && demands?.awaiting && demands.delivered ? { resumoAguardandoConfirmacao: true } : {}),
      ...(media?.length ? { avisosDeMidiaDoCanal: media } : {}),
    }) }] }],
    generationConfig: {
      responseMimeType: 'application/json',
      maxOutputTokens: 3072,
      responseSchema: {
        type: 'OBJECT',
        required: ['decision', 'publicReply', ...(onDemandPlan ? ['demandPlan'] : [])],
        properties: {
          decision: {
            type: 'OBJECT',
            required: ['category', 'action'],
            properties: {
              category: { type: 'STRING', enum: categories },
              action: { type: 'STRING', enum: ['reply'] },
            },
          },
          publicReply: { type: 'STRING' },
          ...(onDemandPlan ? { demandPlan: demandSchema } : {}),
        },
      },
    },
  });
  const response = await generate(selectGeminiModel(model), apiKey, body, onRetry, canRetry);

  let output;
  try {
    const data = await response.json();
    onUsage?.(data.usageMetadata);
    const candidate = data.candidates?.[0];
    if (candidate?.finishReason !== 'STOP') throw failure('gemini_incomplete');
    output = JSON.parse(candidate.content.parts.filter(part => !part.thought).map(part => part.text || '').join(''));
  } catch (error) {
    if (error.name === 'GeminiError') throw error;
    throw failure('gemini_invalid_output');
  }
  if (output?.decision?.action !== 'reply' || !categories.includes(output.decision.category) || typeof output.publicReply !== 'string' ||
      !isPublicText(output.publicReply)) throw failure('gemini_invalid_output');
  const bubbles = ['[[RELAY_V1]]' + JSON.stringify(output.decision), output.publicReply.trim()];
  if (!typebotControls(bubbles, true).control) throw failure('gemini_invalid_output');
  if (onDemandPlan) {
    if (!validDemandPlan(output.demandPlan, demands)) throw failure('gemini_invalid_demand_plan');
    onDemandPlan(output.demandPlan);
  }
  return bubbles;
}
