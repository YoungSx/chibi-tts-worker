import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { mkdtemp, readFile, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { Speaker } from 'chibi-runtime/tts';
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
  const pcm = Buffer.alloc(audio.length * 2);
  for (let i = 0; i < audio.length; i++) pcm.writeInt16LE(Math.round(audio[i] * 32767), i * 2);
  return { pcm, sampleRate };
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
    assert.deepEqual(bytes.subarray(44), expected.pcm);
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
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), expected.pcm);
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
