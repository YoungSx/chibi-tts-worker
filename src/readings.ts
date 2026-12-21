import { ApiError } from './errors.ts';
import { type SpeechRequest } from './request.ts';
import { getReader } from './engine.ts';
import { finished, sentences, shorter } from '../node_modules/chibi-runtime/js/frontend.js';
import type { Env } from './api.ts';

export async function readings(env: Env, request: SpeechRequest): Promise<unknown> {
  const { reader, words } = await getReader(env, request.reader_model);
  function read(text: string): unknown[] {
    reader.set_dictionary(request.words === false ? 'chibi-yomi-words 2\n' : (request.words ?? words));
    let result;
    try {
      for (const [word, reading] of Object.entries(request.dictionary ?? {})) reader.add_word(word, reading);
      result = { ...JSON.parse(reader.read_layer1(text)), ...JSON.parse(reader.read(text)) };
    } finally {
      reader.set_dictionary(words);
    }
    if (result.error || !result.symbols.length) {
      if (/long|limit|characters|tokens/i.test(result.error ?? '')) {
        const parts: string[] = shorter(text);
        if (parts.length && !parts.includes(text)) return parts.flatMap(read);
      }
      if (request.skip_unreadable) return [];
      throw new ApiError(422, 'The model could not read this text.', 'unreadable_input', 'input');
    }
    return [{ text, ...result }];
  }
  const segments = sentences(finished(request.input)).flatMap(read);
  if (!segments.length)
    throw new ApiError(422, 'The input has no readable text.', 'unreadable_input', 'input');
  return { model: request.reader_model, segments };
}
