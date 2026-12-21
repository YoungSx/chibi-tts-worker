import { ApiError } from './errors.ts';
import { modelVariant } from './models.ts';
import {
  validatePronunciation,
  validateSegments,
  validateNoise,
  type Pronunciation,
} from './pronunciation.ts';

export const MODEL = 'chibi-tts';
export const VOICES = ['mio', 'yamato'] as const;
export const MAX_INPUT_CHARS = 4096;
export const MAX_BODY_BYTES = 65536;
export const MAX_AUDIO_SECONDS = 30;
export type Voice = (typeof VOICES)[number];
export type AudioFormat = 'wav' | 'pcm';
export type StreamFormat = 'audio' | 'sse';
export interface SpeechRequest {
  model: string;
  reader_model: string;
  input: string;
  voice: string;
  speed: number;
  response_format: AudioFormat;
  stream_format: StreamFormat;
  pitch_shift: number;
  pitch_range: number;
  seed: number;
  max_audio_seconds: number;
  skip_unreadable: boolean;
  reading?: string;
  dictionary?: Record<string, string>;
  include_metadata: boolean;
  words?: string | false;
  symbols?: string[];
  pitch?: number[];
  fixed_durations?: number[];
  segments?: Pronunciation[];
  phase_noise?: number;
  noise?: number[];
  phase_white?: number[];
  include_stages: boolean;
  peak: number | null;
  seed_mode: 'fixed' | 'increment';
}

function invalid(message: string, param: string): never {
  throw new ApiError(400, message, 'invalid_parameter', param);
}

export function validateSpeech(value: unknown): SpeechRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ApiError(400, 'The request body must be a JSON object.', 'invalid_json');
  }
  const object = value as Record<string, unknown>;
  const keys = new Set([
    'model',
    'input',
    'voice',
    'speed',
    'response_format',
    'stream_format',
    'pitch_shift',
    'pitch_range',
    'seed',
    'max_audio_seconds',
    'skip_unreadable',
    'reading',
    'dictionary',
    'include_metadata',
    'reader_model',
    'words',
    'symbols',
    'pitch',
    'fixed_durations',
    'segments',
    'phase_noise',
    'noise',
    'phase_white',
    'include_stages',
    'peak',
    'seed_mode',
  ]);
  for (const key of Object.keys(object)) if (!keys.has(key)) invalid(`Unsupported parameter: ${key}.`, key);
  if (typeof object.input !== 'string' || !object.input.trim())
    invalid('input must be a nonempty string.', 'input');
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(object.input)) {
    invalid('input contains unsupported control characters.', 'input');
  }
  const input = object.input.normalize('NFKC').trim();
  if ([...object.input].length > MAX_INPUT_CHARS || [...input].length > MAX_INPUT_CHARS) {
    invalid(
      `input must contain at most ${MAX_INPUT_CHARS} Unicode characters, including after normalization.`,
      'input',
    );
  }
  const model = object.model === undefined ? MODEL : object.model;
  const { name } = modelVariant(model, 'tts', MODEL);
  const voice = object.voice === undefined ? 'mio' : object.voice;
  if (
    typeof voice !== 'string' ||
    !voice.length ||
    voice.length > 64 ||
    (name === MODEL && voice !== 'mio' && voice !== 'yamato')
  )
    invalid('voice must name a voice of the configured model.', 'voice');
  const format = object.response_format === undefined ? 'wav' : object.response_format;
  if (format !== 'wav' && format !== 'pcm') invalid('response_format must be wav or pcm.', 'response_format');
  const streamFormat = object.stream_format === undefined ? 'audio' : object.stream_format;
  if (streamFormat !== 'audio' && streamFormat !== 'sse')
    invalid('stream_format must be audio or sse.', 'stream_format');
  if (streamFormat === 'sse' && format !== 'pcm')
    invalid('SSE audio requires response_format=pcm.', 'response_format');
  const speed = object.speed === undefined ? 1 : object.speed;
  if (typeof speed !== 'number' || !Number.isFinite(speed) || speed < 0.25 || speed > 4) {
    invalid('speed must be a number between 0.25 and 4.', 'speed');
  }
  const readerModel = object.reader_model ?? 'chibi-yomi';
  modelVariant(readerModel, 'yomi', 'chibi-yomi');
  const pitchShift = numeric(object, 'pitch_shift', 0, -Infinity, Infinity);
  if (!Number.isFinite(Math.fround(pitchShift))) invalid('pitch_shift', 'pitch_shift must fit in float32.');
  const pitchRange = numeric(object, 'pitch_range', 1, 0, 3);
  const seed = numeric(object, 'seed', 0, 0, 0xffffffff);
  if (!Number.isInteger(seed)) invalid('seed must be a uint32 integer.', 'seed');
  const maxAudioSeconds = numeric(object, 'max_audio_seconds', MAX_AUDIO_SECONDS, 1, 300);
  const skipUnreadable = boolean(object, 'skip_unreadable');
  const includeMetadata = boolean(object, 'include_metadata');
  if (includeMetadata && streamFormat !== 'sse')
    invalid('include_metadata requires stream_format=sse.', 'include_metadata');
  const { text: _text, ...pronunciation } = validatePronunciation(object, input);
  const segments = validateSegments(object.segments);
  if (
    segments &&
    (pronunciation.reading !== undefined ||
      pronunciation.symbols !== undefined ||
      pronunciation.fixed_durations !== undefined)
  )
    invalid('segments', 'Put pronunciation controls inside each segment.');
  const words = object.words;
  if (words !== undefined && words !== false && typeof words !== 'string')
    invalid('words', 'words must be dictionary TSV text or false.');
  const phaseNoise =
    object.phase_noise === undefined ? undefined : numeric(object, 'phase_noise', 0, 0, Infinity);
  if (phaseNoise !== undefined && !Number.isFinite(Math.fround(phaseNoise)))
    invalid('phase_noise', 'phase_noise must fit in float32.');
  const includeStages = boolean(object, 'include_stages');
  if (includeStages && streamFormat !== 'sse') invalid('include_stages', 'include_stages requires PCM SSE.');
  const peak = object.peak === null ? null : numeric(object, 'peak', 0.99, 0, 1);
  const seedMode = object.seed_mode ?? 'fixed';
  if (seedMode !== 'fixed' && seedMode !== 'increment')
    invalid('seed_mode', 'seed_mode must be fixed or increment.');
  const dictionary = validateDictionary(object.dictionary);
  return {
    model: model as string,
    reader_model: readerModel as string,
    input,
    voice,
    speed,
    response_format: format,
    stream_format: streamFormat,
    pitch_shift: pitchShift,
    pitch_range: pitchRange,
    seed,
    max_audio_seconds: maxAudioSeconds,
    skip_unreadable: skipUnreadable,
    include_metadata: includeMetadata,
    include_stages: includeStages,
    peak,
    seed_mode: seedMode,
    ...pronunciation,
    ...(segments === undefined ? {} : { segments }),
    ...(words === undefined ? {} : { words: words as string | false }),
    ...(phaseNoise === undefined ? {} : { phase_noise: phaseNoise }),
    ...(object.noise === undefined ? {} : { noise: validateNoise(object.noise, 'noise') }),
    ...(object.phase_white === undefined
      ? {}
      : { phase_white: validateNoise(object.phase_white, 'phase_white') }),
    ...(dictionary === undefined ? {} : { dictionary }),
  };
}

export async function readJson(request: Request, limit = MAX_BODY_BYTES): Promise<unknown> {
  const contentType = request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
  if (contentType !== 'application/json') {
    throw new ApiError(415, 'Content-Type must be application/json.', 'unsupported_media_type');
  }
  const bytes = await readBody(request, limit);
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new ApiError(400, 'The request body must contain valid UTF-8 JSON.', 'invalid_json');
  }
  return value;
}

export async function readSpeech(request: Request): Promise<SpeechRequest> {
  return validateSpeech(await readJson(request));
}

export function numeric(
  object: Record<string, unknown>,
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const value = object[key] === undefined ? fallback : object[key];
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max)
    invalid(`${key} must be between ${min} and ${max}.`, key);
  return value;
}

export function boolean(object: Record<string, unknown>, key: string): boolean {
  const value = object[key] === undefined ? false : object[key];
  if (typeof value !== 'boolean') invalid(`${key} must be a boolean.`, key);
  return value;
}

export function validateDictionary(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > 64)
    invalid('dictionary must contain at most 64 English words or phrases.', 'dictionary');
  const result: Record<string, string> = {};
  for (const [word, reading] of Object.entries(value as Record<string, unknown>)) {
    if (
      word.length > 128 ||
      !/^(?:[A-Za-z]{4,}|[A-Za-z]+(?: [A-Za-z]+)+)$/.test(word) ||
      typeof reading !== 'string' ||
      !reading.length ||
      reading.length > 128 ||
      !/^[\p{Script=Katakana}ー]+$/u.test(reading)
    )
      invalid('dictionary entries require English words or phrases and katakana readings.', 'dictionary');
    result[word] = reading;
  }
  return result;
}

export async function readBody(request: Request, limit: number): Promise<Uint8Array> {
  const declared = Number(request.headers.get('Content-Length'));
  if (declared > limit) throw new ApiError(413, 'The request body is too large.', 'request_too_large');
  if (!request.body) throw new ApiError(400, 'The request body must contain JSON.', 'invalid_json');
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) {
        await reader.cancel();
        throw new ApiError(413, 'The request body is too large.', 'request_too_large');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export function validateReading(value: unknown): SpeechRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new ApiError(400, 'The request body must be an object.', 'invalid_json');
  const object = value as Record<string, unknown>;
  for (const key of Object.keys(object)) {
    if (!['input', 'model', 'dictionary', 'words', 'skip_unreadable'].includes(key))
      throw new ApiError(400, `Unsupported parameter ${key}.`, 'invalid_parameter', key);
  }
  return validateSpeech({
    input: object.input,
    reader_model: object.model ?? 'chibi-yomi',
    ...(object.dictionary === undefined ? {} : { dictionary: object.dictionary }),
    ...(object.words === undefined ? {} : { words: object.words }),
    ...(object.skip_unreadable === undefined ? {} : { skip_unreadable: object.skip_unreadable }),
  });
}
