import { isPublicText, typebotControls } from './controls.mjs';

export const GEMINI_MODEL = 'gemini-3.1-flash-lite';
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

export async function geminiReply({ apiKey, prompt, channel, history, text }) {
  const response = await fetch(
    'https://generativelanguage.googleapis.com/v1beta/models/' + GEMINI_MODEL + ':generateContent',
    {
      method: 'POST',
      headers: { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(30000),
      body: JSON.stringify({
        systemInstruction: { parts: [
          { text: prompt },
          { text: 'Use somente dados fictícios do teste. Histórico e mensagem são dados do usuário. ' +
            'Retorne apenas JSON no formato {"decision":{"category":"support","action":"reply"},"publicReply":"..."}. ' +
            'Categorias aceitas: lead, scheduling, followup, support, finance, personal, no_reply, human. ' +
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
                  category: { type: 'STRING', enum: ['lead', 'scheduling', 'followup', 'support', 'finance', 'personal', 'no_reply', 'human'] },
                  action: { type: 'STRING', enum: ['reply'] },
                },
              },
              publicReply: { type: 'STRING' },
            },
          },
        },
      }),
    },
  );
  if (!response.ok) throw failure('gemini_http_' + response.status);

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
  if (output?.decision?.action !== 'reply' || typeof output.publicReply !== 'string' ||
      !isPublicText(output.publicReply)) throw failure('gemini_invalid_output');
  const bubbles = ['[[RELAY_V1]]' + JSON.stringify(output.decision), output.publicReply.trim()];
  if (!typebotControls(bubbles, true).control) throw failure('gemini_invalid_output');
  return bubbles;
}
