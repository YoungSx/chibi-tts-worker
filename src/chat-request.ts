import { modelVariant } from './models.ts';
import { ApiError } from './errors.ts';
import { numeric, boolean } from './request.ts';

export interface ChatRequest {
  model: string;
  card: string;
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  max_tokens: number;
  temperature: number;
  top_k: number;
  top_p: number;
  repetition_penalty: number;
  seed: number;
  stream: boolean;
}

export function validateChat(value: unknown): ChatRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new ApiError(400, 'The request body must be an object.', 'invalid_json');
  const object = value as Record<string, unknown>;
  const keys = [
    'model',
    'card',
    'messages',
    'max_tokens',
    'temperature',
    'top_k',
    'top_p',
    'repetition_penalty',
    'seed',
    'stream',
  ];
  for (const key of Object.keys(object))
    if (!keys.includes(key))
      throw new ApiError(400, `Unsupported parameter ${key}.`, 'invalid_parameter', key);
  const invalid = (key: string): never => {
    throw new ApiError(400, `Invalid ${key}.`, 'invalid_parameter', key);
  };
  const model = object.model ?? 'chibi-llm';
  modelVariant(model, 'llm', 'chibi-llm');
  if (!Array.isArray(object.messages) || !object.messages.length || object.messages.length > 33)
    invalid('messages');
  const source = [...(object.messages as Array<{ role: string; content: string }>)];
  const system = source[0]?.role === 'system' ? source.shift() : undefined;
  const card = object.card ?? system?.content ?? '名前はミオ、一人称はわたし、口調はやわらかいくだけた口調。';
  if (typeof card !== 'string' || !card.trim() || card.length > 16384) invalid('card');
  if (!source.length || source.length % 2 === 0) invalid('messages');
  let characters = (card as string).length;
  const messages = source.map((message, index) => {
    const role = index % 2 === 0 ? 'user' : 'assistant';
    if (!message || message.role !== role || typeof message.content !== 'string' || !message.content.trim())
      invalid('messages');
    characters += message.content.length;
    return { role: role as 'user' | 'assistant', content: message.content };
  });
  if (characters > 32768) invalid('messages');
  const max = numeric(object, 'max_tokens', 64, 1, 4096);
  const topK = numeric(object, 'top_k', 50, 0, 0xffffffff);
  const seed = numeric(object, 'seed', 0, 0, 0xffffffff);
  if (![max, topK, seed].every(Number.isInteger)) invalid('max_tokens, top_k or seed');
  return {
    model: model as string,
    card: card as string,
    messages,
    max_tokens: max,
    temperature: numeric(object, 'temperature', 0.7, 0, 2),
    top_k: topK,
    top_p: numeric(object, 'top_p', 0.9, 0.01, 1),
    repetition_penalty: numeric(object, 'repetition_penalty', 1.1, 1, 2),
    seed,
    stream: boolean(object, 'stream'),
  };
}
