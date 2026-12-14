import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { interpretSelectiveMedia } from '../media.mjs';

const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
const available = spawnSync(ffmpeg, ['-version'], { stdio: 'ignore' }).status === 0;

test('arquivos fictícios passam pelo FFmpeg e só chegam à API depois da reserva', { skip: !available }, async t => {
  const make = args => execFileSync(ffmpeg, ['-nostdin', '-v', 'error', ...args, 'pipe:1'], { maxBuffer: 8_000_000 });
  const jpeg = make(['-f', 'lavfi', '-i', 'color=orange:s=1200x800', '-frames:v', '1', '-threads', '1', '-f', 'mjpeg']);
  const audio = seconds => make(['-f', 'lavfi', '-i', 'sine=frequency=300:sample_rate=16000', '-t', String(seconds), '-f', 'wav']);
  const wav = audio(1);
  const long = audio(121);
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const effects = [];
  globalThis.fetch = async (request, options) => {
    const target = new URL(request);
    if (target.hostname === 'lookaside.fbsbx.com') {
      const path = target.pathname;
      if (path === '/oversized') return new Response(jpeg, { headers: {
        'content-type': 'image/jpeg', 'content-length': '5000001',
      } });
      return new Response(path === '/image' ? jpeg : path === '/long' ? long : wav,
        { headers: { 'content-type': path === '/image' ? 'image/jpeg' : 'audio/wav' } });
    }
    assert.equal(target.origin, 'https://api.openai.com');
    assert.equal(effects.at(-1), 'reserved');
    effects.push(target.pathname);
    if (target.pathname.endsWith('/transcriptions')) {
      assert.equal(options.body.get('model'), 'gpt-4o-mini-transcribe');
      return Response.json({ text: 'Quero ajuda com meu treino fictício.' });
    }
    const requestBody = JSON.parse(options.body);
    assert.equal(requestBody.store, false);
    assert.match(requestBody.input[0].content[1].image_url, /^data:image\/jpeg;base64,/);
    return Response.json({ status: 'completed', usage: { input_tokens: 100, output_tokens: 40 },
      output: [{ content: [{ type: 'output_text', text: 'Imagem fictícia em tons de laranja.' }] }] });
  };
  const config = { apiKey: 'fake', canProcess: () => true,
    reserve: async (amount, seconds) => {
      assert.ok(amount > 0);
      assert.ok(seconds === undefined || seconds === 1);
      effects.push('reserved');
      return { amount };
    },
    settle: async () => effects.push('settled'),
  };
  const attachment = (type, path) => ({ type, url: 'https://lookaside.fbsbx.com/' + path });
  assert.match(await interpretSelectiveMedia(attachment('image', 'image'), config), /laranja/);
  assert.match(await interpretSelectiveMedia(attachment('audio', 'audio'), config), /treino/);
  await assert.rejects(interpretSelectiveMedia(attachment('audio', 'long'), config), /audio_duration_limit/);
  await assert.rejects(interpretSelectiveMedia(attachment('image', 'oversized'), config), /media_download_failed/);
  await assert.rejects(interpretSelectiveMedia(attachment('image', 'image'), {
    ...config, reserve: async () => ({ blocked: 'budget_daily' }),
  }), /media_limit_or_superseded/);
  assert.deepEqual(effects, ['reserved', '/v1/responses', 'settled', 'reserved', '/v1/audio/transcriptions']);
});
