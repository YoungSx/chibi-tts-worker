import { ApiError } from './errors.ts';

export const MODEL = 'chibi-tts';
export const VOICES = ['mio', 'yamato'] as const;
export const MAX_INPUT_CHARS = 160;
export const MAX_BODY_BYTES = 8192;
export const MAX_AUDIO_SECONDS = 30;
export type Voice = typeof VOICES[number];
export type AudioFormat = 'wav' | 'pcm';
export type StreamFormat = 'audio' | 'sse';
export interface SpeechRequest {
  model: typeof MODEL;
  input: string;
  voice: Voice;
  speed: number;
  response_format: AudioFormat;
  stream_format: StreamFormat;
}

function invalid(message: string, param: string): never {
  throw new ApiError(400, message, 'invalid_parameter', param);
}

export function validateSpeech(value: unknown): SpeechRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ApiError(400, 'The request body must be a JSON object.', 'invalid_json');
  }
  const object = value as Record<string, unknown>;
  const keys = new Set(['model', 'input', 'voice', 'speed', 'response_format', 'stream_format']);
  for (const key of Object.keys(object)) if (!keys.has(key)) invalid(`Unsupported parameter: ${key}.`, key);
  if (typeof object.input !== 'string' || !object.input.trim()) invalid('input must be a nonempty string.', 'input');
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(object.input)) {
    invalid('input contains unsupported control characters.', 'input');
  }
  const input = object.input.normalize('NFKC').trim();
  if ([...object.input].length > MAX_INPUT_CHARS || [...input].length > MAX_INPUT_CHARS) {
    invalid(`input must contain at most ${MAX_INPUT_CHARS} Unicode characters, including after normalization.`, 'input');
  }
  const model = object.model === undefined ? MODEL : object.model;
  if (model !== MODEL) invalid(`model must be ${MODEL}.`, 'model');
  const voice = object.voice === undefined ? 'mio' : object.voice;
  if (voice !== 'mio' && voice !== 'yamato') invalid('voice must be mio or yamato.', 'voice');
  const format = object.response_format === undefined ? 'wav' : object.response_format;
  if (format !== 'wav' && format !== 'pcm') invalid('response_format must be wav or pcm.', 'response_format');
  const streamFormat = object.stream_format === undefined ? 'audio' : object.stream_format;
  if (streamFormat !== 'audio' && streamFormat !== 'sse') invalid('stream_format must be audio or sse.', 'stream_format');
  if (streamFormat === 'sse' && format !== 'pcm') invalid('SSE audio requires response_format=pcm.', 'response_format');
  const speed = object.speed === undefined ? 1 : object.speed;
  if (typeof speed !== 'number' || !Number.isFinite(speed) || speed < 0.5 || speed > 2) {
    invalid('speed must be a number between 0.5 and 2.', 'speed');
  }
  return { model: MODEL, input, voice, speed, response_format: format, stream_format: streamFormat };
}

export async function readSpeech(request: Request): Promise<SpeechRequest> {
  const contentType = request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
  if (contentType !== 'application/json') {
    throw new ApiError(415, 'Content-Type must be application/json.', 'unsupported_media_type');
  }
  const declared = Number(request.headers.get('Content-Length'));
  if (declared > MAX_BODY_BYTES) throw new ApiError(413, 'The request body is too large.', 'request_too_large');
  if (!request.body) throw new ApiError(400, 'The request body must contain JSON.', 'invalid_json');
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_BODY_BYTES) {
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
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  let value: unknown;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw new ApiError(400, 'The request body must contain valid UTF-8 JSON.', 'invalid_json'); }
  return validateSpeech(value);
}
