import { ApiError } from './errors.ts';

export interface Pronunciation {
  text: string;
  reading?: string;
  symbols?: string[];
  pitch?: number[];
  fixed_durations?: number[];
}

function invalid(param: string, message: string): never {
  throw new ApiError(400, message, 'invalid_parameter', param);
}

export function validatePronunciation(
  object: Record<string, unknown>,
  text: string,
  param = 'input',
): Pronunciation {
  const result: Pronunciation = { text };
  if (object.reading !== undefined) {
    if (
      typeof object.reading !== 'string' ||
      !object.reading.trim() ||
      [...object.reading].length > 4096 ||
      !/^[\p{Script=Katakana}\p{Script=Hiragana}ー'/_\s]+$/u.test(object.reading)
    )
      invalid(param, 'reading must contain kana and accent marks.');
    result.reading = object.reading.normalize('NFKC').trim();
  }
  if (object.symbols !== undefined || object.pitch !== undefined) {
    const symbols = object.symbols;
    const pitch = object.pitch;
    if (
      !Array.isArray(symbols) ||
      !Array.isArray(pitch) ||
      symbols.length < 3 ||
      symbols.length > 4096 ||
      symbols.length !== pitch.length ||
      symbols[0] !== '<bos>' ||
      symbols.at(-1) !== '<eos>' ||
      symbols.some((symbol) => typeof symbol !== 'string' || symbol.length > 16) ||
      pitch.some((value) => !Number.isInteger(value) || value < 0 || value > 3)
    )
      invalid(param, 'symbols and pitch must describe a valid layer 1 utterance.');
    if (result.reading !== undefined) invalid(param, 'Supply one pronunciation representation per segment.');
    result.symbols = symbols as string[];
    result.pitch = pitch as number[];
  }
  if (object.fixed_durations !== undefined) {
    const durations = object.fixed_durations;
    if (
      !Array.isArray(durations) ||
      !durations.length ||
      durations.length > 4096 ||
      durations.some((value) => !Number.isInteger(value) || value < 0 || value > 0xffffffff)
    )
      invalid(param, 'fixed_durations must contain uint32 frame counts.');
    result.fixed_durations = durations as number[];
  }
  return result;
}

export function validateSegments(value: unknown): Pronunciation[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.length || value.length > 512)
    invalid('segments', 'segments must be a nonempty array.');
  let length = 0;
  return value.map((segment) => {
    if (!segment || typeof segment !== 'object' || Array.isArray(segment))
      invalid('segments', 'Each segment must be an object.');
    for (const key of Object.keys(segment))
      if (!['text', 'reading', 'symbols', 'pitch', 'fixed_durations'].includes(key))
        invalid('segments', 'Unknown segment parameter.');
    if (typeof segment.text !== 'string' || !segment.text.trim())
      invalid('segments', 'Each segment needs text.');
    length += [...segment.text].length;
    const text = segment.text.normalize('NFKC').trim();
    if (length > 4096 || [...text].length > 4096)
      invalid('segments', 'The combined segment text exceeds 4096 characters.');
    return validatePronunciation(segment, text, 'segments');
  });
}

export function validateNoise(value: unknown, param: string): number[] | undefined {
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) ||
    value.some(
      (sample) =>
        typeof sample !== 'number' || !Number.isFinite(sample) || !Number.isFinite(Math.fround(sample)),
    )
  )
    invalid(param, `${param} must contain finite float samples.`);
  return value as number[];
}
