import assert from 'node:assert/strict';
import test from 'node:test';
import { handleRequest } from '../src/api.ts';
import { MAX_BODY_BYTES, MAX_INPUT_CHARS, validateSpeech } from '../src/request.ts';

function environment(key: string | undefined = 'local-test-key') {
  const calls: Array<{ name: string; request: Request }> = [];
  let name = '';
  const env = {
    TTS_API_KEY: key,
    TTS_ENGINE: {
      idFromName(value: string) { name = value; return value; },
      get() { return { async fetch(request: Request) {
        calls.push({ name, request });
        return new Response(new Uint8Array([1, 2]), { headers: { 'Content-Type': 'audio/wav' } });
      } }; },
    },
  };
  return { env, calls };
}

function request(body: unknown, headers: Record<string, string> = {}) {
  return new Request('https://api.test/v1/audio/speech', { method: 'POST',
    headers: { 'Authorization': 'Bearer local-test-key', 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body) });
}

test('valid requests forward normalized parameters, without forwarding client credentials', async () => {
  const { env, calls } = environment();
  const response = await handleRequest(request({ input: '  ＡＩの声です。  ' }), env as never);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store, no-transform');
  assert.ok(response.headers.get('X-Request-Id'));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'tts-v1:0');
  assert.equal(calls[0].request.headers.get('Authorization'), null);
  assert.deepEqual(await calls[0].request.json(), {
    model: 'chibi-tts', reader_model: 'chibi-yomi', input: 'AIの声です。', voice: 'mio', speed: 1, response_format: 'wav', stream_format: 'audio',
    pitch_shift: 0, pitch_range: 1, seed: 0, max_audio_seconds: 30, skip_unreadable: false, include_metadata: false, include_stages: false, peak: 0.99, seed_mode: 'fixed',
  });
});

test('wrong credentials and missing configuration never invoke inference', async () => {
  for (const [key, authorization, status] of [['local-test-key', 'Bearer incorrect', 401], ['', 'Bearer local-test-key', 503]]) {
    const { env, calls } = environment(String(key));
    const response = await handleRequest(request({ input: 'こんにちは。' }, { Authorization: String(authorization) }), env as never);
    assert.equal(response.status, status);
    assert.equal(calls.length, 0);
    const body = await response.json();
    assert.ok(body.error.code);
    assert.ok(!JSON.stringify(body).includes('local-test-key'));
  }
});

test('invalid parameters are rejected before invoking the DO', async () => {
  const bodies = [null, [], {}, { input: '' }, { input: 'あ'.repeat(MAX_INPUT_CHARS + 1) },
    { input: '㍿'.repeat(Math.floor(MAX_INPUT_CHARS / 4) + 1) }, { input: 'こんにちは\u0000' }, { input: 'こんにちは', model: null },
    { input: 'こんにちは', voice: 'alloy' }, { input: 'こんにちは', voice: null },
    { input: 'こんにちは', response_format: 'mp3' }, { input: 'こんにちは', speed: null },
    { input: 'こんにちは', speed: 0.1 }, { input: 'こんにちは', speed: '1' },
    { input: 'こんにちは', instructions: 'whisper' },
    { input: 'こんにちは', stream_format: null }, { input: 'こんにちは', stream_format: 'json' },
    { input: 'こんにちは', stream_format: 'sse', response_format: 'wav' }];
  for (const body of bodies) {
    const { env, calls } = environment();
    const response = await handleRequest(request(body), env as never);
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal(calls.length, 0);
  }
});

test('SSE parameters and downstream streams pass through the ordinary Worker', async () => {
  let canceled = false;
  let forwarded: Request | undefined;
  const env = {
    TTS_API_KEY: 'local-test-key',
    TTS_ENGINE: {
      idFromName() { return 'tts-v1:0'; },
      get() { return { async fetch(internal: Request) {
        forwarded = internal;
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array([1, 2]));
          },
          cancel() { canceled = true; },
        });
        return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
      } }; },
    },
  };
  const response = await handleRequest(request({ input: 'こんにちは。', response_format: 'pcm', stream_format: 'sse' }), env as never);
  assert.equal(response.headers.get('Content-Type'), 'text/event-stream');
  assert.equal(response.headers.get('Content-Length'), null);
  assert.equal((await forwarded!.json()).stream_format, 'sse');
  const reader = response.body!.getReader();
  assert.deepEqual((await reader.read()).value, new Uint8Array([1, 2]));
  await reader.cancel();
  assert.equal(canceled, true);
});

test('both bounds of speed and the raw character limit are supported', () => {
  assert.equal(validateSpeech({ input: 'あ'.repeat(MAX_INPUT_CHARS), speed: 0.25 }).speed, 0.25);
  assert.equal(validateSpeech({ input: 'こんにちは', speed: 4, response_format: 'pcm' }).response_format, 'pcm');
});

test('oversized bodies, including a forged small Content-Length, are rejected', async () => {
  for (const headers of [{}, { 'Content-Length': '1' }, { 'Content-Length': String(MAX_BODY_BYTES + 1) }]) {
    const { env, calls } = environment();
    const response = await handleRequest(request({ input: 'a'.repeat(MAX_BODY_BYTES) }, headers), env as never);
    assert.equal(response.status, 413);
    assert.equal(calls.length, 0);
  }
});

test('malformed JSON and unsupported content types return structured errors', async () => {
  const { env, calls } = environment();
  const malformed = request({ input: 'こんにちは' });
  const response = await handleRequest(new Request(malformed, { body: '{broken' }), env as never);
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.code, 'invalid_json');
  assert.equal((await handleRequest(request({}, { 'Content-Type': 'text/plain' }), env as never)).status, 415);
  assert.equal(calls.length, 0);
});

test('liveness remains available without a configured key and methods advertise the correct Allow header', async () => {
  const { env, calls } = environment('');
  assert.equal((await handleRequest(new Request('https://api.test/health'), env as never)).status, 200);
  assert.equal((await handleRequest(new Request('https://api.test/missing'), env as never)).status, 404);
  const authorized = environment();
  const speech = await handleRequest(new Request('https://api.test/v1/audio/speech', { headers: { Authorization: 'Bearer local-test-key' } }), authorized.env as never);
  assert.equal(speech.status, 405);
  assert.equal(speech.headers.get('Allow'), 'POST');
  const models = await handleRequest(new Request('https://api.test/v1/models', { method: 'POST', headers: { Authorization: 'Bearer local-test-key' } }), authorized.env as never);
  assert.equal(models.status, 405);
  assert.equal(models.headers.get('Allow'), 'GET');
  assert.equal(calls.length, 0);
});


test('advanced synthesis parameters validate before inference', () => {
  const request = validateSpeech({ input: '橋を渡る。', speed: 0.25, pitch_shift: -0.1, pitch_range: 3, seed: 0xffffffff,
    model: 'chibi-tts:int8', reader_model: 'chibi-yomi:int8', dictionary: { review: 'レビュー' }, reading: "ハシ'オ/ワタル", max_audio_seconds: 120 });
  assert.equal(request.seed, 0xffffffff);
  for (const parameters of [{ seed: -1 }, { seed: 0.5 }, { pitch_range: 4 }, { pitch_shift: Infinity },
    { dictionary: { 日本: 'ニホン' } }, { reading: 'latin' }, { skip_unreadable: 'true' }, { include_metadata: true }, { pitch_shift: 1e100 }, { phase_noise: 1e100 }, { noise: [1e100] }]) {
    assert.throws(() => validateSpeech({ input: 'こんにちは。', ...parameters }));
  }
});
