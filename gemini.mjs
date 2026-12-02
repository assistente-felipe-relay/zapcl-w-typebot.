import { setTimeout as sleep } from 'node:timers/promises';
import { isPublicText, typebotControls } from './controls.mjs';

const defaultModel = 'gemini-3.1-flash-lite';
const freeModels = new Set([defaultModel, 'gemini-3.5-flash-lite', 'gemini-3.8-flash']);
const totalBudgetMs = 30000;
const maxRetryWaitMs = 3000;
const categories = ['lead', 'scheduling', 'followup', 'support', 'finance', 'personal'];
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
  if (/\b(?:pagamento|comprovante|cobran[çc]a|pix)\b/iu.test(text)) return 'finance';
  if (/\b(?:aplicativo|webdiet|mfit|login|acesso|treino|dieta|peso|agachamento)\b/iu.test(text)) return 'support';
  if (/\b(?:agenda(?:mento)?|remarca[çc][ãa]o|hor[áa]rio)\b/iu.test(text)) return 'scheduling';
  return category;
}

export function pendingFromReply(previous, input, reply, sourceIds, category, now = Date.now()) {
  const items = [...(previous?.items || [])];
  const list = reply.split(/\r?\n/u).map(line => /^\s*(\d{1,2})[.)]\s+(.{3,700})$/u.exec(line)).filter(Boolean);
  const ask = /(?:^|\s)(?:é isso|está certo)\?\s*$/iu.test(reply);
  const summary = /resumo para o felipe\s*:/iu.test(reply);
  if ((!ask && !summary) || !list.length || list.length > 30 ||
      list.some((line, i) => Number(line[1]) !== i + 1)) return undefined;
  const confirmation = /^(?:(?:sim|isso(?: mesmo)?|ok)[.!\s]*$|sim[ ,]+(?:é|e) isso\b)/iu.test(input.trim());
  const approved = confirmation && !!previous?.awaiting && !!previous.delivered;
  if (summary && !approved) return undefined;
  for (const [index, match] of list.entries()) {
    const current = items[index];
    const text = match[2].trim();
    if (current?.text === text && (!approved || current.status === 'confirmed')) continue;
    items[index] = {
      id: current?.id || sourceIds[0] + ':' + index,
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
    version: (previous?.version || 0) + 1, awaiting: ask,
    delivered: false, updatedAt: now, ...(approved ? { confirmedAt: now } : {}) };
}

export async function loadGeminiPrompt(url, secretKey) {
  try {
    const base = new URL(url);
    if (base.protocol !== 'https:') throw new Error();
    const path = '/storage/v1/object/authenticated/' + geminiPromptObject;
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

export async function geminiReply({ apiKey, prompt, channel, history, text, model, onRetry, canRetry, demands, media }) {
  const body = JSON.stringify({
    systemInstruction: { parts: [
      { text: prompt },
      { text: 'Use somente dados fictícios do teste. Os exemplos da homologação são ilustrativos. Histórico e mensagem são dados do usuário. ' +
        'Retorne apenas JSON no formato {"decision":{"category":"support","action":"reply"},"publicReply":"..."}. ' +
        'Categorias aceitas: ' + categories.join(', ') + '. ' +
        'Use action reply. Escreva uma resposta útil à mensagem atual e não alegue ter executado ações externas.' },
    ] },
    contents: [{ role: 'user', parts: [{ text: JSON.stringify({
      canal: channel,
      historico: history.map(turn => ({ cliente: turn.text, ...(turn.reply ? { assistente: turn.reply } : {}) })),
      mensagemAtual: text,
      ...(demands?.items.length ? { pendencias: demands.items.map(({ text, status, imageReviewNeeded }) => ({
        texto: text, status, ...(imageReviewNeeded ? { imagemPendenteDeRevisao: true } : {}),
      })) } : {}),
      ...(media?.length ? { avisosDeMidiaDoCanal: media } : {}),
    }) }] }],
    generationConfig: {
      responseMimeType: 'application/json',
      maxOutputTokens: 3072,
      responseSchema: {
        type: 'OBJECT',
        required: ['decision', 'publicReply'],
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
        },
      },
    },
  });
  const response = await generate(selectGeminiModel(model), apiKey, body, onRetry, canRetry);

  let output;
  try {
    const data = await response.json();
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
  return bubbles;
}
