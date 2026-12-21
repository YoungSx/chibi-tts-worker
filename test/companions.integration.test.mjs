import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { after, before, test } from 'node:test';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import * as originalAsr from '../node_modules/chibi-runtime/dist/asr/web/simd/chibi_asr.js';
import * as originalLlm from '../node_modules/chibi-runtime/dist/llm/web/simd/chibi_llm.js';
import { Chat } from 'chibi-runtime/llm';
import { wavSamples } from '../src/transcription.ts';

async function loadAsr(_name, options) {
  const wasm = await readFile(new URL('../node_modules/chibi-runtime/dist/asr/web/simd/chibi_asr_bg.wasm', import.meta.url));
  originalAsr.initSync({ module: new WebAssembly.Module(wasm) });
  const bytes = await readFile(options.url);
  const pointer = originalAsr.reserve(bytes.length);
  new Uint8Array(originalAsr.wasm_memory().buffer, pointer, bytes.length).set(bytes);
  return originalAsr.Recognizer.from_reserved();
}
async function loadLlm(_name, options) {
  const wasm = await readFile(new URL('../node_modules/chibi-runtime/dist/llm/web/simd/chibi_llm_bg.wasm', import.meta.url));
  originalLlm.initSync({ module: new WebAssembly.Module(wasm) });
  const bytes = await readFile(options.url);
  const pointer = originalLlm.reserve(bytes.length);
  new Uint8Array(originalLlm.wasm_memory().buffer, pointer, bytes.length).set(bytes);
  return new Chat(originalLlm.Llm.from_reserved(options.seed));
}

const root = fileURLToPath(new URL('../', import.meta.url));
const KEY = 'integration-test-key';
let mf;
const evidence = [];
async function worker(name, folder, className) {
  const directory = path.join(root, folder);
  const files = await readdir(directory);
  return convertV4MiniflareOptions({
    name,
    modules: [
      {
        type: 'ESModule',
        path: path.join(
          directory,
          className === 'TtsEngine'
            ? 'index.js'
            : className === 'AsrEngine'
              ? 'asr-worker.js'
              : 'llm-worker.js',
        ),
      },
      ...files
        .filter((name) => name.endsWith('.wasm'))
        .map((name) => ({ type: 'CompiledWasm', path: path.join(directory, name) })),
    ],
    modulesRoot: directory,
    compatibilityDate: '2026-12-16',
    compatibilityFlags: ['enable_abortsignal_rpc'],
    durableObjects:
      className === 'TtsEngine'
        ? {
            TTS_ENGINE: { className, useSQLite: true },
            ASR_ENGINE: { className: 'AsrEngine', scriptName: 'asr', useSQLite: true },
            LLM_ENGINE: { className: 'LlmEngine', scriptName: 'llm', useSQLite: true },
          }
        : { MODEL_ENGINE: { className, useSQLite: true } },
    bindings: { TTS_API_KEY: KEY, TTS_DAILY_REQUESTS_PER_SHARD: '1000' },
    assets: {
      directory: path.join(root, 'models'),
      binding: 'ASSETS',
      run_worker_first: true,
      routerConfig: { has_user_worker: true },
    },
  }).workers[0];
}
before(async () => {
  mf = new Miniflare({
    workers: await Promise.all([
      worker('api', 'dist', 'TtsEngine'),
      worker('asr', 'dist-asr', 'AsrEngine'),
      worker('llm', 'dist-llm', 'LlmEngine'),
    ]),
  });
  await mf.ready;
});
after(async () => {
  await mf?.dispose();
  await writeFile(path.join(root, 'test/output/companions.json'), JSON.stringify(evidence, null, 2) + '\n');
});
function jsonRequest(endpoint, value, signal) {
  return mf.dispatchFetch(`https://api.test${endpoint}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(value),
    signal,
  });
}
async function transcribe(mode = 'offline') {
  const form = new FormData();
  form.set(
    'file',
    new File([await readFile(path.join(root, 'test/output/mio-1.wav'))], 'speech.wav', { type: 'audio/wav' }),
  );
  form.set('model', 'chibi-asr');
  form.set('mode', mode);
  const request = new Request('https://api.test/v1/audio/transcriptions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${KEY}` },
    body: form,
  });
  return mf.dispatchFetch(request.url, {
    method: 'POST',
    headers: Object.fromEntries(request.headers),
    body: await request.arrayBuffer(),
  });
}

test('ASR recognizes real speech with the upstream model in a separate workerd isolate', async () => {
  const bytes = await readFile(path.join(root, 'test/output/mio-1.wav'));
  const samples = wavSamples(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  const reference = await loadAsr('chibi-asr:int4', {
    url: new URL('../research/models/chibi-asr.gguf', import.meta.url),
    cache: false,
  });
  try {
    for (const mode of ['offline', 'stream']) {
      const expected = JSON.parse(
        mode === 'stream' ? reference.stream(samples) : reference.recognize(samples),
      );
      const response = await transcribe(mode);
      const result = await response.json();
      assert.equal(response.status, 200, JSON.stringify(result));
      assert.equal(result.text, expected.sel ?? expected.ctc);
      assert.equal(result.kana, expected.kana);
      assert.ok(result.text.length > 0);
      evidence.push({
        model: 'chibi-asr:int4',
        mode,
        status: response.status,
        upstreamTextExact: true,
        upstreamKanaExact: true,
      });
    }
  } finally {
    reference.free();
  }
});

test('chat completes deterministically and streams the same upstream reply', async () => {
  const card = '名前はミオ、一人称はわたし、口調はやわらかいくだけた口調。';
  const messages = [{ role: 'user', content: 'おはよう。' }];
  const options = {
    model: 'chibi-llm',
    card,
    messages,
    temperature: 0,
    top_k: 0,
    top_p: 1,
    repetition_penalty: 1,
    max_tokens: 32,
    seed: 7,
  };
  const reference = await loadLlm('chibi-llm:int4', {
    url: new URL('../research/models/chibi-llm.gguf', import.meta.url),
    cache: false,
    seed: 7,
  });
  const expected = reference.reply(card, messages, { greedy: true, max: 32 });
  reference.llm.free();
  for (let count = 0; count < 2; count++) {
    const response = await jsonRequest('/v1/chat/completions', options);
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    assert.equal(result.choices[0].message.content, expected);
    assert.ok(result.usage.completion_tokens > 0);
  }
  const streaming = await jsonRequest('/v1/chat/completions', { ...options, stream: true });
  assert.equal(streaming.status, 200);
  const lines = (await streaming.text())
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => line.slice(6));
  assert.equal(lines.at(-1), '[DONE]');
  const events = lines.slice(0, -1).map(JSON.parse);
  assert.ok(events.every((event) => !event.error));
  const text = events
    .map((event) => event.choices[0].delta.content ?? '')
    .join('')
    .trim();
  assert.equal(text, expected);
  assert.ok(events.at(-1).choices[0].finish_reason);
  evidence.push({
    model: 'chibi-llm:int4',
    status: 200,
    repeatedSeedExact: true,
    upstreamReplyExact: true,
    streamedReplyExact: true,
  });
});

test('canceling chat releases its model and malformed companion input preserves service recovery', async () => {
  const abort = new AbortController();
  const response = await fetch(new URL('/v1/chat/completions', await mf.ready), {
    method: 'POST',
    headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messages: [{ role: 'user', content: 'こんにちは。' }],
      stream: true,
      max_tokens: 32,
    }),
    signal: abort.signal,
  });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  await reader.read();
  abort.abort();
  await reader.cancel().catch((error) => assert.equal(error.name, 'AbortError'));
  let next;
  for (let attempt = 0; attempt < 10; attempt++) {
    await delay(100);
    next = await jsonRequest('/v1/chat/completions', {
      messages: [{ role: 'user', content: 'こんにちは。' }],
      max_tokens: 4,
    });
    if (next.status !== 429) break;
    assert.equal((await next.json()).error.code, 'model_busy');
  }
  assert.equal(next.status, 200, await next.text());
  assert.equal(
    (
      await jsonRequest('/v1/chat/completions', {
        messages: [{ role: 'assistant', content: 'こんにちは。' }],
      })
    ).status,
    400,
  );
  const bad = new FormData();
  bad.set('file', new File(['invalid'], 'bad.wav'));
  const badRequest = new Request('https://api.test/v1/audio/transcriptions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${KEY}` },
    body: bad,
  });
  const invalid = await mf.dispatchFetch(badRequest.url, {
    method: 'POST',
    headers: Object.fromEntries(badRequest.headers),
    body: await badRequest.arrayBuffer(),
  });
  assert.equal(invalid.status, 400);
  assert.equal((await transcribe()).status, 200);
});


test('long-context chat spills exact KV values without dropping prompt tokens', async () => {
  const card = '名前はミオ、一人称はわたし、口調はやわらかいくだけた口調。';
  const messages = [{ role: 'user', content: '今日は楽しい一日でした。'.repeat(300) }];
  const options = { model: 'chibi-llm:int4', card, messages, temperature: 0, top_k: 0, top_p: 1, repetition_penalty: 1, max_tokens: 2 };
  const reference = await loadLlm('chibi-llm:int4', { url: new URL('../research/models/chibi-llm.gguf', import.meta.url), cache: false, seed: 0 });
  const expected = reference.reply(card, messages, { greedy: true, max: 2 });
  reference.llm.free();
  const response = await jsonRequest('/v1/chat/completions', options);
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  assert.ok(result.usage.prompt_tokens > 768);
  assert.equal(result.choices[0].message.content, expected);
});

test('int8 companion models complete inference and release old weights', async () => {
  const form = new FormData();
  form.set('file', new File([await readFile(path.join(root, 'test/output/mio-1.wav'))], 'speech.wav'));
  form.set('model', 'chibi-asr:int8');
  const request = new Request('https://api.test/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: `Bearer ${KEY}` }, body: form });
  const response = await mf.dispatchFetch(request.url, { method: 'POST', headers: Object.fromEntries(request.headers), body: await request.arrayBuffer() });
  assert.equal(response.status, 200, await response.text());
  const chat = await jsonRequest('/v1/chat/completions', { model: 'chibi-llm:int8', messages: [{ role: 'user', content: 'おはよう。' }], max_tokens: 4 });
  assert.equal(chat.status, 200, await chat.text());
  assert.equal((await transcribe()).status, 200);
});
