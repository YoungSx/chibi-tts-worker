import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { Speaker, limitPeak } from 'chibi-runtime/tts';
import * as tts from '../node_modules/chibi-runtime/dist/tts/web/simd/chibi_tts.js';
import * as yomi from '../node_modules/chibi-runtime/dist/yomi/web/simd/chibi_yomi.js';
import * as asr from '../node_modules/chibi-runtime/dist/asr/web/simd/chibi_asr.js';
import * as llm from '../node_modules/chibi-runtime/dist/llm/web/simd/chibi_llm.js';
import { Chat } from 'chibi-runtime/llm';
import { wavSamples } from '../src/transcription.ts';

const local = await readFile(new URL('../deployment.json', import.meta.url), 'utf8')
  .then(JSON.parse)
  .catch(() => ({}));
const origin = process.env.TTS_BASE_URL ?? local.url;
const key =
  process.env.TTS_API_KEY ?? (await readFile(new URL('../.secrets/api-key', import.meta.url), 'utf8')).trim();
if (!origin || !key)
  throw new Error('Set TTS_BASE_URL and TTS_API_KEY or provide local deployment.json and .secrets/api-key.');
const records = [];
function record(value) {
  records.push(value);
  console.log(`Verified ${value.case}.`);
}
async function initialize(module, family, weights) {
  const wasm = await readFile(
    new URL(`../node_modules/chibi-runtime/dist/${family}/web/simd/chibi_${family}_bg.wasm`, import.meta.url),
  );
  module.initSync({ module: new WebAssembly.Module(wasm) });
  const bytes = await readFile(new URL(weights, import.meta.url));
  const pointer = module.reserve(bytes.length);
  new Uint8Array(module.wasm_memory().buffer, pointer, bytes.length).set(bytes);
}
const input = '今日はいい天気ですね。';
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
async function request(path, body, method = 'POST', auth = true) {
  const response = await fetch(origin + path, {
    method,
    signal: AbortSignal.timeout(300_000),
    headers: {
      'User-Agent': 'chibi-tts-worker-validation',
      ...(auth ? { Authorization: `Bearer ${key}` } : {}),
      ...(body instanceof FormData || body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: body instanceof FormData ? body : JSON.stringify(body) }),
  });
  return response;
}
function pcm(audio) {
  const bytes = Buffer.alloc(audio.length * 2);
  audio.forEach((value, index) => bytes.writeInt16LE(Math.round(value * 32767), index * 2));
  return bytes;
}
const unauthorized = await request('/v1/models', undefined, 'GET', false);
assert.equal(unauthorized.status, 401);
record({ case: 'authentication', status: 401, passed: true });
const models = await (await request('/v1/models', undefined, 'GET')).json();
assert.ok(
  ['chibi-tts', 'chibi-yomi', 'chibi-asr', 'chibi-llm'].every((name) =>
    models.data.some(({ id }) => id === name),
  ),
);
record({ case: 'model-list', passed: true });
await initialize(tts, 'tts', '../models/chibi-tts.gguf');
await initialize(yomi, 'yomi', '../models/chibi-yomi.gguf');
const readerModel = yomi.Reader.from_reserved();
readerModel.set_dictionary(await readFile(new URL('../models/words.tsv', import.meta.url), 'utf8'));
const speaker = new Speaker(tts.Synthesizer.from_reserved(), readerModel);
for (const parameters of [{}, { voice: 'yamato' }, { speed: 4 }]) {
  const expected = pcm(
    speaker.speak(input, { voice: parameters.voice ?? 'mio', speed: parameters.speed ?? 1 }).audio,
  );
  const response = await request('/v1/audio/speech', { input, ...parameters, response_format: 'pcm' });
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(response.status, 200, bytes.toString());
  assert.equal(Buffer.compare(bytes, expected), 0, 'Cloud PCM differs from the pinned SIMD reference.');
  record({
    case: 'complete-pcm',
    ...parameters,
    status: 200,
    samples: bytes.length / 2,
    upstreamByteExact: true,
    sha256: hash(bytes),
  });
}
const utterance = speaker.utterances(input)[0];
const controls = { pitch_shift: -0.1, pitch_range: 0.5, seed: 17 };
const raw = speaker.synthesizer.synthesize(
  Uint32Array.from(utterance.ids),
  Uint32Array.from(utterance.stress),
  speaker.voices.indexOf('mio'),
  1,
  controls.pitch_shift,
  controls.pitch_range,
  controls.seed,
  new Float32Array(),
  new Float32Array(),
);
limitPeak(raw);
const expected = pcm(raw);
const controlled = await request('/v1/audio/speech', { input, ...controls, response_format: 'pcm' });
assert.equal(controlled.status, 200);
assert.equal(
  Buffer.compare(Buffer.from(await controlled.arrayBuffer()), expected),
  0,
  'Controlled PCM differs from the pinned SIMD reference.',
);
record({ case: 'pitch-and-seed', status: 200, upstreamByteExact: true });
const int8 = await request('/v1/audio/speech', {
  input: 'こんにちは。',
  model: 'chibi-tts:int8',
  reader_model: 'chibi-yomi:int8',
});
assert.equal(int8.status, 200);
assert.ok((await int8.arrayBuffer()).byteLength > 44);
record({ case: 'int8', status: 200, passed: true });
const reading = await request('/v1/audio/readings', { input });
assert.equal(reading.status, 200);
const readingResult = await reading.json();
assert.deepEqual(readingResult.segments[0].symbols, JSON.parse(speaker.reader.read_layer1(input)).symbols);
record({ case: 'readings', status: 200, upstreamSymbolsExact: true });
const dictionaryInput = '変更をreviewしました。';
const baseline = await (await request('/v1/audio/readings', { input: dictionaryInput })).json();
const overridden = await (
  await request('/v1/audio/readings', { input: dictionaryInput, dictionary: { review: 'テスト' } })
).json();
assert.notDeepEqual(baseline.segments[0].symbols, overridden.segments[0].symbols);
assert.deepEqual(await (await request('/v1/audio/readings', { input: dictionaryInput })).json(), baseline);
record({ case: 'dictionary-isolation', passed: true });
const sse = await request('/v1/audio/speech', {
  input: '橋を渡る。',
  reading: "ハシ'オ/ワタル",
  response_format: 'pcm',
  stream_format: 'sse',
  include_metadata: true,
});
assert.equal(sse.status, 200);
const events = (await sse.text())
  .split('\n')
  .filter((line) => line.startsWith('data: '))
  .map((line) => JSON.parse(line.slice(6)));
assert.equal(events.at(-1).type, 'speech.audio.done');
const segment = events.find((event) => event.segment)?.segment;
assert.ok(segment);
assert.equal(
  segment.durations.reduce((sum, duration) => sum + duration, 0) * 256,
  segment.sample_end - segment.sample_start,
);
record({ case: 'explicit-reading-and-timing', status: 200, passed: true });
const long = await request('/v1/audio/speech', { input: input.repeat(20), speed: 4, max_audio_seconds: 120 });
assert.equal(long.status, 200);
await long.arrayBuffer();
record({ case: 'long-input', status: 200, passed: true });
const skipped = await request('/v1/audio/speech', { input: 'こんにちは。Ω。', skip_unreadable: true });
assert.equal(skipped.status, 200);
await skipped.arrayBuffer();
record({ case: 'explicit-skip', status: 200, passed: true });
const voices = await (await request('/v1/audio/voices', undefined, 'GET')).json();
assert.deepEqual(voices.voices, speaker.voices);
record({ case: 'voice-list', passed: true });
const phones = await request('/v1/audio/phonemes', { input });
assert.equal(phones.status, 200);
assert.ok((await phones.json()).segments[0].ids.length);
record({ case: 'phonemes', status: 200, passed: true });
const wav = Buffer.from(await (await request('/v1/audio/speech', { input })).arrayBuffer());
await initialize(asr, 'asr', '../research/models/chibi-asr.gguf');
const rec = asr.Recognizer.from_reserved();
const samples = wavSamples(wav.buffer.slice(wav.byteOffset, wav.byteOffset + wav.byteLength));
for (const mode of ['offline', 'stream']) {
  const form = new FormData();
  form.set('file', new File([wav], 'speech.wav', { type: 'audio/wav' }));
  form.set('model', 'chibi-asr');
  form.set('mode', mode);
  const result = await request('/v1/audio/transcriptions', form);
  const actual = await result.json();
  assert.equal(result.status, 200, JSON.stringify(actual));
  const expected = JSON.parse(mode === 'stream' ? rec.stream(samples) : rec.recognize(samples));
  assert.equal(actual.text, expected.sel ?? expected.ctc);
  assert.equal(actual.kana, expected.kana);
  record({ case: 'asr', mode, status: 200, upstreamTextExact: true, upstreamKanaExact: true });
}
rec.free();
speaker.synthesizer.free();
speaker.reader.free();
const card = '名前はミオ、一人称はわたし、口調はやわらかいくだけた口調。';
const messages = [{ role: 'user', content: 'おはよう。' }];
await initialize(llm, 'llm', '../research/models/chibi-llm.gguf');
const chat = new Chat(llm.Llm.from_reserved(7));
const reply = chat.reply(card, messages, { greedy: true, max: 32 });
chat.llm.free();
const parameters = {
  card,
  messages,
  temperature: 0,
  top_k: 0,
  top_p: 1,
  repetition_penalty: 1,
  max_tokens: 32,
  seed: 7,
};
const complete = await request('/v1/chat/completions', parameters);
const completeResult = await complete.json();
assert.equal(complete.status, 200, JSON.stringify(completeResult));
assert.equal(completeResult.choices[0].message.content, reply);
const stream = await request('/v1/chat/completions', { ...parameters, stream: true });
assert.equal(stream.status, 200);
const lines = (await stream.text())
  .split('\n')
  .filter((line) => line.startsWith('data: '))
  .map((line) => line.slice(6));
assert.equal(lines.at(-1), '[DONE]');
assert.equal(
  lines
    .slice(0, -1)
    .map(JSON.parse)
    .map((event) => event.choices[0].delta.content ?? '')
    .join('')
    .trim(),
  reply,
);
record({ case: 'llm', status: 200, upstreamReplyExact: true, streamedReplyExact: true });
const aborted = await request('/v1/chat/completions', { ...parameters, stream: true });
const reader = aborted.body.getReader();
await reader.read();
await reader.cancel();
let recovered;
for (let attempt = 0; attempt < 10; attempt++) {
  await new Promise((resolve) => setTimeout(resolve, 100));
  recovered = await request('/v1/chat/completions', { ...parameters, max_tokens: 4 });
  if (recovered.status !== 429) break;
  assert.equal((await recovered.json()).error.code, 'model_busy');
}
assert.equal(recovered.status, 200);
await recovered.json();
record({ case: 'chat-cancel-recovery', passed: true });
const model = await fetch(origin + '/model-data/chibi-llm.gguf', {
  signal: AbortSignal.timeout(300_000),
  headers: { 'User-Agent': 'chibi-tts-worker-validation' },
});
assert.equal(model.status, 200);
const modelBytes = Buffer.from(await model.arrayBuffer());
assert.equal(
  hash(modelBytes),
  hash(await readFile(new URL('../research/models/chibi-llm.gguf', import.meta.url))),
);
record({ case: 'browser-model-download', status: 200, sha256Exact: true });

const advanced = await request('/v1/audio/speech', {
  input: 'こんにちは。',
  response_format: 'pcm',
  stream_format: 'sse',
  include_metadata: true,
});
const advancedEvents = (await advanced.text())
  .split('\n')
  .filter((line) => line.startsWith('data: '))
  .map((line) => JSON.parse(line.slice(6)));
const originalSegment = advancedEvents.find((event) => event.segment).segment;
const fixed = originalSegment.durations.map((value) => Math.max(1, Math.floor(value / 2)));
const staged = await request('/v1/audio/speech', {
  input: 'こんにちは。',
  symbols: originalSegment.symbols,
  pitch: originalSegment.pitch,
  fixed_durations: fixed,
  phase_noise: 0.3,
  response_format: 'pcm',
  stream_format: 'sse',
  include_stages: true,
});
assert.equal(staged.status, 200);
const stagedEvents = (await staged.text())
  .split('\n')
  .filter((line) => line.startsWith('data: '))
  .map((line) => JSON.parse(line.slice(6)));
assert.equal(stagedEvents.at(-1).type, 'speech.audio.done');
assert.equal(stagedEvents.at(-1).samples, fixed.reduce((sum, value) => sum + value, 0) * 256);
assert.ok(stagedEvents.find((event) => event.segment).segment.stages.hidden.length);
record({ case: 'fixed-durations-phase-and-stages', passed: true });
const multiple = await request('/v1/audio/speech', {
  input: 'こんにちは。さようなら。',
  segments: [
    { text: 'こんにちは。', reading: 'コンニチワ' },
    { text: 'さようなら。', reading: 'サヨーナラ' },
  ],
  seed_mode: 'increment',
  seed: 7,
  peak: null,
});
assert.equal(multiple.status, 200);
await multiple.arrayBuffer();
record({ case: 'per-segment-pronunciation-seed-and-peak', passed: true });
const fullWords = await request('/v1/audio/readings', {
  input: '変更をreviewしました。',
  words: 'chibi-yomi-words 2\nreview\tテスト\n',
});
assert.equal(fullWords.status, 200);
const wordResult = (await fullWords.json()).segments[0];
assert.ok(wordResult.reading && Array.isArray(wordResult.long));
record({ case: 'complete-dictionary-and-reading', passed: true });
const int8Form = new FormData();
int8Form.set('file', new File([wav], 'speech.wav'));
int8Form.set('model', 'chibi-asr:int8');
const int8Asr = await request('/v1/audio/transcriptions', int8Form);
assert.equal(int8Asr.status, 200);
assert.ok((await int8Asr.json()).text);
record({ case: 'asr-int8', passed: true });
const int8Llm = await request('/v1/chat/completions', {
  ...parameters,
  model: 'chibi-llm:int8',
  max_tokens: 4,
});
assert.equal(int8Llm.status, 200);
assert.ok((await int8Llm.json()).choices[0].message.content);
record({ case: 'llm-int8', passed: true });
for (const [variant, count] of [['int4', 300], ['int4', 1000], ['int8', 1000]]) {
  const longChat = await request('/v1/chat/completions', {
    ...parameters,
    model: `chibi-llm:${variant}`,
    messages: [{ role: 'user', content: '今日は楽しい一日でした。'.repeat(count) }],
    max_tokens: 1,
  });
  const result = await longChat.json();
  assert.equal(longChat.status, 200, JSON.stringify(result));
  assert.ok(result.usage.prompt_tokens > (count === 300 ? 768 : 4000));
  record({ case: 'long-context', variant, promptTokens: result.usage.prompt_tokens, passed: true });
}
await writeFile(
  new URL('../docs/evidence/cloud-capabilities-results.json', import.meta.url),
  JSON.stringify({ cases: records.length, records }, null, 2) + '\n',
);
console.log(`Cloud acceptance passed ${records.length} checks.`);
