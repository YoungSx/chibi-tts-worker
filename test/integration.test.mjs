import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { mkdtemp, readFile, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { Speaker, limitPeak } from 'chibi-runtime/tts';
import { finished, sentences } from '../node_modules/chibi-runtime/js/frontend.js';
import * as tts from '../node_modules/chibi-runtime/dist/tts/web/simd/chibi_tts.js';
import * as yomi from '../node_modules/chibi-runtime/dist/yomi/web/simd/chibi_yomi.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const KEY = 'integration-test-key';
const TEXT = '今日はいい天気ですね。';
let mf;
let reference;
const evidence = [];

function createRuntime(extra = {}) {
  return new Miniflare(convertV4MiniflareOptions({
    name: 'chibi-tts-api-test',
    modules: [
      { type: 'ESModule', path: path.join(root, 'dist/index.js') },
      ...readdirSync(path.join(root, 'dist')).filter((name) => name.endsWith('.wasm'))
        .map((name) => ({ type: 'CompiledWasm', path: path.join(root, 'dist', name) })),
    ],
    modulesRoot: path.join(root, 'dist'),
    compatibilityDate: '2026-12-16',
    durableObjects: { TTS_ENGINE: { className: 'TtsEngine', useSQLite: true } },
    bindings: { TTS_API_KEY: KEY, TTS_SHARDS: '1', TTS_DAILY_REQUESTS_PER_SHARD: '1000', ...extra.bindings },
    assets: { directory: path.join(root, 'models'), binding: 'ASSETS', run_worker_first: ['/v1/*', '/health'],
      routerConfig: { has_user_worker: true } },
    ...(extra.resourcePersistencePath ? { resourcePersistencePath: extra.resourcePersistencePath } : {}),
  }));
}

function place(module, bytes) {
  const pointer = module.reserve(bytes.length);
  new Uint8Array(module.wasm_memory().buffer, pointer, bytes.length).set(bytes);
}

before(async () => {
  mf = createRuntime();
  await mf.ready;
  for (const [module, family] of [[tts, 'tts'], [yomi, 'yomi']]) {
    const wasm = await readFile(path.join(root, `node_modules/chibi-runtime/dist/${family}/web/simd/chibi_${family}_bg.wasm`));
    module.initSync({ module: new WebAssembly.Module(wasm) });
    place(module, await readFile(path.join(root, `models/chibi-${family}.gguf`)));
  }
  const chosen = yomi.Reader.from_reserved();
  chosen.set_dictionary(await readFile(path.join(root, 'models/words.tsv'), 'utf8'));
  reference = new Speaker(tts.Synthesizer.from_reserved(), chosen);
});

after(async () => {
  await mf?.dispose();
  await mkdir(path.join(root, 'test/output'), { recursive: true });
  await writeFile(path.join(root, 'test/output/results.json'), JSON.stringify(evidence, null, 2) + '\n');
});

async function speech(runtime, parameters, key = KEY) {
  return runtime.dispatchFetch('https://api.test/v1/audio/speech', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({ model: 'chibi-tts', input: TEXT, ...parameters }),
  });
}

function originalPcm(text, options) {
  const { audio, sampleRate } = reference.speak(text, options);
  return { pcm: pcmBytes(audio), sampleRate };
}

function pcmBytes(audio) {
  const pcm = Buffer.alloc(audio.length * 2);
  for (let i = 0; i < audio.length; i++) pcm.writeInt16LE(Math.round(audio[i] * 32767), i * 2);
  return pcm;
}

function streamingPcm(text, options) {
  const parts = sentences(finished(text)).flatMap((sentence) => reference.utterances(sentence));
  return Buffer.concat(parts.map((part) => {
    const audio = reference.synthesize(part, options);
    limitPeak(audio);
    return pcmBytes(audio);
  }));
}

async function* audioEvents(response) {
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Content-Type'), 'text/event-stream');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        pending += decoder.decode();
        assert.equal(pending, '', 'The SSE stream ended with an incomplete event.');
        break;
      }
      pending += decoder.decode(value, { stream: true });
      let end;
      while ((end = pending.indexOf('\n\n')) >= 0) {
        const lines = pending.slice(0, end).split('\n');
        pending = pending.slice(end + 2);
        const event = JSON.parse(lines.find((line) => line.startsWith('data: ')).slice(6));
        assert.equal(lines[0], `event: ${event.type}`);
        yield event;
      }
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}

test('both voices and speed control match upstream PCM byte for byte', async () => {
  for (const options of [{ voice: 'mio', speed: 1 }, { voice: 'yamato', speed: 1 }, { voice: 'mio', speed: 1.5 }]) {
    const expected = originalPcm(TEXT, options);
    const started = performance.now();
    const response = await speech(mf, options);
    const bytes = Buffer.from(await response.arrayBuffer());
    const wallMs = performance.now() - started;
    assert.equal(response.status, 200, bytes.toString());
    assert.equal(response.headers.get('Content-Type'), 'audio/wav');
    assert.equal(bytes.subarray(0, 4).toString(), 'RIFF');
    assert.equal(bytes.subarray(8, 12).toString(), 'WAVE');
    assert.equal(bytes.readUInt16LE(22), 1);
    assert.equal(bytes.readUInt32LE(24), 24000);
    assert.equal(bytes.readUInt16LE(34), 16);
    assert.equal(bytes.readUInt32LE(40), expected.pcm.length);
    assert.ok(expected.pcm.some((byte) => byte !== 0));
    assert.equal(Buffer.compare(bytes.subarray(44), expected.pcm), 0, 'WAV PCM differs from upstream.');
    const result = { ...options, status: response.status, samples: expected.pcm.length / 2,
      audioSeconds: expected.pcm.length / 2 / expected.sampleRate, wallMs,
      sha256: createHash('sha256').update(bytes).digest('hex'), upstreamPcmByteExact: true };
    evidence.push(result);
    await mkdir(path.join(root, 'test/output'), { recursive: true });
    await writeFile(path.join(root, `test/output/${options.voice}-${options.speed}.wav`), bytes);
  }
});

test('raw PCM and multiple sentences preserve all upstream samples', async () => {
  const input = 'おはようございます。今日はいい天気ですね。';
  const expected = originalPcm(input, { voice: 'yamato', speed: 1 });
  const response = await speech(mf, { input, voice: 'yamato', response_format: 'pcm' });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Content-Type'), 'audio/pcm');
  assert.equal(response.headers.get('X-Audio-Sample-Rate'), '24000');
  assert.equal(Buffer.compare(Buffer.from(await response.arrayBuffer()), expected.pcm), 0, 'PCM differs from upstream.');
});

test('complete PCM and streaming SSE preserve their upstream peak-limiting behavior', async () => {
  const input = 'おはようございます。今日はいい天気ですね。';
  for (const options of [{ voice: 'mio', speed: 1 }, { voice: 'yamato', speed: 1.5 }]) {
    const expected = streamingPcm(input, options);
    const pcmResponse = await speech(mf, { input, ...options, response_format: 'pcm' });
    assert.equal(pcmResponse.status, 200);
    const complete = originalPcm(input, options).pcm;
    assert.equal(Number(pcmResponse.headers.get('Content-Length')), complete.length);
    assert.equal(Number(pcmResponse.headers.get('X-Audio-Duration')), Number((complete.length / 2 / 24000).toFixed(6)));
    assert.equal(Buffer.compare(Buffer.from(await pcmResponse.arrayBuffer()), complete), 0, 'Complete PCM differs from upstream.');

    const started = performance.now();
    const response = await speech(mf, { input, ...options, response_format: 'pcm', stream_format: 'sse' });
    const packets = [];
    let firstAudioMs;
    let completedMs;
    let completion;
    for await (const event of audioEvents(response)) {
      if (event.type === 'speech.audio.delta') {
        assert.equal(completion, undefined);
        firstAudioMs ??= performance.now() - started;
        const packet = Buffer.from(event.audio, 'base64');
        assert.ok(packet.length > 0 && packet.length <= 4800 && packet.length % 2 === 0);
        packets.push(packet);
      } else {
        assert.equal(event.type, 'speech.audio.done');
        assert.equal(completion, undefined);
        completion = event;
        completedMs = performance.now() - started;
      }
    }
    assert.ok(packets.length > 1);
    assert.ok(firstAudioMs < completedMs);
    assert.equal(Buffer.compare(Buffer.concat(packets), expected), 0, 'Streamed PCM differs from upstream.');
    assert.equal(completion.samples, expected.length / 2);
    assert.equal(completion.sample_rate, 24000);
    assert.equal(completion.audio_duration, expected.length / 2 / 24000);
    evidence.push({ ...options, streamFormat: 'sse', samples: completion.samples,
      firstAudioMs, completedMs, packets: packets.length, upstreamPerUtterancePcmByteExact: true });
  }
});

test('late synthesis failures send an SSE error and reject complete PCM before audio starts', async () => {
  const input = 'こんにちは。\nΩ。';
  const sse = await speech(mf, { input, response_format: 'pcm', stream_format: 'sse' });
  const events = [];
  for await (const event of audioEvents(sse)) events.push(event);
  assert.equal(events[0].type, 'speech.audio.delta');
  assert.equal(events.at(-1).type, 'error');
  assert.equal(events.at(-1).error.code, 'unreadable_input');
  assert.ok(!events.some((event) => event.type === 'speech.audio.done'));

  const raw = await speech(mf, { input, response_format: 'pcm' });
  assert.equal(raw.status, 422);
  assert.equal(raw.headers.get('Content-Type'), 'application/json');
  assert.equal((await raw.json()).error.code, 'unreadable_input');
  assert.equal((await speech(mf, { response_format: 'pcm' })).status, 200);
});

test('streaming requests preserve quota accounting after cancellation and midstream failure', async () => {
  const runtime = createRuntime({ bindings: { TTS_DAILY_REQUESTS_PER_SHARD: '2' } });
  try {
    await runtime.ready;
    const canceled = await speech(runtime, {
      input: 'こんにちは。音声を少しずつ届けます。最後まで聞いてください。',
      response_format: 'pcm', stream_format: 'sse',
    });
    const reader = canceled.body.getReader();
    assert.equal((await reader.read()).done, false);
    await reader.cancel();

    const failed = await speech(runtime, { input: 'こんにちは。\nΩ。', response_format: 'pcm', stream_format: 'sse' });
    const events = [];
    for await (const event of audioEvents(failed)) events.push(event);
    assert.equal(events.at(-1).error.code, 'unreadable_input');
    const rejected = await speech(runtime, { response_format: 'pcm' });
    assert.equal(rejected.status, 429);
    assert.equal((await rejected.json()).error.code, 'daily_limit_exceeded');
  } finally {
    await runtime.dispose();
  }
});

test('concurrent PCM requests keep both voices and speed settings isolated', async () => {
  const input = 'こんにちは。音声を少しずつ届けます。最後まで聞いてください。';
  const options = [{ voice: 'mio', speed: 1 }, { voice: 'yamato', speed: 1.5 }, { voice: 'mio', speed: 2 }];
  const expected = options.map((parameters) => originalPcm(input, parameters).pcm);
  const results = await Promise.all(options.map(async (parameters) => {
    const response = await speech(mf, { input, ...parameters, response_format: 'pcm' });
    assert.equal(response.status, 200);
    return Buffer.from(await response.arrayBuffer());
  }));
  for (let i = 0; i < results.length; i++) assert.equal(Buffer.compare(results[i], expected[i]), 0, 'Concurrent PCM differs from upstream.');
});

test('the audio limit terminates a stream with an error after bounded output', async () => {
  const input = 'こんにちは。'.repeat(20);
  const response = await speech(mf, { input, speed: 0.5, response_format: 'pcm', stream_format: 'sse' });
  let samples = 0;
  let last;
  for await (const event of audioEvents(response)) {
    if (event.type === 'speech.audio.delta') samples += Buffer.from(event.audio, 'base64').length / 2;
    else assert.equal(event.type, 'error');
    last = event;
  }
  assert.ok(samples > 0 && samples <= 30 * 24000);
  assert.equal(last.type, 'error');
  assert.equal(last.error.code, 'audio_too_long');
  const wav = await speech(mf, { input, speed: 0.5 });
  assert.equal(wav.status, 400);
  assert.equal((await wav.json()).error.code, 'audio_too_long');
});

test('long text is segmented and remains a bounded complete WAV', async () => {
  const input = '今日はいい天気で散歩したくなります'.repeat(4) + '。';
  const response = await speech(mf, { input, speed: 1.5 });
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(response.status, 200, bytes.toString());
  assert.ok(bytes.length > 44);
  assert.equal(bytes.readUInt32LE(40), bytes.length - 44);
  assert.ok(Number(response.headers.get('X-Audio-Duration')) <= 30);
});

test('unpronounceable text returns 422 and the service remains usable', async () => {
  const rejected = await speech(mf, { input: '！？' });
  assert.equal(rejected.status, 422);
  assert.equal((await rejected.json()).error.code, 'unreadable_input');
  assert.equal((await speech(mf, { input: TEXT })).status, 200);
});

test('invalid credentials and unsupported formats do not synthesize audio', async () => {
  assert.equal((await speech(mf, {}, 'incorrect')).status, 401);
  assert.equal((await speech(mf, { response_format: 'mp3' })).status, 400);
});

test('the SQLite daily limit survives runtime eviction', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'chibi-tts-quota-'));
  const options = { bindings: { TTS_DAILY_REQUESTS_PER_SHARD: '1' }, resourcePersistencePath: directory };
  let runtime = createRuntime(options);
  try {
    await runtime.ready;
    assert.equal((await speech(runtime, {})).status, 200);
    await runtime.dispose();
    runtime = createRuntime(options);
    await runtime.ready;
    const rejected = await speech(runtime, {});
    assert.equal(rejected.status, 429);
    assert.equal((await rejected.json()).error.code, 'daily_limit_exceeded');
  } finally {
    await runtime.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});


test('pitch controls and seeds match the upstream WASM synthesizer', async () => {
  const input = 'こんにちは。';
  const utterance = reference.utterances(input)[0];
  const controls = { input, voice: 'mio', speed: 0.25, pitch_shift: -0.1, pitch_range: 0.5, seed: 17, response_format: 'pcm' };
  const expected = reference.synthesizer.synthesize(Uint32Array.from(utterance.ids), Uint32Array.from(utterance.stress),
    reference.voices.indexOf('mio'), controls.speed, controls.pitch_shift, controls.pitch_range, controls.seed, new Float32Array(), new Float32Array());
  limitPeak(expected);
  const response = await speech(mf, controls);
  assert.equal(response.status, 200);
  assert.equal(Buffer.compare(Buffer.from(await response.arrayBuffer()), pcmBytes(expected)), 0, 'Controlled PCM differs from upstream.');
});

test('readings, dictionary overrides and explicit pronunciation remain request scoped', async () => {
  const post = (path, value) => mf.dispatchFetch(`https://api.test${path}`, { method: 'POST',
    headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' }, body: JSON.stringify(value) });
  const input = '変更をreviewしました。';
  const baseline = await (await post('/v1/audio/readings', { input })).json();
  const changed = await (await post('/v1/audio/readings', { input, dictionary: { review: 'テスト' } })).json();
  assert.notDeepEqual(changed.segments[0].symbols, baseline.segments[0].symbols);
  assert.deepEqual(await (await post('/v1/audio/readings', { input })).json(), baseline);
  const reading = "ハシ'オ/ワタル";
  const request = { input: '橋を渡る。', reading, response_format: 'pcm', stream_format: 'sse', include_metadata: true };
  const response = await speech(mf, request);
  let segments = 0;
  for await (const event of audioEvents(response)) {
    if (event.segment) {
      segments++;
      assert.equal(event.segment.reading, reading);
      assert.equal(event.segment.durations.length, event.segment.ids.length);
      assert.equal(event.segment.durations.reduce((sum, duration) => sum + duration, 0) * 256, event.segment.sample_end - event.segment.sample_start);
    }
  }
  assert.equal(segments, 1);
  const skipped = await speech(mf, { input: 'こんにちは。Ω。', skip_unreadable: true, response_format: 'pcm' });
  assert.equal(skipped.status, 200);
  assert.equal(Buffer.compare(Buffer.from(await skipped.arrayBuffer()), originalPcm('こんにちは。', { voice: 'mio', speed: 1 }).pcm), 0, 'Readable PCM differs from upstream.');
});

test('int8 models and more than 160 characters synthesize complete audio', async () => {
  const response = await speech(mf, { input: 'こんにちは。', model: 'chibi-tts:int8', reader_model: 'chibi-yomi:int8', speed: 4 });
  assert.equal(response.status, 200, await response.text());
  const long = await speech(mf, { input: '今日はいい天気ですね。'.repeat(20), speed: 4, max_audio_seconds: 120 });
  const bytes = Buffer.from(await long.arrayBuffer());
  assert.equal(long.status, 200, bytes.toString());
  assert.equal(bytes.readUInt32LE(40), bytes.length - 44);
});


test('explicit layer 1, fixed durations and stage output match the pinned kernel', async () => {
  const input = 'こんにちは。';
  const layer = JSON.parse(reference.reader.read_layer1(input));
  const basic = await speech(mf, { input, symbols: layer.symbols, pitch: layer.pitch, response_format: 'pcm' });
  assert.equal(basic.status, 200);
  assert.equal(Buffer.compare(Buffer.from(await basic.arrayBuffer()), originalPcm(input, { voice: 'mio' }).pcm), 0);
  const initial = await speech(mf, { input, response_format: 'pcm', stream_format: 'sse', include_metadata: true });
  let segment;
  for await (const event of audioEvents(initial)) if (event.segment) segment = event.segment;
  const fixed = segment.durations.map((duration) => Math.max(1, Math.floor(duration / 2)));
  const response = await speech(mf, { input, symbols: layer.symbols, pitch: layer.pitch, fixed_durations: fixed,
    phase_noise: 0.3, response_format: 'pcm', stream_format: 'sse', include_stages: true });
  let completed;
  let metadata;
  for await (const event of audioEvents(response)) {
    if (event.segment) metadata = event.segment;
    if (event.type === 'speech.audio.done') completed = event;
  }
  assert.deepEqual(metadata.durations, fixed);
  assert.equal(completed.samples, fixed.reduce((sum, value) => sum + value, 0) * 256);
  assert.ok(metadata.stages.hidden.length > 0);
  assert.equal(metadata.stages.prosody.length, fixed.reduce((sum, value) => sum + value, 0) * 3);
  assert.equal((await speech(mf, { input, fixed_durations: [1] })).status, 400);
  assert.equal((await speech(mf, { input, fixed_durations: segment.ids.map(() => 0xffffffff) })).status, 400);
});

test('per-sentence readings and incrementing seeds retain complete audio', async () => {
  const input = 'こんにちは。こんにちは。';
  const response = await speech(mf, { input, segments: [{ text: 'こんにちは。', reading: 'コンニチワ' },
    { text: 'こんにちは。', reading: 'コンニチワ' }], seed_mode: 'increment', seed: 7, response_format: 'pcm' });
  assert.equal(response.status, 200);
  assert.ok((await response.arrayBuffer()).byteLength > 0);
  const normal = await speech(mf, { input: 'こんにちは。', response_format: 'pcm' });
  const restored = await speech(mf, { input: 'こんにちは。', response_format: 'pcm', phase_noise: 1 });
  assert.equal(restored.status, 200);
  const changed = Buffer.from(await restored.arrayBuffer());
  assert.notEqual(Buffer.compare(changed, Buffer.from(await normal.arrayBuffer())), 0);
  const again = await speech(mf, { input: 'こんにちは。', response_format: 'pcm' });
  assert.equal(Buffer.compare(Buffer.from(await again.arrayBuffer()), originalPcm('こんにちは。', { voice: 'mio' }).pcm), 0);
});

test('reading returns kana and long-vowel metadata with request-specific dictionary replacement', async () => {
  const post = (value) => mf.dispatchFetch('https://api.test/v1/audio/readings', { method: 'POST',
    headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' }, body: JSON.stringify(value) });
  const first = await post({ input: '変更をreviewしました。', words: 'chibi-yomi-words 2\nreview\tテスト\n' });
  assert.equal(first.status, 200);
  const reading = (await first.json()).segments[0];
  assert.ok(typeof reading.reading === 'string');
  assert.ok(Array.isArray(reading.long));
  const without = await post({ input: '変更をreviewしました。', words: false });
  assert.equal(without.status, 200);
  assert.notEqual((await without.json()).segments[0].reading, reading.reading);
});
