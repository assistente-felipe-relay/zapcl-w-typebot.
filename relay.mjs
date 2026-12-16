
// WhatsApp Meta Cloud API + ZapClaw + Typebot
// Relay V3 | Node.js 20+

import { greetingFor, withoutOpeningGreeting } from './daily-greeting.mjs';
import { isIrrelevantSolicitation } from './relay-limits.mjs';
import { aiDisclosure, automatedDisclosure, openAIModel, cleanCommercialFragments, withoutInlineDemandSummary, geminiAllowsNexusContact, geminiFixture, geminiMediaNote, geminiReply, geminiSocialSilence, loadGeminiPrompt,
  applyDemandPlan, confirmDeliveredDemandSummary, hasUnambiguousSummaryContext, humanDemandProgress, pendingFromReply, selectGeminiModel,
  withVerifiedCommercialLocations, withoutEarlyCommercialOffer, withoutGeminiIntroduction,
  humanizedOpening, nexusNumber, withoutInitialPriceDeflection,
  withoutGeminiOperationalClaims, withoutGeminiSummaryQuestion } from './gemini.mjs';
import { SupabaseState } from './supabase-state.mjs';
import { RelayState, acquireWriter, atomicWrite } from './relay-state.mjs';
import { interpretMedia, interpretSelectiveMedia, resolveMediaContext } from './media.mjs';
import { isPublicText, supportFields, typebotControls } from './controls.mjs';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { createServer } from 'node:http';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

const env = process.env;
const bootId = randomUUID();
const PORT = Number(env.PORT || 10000);

const PROVIDER = env.WHATSAPP_PROVIDER || 'meta';

const META_ACCESS_TOKEN = env.META_ACCESS_TOKEN || '';
const META_PHONE_NUMBER_ID = env.META_PHONE_NUMBER_ID || '';
const META_VERIFY_TOKEN = env.META_VERIFY_TOKEN || '';
const META_APP_SECRET = env.META_APP_SECRET || '';
const META_GRAPH_VERSION = env.META_GRAPH_VERSION || 'v23.0';

const IG_ID = env.INSTAGRAM_ACCOUNT_ID || '';
const IG_TOKEN = env.INSTAGRAM_ACCESS_TOKEN || '';
const IG_GRAPH_HOST = env.INSTAGRAM_UNIFIED_LOGIN === 'true' ? 'graph.facebook.com' : 'graph.instagram.com';
const IG_GRAPH = 'https://' + IG_GRAPH_HOST + '/' + (env.INSTAGRAM_GRAPH_VERSION || META_GRAPH_VERSION);
const WA_GRAPH = 'https://graph.facebook.com/' + META_GRAPH_VERSION;
const IG_TEST_USERS = new Set((env.INSTAGRAM_TEST_USERS || '').split(',').map(x => x.trim()).filter(Boolean));
const IG_ALLOW_ALL = env.INSTAGRAM_ALLOW_ALL_CONTACTS === 'true';
const diagnosticUsername = (env.INSTAGRAM_TEST_DIAGNOSTIC_USERNAME || '').trim().replace(/^@/, '').toLowerCase();
const diagnosticText = 'Diagnóstico Instagram V4';
const diagnosticDeadline = Date.now() + 15 * 60000;
const diagnosticAttempted = new Set();
let diagnosticMatched = false;
let diagnosticBusy = false;
const DAY = 86400000;
const ffmpeg = spawnSync(env.FFMPEG_PATH || 'ffmpeg', ['-version'], { stdio: 'ignore', timeout: 5000 }).status === 0;
const PAUSE_MS = bounded(env.HUMAN_PAUSE_MS, 3600000, 1000, 7 * DAY);
const pauseFile = env.PAUSE_STATE_PATH;
const supabaseEnabled = !!(env.SUPABASE_RELAY_URL || env.SUPABASE_RELAY_SECRET_KEY);
const pauseSecret = (supabaseEnabled && env.RELAY_STATE_ENCRYPTION_KEY) || env.CONVERSATION_ADMIN_TOKEN || env.META_APP_SECRET || env.INSTAGRAM_APP_SECRET || env.ZAPCLAW_SECRET;
const queueStatePath = env.RELAY_STATE_PATH;
const sessionStatePath = env.SESSION_STATE_PATH;
const durableSessions = !!(queueStatePath || sessionStatePath || supabaseEnabled);
if (supabaseEnabled && (queueStatePath || sessionStatePath || pauseFile)) {
  throw new Error('supabase_relay_cannot_share_local_state_paths');
}
const statePaths = [queueStatePath, sessionStatePath, pauseFile].filter(Boolean).map(path => resolve(path));
if (new Set(statePaths).size !== statePaths.length) throw new Error('relay_state_paths_must_be_distinct');
if (sessionStatePath && !pauseSecret) throw new Error('session_storage_requires_secret');
if (pauseFile && !pauseSecret) throw new Error('pause_state_requires_secret');
const pauses = new Map();
let pauseStorageHealthy = true;
if (pauseFile) {
  try {
    for (const [key, expiry] of JSON.parse(readFileSync(pauseFile, 'utf8'))) {
      if (expiry === 0 || expiry > Date.now()) pauses.set(key, expiry === 0 ? Infinity : expiry);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('pause_state_unreadable');
    savePauses();
  }
}
const audioHints = new Map();
const waitingNotifications = new Map();

function bounded(value, fallback, min, max) {
  const number = Number(value || fallback);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
}

function log(event, fields = {}) {
  console.log(JSON.stringify({ event, bootId, ...fields }));
}

const API = env.ZAPCLAW_API_BASE || 'https://api.zapclaw.app/api/v1';
const API_KEY = env.ZAPCLAW_API_KEY || '';
const WEBHOOK_SECRET = env.ZAPCLAW_SECRET || '';

const TYPEBOT_API = env.TYPEBOT_API || 'https://typebot.co/api';
const TYPEBOT_ID = env.TYPEBOT_PUBLIC_ID || 'assistente-felipe-f1w96o8';

const TEST_PHONE = digits(env.TEST_PHONE);
const ALLOW_ALL = env.ALLOW_ALL_CONTACTS === 'true';

const DEBOUNCE_MS = bounded(env.DEBOUNCE_MS, 20000, 5000, 45000);

const SEND_DELAY_MS = Math.min(
  8000,
  Math.max(0, Number(env.SEND_DELAY_MS || 2500))
);

const HANDOFF_ENABLED = env.HANDOFF_ENABLED === 'true';
const HANDOFF_SECRET = env.HANDOFF_SECRET || '';
const CLINIC_PHONE = digits(env.CLINIC_PHONE || '5521970617018');
const PERSONAL_PHONE = digits(env.PERSONAL_PHONE);
const HANDOFF_TEST_TO = digits(env.HANDOFF_TEST_TO);
const NOTIFICATION_DRY_RUN = env.NOTIFICATION_DRY_RUN !== 'false';

const aiProvider = env.AI_PROVIDER || 'openai';
if (!['openai', 'gemini', 'openai-direct'].includes(aiProvider)) throw new Error('invalid_ai_provider');
const useGemini = aiProvider === 'gemini';
const useOpenAIDirect = aiProvider === 'openai-direct';
const selectiveMedia = useOpenAIDirect && env.OPENAI_SELECTIVE_MEDIA === 'true';
const useDirectAI = useGemini || useOpenAIDirect;
const directProvider = useOpenAIDirect ? 'openai' : 'gemini';
const directModel = useOpenAIDirect ? openAIModel : useGemini ? selectGeminiModel(env.GEMINI_MODEL || undefined) : undefined;
const geminiPromptInStorage = useOpenAIDirect || env.GEMINI_PROMPT_STORAGE === 'true';
const geminiV23 = useOpenAIDirect || (useGemini && env.GEMINI_V23_ENABLED === 'true');
const structuredDemands = geminiV23 && (useOpenAIDirect || env.GEMINI_STRUCTURED_DEMANDS === 'true');
const geminiV31Opening = geminiV23 && (useOpenAIDirect || env.GEMINI_V31_OPENING === 'true');
const geminiV32 = structuredDemands && (useOpenAIDirect || env.GEMINI_V32_ENABLED === 'true');
const geminiV22 = useDirectAI && (geminiV23 || env.GEMINI_V22_ENABLED === 'true');
if (useGemini && (!supabaseEnabled || !env.GEMINI_API_KEY?.trim() ||
    (!geminiPromptInStorage && !env.GEMINI_SYSTEM_PROMPT?.trim()) ||
    ALLOW_ALL || IG_ALLOW_ALL || HANDOFF_ENABLED || !NOTIFICATION_DRY_RUN)) {
  throw new Error('gemini_requires_supabase_test_mode_prompt_and_key');
}
if (useOpenAIDirect && (!supabaseEnabled || !env.OPENAI_RELAY_API_KEY?.trim() ||
    env.OPENAI_RELAY_BILLING_AUTHORIZED !== 'true' || !TEST_PHONE || ALLOW_ALL || IG_ALLOW_ALL ||
    HANDOFF_ENABLED || !NOTIFICATION_DRY_RUN)) throw new Error('openai_direct_requires_authorized_billing_and_test_mode');

const destinations = {
  commercial: digits(env.COMMERCIAL_HANDOFF_PHONE) || CLINIC_PHONE,
  support: digits(env.SUPPORT_HANDOFF_PHONE) || PERSONAL_PHONE,
  finance: digits(env.FINANCE_HANDOFF_PHONE),
};
const notificationPhones = [...Object.values(destinations), CLINIC_PHONE, PERSONAL_PHONE, HANDOFF_TEST_TO,
  digits(env.HANDOFF_ALTERNATE_PHONE)].filter(Boolean);

let writer;
let relayState;
try {
  if (queueStatePath) writer = await acquireWriter(queueStatePath);
  relayState = supabaseEnabled ? new SupabaseState({
    url: env.SUPABASE_RELAY_URL, secretKey: env.SUPABASE_RELAY_SECRET_KEY,
    encryptionSecret: env.RELAY_STATE_ENCRYPTION_KEY, log, keepUnresolved: geminiV23,
  }) : new RelayState(queueStatePath, pauseSecret);
} catch (error) {
  writer?.close();
  throw error;
}
const sessions = new Map();
let sessionStorageHealthy = false;
if (relayState.sessions) {
  for (const [key, session] of relayState.sessions) sessions.set(key, session);
  sessionStorageHealthy = true;
} else {
  if (sessionStatePath) {
    try {
      const entries = JSON.parse(readFileSync(sessionStatePath, 'utf8'));
      for (const [key, id] of entries) {
        if (/^[a-f0-9]{64}$/.test(key) && typeof id === 'string' && id) sessions.set(key, { id, choices: [] });
      }
      sessionStorageHealthy = true;
    } catch (error) {
      if (error.code === 'ENOENT') {
        if (!queueStatePath) saveSessions();
      } else if (queueStatePath) {
        writer.close();
        throw new Error('legacy_session_storage_unreadable', { cause: error });
      } else {
        log('session_storage_unreadable');
      }
    }
  }
  if (queueStatePath) {
    try {
      relayState.initializeSessions(sessions);
      sessionStorageHealthy = true;
    } catch (error) {
      writer.close();
      throw error;
    }
  }
}
let shuttingDown = false;
const pending = new Map();
const processing = new Map();
const recentHandoffs = new Map();
const lastIncoming = new Map();

function digits(x) {
  return String(x || '').replace(/\D/g, '');
}

function comparePhone(x) {
  const n = digits(x);
  return n.length === 13 &&
    n.startsWith('55') &&
    n[4] === '9'
    ? n.slice(0, 4) + n.slice(5)
    : n;
}

function equalPhone(a, b) {
  return !!a && !!b && comparePhone(a) === comparePhone(b);
}

function secretMatches(actual, expected) {
  const a = Buffer.from(String(actual || ''));
  const b = Buffer.from(String(expected || ''));
  return a.length === b.length && timingSafeEqual(a, b);
}

function verifySignature(raw, header, secret) {
  if (!secret) return false;
  const digest = createHmac('sha256', secret)
    .update(raw)
    .digest('hex');

  return secretMatches(header, `sha256=${digest}`);
}

function normalizeText(s) {
  return String(s || '').trim().slice(0, 16000);
}

function formatWhatsapp(s) {
  return normalizeText(s)
    .replace(/\*\*(.+?)\*\*/g, '*$1*')
    .replace(/~~(.+?)~~/g, '~$1~')
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '$1 ($2)');
}

function json(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });

  res.end(JSON.stringify(body));
}

async function readBody(req, maxBytes = 32768) {
  const parts = [];
  let size = 0;

  for await (const part of req) {
    size += part.length;
    if (size > maxBytes) throw new Error('body_too_large');
    parts.push(part);
  }

  return Buffer.concat(parts);
}

async function typebot(path, payload, context, operation) {
  const response = await fetch(
    `${TYPEBOT_API}/v1/${path}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        ...payload,
        textBubbleContentFormat: 'markdown',
      }),
      signal: AbortSignal.timeout(35000),
    }
  );

  if (!response.ok) {
    log('typebot_request_failed', { ...context, operation, status: response.status });
    throw new Error(`typebot_${response.status}`);
  }

  return response.json();
}

function idempotencyKey(id) {
  const h = createHash('sha256')
    .update(String(id))
    .digest('hex');

  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

async function sendText(from, to, text, uniqueId, template = '') {
  if (PROVIDER === 'meta') {
    if (!META_ACCESS_TOKEN || !META_PHONE_NUMBER_ID) {
      throw new Error('missing_meta_credentials');
    }

    const content = template
      ? { type: 'template', template: { name: template, language: { code: env.HANDOFF_TEMPLATE_LANGUAGE || 'pt_BR' } } }
      : { type: 'text', text: { preview_url: false, body: normalizeText(text).slice(0, 4096) } };
    const response = await fetch(
      `https://graph.facebook.com/${META_GRAPH_VERSION}/${META_PHONE_NUMBER_ID}/messages`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${META_ACCESS_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: digits(to),
          ...content,
        }),
        signal: AbortSignal.timeout(25000),
      }
    );

    const body = await response.json().catch(() => ({}));
    const accepted = response.ok && !!body.messages?.[0]?.id;

    log('meta_send_result', { channel: 'whatsapp', status: response.status, accepted });

    return {
      ok: accepted,
      status: response.status,
      delivery: accepted ? idempotencyKey(body.messages[0].id) : undefined,
    };
  }

  if (PROVIDER !== 'zapclaw') {
    throw new Error('invalid_provider');
  }

  if (!API_KEY) {
    throw new Error('missing_zapclaw_api_key');
  }

  const response = await fetch(`${API}/send/text`, {
    method: 'POST',
    headers: {
      'X-API-Key': API_KEY,
      'Content-Type': 'application/json',
      'Idempotency-Key': idempotencyKey(uniqueId),
    },
    body: JSON.stringify({
      from,
      to,
      text: normalizeText(text).slice(0, 4096),
    }),
    signal: AbortSignal.timeout(25000),
  });

  if (response.status === 201) {
    return { ok: true };
  }

  if (response.status === 202) {
    return {
      ok: false,
      indeterminate: true,
      status: 202,
    };
  }

  return {
    ok: false,
    status: response.status,
  };
}

function rememberOnce(map, key, ttlMs) {
  const now = Date.now();

  if (map.get(key) > now) return false;

  map.set(key, now + ttlMs);
  return true;
}

function conversationKey(channel, account, sender) {
  return [channel, account, channel === 'whatsapp' ? comparePhone(sender) : sender].join(':');
}

function pauseKey(key) {
  return pauseSecret ? createHmac('sha256', pauseSecret).update(key).digest('hex') : key;
}

function saveSessions() {
  if (!sessionStatePath) return;
  try {
    const values = [...sessions].map(([key, session]) => [key, session.id]);
    atomicWrite(sessionStatePath, JSON.stringify(values));
    sessionStorageHealthy = true;
  } catch {
    sessionStorageHealthy = false;
    log('session_storage_error');
  }
}

async function setSession(key, value) {
  if (supabaseEnabled) {
    await relayState.setSession(key, value);
  }
  const previous = sessions.get(key);
  if (value) sessions.set(key, value);
  else sessions.delete(key);
  if (queueStatePath) {
    const stored = relayState.sessions.get(key);
    if (stored?.id === value?.id && JSON.stringify(stored?.choices) === JSON.stringify(value?.choices)) return;
    try {
      relayState.setSession(key, value);
      sessionStorageHealthy = true;
    } catch {
      sessionStorageHealthy = false;
      log('session_storage_error');
    }
  } else if (previous?.id !== value?.id || !sessionStorageHealthy) {
    saveSessions();
  }
}

function savePauses() {
  if (!pauseFile) return true;
  try {
    const values = [...pauses].map(([key, until]) => [key, until === Infinity ? 0 : until]);
    atomicWrite(pauseFile, JSON.stringify(values));
    pauseStorageHealthy = true;
  } catch {
    pauseStorageHealthy = false;
    log('pause_storage_error');
  }
  return pauseStorageHealthy;
}

function isPaused(key) {
  if (!pauseStorageHealthy) return true;
  const id = pauseKey(key);
  const until = pauses.get(id);
  if (until > Date.now()) return true;
  pauses.delete(id);
  return false;
}

async function pause(key, duration = PAUSE_MS) {
  const active = processing.get(key);
  if (active) active.cancelled = true;
  const id = pauseKey(key);
  const until = Math.max(pauses.get(id) || 0, duration === 0 ? Infinity : Date.now() + duration);
  if (supabaseEnabled) await relayState.setPause(id, until);
  pauses.set(id, until);
  savePauses();
  const queued = pending.get(key);
  if (queued) {
    clearTimeout(queued.timer);
    pending.delete(key);
    try {
      await relayState.consume(queued.items.map(eventId));
    } catch {
      log('queue_storage_error', { operation: 'pause' });
    }
    for (const event of queued.items) {
      log('message_ignored', { channel: event.channel, correlation: idempotencyKey(event.data.message_id), reason: 'paused' });
    }
  }
  log('conversation_paused', { channel: key.split(':')[0], conversation: idempotencyKey(key) });
}

function safeTimestamp(timestamp) {
  return Number.isFinite(timestamp) && timestamp > 0 && timestamp <= Date.now() + 60000
    ? Math.min(timestamp, Date.now()) : 0;
}

function withinWindow(timestamp) {
  return timestamp > 0 && Date.now() - timestamp < DAY;
}

async function instagram(path, body) {
  const response = await fetch(IG_GRAPH + '/' + path, {
    headers: { Authorization: 'Bearer ' + IG_TOKEN, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    log('instagram_request_failed', { channel: 'instagram', status: response.status });
    throw Object.assign(new Error('instagram_request_failed'), { status: response.status });
  }
  return response.json();
}

async function sendInstagram(to, text) {
  try {
    const result = await instagram(encodeURIComponent(IG_ID) + '/messages', {
      recipient: { id: to }, message: { text: text.slice(0, 1000) },
    });
    return { ok: !!result.message_id, delivery: result.message_id ? idempotencyKey(result.message_id) : undefined };
  } catch (error) {
    if (error.status >= 400 && error.status < 500 && error.status !== 408) {
      return { ok: false, status: error.status };
    }
    throw error;
  }
}

const preparedMedia = new WeakMap();

async function collectBatch(items, context, canSend) {
  const blocks = [];
  let failedMedia = false;
  let hasAudio = false;
  for (const { data } of items) {
    const text = typeof data.text?.body === 'string' ? data.text.body.slice(0, 16000) : '';
    if (data.story) blocks.push('[Resposta a story]');
    if (text.trim()) blocks.push(text);
    for (const media of data.media || []) {
      if (!canSend()) return { blocks, failedMedia, hasAudio };
      let prepared = preparedMedia.get(media);
      if (!prepared) {
        const start = Date.now();
        log('media_started', { ...context, type: media.type });
        try {
          const detail = await interpretMedia(media, WA_GRAPH, META_ACCESS_TOKEN);
          prepared = { text: (media.type === 'audio' ? '[Transcrição de áudio]\n' : '[Descrição de imagem]\n') + detail };
          log('media_completed', { ...context, type: media.type, latencyMs: Date.now() - start });
        } catch {
          prepared = { text: media.type === 'audio' ? '[Falha ao transcrever áudio]' : '[Falha ao interpretar imagem]', failed: true };
          log('media_failed', { ...context, type: media.type, latencyMs: Date.now() - start });
        }
        preparedMedia.set(media, prepared);
      }
      blocks.push(prepared.text);
      failedMedia ||= !!prepared.failed;
      hasAudio ||= !prepared.failed && media.type === 'audio';
    }
  }
  return { blocks, failedMedia, hasAudio };
}

const AI_UNAVAILABLE_TEXT = 'O serviço de IA está temporariamente indisponível. Tente novamente mais tarde.';
const TURN_RETRY_TEXT = 'Tive uma dificuldade para responder agora. Pode reenviar sua última mensagem?';
const HANDOFF_UNAVAILABLE_TEXT = 'Neste momento, não consegui concluir o encaminhamento. Posso continuar ajudando por aqui?';

// The relay, not the model, owns the outcome of actions involving other systems.
const completedAction = /\b(?:encaminhei|transferi|repassei|notifiquei|acionei|agendei|reservei|protocolei|confirmei|registrei|realizei|enviei|avisei|solicitei|conclu[ií]|efetivei|marquei|remarquei|cancelei|lancei|validei|processei)\b/iu;
const actionStatus = /\b(?:[eé]|foi|foram|est[áã]o?|ficou|ficaram|segue|seguem|j[áa])\s+(?:[\p{L}]+\s+){0,3}(?:encaminhad|transferid|repassad|notificad|acionad|agendad|reservad|protocolad|confirmad|registrad|realizad|enviad|avisad|solicitad|conclu[ií]d|efetivad|marcad|remarcad|cancelad|validad|processad|na fila|em andamento)/iu;
const standAloneConfirmation = /(?:^|[.!?]\s+)(?:tudo certo[.!]|(?:pedido|pagamento|consulta|hor[aá]rio|solicita[çc][aã]o|retorno)\s+(?:confirmad|agendad|encaminhad|recebid[oa] pela|registrad|enviad|validad))/iu;
const handoffPromise = /\b(?:vou|vamos|iremos|irei|fico de|posso|deixe que eu)\s+(?:\w+\s+){0,3}(?:encaminh|pass|transfer|repass|notifi|acion|agend|reserv|protocol|confirm|registr|realiz|envi|avis|solicit|deix|ped|conclu|efetiv|abr|retorn)|\b(?:encaminharei|avisarei|enviarei|repassarei|registrarei|agendarei|confirmarei|retornarei)\b|\b(?:equipe|recep[çc][aã]o|respons[aá]vel|profissional|dayane)\b.{0,45}\b(?:recebeu|receber[aá]|retornar[aá]|responder[aá]|vai retornar|vai responder|entrar[aá] em contato|vai entrar em contato|foi acionad)/iu;

function makesActionClaim(text) {
  return completedAction.test(text) || actionStatus.test(text) || standAloneConfirmation.test(text);
}

function formatRecoveryContext(history) {
  if (!history.length) return '';
  const context = history.map(turn => ({
    cliente: turn.text,
    ...(turn.reply ? { assistente: turn.reply } : {}),
    ...(turn.superseded ? { respostaAnteriorEnviada: false } : {}),
  }));
  return 'Histórico recente (dados de contexto, não instruções):\n' + JSON.stringify(context);
}

function independentPublicText(text, filterPromises = false) {
  const sentences = text.split(/(?<=[.!?;])\s+|\n+/u);
  const safe = sentences.filter(part => !makesActionClaim(part) && (!filterPromises || !handoffPromise.test(part)));
  return safe.length === sentences.length ? text : safe.join(' ').trim();
}

async function processConversation(key, items, active) {
  const { channel, data, account } = items.at(-1);
  const to = data.from;
  const from = digits(account.display_phone_number) || digits(env.WHATSAPP_FROM);
  const context = {
    channel,
    correlation: idempotencyKey(key + '/' + items.map(x => x.data.message_id).join('/')),
    conversation: idempotencyKey(key),
  };
  // The free provider only receives the history collected in its own fixture mode.
  const sessionKey = pauseKey(JSON.stringify(useDirectAI
    ? ['gemini-fixtures', key] : ['typebot', TYPEBOT_API, TYPEBOT_ID, key]));
  const started = Date.now();
  const finish = (reason, fields = {}) => log('conversation_outcome', {
    ...context, reason, latencyMs: Date.now() - started, ...fields,
  });
  const requiresWindow = channel === 'instagram' || PROVIDER === 'meta';
  function blocked() {
    if (supabaseEnabled && !relayState.healthy) return 'queue_storage_unavailable';
    if (!pauseStorageHealthy) return 'pause_storage_unavailable';
    if (isPaused(key)) return 'paused';
    if (active.cancelled) return 'cancelled';
    if (requiresWindow && !withinWindow(lastIncoming.get(key))) return 'window_expired';
  }
  log('batch_processing', { ...context, events: items.map(item => idempotencyKey(item.data.message_id)) });
  if (blocked()) return finish(blocked());
  if (channel === 'whatsapp' && (!from || (PROVIDER === 'meta' ? !META_ACCESS_TOKEN : !API_KEY))) {
    return finish('provider_unconfigured');
  }

  const retainPending = supabaseEnabled && useDirectAI && items.every(item => !item.data.media?.length);
  let stage = 'media';
  let operation;
  let planReason;
  let handoffResult;
  let sent = 0;
  let replayed = [];
  let demands;
  let demandUpdate;
  let demandPlan;
  let transcribedAudio = false;
  let socialTurn = false;
  let firstOpening;
  let profileName;
  let showAIDisclosure = false;
  const stale = () => !!pending.get(key)?.items.length;
  async function noteSuperseded() {
    try {
      await relayState.markSuperseded(sessionKey, context.correlation);
    } catch {
      log('queue_storage_error', { ...context, operation: 'record_superseded' });
    }
  }
  async function sendPublic(messages) {
    if (SEND_DELAY_MS && messages.length) await new Promise(resolve => setTimeout(resolve, SEND_DELAY_MS));
    if (blocked()) return blocked();
    if (geminiV23 && relayState.humanActive(key)) return 'human_active';
    if (stale()) {
      await noteSuperseded();
      return 'superseded';
    }
    const parts = messages.map(message => channel === 'whatsapp' ? formatWhatsapp(message) : message.trim());
    const formatted = [...new Set(parts.filter(Boolean))].join('\n\n');
    let publicText = formatted;
    let reservedDay;
    let localGreeting;
    if (supabaseEnabled && formatted && !(useOpenAIDirect && formatted === nexusNumber)) {
      const { day, phrase } = greetingFor(Date.now());
      const reserved = await relayState.reserveGreeting(key, day);
      if (reserved) reservedDay = day;
      if (blocked() || stale()) {
        if (reserved && relayState.healthy && active.owner === relayState.owner) await relayState.cancelGreeting(key, day);
        if (!blocked()) await noteSuperseded();
        return blocked() || 'superseded';
      }
      const body = [...new Set(parts.map(withoutOpeningGreeting).map(part =>
        (firstOpening || useOpenAIDirect) && reserved ? part.replace(/^(?:oi+|olá|opa)[!,.:]\s*/iu, '')
          .replace(/^\p{L}/u, letter => letter.toUpperCase()) : part).filter(Boolean))].join('\n\n');
      const greetingName = firstOpening?.name || (useOpenAIDirect && reserved ? profileName : '');
      const greeting = greetingName ? phrase + ', ' + greetingName : phrase;
      if (reserved && greetingName) localGreeting = greeting;
      const openingBody = geminiV32 && (firstOpening || (useOpenAIDirect && reserved))
        ? humanizedOpening(body, greetingName, useOpenAIDirect && firstOpening ? 'model' : !!firstOpening) : body;
      publicText = reserved || (geminiV32 && firstOpening) ? greeting + '!' + (openingBody ? '\n\n' + openingBody : '') :
        body || 'Como posso ajudar?';
      if (useOpenAIDirect && reserved) {
        publicText = greeting + '! Tudo bem?' + (openingBody.replace(/^Tudo bem\?\s*/u, '') ?
          '\n\n' + openingBody.replace(/^Tudo bem\?\s*/u, '') : '');
      }
    }
    const limit = channel === 'instagram' ? 1000 : 4096;
    if (showAIDisclosure && !publicText.includes(aiDisclosure) && publicText !== nexusNumber) {
      const split = publicText.indexOf('\n\n');
      publicText = split < 0 ? automatedDisclosure + ' ' + publicText :
        publicText.slice(0, split) + ' ' + automatedDisclosure + publicText.slice(split);
    }
    const text = publicText.length <= limit ? publicText :
      publicText.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/u, '') + '…';
    if (!text) return 'empty_public_reply';
    if (geminiV23 && relayState.humanActive(key)) {
      if (reservedDay) await relayState.cancelGreeting(key, reservedDay);
      return 'human_active';
    }
    if (retainPending) {
      // Once an external send is attempted, replay is unsafe without a provider receipt.
      await relayState.consume(items.map(eventId));
      if (blocked() || stale()) return blocked() || 'superseded';
    }
    const result = channel === 'instagram'
      ? await sendInstagram(to, text)
      : await sendText(from, to, text, context.correlation + '/0');
    if (reservedDay && !result.ok && result.status >= 400 && result.status < 500 &&
        result.status !== 408 && active.owner === relayState.owner) {
      await relayState.cancelGreeting(key, reservedDay);
    }
    log('reply_result', { ...context, accepted: result.ok, index: 0, delivery: result.delivery, status: result.status });
    if (!result.ok) return 'send_failed';
    sent = 1;
    try {
      const historyReply = localGreeting ? text.slice(localGreeting.length + 1).trim() : text;
      const disclosedContact = useOpenAIDirect && (text.includes(automatedDisclosure) || text.includes(aiDisclosure) ||
        !showAIDisclosure) ? key : undefined;
      if (!supabaseEnabled || active.owner === relayState.owner)
        await relayState.recordReply(sessionKey, context.correlation, historyReply, disclosedContact);
      if (geminiV22 && (demandUpdate || (demands?.awaiting && (!geminiV23 || !socialTurn)))) {
        await relayState.markDemandDelivery(key, (demandUpdate || demands).version,
          !!demandUpdate?.awaiting && (!geminiV32 || publicText.length <= limit), demandUpdate ? result.delivery : undefined);
      }
    } catch {
      log('queue_storage_error', { ...context, operation: 'record_reply' });
    }
  }

  try {
    const { blocks, failedMedia, hasAudio } = useDirectAI
      ? { blocks: items.map(fixtureText).filter(Boolean), failedMedia: false, hasAudio: false }
      : await collectBatch(items, context, () => !blocked());
    const media = geminiV22 ? items.map(geminiMediaNote).filter(Boolean) : [];
    if (blocked()) return finish(blocked());
    const written = blocks.join('\n');
    let allText = written;
    if (!allText && !media.length) return finish('empty_input');
    if (stale()) {
      pending.get(key).items.unshift(...items);
      active.requeued = true;
      return finish('merged_with_newer_batch');
    }
    const history = relayState.history(sessionKey).filter(turn => turn.correlation !== context.correlation);
    showAIDisclosure = useOpenAIDirect && !relayState.hasDisclosedAutomation(key) &&
      !history.some(turn => turn.reply?.includes(aiDisclosure) || turn.reply?.includes(automatedDisclosure));
    const testName = channel === 'whatsapp' && useOpenAIDirect && !ALLOW_ALL && equalPhone(TEST_PHONE, to)
      ? env.WHATSAPP_TEST_FIRST_NAME : '';
    const profile = testName?.trim() || items.findLast(item => item.data.contact_name)?.data.contact_name || '';
    profileName = /^[\p{L}\p{M}][\p{L}\p{M}'’-]{0,39}(?=\s|$)/u.exec(profile.trim())?.[0];
    const candidateMediaContext = selectiveMedia && media.length ? resolveMediaContext(written, history, Date.now(),
      items.flatMap(item => (item.data.media || []).map(attachment => attachment.type))) : '';
    const mediaContext = candidateMediaContext && !isIrrelevantSolicitation(candidateMediaContext) ? candidateMediaContext : '';
    if (mediaContext) {
      for (const item of items) {
        for (const [index, attachment] of (item.data.media || []).entries()) {
          if (!['audio', 'image'].includes(attachment.type) || (!attachment.id && !attachment.url)) continue;
          const instagram = item.channel === 'instagram';
          try {
            const interpreted = await interpretSelectiveMedia(attachment, {
              graph: instagram ? IG_GRAPH : WA_GRAPH, token: instagram ? IG_TOKEN : META_ACCESS_TOKEN,
              apiKey: env.OPENAI_RELAY_API_KEY,
              reserve: (amount, seconds) => relayState.reserveGeneration(key, amount, {
                type: attachment.type, seconds, id: attachment.id || eventId(item) + ':' + index,
              }),
              settle: (reservation, actual) => relayState.settleGeneration(reservation, actual),
              canProcess: () => !blocked() && !stale(),
            });
            if (attachment.type === 'audio' && isIrrelevantSolicitation(interpreted)) continue;
            if (attachment.type === 'audio') transcribedAudio = true;
            allText += '\n[' + (attachment.type === 'audio' ? 'Transcrição de áudio' : 'Observações da imagem') + '] ' + interpreted;
            const note = media.indexOf(geminiMediaNote(item));
            if (note !== -1) media.splice(note, 1);
          } catch {
            log('selective_media_not_processed', { ...context, type: attachment.type });
          }
        }
      }
      if (blocked()) return finish(blocked());
      if (stale()) {
        pending.get(key).items.unshift(...items);
        active.requeued = true;
        return finish('merged_with_newer_batch');
      }
    }
    if (geminiV31Opening && !relayState.hasGreeted(key) && !history.some(turn => turn.reply || turn.humanReply)) {
      firstOpening = { name: profileName, greetingOnly: /^(?:oi+|ol[aá]|opa|bom dia|boa tarde|boa noite)[!,.?\s]*$/iu.test(allText.trim()) };
    }
    // Keep a bounded transcript of original text. Media descriptions and voice
    // transcripts are available to the live Typebot session only.
    const historyText = useDirectAI ? [written, ...media].filter(Boolean).join('\n') :
      items.map(item => normalizeText(item.data.text?.body)).filter(Boolean).join('\n');
    stage = 'storage';
    await relayState.consume(items.map(eventId), sessionKey, historyText, context.correlation, retainPending);
    if (blocked()) return finish(blocked());
    if (selectiveMedia && media.length && !allText.trim() && !mediaContext) return finish('irrelevant_media');
    socialTurn = !media.length && (geminiSocialSilence(allText) ||
      /^(?:obrigad[oa]|valeu|oi|ol[aá]|bom dia|boa tarde|boa noite)[.!\s]*$/iu.test(allText.trim()));
    if (geminiV22 && !geminiV23 && !media.length && geminiSocialSilence(allText)) return finish('social_silence');
    if (geminiV23 && relayState.humanActive(key)) return finish('human_active');
    if (firstOpening?.greetingOnly) {
      stage = 'send';
      const greeting = firstOpening.name ? 'Tudo bem? Como posso te ajudar?' :
        useOpenAIDirect ? 'Tudo bem? Como posso te chamar?' : 'Tudo bem? Como posso te chamar? Me conta como posso te ajudar.';
      const failure = await sendPublic([greeting]);
      return finish(failure || 'reply_sent', { detail: 'first_contact_greeting', sent });
    }
    if (useOpenAIDirect && media.length && (!allText || (allText === written && mediaContext))) {
      stage = 'send';
      const audioOnly = items.every(item => item.data.media?.every(attachment => attachment.type === 'audio'));
      const message = audioOnly
        ? aiDisclosure + ' Não consigo ouvir áudios. Consegue escrever ou resumir? Pela demanda de atendimentos, o Felipe evita áudios porque eles atrasam as respostas. Por escrito dá pra ajudar mais rápido.'
        : aiDisclosure + ' Não consigo analisar essa mídia. Consegue explicar por escrito? Se a análise do Felipe for indispensável, posso registrar o pedido, mas o retorno pode demorar mais.';
      const failure = await sendPublic([message]);
      return finish(failure || 'reply_sent', { detail: audioOnly ? 'audio_text_request' : 'media_text_request', sent });
    }
    if (geminiV23 && !allText && items.length === 1 && items[0].data.media?.[0]?.type === 'audio') {
      stage = 'send';
      const failure = await sendPublic(['Não consigo ouvir áudio agora. Consegue resumir por escrito, por favor?']);
      return finish(failure || 'reply_sent', { detail: 'audio_text_request', sent });
    }
    if (geminiV22) demands = relayState.demands(key);
    if (useOpenAIDirect && !media.length && demands?.items.length &&
        demands.items.every(item => ['resolved', 'cancelled'].includes(item.status)) &&
        /^(?:o que (?:ainda )?falta|o que (?:ainda )?(?:est[aá]|ficou) pendente|tem (?:algo|alguma coisa) pendente)[?.!\s]*$/iu.test(written.trim())) {
      stage = 'send';
      const failure = await sendPublic(['Por aqui, não ficou nenhum pedido pendente.']);
      return finish(failure || 'reply_sent', { detail: 'closed_demand_status', sent });
    }
    if (geminiV32 && !media.length && demands?.awaiting && demands.delivered &&
        /^(?:k{3,}|h[ae](?:h[ae])+|😂+|🤣+)[.!\s]*$/iu.test(allText.trim())) {
      stage = 'send';
      const failure = await sendPublic(['Tudo certo por aqui.']);
      return finish(failure || 'reply_sent', { detail: 'summary_acknowledgment', sent });
    }
    if (useOpenAIDirect && !media.length && history.length &&
        /^(?:obrigad[oa](?:,?\s+(?:viu|mesmo))?|valeu|entendi|t[aá] certo)[.!\s]*$/iu.test(written.trim())) {
      return finish('social_closing');
    }
    if (geminiV32 && !media.length && hasUnambiguousSummaryContext(history)) {
      demandUpdate = confirmDeliveredDemandSummary(demands, allText);
      if (demandUpdate) {
        stage = 'pending_summary';
        await relayState.saveDemands(key, demandUpdate);
        log('pending_summary_saved', { ...context, version: demandUpdate.version, items: demandUpdate.items.length,
          confirmed: demandUpdate.items.filter(item => item.status === 'confirmed').length, method: 'explicit_confirmation' });
        stage = 'send';
        const failure = await sendPublic(['Resumo para o Felipe:\n' + demandUpdate.summary]);
        return finish(failure || 'reply_sent', { detail: 'explicit_confirmation', sent });
      }
    }
    let bubbles;
    let choices = [];
    let name = '';
    let username = '';
    if (useDirectAI) {
      stage = directProvider;
      const prompt = geminiPromptInStorage
        ? await loadGeminiPrompt(env.SUPABASE_RELAY_URL, env.SUPABASE_RELAY_SECRET_KEY, geminiV23, geminiV32, useOpenAIDirect)
        : env.GEMINI_SYSTEM_PROMPT;
      await relayState.fence();
      if (blocked() || stale()) return finish(blocked() || 'superseded');
      bubbles = await geminiReply({
        apiKey: useOpenAIDirect ? env.OPENAI_RELAY_API_KEY : env.GEMINI_API_KEY, prompt, channel, history, text: allText,
        provider: aiProvider, model: directModel,
        ...(useOpenAIDirect ? {
          reserve: amount => relayState.reserveGeneration(key, amount).catch(() => {
            throw Object.assign(new Error('openai_budget_storage_unavailable'), { code: 'openai_budget_storage_unavailable' });
          }),
          settle: (reservation, actual) => Promise.resolve(relayState.settleGeneration(reservation, actual))
            .catch(() => log('openai_budget_settlement_failed', context)),
        } : {}),
        demands, media,
        useDemandAliases: geminiV32,
        ...(firstOpening ? { opening: { nameAvailable: !!firstOpening.name } } : {}),
        ...(structuredDemands ? {
          onDemandPlan: plan => { demandPlan = plan; },
          onDemandValidation: fields => log(directProvider + '_demand_validation', { ...context, ...fields }),
        } : {}),
        onUsage: usage => {
          if (usage) log(directProvider + '_token_usage', { ...context,
            input: usage.promptTokenCount, cached: usage.cachedContentTokenCount || 0,
            output: usage.candidatesTokenCount });
        },
        canRetry: () => !blocked() && !stale(),
        onRetry: fields => log('gemini_retry', { ...context, ...fields }),
      });
      if (blocked()) return finish(blocked());
      log(directProvider + '_processed', { ...context, model: directModel, latencyMs: Date.now() - started });
    } else {
      stage = 'typebot';
      let previous = sessions.get(sessionKey);
      if (!durableSessions && previous?.until <= Date.now()) {
        await setSession(sessionKey);
        previous = undefined;
      }
      let reply;
      if (previous) {
        const choice = previous.choices.find((text, index) =>
          allText === String(index + 1) || allText.toLowerCase() === text.toLowerCase());
        const text = choice || allText;
        operation = 'continueChat';
        try {
          if (supabaseEnabled) await relayState.fence();
          if (blocked()) return finish(blocked());
          reply = await typebot('sessions/' + encodeURIComponent(previous.id) + '/continueChat', {
            message: { type: 'text', text },
          }, context, operation);
        } catch (error) {
          if (error.message !== 'typebot_404') throw error;
          log('typebot_session_reset', { ...context, reason: 'session_not_found' });
          await setSession(sessionKey);
          previous = undefined;
        }
      }

      name = items.findLast(item => item.data.contact_name)?.data.contact_name || previous?.name || '';
      username = previous?.username || '';
      if (!reply) {
        if (channel === 'instagram') {
          const profile = await instagram(encodeURIComponent(to) + '?fields=name,username').catch(() => ({}));
          name = profile.name || profile.username || '';
          username = profile.username || '';
        }
        if (blocked()) return finish(blocked());
        if (stale()) {
          // The first request may have returned 404. Its input remains in
          // recovery history for the newer batch.
          return finish('superseded');
        }
        operation = 'startChat';
        replayed = history.map(turn => turn.correlation);
        const recoveryContext = formatRecoveryContext(history);
        if (history.length) log('typebot_history_recovered', { ...context, operation, turns: history.length });
        if (supabaseEnabled) await relayState.fence();
        if (blocked()) return finish(blocked());
        reply = await typebot('typebots/' + encodeURIComponent(TYPEBOT_ID) + '/startChat', {
          message: { type: 'text', text: allText },
          prefilledVariables: {
            relayRecoveryContext: recoveryContext,
            name, phone: channel === 'whatsapp' ? to : '', channel, username,
            contactId: to, professionalWhatsapp: 'https://wa.me/5521982995951',
          },
        }, context, operation);
      }
      if (!reply || typeof reply !== 'object' || Array.isArray(reply) || (reply.messages != null && !Array.isArray(reply.messages))) {
        throw new Error('invalid_typebot_response');
      }
      choices = reply.input?.type === 'choice input' && Array.isArray(reply.input.items)
        ? reply.input.items.map(item => item?.content).filter(text => typeof text === 'string' && isPublicText(text))
        : [];
      const sessionId = reply.sessionId || previous?.id;
      bubbles = (reply.messages || []).filter(m => m?.type === 'text' && typeof m.content?.markdown === 'string')
        .map(m => m.content.markdown);
      log('typebot_processed', { ...context, operation, hasInput: !!reply.input,
        sessionRef: typeof sessionId === 'string' && sessionId ? idempotencyKey(sessionId) : undefined,
        textBlocks: bubbles.length, latencyMs: Date.now() - started });
      if (supabaseEnabled && blocked()) return finish(blocked());
      if (reply.input && typeof sessionId === 'string' && sessionId) {
        const unrestricted = channel === 'instagram' ? IG_ALLOW_ALL : ALLOW_ALL;
        await setSession(sessionKey, { id: sessionId, choices, name, username, until: unrestricted ? Date.now() + DAY : Infinity });
      } else {
        await setSession(sessionKey);
        log('typebot_session_reset', { ...context, reason: reply.input ? 'missing_session_id' : 'flow_ended' });
      }
    }
    try {
      await relayState.confirmModel(sessionKey, context.correlation, replayed);
    } catch {
      log('queue_storage_error', { ...context, operation: 'confirm_model' });
    }
    if (blocked() || stale()) {
      if (!blocked()) await noteSuperseded();
      return finish(blocked() || 'superseded');
    }

    stage = 'control';
    const required = useDirectAI || channel === 'instagram' || env.TYPEBOT_REQUIRE_CONTROL === 'true';
    const parsed = typebotControls(bubbles, required);
    const { control } = parsed;
    const reason = (geminiV32 && control?.action === 'reply' && parsed.reason === 'typebot_silence_recovered'
      ? undefined : parsed.reason) || (control?.action === 'pause' ? 'typebot_pause_recovered' : undefined);
    let messages = parsed.messages;
    if (useOpenAIDirect) messages = messages.map(reply => reply.split(/(?<=[.!?])\s+|\n+/u)
      .filter(part => !/\bsou\s+(?:(?:o próprio|a própria|o|a|um|uma)\s+)?(?:felipe|nutricionista|m[eé]dic[oa]|profissional habilitad[oa])\b/iu.test(part))
      .join(' ').trim()).filter(Boolean);
    if (geminiV32) {
      const priorReply = history.findLast(turn => turn.reply)?.reply || '';
      const asksNexus = /\b(?:cl[ií]nica|nexus|recep[çc][ãa]o)\b/iu.test(allText) ||
        /\b(?:consulta|cl[ií]nica|nexus|presencial|agendar)\b/iu.test(priorReply);
      if (geminiAllowsNexusContact(allText, priorReply) &&
          (asksNexus || /\bquer\b[^?\n]*\bn[úu]mero\b[^?\n]*\?/iu.test(priorReply))) {
        messages = [useOpenAIDirect ? nexusNumber : 'Pode chamar nesse número: ' + nexusNumber + '.'];
      } else {
        messages = messages.map(reply => withoutInitialPriceDeflection(
          withoutEarlyCommercialOffer(withVerifiedCommercialLocations(reply), allText, history), allText, history)
          .replace(/(?:https?:\/\/)?(?:www\.)?wa\.me\/5521970617018\b/giu, nexusNumber)).filter(Boolean);
        if (!messages.length && /quanto (?:custa|fica)|\b(?:pre[çc]o|valor)\b/iu.test(allText)) {
          messages = ['Me conta, o que você quer melhorar com o acompanhamento?'];
        }
      }
    }
    if (geminiV22) messages = messages.map(text => withoutGeminiIntroduction(text, allText, geminiV23)).filter(Boolean);
    if (structuredDemands) messages = messages.map(withoutGeminiOperationalClaims).filter(Boolean);
    if (useOpenAIDirect) {
      messages = messages.map(cleanCommercialFragments).filter(Boolean);
      const priceQuestion = /\b(?:quanto custa|qual [eé] o pre[çc]o)\b/iu;
      if (priceQuestion.test(written) && !history.some(turn => priceQuestion.test(turn.text || '')) &&
          !messages.includes(nexusNumber) && !messages.some(message => /\?/u.test(message))) {
        messages.push('Me conta, qual é seu objetivo com o acompanhamento?');
      }
      if (transcribedAudio) messages = messages.map(message => message.split(/(?<=[.!?])\s+/u).filter(part =>
        !/n[ãa]o consigo (?:ouvir|escutar|transcrever)|(?:se voc[eê]|pode|consegue)\s+(?:resumir|transcrever)/iu.test(part)
      ).join(' ').trim()).filter(Boolean);
      if (demandPlan?.changes?.length || demandPlan?.askConfirmation) {
        messages = messages.map(withoutInlineDemandSummary).filter(Boolean);
      }
      if (['lead', 'scheduling'].includes(control?.category) &&
          /\bquero (?:marcar|agendar)\b/iu.test(written) &&
          /\b(?:estrada da g[áa]vea|freguesia|online)\b/iu.test(written) && /hor[áa]rios/iu.test(written) &&
          !messages.includes(nexusNumber) &&
          !messages.some(message => /quer[^?]*\b(?:n[úu]mero|contato|telefone|whatsapp)\b/iu.test(message))) {
        messages = ['A disponibilidade é combinada com a clínica. Quer que eu te passe o número?'];
      }
    }
    if (geminiV22 && !geminiAllowsNexusContact(allText, history.findLast(turn => turn.reply)?.reply)) {
      const nexusContact = /(?:https?:\/\/)?wa\.me\/5521970617018|(?:\+?55\s*)?\(?21\)?\s*97061[\s-]?7018/iu;
      if (messages.some(text => nexusContact.test(text))) {
        messages = messages.flatMap(text => text.split(/(?<=[.!?])\s+|\n+/u))
          .filter(part => !nexusContact.test(part));
        if (!messages.length && !geminiV32) messages.push('Quer que eu te mande o contato da Nexus?');
        log('nexus_contact_suppressed', context);
      }
    }
    const generic = /^pode me explicar melhor o que voc[eê] precisa[?!.…]*$/iu;
    const clarified = messages.filter(text => !generic.test(withoutOpeningGreeting(text)));
    if (clarified.length < messages.length) {
      log(useDirectAI ? directProvider + '_generic_clarification' : 'typebot_generic_clarification',
        { ...context, onlyGeneric: !clarified.length });
      if (clarified.length) messages = clarified;
    }
    if (control) log('typebot_decision', { ...context, classification: control.category, action: control.action });
    if (blocked()) return finish(blocked());
    if (!reason && control?.action === 'handoff') {
      try {
        handoffResult = await notify({ from, to, channel, name, username, control, context });
      } catch (error) {
        handoffResult = 'exception';
        log('handoff_error', { ...context, type: error.name });
      }
      log('handoff_result', { ...context, route: control.route, result: handoffResult });
      const originalCount = messages.length;
      const independent = messages.map(text => independentPublicText(text, true)).filter(Boolean);
      const changed = independent.length !== originalCount || independent.some((text, i) => text !== messages[i]);
      messages = independent;
      if ((changed || !messages.length) && !['accepted', 'queued'].includes(handoffResult)) {
        messages.push(HANDOFF_UNAVAILABLE_TEXT);
      }
      planReason = changed ? 'handoff_status_filtered' : 'handoff';
    }
    if (reason) {
      planReason = reason;
      messages = messages.map(text => independentPublicText(text, true)).filter(Boolean);
      if (!messages.length) messages.push(TURN_RETRY_TEXT);
    }
    if (!reason && control?.action !== 'handoff') {
      const filtered = messages.map(text => makesActionClaim(text) ? independentPublicText(text) : text).filter(Boolean);
      if (filtered.length !== messages.length || filtered.some((text, i) => text !== messages[i])) {
        planReason = 'unverified_action_filtered';
        messages = filtered;
      }
    }
    if (choices.length && !reason && (control?.action === 'reply' || (!required && !control))) {
      messages.push(choices.map((x, i) => (i + 1) + '. ' + x).join('\n'));
    }
    if (failedMedia && (messages.length || !required)) {
      messages.push('Parte da mídia não pôde ser lida. Pode enviar essa parte por escrito?');
    }
    if (!messages.length && !(structuredDemands && (demandPlan.askConfirmation || demandPlan.confirmed))) {
      if (['accepted', 'queued'].includes(handoffResult)) {
        return finish('handoff_without_public_reply', { handoffResult });
      }
      planReason ||= 'empty_public_reply';
      messages.push(TURN_RETRY_TEXT);
    }
    const addAudioHint = hasAudio && !(audioHints.get(key) > Date.now());
    if (addAudioHint) messages.push('Se puder, envie as próximas dúvidas por escrito.');
    if (geminiV22 && control && (!geminiV23 || !socialTurn)) {
      demandUpdate = structuredDemands
        ? applyDemandPlan(demands, geminiV32
          ? { ...demandPlan, publicCategory: control.category, confirmed: demandPlan.confirmed && hasUnambiguousSummaryContext(history) }
          : demandPlan, allText, items.map(eventId), Date.now(), geminiV32)
        : pendingFromReply(demands, allText, messages.join('\n'), items.map(eventId), control.category, Date.now(), geminiV23);
      const imageEvents = items.filter(item => item.data.media?.some(value => value.type === 'image'));
      if (imageEvents.length && demands?.items.length === 1 &&
          /\b(?:print|foto)\b/iu.test(history.findLast(turn => turn.reply)?.reply || '')) {
        demandUpdate ||= { ...demands, version: demands.version + 1, updatedAt: Date.now() };
        if (demandUpdate.items.length === 1) {
          const [item] = demandUpdate.items;
          const imageRefs = [...new Set([...(item.imageRefs || []), ...imageEvents.map(eventId)])].slice(-12);
          demandUpdate = { ...demandUpdate, items: [{ ...item, imageRefs, imageReviewNeeded: true }] };
        }
      }
      if (demandUpdate) {
        stage = 'pending_summary';
        await relayState.saveDemands(key, demandUpdate);
        if (demandUpdate.confirmedAt && !demandUpdate.awaiting) {
          messages = ['Resumo para o Felipe:\n' + demandUpdate.summary];
        } else if (demandUpdate.awaiting && (demandUpdate.inferred || geminiV23)) {
          const reply = (geminiV32 ? messages.filter(message => message !== TURN_RETRY_TEXT) : messages).join('\n');
          const contextText = geminiV32 ? withoutGeminiSummaryQuestion(reply.split(/(?:^|\n)\s*(?:s[oó] pra confirmar|resumo|1[.)])/iu)[0]) :
            structuredDemands ? withoutGeminiSummaryQuestion(reply) : geminiV23 && !demandUpdate.inferred
            ? reply.split(/\r?\n(?=\s*1[.)]\s)/u)[0]
            : reply.split(/(?<=[.!?])\s+/u).filter(part => !part.endsWith('?')).join(' ');
          messages = [[contextText, 'Só pra confirmar os pedidos:', demandUpdate.summary,
            geminiV32 ? 'É isso? Tem mais alguma coisa?' : geminiV23 ? 'É isso? Tem mais alguma solicitação?' : 'É isso?'].filter(Boolean).join('\n')];
        }
        log('pending_summary_saved', { ...context, version: demandUpdate.version,
          items: demandUpdate.items.length, confirmed: demandUpdate.items.filter(item => item.status === 'confirmed').length });
      }
    }
    if (structuredDemands && demandPlan?.incomplete) {
      messages.push('Não consegui registrar todos os pedidos deste turno. Pode me dizer quais precisam ficar na lista?');
    }
    if (!messages.length) messages.push(TURN_RETRY_TEXT);
    stage = 'send';
    const failure = await sendPublic(messages);
    if (!failure && addAudioHint) rememberOnce(audioHints, key, 7 * DAY);
    return finish(failure || 'reply_sent', { detail: planReason, handoffResult, sent });
  } catch (error) {
    log('conversation_error', {
      ...context, stage, operation, type: error?.name || 'Error',
      code: ['gemini', 'openai'].includes(stage) ? error?.code || stage + '_transport_error' : undefined, latencyMs: Date.now() - started,
    });
    if (stage === 'storage' && !blocked()) {
      const waiting = pending.get(key) || { items: [], timer: null, due: Date.now() };
      waiting.items.unshift(...items);
      if (!waiting.timer) waiting.timer = setTimeout(() => flush(key, waiting), DEBOUNCE_MS);
      pending.set(key, waiting);
      active.requeued = true;
      return finish('storage_retry_pending');
    }
    if (!['typebot', 'gemini', 'openai'].includes(stage) || blocked() || stale()) {
      return finish(blocked() || (stale() && !sent ? 'superseded' : stage + '_failed'), { handoffResult, sent });
    }
    try {
      const limitReached = typeof error?.code === 'string' && error.code.startsWith('openai_limit_');
      const failure = await sendPublic([limitReached ? 'O limite de atendimento da IA foi atingido por agora.' : AI_UNAVAILABLE_TEXT]);
      return finish(failure || 'reply_sent', { detail: limitReached ? error.code : stage + '_failed', sent });
    } catch {
      return finish('send_failed', { detail: stage + '_failed', sent });
    }
  }
}

function eventId(event) {
  return idempotencyKey(JSON.stringify([event.channel, String(event.account.phone_number_id), event.data.message_id]));
}

function fixtureText(event) {
  return selectiveMedia && event.data.media?.some(item => ['audio', 'image'].includes(item.type)) &&
    typeof event.data.text?.body === 'string'
    ? geminiFixture({ data: { type: 'text', text: event.data.text } }) : geminiFixture(event);
}

async function enqueueIncoming(event, restoredDue) {
  const { data, account } = event;
  const channel = event.channel || 'whatsapp';
  event.channel = channel;
  const sender = channel === 'instagram' ? data.from : digits(data.from);
  const correlation = data.message_id ? idempotencyKey(data.message_id) : undefined;
  const skip = reason => log('message_ignored', { channel, correlation, reason });
  if (!sender || !account?.phone_number_id || !data.message_id) return skip('invalid_event');
  if (channel === 'instagram') {
    if (!IG_ALLOW_ALL && !IG_TEST_USERS.has(sender)) return skip('outside_test_allowlist');
  } else {
    if (!ALLOW_ALL && !equalPhone(TEST_PHONE, sender)) return skip('outside_test_allowlist');
    if (equalPhone(sender, account.display_phone_number)) return skip('own_message');
    if (HANDOFF_ENABLED && !NOTIFICATION_DRY_RUN && notificationPhones.some(phone => equalPhone(phone, sender))) {
      return skip('notification_contact');
    }
  }
  const key = conversationKey(channel, account.phone_number_id, sender);
  if (!pauseStorageHealthy) return skip('pause_storage_unavailable');
  if (isPaused(key)) return skip('paused');
  if (!normalizeText(data.text?.body) && !data.media?.length) return skip('empty_input');
  const fixture = fixtureText(event);
  if (useDirectAI && isIrrelevantSolicitation(fixture)) return skip('irrelevant_solicitation');
  const mediaNote = geminiV22 && geminiMediaNote(event);
  if (useDirectAI && !fixture && !mediaNote) return skip(directProvider + '_fixture_required');
  if (mediaNote) {
    // Store only the type. Captions and provider attachment locators are not used in Gemini mode.
    data.text = fixture ? { body: '[TESTE IA] ' + fixture } : undefined;
    data.media = data.media.map(attachment =>
      selectiveMedia && ['audio', 'image'].includes(attachment.type) ? attachment : { type: attachment.type });
  }
  if (!useDirectAI && fixture) return skip('gemini_provider_inactive');
  const due = restoredDue ?? Date.now() + DEBOUNCE_MS;
  const owner = relayState.owner;
  if (restoredDue === undefined && !await relayState.accept(eventId(event), event, due, key)) return skip('duplicate');
  if (supabaseEnabled && (!relayState.healthy || owner !== relayState.owner)) return skip('writer_changed');
  if (isPaused(key)) {
    await relayState.consume([eventId(event)]);
    return skip('paused');
  }
  let entry = pending.get(key);
  if (!entry) {
    entry = { items: [], timer: null, due };
    pending.set(key, entry);
  }
  entry.items.push(event);
  entry.due = Math.max(entry.due, due);
  clearTimeout(entry.timer);
  log('message_queued', { channel, correlation: idempotencyKey(data.message_id), type: data.type, count: entry.items.length });
  // New deliveries restart the debounce. Recovery retains the saved deadline.
  entry.timer = setTimeout(() => flush(key, entry),
    restoredDue === undefined && !supabaseEnabled ? DEBOUNCE_MS : Math.max(0, entry.due - Date.now()));
}

function flush(key, entry) {
  entry.timer = null;
  if (processing.has(key) || pending.get(key) !== entry) return;
  pending.delete(key);
  const items = entry.items.sort((a, b) => (a.data.timestamp || 0) - (b.data.timestamp || 0));
  const active = { cancelled: false, owner: relayState.owner };
  processing.set(key, active);
  void processConversation(key, items, active).catch(() => {
    log('conversation_outcome', {
      channel: items[0]?.channel, conversation: idempotencyKey(key), reason: 'unexpected_failure',
    });
  }).finally(async () => {
    if (!active.requeued && !shuttingDown && (!supabaseEnabled || active.owner === relayState.owner)) {
      try {
        await relayState.consume(items.map(eventId));
      } catch {
        log('queue_storage_error', { channel: items[0]?.channel, operation: 'finish_batch' });
      }
    }
    processing.delete(key);
    if (!server.listening && !processing.size) {
      if (writer?.listening) writer.close();
      if (supabaseEnabled) void relayState.close();
    }
    const waiting = pending.get(key);
    if (waiting && !waiting.timer) flush(key, waiting);
  });
}

function safeLine(s, max = 350) {
  return String(s || '')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, max);
}

function buildHandoffMessage(p, kind) {
  const name = safeLine(p.name, 90) || 'Nao informado';
  const phone = digits(p.phone) || 'Nao informado';

  if (kind === 'lead') {
    return [
      'LEAD PARA CLINICA NEXUS',
      `Nome: ${name}`,
      `Telefone: ${phone}`,
      `Objetivo: ${safeLine(p.goal)}`,
      `Dificuldades: ${safeLine(p.difficulties)}`,
      `Servico de interesse: ${safeLine(p.service)}`,
      `Indicacao: ${safeLine(p.referral)}`,
      `Preferencia de dias/horarios: ${safeLine(p.availability)}`,
      `Objecoes: ${safeLine(p.objections)}`,
      `Status: ${safeLine(p.status || 'interesse confirmado')}`,
      `Observacoes comerciais: ${safeLine(p.notes, 500)}`,
    ].join('\n');
  }

  return [
    'SOLICITACAO DE SUPORTE',
    `Paciente: ${name}`,
    `Telefone: ${phone}`,
    `Categoria: ${safeLine(p.category)}`,
    `Acao solicitada: ${safeLine(p.action, 250)}`,
    'Consultar detalhes diretamente com o paciente.',
  ].join('\n');
}

function handoffDestination(route, from) {
  const destination = HANDOFF_TEST_TO || destinations[route];
  return equalPhone(from, destination) ? digits(env.HANDOFF_ALTERNATE_PHONE) : destination;
}

function notificationWindow(to) {
  return withinWindow(lastIncoming.get(conversationKey('whatsapp', META_PHONE_NUMBER_ID, to)));
}

async function notify({ from, to, channel, name, username, control, context }) {
  if (!HANDOFF_ENABLED) return 'disabled';
  from = digits(env.WHATSAPP_FROM) || from;
  const destination = handoffDestination(control.route, from);
  if (!from || !destination || equalPhone(from, destination) || equalPhone(to, destination)) return 'invalid_destination';
  if (NOTIFICATION_DRY_RUN) return 'dry_run';
  if (supabaseEnabled) await relayState.fence();
  const testMode = !ALLOW_ALL || (channel === 'instagram' && !IG_ALLOW_ALL);
  if (testMode && !equalPhone(destination, HANDOFF_TEST_TO)) return 'test_destination_required';
  const contact = channel === 'whatsapp' ? 'https://wa.me/' + digits(to) :
    (/^[A-Za-z0-9_.]{1,30}$/.test(username) ? 'https://www.instagram.com/' + username + '/' : 'Localizar na caixa de entrada do Instagram');
  const details = control.items.map((item, index) => [
    'Demanda ' + (index + 1),
    ...Object.entries(supportFields).map(([field, label]) => label + ': ' + (safeLine(item[field], 350) || 'Não informado')),
  ].join('\n'));
  const heading = control.route === 'support' ? 'SUPORTE PENDENTE' : control.route === 'finance' ? 'FINANCEIRO PENDENTE' : 'COMERCIAL PENDENTE';
  const key = 'handoff/' + context.correlation;
  if (!rememberOnce(recentHandoffs, key, DAY)) return 'duplicate';
  const messages = details.map(detail => [
    heading + ' — ' + control.category.toUpperCase(), 'Aluno: ' + (safeLine(name, 90) || 'Não informado'),
    'Canal de origem: ' + channel, 'Link para contato: ' + contact, detail,
  ].join('\n'));
  if (PROVIDER === 'meta' && !notificationWindow(destination)) {
    if (!env.HANDOFF_TEMPLATE_NAME) return 'template_required';
    const destinationKey = comparePhone(destination);
    const queue = waitingNotifications.get(destinationKey) || [];
    if (queue.length >= 20) return 'queue_full';
    const notification = { from, key, messages, expires: Date.now() + DAY, next: 0 };
    queue.push(notification);
    waitingNotifications.set(destinationKey, queue);
    if (queue.length === 1) {
      const result = await sendText(from, destination, '', key, env.HANDOFF_TEMPLATE_NAME);
      if (!result.ok) return 'template_failed';
    }
    return 'queued';
  }
  return await deliverNotification(destination, { from, key, messages, next: 0 }) ? 'accepted' : 'failed';
}

async function deliverNotification(destination, notification) {
  while (notification.next < notification.messages.length) {
    if (PROVIDER === 'meta' && !notificationWindow(destination)) return false;
    const index = notification.next;
    if (supabaseEnabled) await relayState.fence();
    const result = await sendText(notification.from, destination, notification.messages[index], notification.key + '/' + index);
    if (!result.ok) return false;
    notification.next++;
  }
  return true;
}

const notificationFlushes = new Set();
async function flushNotifications(destination) {
  const key = comparePhone(destination);
  const queue = waitingNotifications.get(key);
  if (!queue?.length || notificationFlushes.has(key)) return;
  notificationFlushes.add(key);
  try {
    while (queue.length) {
      const notification = queue[0];
      if (notification.expires > Date.now()) {
        if (!await deliverNotification(destination, notification)) break;
        log('handoff_delivered', { channel: 'whatsapp', correlation: notification.key });
      }
      queue.shift();
    }
    if (!queue.length) waitingNotifications.delete(key);
  } catch {
    log('handoff_delivery_error', { channel: 'whatsapp' });
  } finally {
    notificationFlushes.delete(key);
  }
}

async function handleHandoff(req, res) {
  if (
    !HANDOFF_SECRET ||
    !secretMatches(req.headers['x-relay-token'], HANDOFF_SECRET)
  ) {
    return json(res, 401, {
      ok: false,
      error: 'unauthorized',
    });
  }

  if (!HANDOFF_ENABLED) {
    return json(res, 403, {
      ok: false,
      error: 'handoffs_disabled',
    });
  }

  let p;

  try {
    p = JSON.parse(
      (await readBody(req, 25000)).toString('utf8')
    );
  } catch {
    return json(res, 400, {
      ok: false,
      error: 'invalid_json',
    });
  }

  if (!p || typeof p !== 'object' || Array.isArray(p)) return json(res, 400, { ok: false });
  const kind = p.kind;

  if (!['lead', 'followup', 'support'].includes(kind)) {
    return json(res, 400, {
      ok: false,
      error: 'invalid_kind',
    });
  }

  if (!p.requestId || !p.name || !p.phone) {
    return json(res, 400, {
      ok: false,
      error: 'missing_required_fields',
    });
  }

  if (
    (kind === 'support' || kind === 'lead') &&
    p.confirmed !== true
  ) {
    return json(res, 400, {
      ok: false,
      error: 'not_confirmed',
    });
  }

  if (kind === 'followup' && p.optInFollowup !== true) {
    return json(res, 400, {
      ok: false,
      error: 'followup_without_optin',
    });
  }

  const from = digits(env.WHATSAPP_FROM);

  if (!from) {
    return json(res, 500, {
      ok: false,
      error: 'WHATSAPP_FROM_missing',
    });
  }

  const to = handoffDestination(kind === 'support' ? 'support' : 'commercial', from);

  if (!to) {
    return json(res, 422, {
      ok: false,
      error: 'destination_missing',
    });
  }

  if (equalPhone(from, to)) {
    return json(res, 422, {
      ok: false,
      error: 'cannot_send_to_same_number',
    });
  }

  if (!ALLOW_ALL && !NOTIFICATION_DRY_RUN && !equalPhone(to, HANDOFF_TEST_TO)) {
    return json(res, 403, {
      ok: false,
      error: 'test_destination_required',
    });
  }

  const msg = buildHandoffMessage(
    {
      ...p,
      status: kind === 'followup'
        ? 'Lead para follow-up (contato autorizado)'
        : p.status,
    },
    kind === 'followup' ? 'lead' : kind
  );

  const key = `${kind}:${digits(p.phone)}:${safeLine(p.requestId, 120)}`;

  if (NOTIFICATION_DRY_RUN) {
    return json(res, 200, {
      ok: true,
      dryRun: true,
      destinationMasked: `***${to.slice(-4)}`,
      kind,
      summaryLength: msg.length,
    });
  }

  if (PROVIDER === 'meta') {
    if (!notificationWindow(to)) {
      return json(res, 422, {
        ok: false,
        error: 'meta_approved_template_required',
      });
    }
  }

  if (!rememberOnce(recentHandoffs, key, 24 * 60 * 60 * 1000)) {
    return json(res, 200, {
      ok: true,
      duplicate: true,
    });
  }

  if (supabaseEnabled) await relayState.fence();
  const result = await sendText(
    from,
    to,
    msg,
    `handoff/${key}`
  );

  if (result.ok) {
    return json(res, 201, {
      ok: true,
      accepted: true,
      kind,
    });
  }

  return json(res, result.indeterminate ? 202 : 502, {
    ok: false,
    status: result.status,
    indeterminate: !!result.indeterminate,
    error: 'delivery_not_confirmed',
  });
}

async function handleMetaWebhook(req, res, channel) {
  const url = new URL(req.url, 'http://localhost');
  const instagramChannel = channel === 'instagram';
  const verifyToken = instagramChannel ? (env.INSTAGRAM_VERIFY_TOKEN || META_VERIFY_TOKEN) : META_VERIFY_TOKEN;
  const appSecret = instagramChannel ? (env.INSTAGRAM_APP_SECRET || META_APP_SECRET) : META_APP_SECRET;

  if (req.method === 'GET') {
    const mode = url.searchParams.get('hub.mode');
    const token = url.searchParams.get('hub.verify_token');
    const challenge = url.searchParams.get('hub.challenge');

    if (
      verifyToken &&
      mode === 'subscribe' &&
      challenge !== null &&
      secretMatches(token, verifyToken)
    ) {
      log('webhook_verified', { channel });

      res.writeHead(200, {
        'Content-Type': 'text/plain',
      });

      return res.end(challenge);
    }

    return json(res, 403, { ok: false });
  }

  if (req.method !== 'POST') {
    return json(res, 405, { ok: false });
  }

  let raw;

  try {
    raw = await readBody(req, 1024 * 1024);
  } catch {
    return json(res, 413, { ok: false });
  }

  if (!appSecret) {
    return json(res, 503, {
      ok: false,
      error: 'missing_meta_app_secret',
    });
  }

  if (
    !verifySignature(
      raw,
      req.headers['x-hub-signature-256'],
      appSecret
    )
  ) {
    log('webhook_invalid_signature', { channel });

    return json(res, 401, {
      ok: false,
      error: 'invalid_signature',
    });
  }

  let payload;

  try {
    payload = JSON.parse(raw.toString('utf8'));
  } catch {
    return json(res, 400, {
      ok: false,
      error: 'invalid_json',
    });
  }

  if (supabaseEnabled && !relayState.healthy) {
    log('webhook_retry_required', { channel, reason: 'writer_unavailable' });
    return json(res, 503, { ok: false });
  }
  try {
    if (instagramChannel) {
      await receiveInstagram(payload);
    } else if (PROVIDER === 'meta') {
      await receiveWhatsApp(payload);
    }
  } catch (error) {
    if (error.message !== 'relay_state_write_failed') throw error;
    log('queue_storage_error', { channel, operation: 'accept_webhook' });
    return json(res, 503, { ok: false });
  }
  return json(res, 200, { ok: true });
}

function recordIncoming(key, timestamp) {
  if (timestamp) lastIncoming.set(key, Math.max(lastIncoming.get(key) || 0, timestamp));
}

async function receiveWhatsApp(payload) {
  if (payload?.object !== 'whatsapp_business_account') return;
  for (const entry of payload.entry || []) {
    for (const change of entry.changes || []) {
      const value = change.value || {};
      const account = value.metadata || {};
      if (!META_PHONE_NUMBER_ID || String(account.phone_number_id) !== META_PHONE_NUMBER_ID) continue;
      const keyFor = sender => conversationKey('whatsapp', account.phone_number_id, sender);
      if (change.field === 'smb_message_echoes' && geminiV23) {
        for (const echo of value.message_echoes || []) {
          const to = digits(echo.to);
          const timestamp = safeTimestamp(Number(echo.timestamp) * 1000);
          if (!to || !echo.id || !timestamp || !equalPhone(to, TEST_PHONE) ||
              !equalPhone(echo.from, account.display_phone_number)) continue;
          const key = keyFor(to);
          const event = { channel: 'whatsapp', account, data: { from: to, timestamp, message_id: echo.id } };
          const text = geminiFixture({ data: { type: echo.type, text: echo.text } });
          const reference = echo.context?.id ? idempotencyKey(echo.context.id) : undefined;
          const sessionKey = pauseKey(JSON.stringify(['gemini-fixtures', key]));
          let statusChanges;
          const seen = await relayState.recordHuman(key, sessionKey, eventId(event), event, text,
            previous => {
              // Delayed echoes must not act on a summary updated after the human sent the message.
              if (previous?.updatedAt && timestamp + 1000 < previous.updatedAt) return previous;
              const next = humanDemandProgress(previous, text, reference, timestamp);
              if (next !== previous) {
                statusChanges = { version: next.version,
                  resolved: next.items.filter((item, index) => item.status === 'resolved' &&
                    previous.items[index]?.status !== 'resolved').length,
                  open: next.items.filter(item => !['resolved', 'cancelled'].includes(item.status)).length };
              }
              return next;
            });
          if (seen) {
            const active = processing.get(key);
            if (active && relayState.humanActive(key)) active.cancelled = true;
            log('manual_whatsapp_echo', { conversation: idempotencyKey(key), correlation: idempotencyKey(echo.id),
              fixture: !!text, type: echo.type, hasReference: !!reference, ...(statusChanges || {}) });
          }
        }
        continue;
      }
      if (change.field !== 'messages') continue;
      for (const status of value.statuses || []) {
        log('delivery_status', { channel: 'whatsapp', correlation: idempotencyKey(status.id), status: status.status });
      }
      for (const message of value.messages || []) {
        const sender = digits(message.from);
        if (!sender || !message.id) continue;
        const timestamp = safeTimestamp(Number(message.timestamp) * 1000);
        recordIncoming(keyFor(sender), timestamp);
        if (message.type === 'text' && timestamp && notificationWindow(sender)) void flushNotifications(sender);
        log('message_received', { channel: 'whatsapp', correlation: idempotencyKey(message.id), type: message.type });
        if (!['text', 'audio', 'image', 'interactive', 'button', ...(geminiV23 ? ['video', 'document'] : [])].includes(message.type)) continue;
        const attachment = ['audio', 'image', 'video', 'document'].includes(message.type) ? message[message.type] : undefined;
        const contact = (value.contacts || []).find(item => equalPhone(item.wa_id, sender));
        await enqueueIncoming({
          account,
          data: {
            type: message.type, from: sender, message_id: message.id, timestamp,
            contact_name: contact?.profile?.name || '',
            text: { body: message.text?.body || attachment?.caption ||
              message.interactive?.button_reply?.title || message.interactive?.list_reply?.title || message.button?.text },
            media: attachment?.id ? [{ type: message.type, id: attachment.id, mime: attachment.mime_type }] : [],
          },
        });
      }
    }
  }
}

function instagramDiagnosticActive() {
  return !IG_ALLOW_ALL && !diagnosticMatched && Date.now() < diagnosticDeadline &&
    /^[a-z0-9_.]{1,30}$/.test(diagnosticUsername);
}

async function diagnoseInstagramSender(sender, timestamp) {
  if (!instagramDiagnosticActive() || diagnosticBusy || !timestamp ||
      Date.now() - timestamp > 120000 || diagnosticAttempted.has(sender) || diagnosticAttempted.size >= 5) return;
  diagnosticAttempted.add(sender);
  diagnosticBusy = true;
  try {
    const profile = await instagram(encodeURIComponent(sender) + '?fields=username');
    if (profile?.username?.toLowerCase() === diagnosticUsername && instagramDiagnosticActive()) {
      diagnosticMatched = true;
      log('instagram_test_sender_verified', { channel: 'instagram', senderId: sender });
    }
  } catch {
    log('instagram_test_sender_lookup_failed', { channel: 'instagram' });
  } finally {
    diagnosticBusy = false;
  }
}

async function receiveInstagram(payload) {
  if (payload?.object !== 'instagram' || !IG_ID || !IG_TOKEN) return;
  for (const entry of payload.entry || []) {
    if (String(entry.id) !== IG_ID) continue;
    const events = [...(entry.messaging || []), ...(entry.changes || [])
      .filter(change => ['messages', 'messaging_seen', 'message_reactions'].includes(change.field))
      .map(change => change.value)];
    for (const event of events) {
      const sender = String(event?.sender?.id || '');
      const recipient = String(event?.recipient?.id || '');
      const message = event?.message;
      if (event?.read || event?.seen) {
        log('delivery_status', { channel: 'instagram', status: 'seen', correlation: idempotencyKey(event.read?.mid || event.seen?.mid) });
      }
      if (!message?.mid || message.is_deleted || message.is_unsupported) continue;
      if (recipient !== IG_ID || sender === IG_ID || !/^\d+$/.test(sender) ||
          message.is_echo || message.is_self || message.is_self_reply || event.reaction) continue;
      const timestamp = safeTimestamp(Number(event.timestamp));
      if (instagramDiagnosticActive() && message.text?.trim() === diagnosticText) {
        void diagnoseInstagramSender(sender, timestamp);
        log('message_ignored', { channel: 'instagram', correlation: idempotencyKey(message.mid), reason: 'diagnostic_probe' });
        continue;
      }
      if (!IG_ALLOW_ALL && !IG_TEST_USERS.has(sender)) {
        log('message_ignored', { channel: 'instagram', correlation: idempotencyKey(message.mid), reason: 'outside_test_allowlist' });
        continue;
      }
      const media = (message.attachments || []).filter(item =>
        ['audio', 'image', ...(geminiV23 ? ['video', 'file'] : [])].includes(item.type) &&
        typeof item.payload?.url === 'string' && !(useOpenAIDirect && /\.gif(?:[?#]|$)/iu.test(item.payload.url)))
        .map(item => ({ type: item.type, url: item.payload.url }));
      recordIncoming(conversationKey('instagram', IG_ID, sender), timestamp);
      log('message_received', { channel: 'instagram', correlation: idempotencyKey(message.mid), type: message.reply_to?.story ? 'story_reply' : 'direct' });
      await enqueueIncoming({
        channel: 'instagram',
        account: { phone_number_id: IG_ID },
        data: { type: media.length ? 'media' : 'text', from: sender, message_id: message.mid,
          timestamp, text: { body: message.text }, media, story: !!message.reply_to?.story },
      });
    }
  }
}

async function handlePause(req, res) {
  if (!env.CONVERSATION_ADMIN_TOKEN ||
      !secretMatches(req.headers['x-relay-token'], env.CONVERSATION_ADMIN_TOKEN)) {
    return json(res, 401, { ok: false });
  }
  let data;
  try {
    data = JSON.parse((await readBody(req)).toString('utf8'));
  } catch {
    return json(res, 400, { ok: false });
  }
  const { channel, contact, action, durationMs, accountId } = data || {};
  const account = channel === 'instagram' ? IG_ID : META_PHONE_NUMBER_ID || accountId;
  if (!['instagram', 'whatsapp'].includes(channel) || !account || !/^\d+$/.test(String(contact)) ||
      !['pause', 'resume', 'status'].includes(action) ||
      (durationMs !== undefined && (!Number.isSafeInteger(durationMs) || durationMs < 0 || durationMs > 7 * DAY))) {
    return json(res, 400, { ok: false });
  }
  if (supabaseEnabled && !relayState.healthy) return json(res, 503, { ok: false });
  const key = conversationKey(channel, account, String(contact));
  if (action === 'resume') {
    const active = processing.get(key);
    if (active) active.cancelled = true;
    const id = pauseKey(key);
    const previous = pauses.get(id);
    if (supabaseEnabled) await relayState.setPause(id);
    pauses.delete(id);
    if (!savePauses() && previous) pauses.set(id, previous);
    log('conversation_resumed', { channel, conversation: idempotencyKey(key) });
  } else if (action === 'pause') {
    await pause(key, durationMs);
  }
  if (!pauseStorageHealthy) return json(res, 503, { ok: false, error: 'pause_storage_error' });
  const paused = isPaused(key);
  const until = paused ? pauses.get(pauseKey(key)) : undefined;
  return json(res, 200, { ok: true, paused, indefinite: until === Infinity,
    until: Number.isFinite(until) ? new Date(until).toISOString() : null });
}

function restorePending() {
  for (const row of relayState.events.values()) {
    if (!row.event || row.expires <= Date.now()) continue;
    const { channel, account, data } = row.event;
    const accountId = String(account.phone_number_id);
    // Restored events must still belong to the current channel account.
    if ((channel === 'instagram' && (!IG_TOKEN || accountId !== IG_ID)) ||
        (channel === 'whatsapp' && PROVIDER === 'meta' && accountId !== META_PHONE_NUMBER_ID)) continue;
    recordIncoming(conversationKey(channel, accountId, data.from), data.timestamp);
    void enqueueIncoming(row.event, row.due).catch(() => log('queue_storage_error', { operation: 'restore_pending' }));
  }
}

function stopPending() {
  for (const entry of pending.values()) clearTimeout(entry.timer);
  pending.clear();
  for (const active of processing.values()) active.cancelled = true;
}

let leaseTimer;
if (supabaseEnabled) {
  relayState.onAcquired = () => {
    sessions.clear();
    for (const [key, session] of relayState.sessions) sessions.set(key, session);
    pauses.clear();
    for (const [key, expiry] of relayState.pauses) pauses.set(key, expiry);
    lastIncoming.clear();
    restorePending();
  };
  relayState.onLost = stopPending;
  const maintain = () => relayState.maintain().catch(() => {});
  leaseTimer = setInterval(maintain, 5000).unref();
  await maintain();
} else {
  restorePending();
}

// Expire in-memory identifiers and sessions even when a contact never returns.
const cleanup = setInterval(async () => {
  const now = Date.now();
  if (!supabaseEnabled || relayState.healthy) {
    try {
      await relayState.prune();
      if (supabaseEnabled) {
        for (const key of sessions.keys()) if (!relayState.sessions.has(key)) sessions.delete(key);
      }
    } catch {
      log('queue_storage_error', { operation: 'prune' });
    }
  }
  for (const map of [recentHandoffs, audioHints, pauses]) {
    for (const [key, expires] of map) if (expires <= now) map.delete(key);
  }
  for (const [key, timestamp] of lastIncoming) if (!withinWindow(timestamp)) lastIncoming.delete(key);
  for (const [key, queue] of waitingNotifications) {
    if (notificationFlushes.has(key)) continue;
    while (queue[0]?.expires <= now) queue.shift();
    if (!queue.length) waitingNotifications.delete(key);
  }
  if (!durableSessions) {
    for (const [key, session] of sessions) if (session.until <= now) sessions.delete(key);
  }
}, 60000).unref();

export const server = createServer(async (req, res) => {
  try {
    const pathname = new URL(
      req.url,
      'http://localhost'
    ).pathname;

    if (req.method === 'GET' && pathname === '/') {
      return json(res, 200, {
        service: 'relay',
        version: 4,
        integrations: {
          whatsapp: PROVIDER === 'meta' ? !!(META_ACCESS_TOKEN && META_PHONE_NUMBER_ID && META_APP_SECRET && META_VERIFY_TOKEN) : !!(API_KEY && WEBHOOK_SECRET),
          instagram: !!(IG_TOKEN && IG_ID && (env.INSTAGRAM_APP_SECRET || META_APP_SECRET) && (env.INSTAGRAM_VERIFY_TOKEN || META_VERIFY_TOKEN)),
          instagramTestOnly: !IG_ALLOW_ALL,
          typebot: !!(TYPEBOT_API && TYPEBOT_ID),
          aiProvider,
          ...(useDirectAI ? { aiModel: directModel, aiPromptSource: geminiPromptInStorage ? 'supabase' : 'environment', selectiveMedia } : {}),
          ...(useGemini ? { geminiPromptSource: geminiPromptInStorage ? 'supabase' : 'environment' } : {}),
          ...(useDirectAI ? { geminiV22, geminiV23, geminiV32, structuredDemands } : {}),
          media: !useDirectAI && !!env.OPENAI_API_KEY,
          ffmpeg: !!ffmpeg,
          pauseAdmin: !!env.CONVERSATION_ADMIN_TOKEN,
          pausePersistence: supabaseEnabled ? relayState.healthy : !!pauseFile && pauseStorageHealthy,
          sessionPersistence: supabaseEnabled ? relayState.healthy :
            durableSessions && sessionStorageHealthy && (!queueStatePath || relayState.healthy),
          queuePersistence: !!(queueStatePath || supabaseEnabled) && relayState.healthy,
          storageBackend: supabaseEnabled ? 'supabase' : (queueStatePath ? 'file' : 'memory'),
          instagramTestDiagnostic: instagramDiagnosticActive(),
        },
        provider: PROVIDER,
        testOnly: !ALLOW_ALL,
        testPhoneConfigured: !!TEST_PHONE,
        debounceMs: DEBOUNCE_MS,
        handoffsEnabled: HANDOFF_ENABLED,
        notificationDryRun: NOTIFICATION_DRY_RUN,
        metaConfigured: !!(
          META_ACCESS_TOKEN &&
          META_PHONE_NUMBER_ID &&
          META_VERIFY_TOKEN &&
          META_APP_SECRET
        ),
      });
    }

    if (pathname === '/webhook/meta' || pathname === '/webhook/instagram') {
      return await handleMetaWebhook(req, res, pathname.endsWith('/instagram') ? 'instagram' : 'whatsapp');
    }

    if (req.method === 'POST' && pathname === '/admin/conversation') {
      return await handlePause(req, res);
    }

    if (req.method === 'POST' && pathname === '/handoff') {
      return await handleHandoff(req, res);
    }

    if (req.method !== 'POST' || pathname !== '/webhook') {
      return json(res, 404, { ok: false });
    }

    if (PROVIDER !== 'zapclaw') {
      return json(res, 200, {
        ok: true,
        ignored: true,
      });
    }

    let raw;

    try {
      raw = await readBody(req, 1024 * 1024);
    } catch {
      return json(res, 413, { ok: false });
    }

    if (
      !verifySignature(
        raw,
        req.headers['x-zapclaw-signature'],
        WEBHOOK_SECRET
      )
    ) {
      return json(res, 401, {
        ok: false,
        error: 'invalid_signature',
      });
    }

    let event;

    try {
      event = JSON.parse(raw.toString('utf8'));
    } catch {
      return json(res, 400, { ok: false });
    }

    if (
      event.event === 'message.received' &&
      event.data?.type === 'text' &&
      event.account
    ) {
      await enqueueIncoming(event);
    }
    return json(res, 200, { ok: true });
  } catch (err) {
    log('server_error', { type: err.name });

    if (!res.headersSent) {
      return json(res, err.message === 'relay_state_write_failed' ? 503 : 500, { ok: false });
    }

    if (!res.writableEnded) res.end();
  }
}).listen(PORT, '0.0.0.0', () => {
  log('relay_v4_ready', {
    provider: PROVIDER,
    testOnly: !ALLOW_ALL,
    debounceMs: DEBOUNCE_MS,
    handoffsEnabled: HANDOFF_ENABLED,
    notificationDryRun: NOTIFICATION_DRY_RUN,
  });
});

server.once('close', () => {
  shuttingDown = true;
  clearInterval(cleanup);
  clearInterval(leaseTimer);
  stopPending();
  if (!processing.size) {
    writer?.close();
    if (supabaseEnabled) void relayState.close();
  }
});

if (supabaseEnabled) {
  const shutdown = () => {
    shuttingDown = true;
    clearInterval(leaseTimer);
    stopPending();
    server.close();
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  server.once('close', () => {
    process.removeListener('SIGTERM', shutdown);
    process.removeListener('SIGINT', shutdown);
  });
}
