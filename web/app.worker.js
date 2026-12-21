import { modelBytes } from './model-cache.js';
import { Speaker } from '/runtime/js/tts.mjs';
import { Chat, prompt } from '/runtime/js/llm.mjs';
import { finished, sentences } from '/runtime/js/frontend.js';
import { limitPeak } from '/runtime/js/tts.mjs';

const loaded = new Map();
let mecari;
let recording;
async function load(family, id) {
  const key = `${family}:${id}`;
  if (!loaded.has(key)) {
    const { name, variant, bytes, dictionary } = await modelBytes(id);
    const build = (await import('/runtime/js/load.mjs')).build;
    const module = await import(`/runtime/dist/${family}/web/${build}/chibi_${family}.js`);
    await module.default({ module_or_path: `/runtime/dist/${family}/web/${build}/chibi_${family}_bg.wasm` });
    const pointer = module.reserve(bytes.length);
    new Uint8Array(module.wasm_memory().buffer, pointer, bytes.length).set(bytes);
    const classes = { tts: 'Synthesizer', yomi: 'Reader', asr: 'Recognizer', llm: 'Llm' };
    const model = module[classes[family]].from_reserved(...(family === 'llm' ? [0] : []));
    if (family === 'yomi' && dictionary) model.set_dictionary(dictionary);
    loaded.set(key, { model, name, variant });
  }
  return loaded.get(key).model;
}
async function reader(name) {
  if (name === 'mecari') {
    mecari ??= (await import('/runtime/js/mecari.mjs')).loadMecari({ base: '/browser-models' });
    return mecari;
  }
  return load('yomi', name === 'yomi' ? 'chibi-yomi' : name);
}
function mono(chunks, length) {
  const samples = new Int16Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    samples.set(chunk, offset);
    offset += chunk.length;
  }
  return samples;
}
async function capture(data) {
  if (data.action === 'mic-start') {
    recording = { chunks: [], length: 0, since: 0, started: 0, model: await load('asr', data.model) };
    self.postMessage({ ready: true });
  } else if (data.action === 'mic-feed' && recording) {
    if (recording.length === 30 * 16000) return;
    const samples = Int16Array.from(data.samples.subarray(0, 30 * 16000 - recording.length), (value) =>
      Math.max(-32768, Math.min(32767, Math.round(value * 32767))),
    );
    if (!recording.length) recording.started = performance.now() - samples.length / 16;
    recording.chunks.push(samples);
    recording.length += samples.length;
    recording.since += samples.length;
    if (
      recording.since >= 6400 &&
      (performance.now() - recording.started) / 1000 - recording.length / 16000 < 0.25
    ) {
      recording.since = 0;
      const result = JSON.parse(recording.model.stream(mono(recording.chunks, recording.length)));
      self.postMessage({ partial: result.ctc, kana: result.kana });
    }
  } else if (data.action === 'mic-stop') {
    const current = recording;
    recording = undefined;
    self.postMessage(
      current?.length
        ? JSON.parse(current.model.recognize(mono(current.chunks, current.length)))
        : { text: '' },
    );
  }
}
self.onmessage = async ({ data }) => {
  try {
    if (data.action.startsWith('mic-')) {
      await capture(data);
      return;
    }
    let result;
    if (data.action === 'read') {
      const chosen = await reader(data.reader);
      result =
        data.reader === 'mecari'
          ? { reading: chosen.reading(data.input.normalize('NFKC')) }
          : {
              ...JSON.parse(chosen.read(data.input.normalize('NFKC'))),
              ...JSON.parse(chosen.read_layer1(data.input.normalize('NFKC'))),
            };
    } else if (data.action === 'speak') {
      const speaker = new Speaker(await load('tts', data.model), await reader(data.reader));
      const chunks = [];
      const phonemes = [];
      for (const sentence of sentences(finished(data.input))) {
        for (const utterance of speaker.utterances(sentence)) {
          const audio = speaker.synthesize(utterance, { voice: data.voice, speed: data.speed });
          limitPeak(audio);
          chunks.push(audio);
          phonemes.push({ sentence, text: utterance.text });
          self.postMessage({ audioChunk: audio, sampleRate: speaker.sampleRate });
        }
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      if (!chunks.length) throw new Error('読めるテキストを入力してください。');
      const audio = new Float32Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
      let offset = 0;
      for (const chunk of chunks) {
        audio.set(chunk, offset);
        offset += chunk.length;
      }
      result = { audio, sampleRate: speaker.sampleRate, phonemes };
    } else if (data.action === 'recognize') {
      result = JSON.parse((await load('asr', data.model)).recognize(data.samples));
    } else if (data.action === 'chat') {
      const model = await load('llm', data.model);
      const chat = new Chat(model);
      model.begin(model.encode(prompt(chat.chat, data.card, data.messages)));
      const tokens = [];
      let shown = '';
      for (let index = 0; index < 256; index++) {
        const settings = chat.sampling;
        const token = model.next(
          settings.temperature,
          settings.top_k,
          settings.top_p,
          settings.repetition_penalty,
        );
        if (token < 0) break;
        tokens.push(token);
        const text = model.decode(tokens).replace(/\ufffd+$/, '');
        if (text.length > shown.length) self.postMessage({ chatDelta: text.slice(shown.length) });
        shown = text;
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      result = { text: model.decode(tokens).trim() };
    } else if (data.action === 'reset-chat') {
      loaded.get(`llm:${data.model}`)?.model.reset();
      result = { reset: true };
    } else throw new Error('Unknown action.');
    self.postMessage(result);
  } catch (error) {
    recording = undefined;
    self.postMessage({ error: error.message });
  }
};
