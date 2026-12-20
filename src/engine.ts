import * as tts from '../node_modules/chibi-runtime/dist/tts/web/simd/chibi_tts.js';
import * as yomi from '../node_modules/chibi-runtime/dist/yomi/web/simd/chibi_yomi.js';
import ttsWasm from '../node_modules/chibi-runtime/dist/tts/web/simd/chibi_tts_bg.wasm?module';
import yomiWasm from '../node_modules/chibi-runtime/dist/yomi/web/simd/chibi_yomi_bg.wasm?module';
import manifest from '../models/manifest.json';
import { finished, reader as symbolReader, sentences, shorter } from '../node_modules/chibi-runtime/js/frontend.js';
import { ApiError } from './errors.ts';
import { MAX_AUDIO_SECONDS, type SpeechRequest } from './request.ts';
import type { Env } from './api.ts';

const MAX_SEGMENT_CHARS = 48;
interface Runtime {
  reserve(length: number): number;
  wasm_memory(): WebAssembly.Memory;
}
function place(module: Runtime, bytes: ArrayBuffer): void {
  const pointer = module.reserve(bytes.byteLength);
  new Uint8Array(module.wasm_memory().buffer, pointer, bytes.byteLength).set(new Uint8Array(bytes));
}

class SpeechEngine {
  synthesizer: tts.Synthesizer;
  chosen: yomi.Reader;
  frontend: ReturnType<typeof symbolReader>;

  constructor(ttsWeights: ArrayBuffer, yomiWeights: ArrayBuffer, words: string) {
    tts.initSync({ module: ttsWasm });
    yomi.initSync({ module: yomiWasm });
    place(tts, ttsWeights);
    place(yomi, yomiWeights);
    this.synthesizer = tts.Synthesizer.from_reserved();
    let chosen: yomi.Reader | undefined;
    try {
      chosen = yomi.Reader.from_reserved();
      chosen.set_dictionary(words);
      this.chosen = chosen;
    } catch (error) {
      chosen?.free();
      this.synthesizer.free();
      throw error;
    }
    this.frontend = symbolReader(this.synthesizer.symbols());
  }

  utterances(part: string): Array<{ ids: number[]; stress: number[] }> {
    const split = () => {
      const pieces: string[] = shorter(part);
      if (!pieces.length || pieces.some((piece) => piece === part)) {
        throw new ApiError(422, 'The model could not read this text.', 'unreadable_input', 'input');
      }
      return pieces.flatMap((piece) => this.utterances(piece));
    };
    if ([...part].length > MAX_SEGMENT_CHARS) return split();
    const layer = JSON.parse(this.chosen.read_layer1(part));
    if (layer.error || !Array.isArray(layer.symbols) || !layer.symbols.length) {
      throw new ApiError(422, 'The model could not read this text.', 'unreadable_input', 'input');
    }
    const utterance = this.frontend.fromLayer1(layer.symbols, layer.pitch, this.synthesizer.pitch_values());
    if (!utterance) throw new ApiError(422, 'The model could not read this text.', 'unreadable_input', 'input');
    if (utterance.ids.length > this.synthesizer.max_tokens() - 12) return split();
    return [utterance];
  }

  get sampleRate(): number {
    return this.synthesizer.sample_rate();
  }

  *chunks(request: SpeechRequest): Generator<Float32Array, void> {
    const voice = this.synthesizer.voices().indexOf(request.voice);
    if (voice < 0) throw new Error('The configured model is missing a supported voice.');
    const sampleRate = this.sampleRate;
    let count = 0;
    for (const sentence of sentences(finished(request.input))) {
      for (const utterance of this.utterances(sentence)) {
        const audio = this.synthesizer.synthesize(Uint32Array.from(utterance.ids), Uint32Array.from(utterance.stress),
          voice, request.speed, 0, 1, 0, new Float32Array(0), new Float32Array(0));
        count += audio.length;
        if (count > MAX_AUDIO_SECONDS * sampleRate) {
          throw new ApiError(400, `The output would exceed ${MAX_AUDIO_SECONDS} seconds; shorten input or increase speed.`, 'audio_too_long', 'input');
        }
        yield audio;
      }
    }
    if (!count) throw new ApiError(422, 'input must contain text the Japanese model can pronounce.', 'unreadable_input', 'input');
  }

  speak(request: SpeechRequest): { audio: Float32Array; sampleRate: number } {
    const chunks = [...this.chunks(request)];
    const count = chunks.reduce((total, chunk) => total + chunk.length, 0);
    const audio = new Float32Array(count);
    let offset = 0;
    for (const chunk of chunks) { audio.set(chunk, offset); offset += chunk.length; }
    return { audio, sampleRate: this.sampleRate };
  }
}

async function asset(env: Env, model: string, type: 'int4' | 'words'): Promise<ArrayBuffer> {
  const file = manifest.models.find(({ name }) => name === model)?.files.find((entry) => entry.type === type);
  if (!file) throw new Error('The pinned model manifest is incomplete.');
  const name = type === 'words' ? 'words.tsv' : `${model}.gguf`;
  const response = await env.ASSETS.fetch(`https://models.internal/${name}`);
  if (!response.ok) throw new Error('A pinned model asset is unavailable.');
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength !== file.size) throw new Error('A model asset differs from the pinned size.');
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const actual = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  if (actual !== file.sha256) throw new Error('A model asset differs from the pinned SHA-256.');
  return bytes;
}

let engine: Promise<SpeechEngine> | undefined;
/** Model I/O runs inside a DO event. Shared WASM inference itself is synchronous. */
export function getEngine(env: Env): Promise<SpeechEngine> {
  if (!engine) {
    const pending = Promise.all([asset(env, 'chibi-tts', 'int4'), asset(env, 'chibi-yomi', 'int4'), asset(env, 'chibi-yomi', 'words')])
      .then(([ttsWeights, yomiWeights, words]) => new SpeechEngine(ttsWeights, yomiWeights, new TextDecoder('utf-8', { fatal: true }).decode(words)));
    engine = pending;
    void pending.catch(() => { if (engine === pending) engine = undefined; });
  }
  return engine;
}
