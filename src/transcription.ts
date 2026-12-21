import { modelVariant } from './models.ts';
import { ApiError } from './errors.ts';

export const MAX_TRANSCRIPTION_BYTES = 6 * 1024 * 1024;
export interface TranscriptionRequest {
  samples: Int16Array;
  model: string;
  mode: 'offline' | 'stream';
  response_format: 'json' | 'text';
}

export async function readTranscription(request: Request): Promise<TranscriptionRequest> {
  const contentType = request.headers.get('Content-Type') ?? '';
  if (!contentType.startsWith('multipart/form-data'))
    throw new ApiError(415, 'Use multipart/form-data with a PCM WAV file.', 'unsupported_media_type');
  const form = await request.formData();
  for (const key of form.keys()) {
    if (!['file', 'model', 'language', 'response_format', 'mode'].includes(key))
      throw new ApiError(400, `Unsupported parameter ${key}.`, 'invalid_parameter', key);
    if (form.getAll(key).length !== 1)
      throw new ApiError(400, 'Parameters must occur once.', 'invalid_parameter', key);
  }
  const file = form.get('file');
  if (!file || typeof file === 'string' || file.size > MAX_TRANSCRIPTION_BYTES)
    throw new ApiError(400, 'file must be a PCM WAV file.', 'invalid_parameter', 'file');
  const model = String(form.get('model') ?? 'chibi-asr');
  modelVariant(model, 'asr', 'chibi-asr');
  if (form.has('language') && form.get('language') !== 'ja')
    throw new ApiError(400, 'language must be ja.', 'invalid_parameter', 'language');
  const mode = form.get('mode') ?? 'offline';
  const format = form.get('response_format') ?? 'json';
  if (mode !== 'offline' && mode !== 'stream')
    throw new ApiError(400, 'mode must be offline or stream.', 'invalid_parameter', 'mode');
  if (format !== 'json' && format !== 'text')
    throw new ApiError(400, 'response_format must be json or text.', 'invalid_parameter', 'response_format');
  return { model, samples: wavSamples(await file.arrayBuffer()), mode, response_format: format };
}

export function wavSamples(bytes: ArrayBuffer): Int16Array {
  const bad = (): never => {
    throw new ApiError(
      400,
      'file must be a valid 16-bit PCM WAV, mono or stereo, 8–48 kHz, at most 30 seconds.',
      'invalid_audio',
      'file',
    );
  };
  const view = new DataView(bytes);
  const text = (at: number, length: number) => String.fromCharCode(...new Uint8Array(bytes, at, length));
  if (
    bytes.byteLength < 44 ||
    text(0, 4) !== 'RIFF' ||
    text(8, 4) !== 'WAVE' ||
    view.getUint32(4, true) + 8 > bytes.byteLength
  )
    bad();
  let channels = 0;
  let rate = 0;
  let data: DataView | undefined;
  const end = view.getUint32(4, true) + 8;
  for (let at = 12; at + 8 <= end; ) {
    const size = view.getUint32(at + 4, true);
    if (at + 8 + size > end) bad();
    const kind = text(at, 4);
    if (kind === 'fmt ') {
      if (size < 16 || view.getUint16(at + 8, true) !== 1 || view.getUint16(at + 22, true) !== 16) bad();
      channels = view.getUint16(at + 10, true);
      rate = view.getUint32(at + 12, true);
      if (
        ![1, 2].includes(channels) ||
        rate < 8000 ||
        rate > 48000 ||
        view.getUint16(at + 20, true) !== channels * 2
      )
        bad();
    } else if (kind === 'data') {
      if (data) bad();
      data = new DataView(bytes, at + 8, size);
    }
    at += 8 + size + (size % 2);
  }
  if (!data || !channels || !rate || !data.byteLength || data.byteLength % (channels * 2)) bad();
  const audio = data!;
  const frames = audio.byteLength / (channels * 2);
  if (frames / rate > 30) bad();
  const samples = new Int16Array(Math.floor((frames * 16000) / rate));
  const sample = (frame: number) => {
    let value = audio.getInt16(frame * channels * 2, true);
    if (channels === 2) value = (value + audio.getInt16(frame * 4 + 2, true)) / 2;
    return value;
  };
  for (let index = 0; index < samples.length; index++) {
    const position = (index * rate) / 16000;
    const first = Math.floor(position);
    const fraction = position - first;
    samples[index] = Math.round(
      sample(first) * (1 - fraction) + sample(Math.min(first + 1, frames - 1)) * fraction,
    );
  }
  return samples;
}
