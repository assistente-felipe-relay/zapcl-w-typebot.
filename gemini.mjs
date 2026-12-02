import { setTimeout as sleep } from 'node:timers/promises';
import { isPublicText, typebotControls } from './controls.mjs';

const defaultModel = 'gemini-3.1-flash-lite';
const freeModels = new Set([defaultModel, 'gemini-3.5-flash-lite', 'gemini-3.8-flash']);
const totalBudgetMs = 30000;
const maxRetryWaitMs = 3000;
const categories = ['lead', 'scheduling', 'followup', 'support', 'finance', 'personal'];
export const geminiPromptObject = 'felipe-gemini/prompt.md';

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

export async function geminiReply({ apiKey, prompt, channel, history, text, model, onRetry, canRetry }) {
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
