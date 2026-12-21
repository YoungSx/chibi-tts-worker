import * as tts from '../runtime/tts/web/simd/chibi_tts.js';
import * as yomi from '../runtime/yomi/web/simd/chibi_yomi.js';
import ttsWasm from '../runtime/tts/web/simd/chibi_tts_bg.wasm?module';
import yomiWasm from '../runtime/yomi/web/simd/chibi_yomi_bg.wasm?module';
import {
  finished,
  reader as symbolReader,
  sentences,
  shorter,
} from '../node_modules/chibi-runtime/js/frontend.js';
import { layer1 } from '../node_modules/chibi-runtime/js/layer1.mjs';
import manifest from '../models/manifest.json';
import { ApiError } from './errors.ts';
import { loadDictionary, loadWeights } from './model-assets.ts';
import type { SpeechRequest } from './request.ts';
import type { Env } from './api.ts';

export interface SpeechSegment {
  text: string;
  reading: string;
  symbols: string[];
  pitch: number[];
  ids: number[];
  stress: number[];
  durations?: number[];
  sample_start?: number;
  sample_end?: number;
  stages?: Record<string, unknown>;
}

class SpeechEngine {
  frontend: ReturnType<typeof symbolReader>;
  constructor(
    public synthesizer: tts.Synthesizer,
    public chosen: yomi.Reader,
    private words: string,
  ) {
    this.frontend = symbolReader(synthesizer.symbols());
  }

  private read(
    part: string,
    request: SpeechRequest,
  ): { symbols: string[]; pitch: number[]; tokens?: string; error?: string } {
    if (request.symbols !== undefined) return { symbols: request.symbols, pitch: request.pitch! };
    if (request.reading !== undefined) {
      try {
        return layer1(request.reading, { sentence: request.input });
      } catch {
        throw new ApiError(
          400,
          'The supplied reading contains unsupported kana or accent marks.',
          'invalid_parameter',
          'reading',
        );
      }
    }
    // Every read restores the baseline, including after a failed or canceled request.
    this.chosen.set_dictionary(
      request.words === false ? 'chibi-yomi-words 2\n' : (request.words ?? this.words),
    );
    try {
      for (const [word, reading] of Object.entries(request.dictionary ?? {}))
        this.chosen.add_word(word, reading);
      return JSON.parse(this.chosen.read_layer1(part));
    } catch {
      throw new ApiError(400, 'Invalid dictionary content.', 'invalid_parameter', 'words');
    } finally {
      this.chosen.set_dictionary(this.words);
    }
  }

  utterances(part: string, request: SpeechRequest): SpeechSegment[] {
    const layer = this.read(part, request);
    if (layer.error || !layer.symbols.length) {
      if (request.reading === undefined && /long|limit|characters|tokens/i.test(layer.error ?? ''))
        return this.split(part, request);
      if (request.skip_unreadable) return [];
      throw new ApiError(422, 'The model could not read this text.', 'unreadable_input', 'input');
    }
    const inventory = this.synthesizer.symbols();
    if (layer.symbols.some((symbol) => !inventory.includes(symbol)))
      throw new ApiError(
        400,
        'A pronunciation symbol is outside the model vocabulary.',
        'invalid_parameter',
        'symbols',
      );
    const utterance = this.frontend.fromLayer1(layer.symbols, layer.pitch, this.synthesizer.pitch_values());
    if (!utterance) {
      if (request.skip_unreadable) return [];
      throw new ApiError(422, 'The model could not read this text.', 'unreadable_input', 'input');
    }
    if (utterance.ids.length > this.synthesizer.max_tokens() - 12) return this.split(part, request);
    return [
      {
        text: part,
        reading: layer.tokens ?? request.reading ?? '',
        symbols: layer.symbols,
        pitch: layer.pitch,
        ids: utterance.ids,
        stress: utterance.stress,
      },
    ];
  }

  private split(part: string, request: SpeechRequest): SpeechSegment[] {
    if (
      request.reading !== undefined ||
      request.symbols !== undefined ||
      request.fixed_durations !== undefined
    )
      throw new ApiError(
        400,
        'The supplied reading exceeds one model utterance.',
        'reading_too_long',
        'reading',
      );
    const pieces: string[] = shorter(part);
    if (!pieces.length || pieces.some((piece) => piece === part))
      throw new ApiError(422, 'The model could not split this text.', 'unreadable_input', 'input');
    return pieces.flatMap((piece) => this.utterances(piece, request));
  }

  private parts(request: SpeechRequest): SpeechRequest[] {
    if (request.segments)
      return request.segments.map(({ text, ...controls }) => ({ ...request, ...controls, input: text }));
    if (request.reading !== undefined || request.symbols !== undefined) return [request];
    return sentences(finished(request.input)).map((input) => ({ ...request, input }));
  }

  phonemes(request: SpeechRequest): SpeechSegment[] {
    return this.parts(request).flatMap((part) => this.utterances(part.input, part));
  }

  get sampleRate(): number {
    return this.synthesizer.sample_rate();
  }

  *chunks(
    request: SpeechRequest,
    onSegment?: (segment: SpeechSegment) => void,
  ): Generator<Float32Array, void> {
    const voice = this.synthesizer.voices().indexOf(request.voice);
    if (voice < 0)
      throw new ApiError(
        400,
        'voice must name a voice of the configured model.',
        'invalid_parameter',
        'voice',
      );
    let count = 0;
    let ordinal = 0;
    for (const part of this.parts(request)) {
      const pending = this.utterances(part.input, part);
      while (pending.length) {
        const utterance = pending.shift()!;
        let audio: Float32Array;
        try {
          const args = [
            Uint32Array.from(utterance.ids),
            Uint32Array.from(utterance.stress),
            voice,
            request.speed,
            request.pitch_shift,
            request.pitch_range,
            (request.seed + (request.seed_mode === 'increment' ? ordinal : 0)) >>> 0,
          ] as const;
          if (part.fixed_durations && part.fixed_durations.length !== utterance.ids.length)
            throw new ApiError(
              400,
              'fixed_durations must match the final model token count.',
              'invalid_parameter',
              'fixed_durations',
            );
          audio =
            part.fixed_durations ||
            request.phase_noise !== undefined ||
            request.include_stages ||
            request.noise ||
            request.phase_white
              ? this.synthesizer.synthesize_advanced(
                  ...args,
                  Uint32Array.from(part.fixed_durations ?? []),
                  request.phase_noise ?? -1,
                  Float32Array.from(request.noise ?? []),
                  Float32Array.from(request.phase_white ?? []),
                  request.include_stages,
                )
              : this.synthesizer.synthesize(...args, new Float32Array(), new Float32Array());
          ordinal++;
        } catch (error) {
          if (error instanceof Error && /duration|noise|pitch|frame limit/i.test(error.message)) {
            throw new ApiError(
              400,
              'The advanced synthesis controls exceed the model limits.',
              'invalid_parameter',
              part.fixed_durations ? 'fixed_durations' : 'noise',
            );
          }
          if (error instanceof Error && /frames|too long/i.test(error.message)) {
            pending.unshift(...this.split(utterance.text, part));
            continue;
          }
          throw error;
        }
        if (count + audio.length > request.max_audio_seconds * this.sampleRate) {
          throw new ApiError(
            400,
            `The output would exceed ${request.max_audio_seconds} seconds; shorten input or increase speed.`,
            'audio_too_long',
            'input',
          );
        }
        onSegment?.({
          ...utterance,
          ...(request.include_stages ? { stages: JSON.parse(this.synthesizer.stages()) } : {}),
          durations: [...this.synthesizer.durations()],
          sample_start: count,
          sample_end: count + audio.length,
        });
        count += audio.length;
        yield audio;
      }
    }
    if (!count)
      throw new ApiError(
        422,
        'input must contain text the Japanese model can pronounce.',
        'unreadable_input',
        'input',
      );
  }

  speak(request: SpeechRequest): { audio: Float32Array; sampleRate: number } {
    const chunks = [...this.chunks(request)];
    const count = chunks.reduce((total, chunk) => total + chunk.length, 0);
    const audio = new Float32Array(count);
    let offset = 0;
    for (const chunk of chunks) {
      audio.set(chunk, offset);
      offset += chunk.length;
    }
    return { audio, sampleRate: this.sampleRate };
  }
}

const synthesizers = new Map<string, Promise<tts.Synthesizer>>();
const readers = new Map<string, Promise<{ reader: yomi.Reader; words: string }>>();
let ttsLoading: Promise<void> = Promise.resolve();
let yomiLoading: Promise<void> = Promise.resolve();

function synthesizer(env: Env, model: string): Promise<tts.Synthesizer> {
  const [name, variant] = model.split(':');
  const type = variant ?? manifest.models.find((entry) => entry.name === name)?.type ?? 'int4';
  const key = `${name}:${type}`;
  let pending = synthesizers.get(key);
  if (!pending) {
    pending = ttsLoading.then(async () => {
      tts.initSync({ module: ttsWasm });
      await loadWeights(env.ASSETS, tts, name, type);
      return tts.Synthesizer.from_reserved();
    });
    ttsLoading = pending.then(
      () => {},
      () => {},
    );
    synthesizers.set(key, pending);
    void pending.catch(() => {
      if (synthesizers.get(key) === pending) synthesizers.delete(key);
    });
  }
  return pending;
}

export function getReader(env: Env, model = 'chibi-yomi'): Promise<{ reader: yomi.Reader; words: string }> {
  const [name, variant] = model.split(':');
  const type = variant ?? manifest.models.find((entry) => entry.name === name)?.type ?? 'int4';
  const key = `${name}:${type}`;
  let pending = readers.get(key);
  if (!pending) {
    pending = yomiLoading.then(async () => {
      yomi.initSync({ module: yomiWasm });
      await loadWeights(env.ASSETS, yomi, name, type);
      const words = await loadDictionary(env.ASSETS, name);
      const reader = yomi.Reader.from_reserved();
      try {
        reader.set_dictionary(words);
      } catch (error) {
        reader.free();
        throw error;
      }
      return { reader, words };
    });
    yomiLoading = pending.then(
      () => {},
      () => {},
    );
    readers.set(key, pending);
    void pending.catch(() => {
      if (readers.get(key) === pending) readers.delete(key);
    });
  }
  return pending;
}

export async function getEngine(
  env: Env,
  model = 'chibi-tts',
  readerModel = 'chibi-yomi',
): Promise<SpeechEngine> {
  const [voice, { reader, words }] = await Promise.all([
    synthesizer(env, model),
    getReader(env, readerModel),
  ]);
  return new SpeechEngine(voice, reader, words);
}
