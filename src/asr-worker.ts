import { DurableObject } from 'cloudflare:workers';
import * as asr from '../runtime/asr/web/simd/chibi_asr.js';
import asrWasm from '../runtime/asr/web/simd/chibi_asr_bg.wasm?module';
import { modelVariant } from './models.ts';
import { loadWeights } from './model-assets.ts';
import { readBody } from './request.ts';
import { readTranscription, MAX_TRANSCRIPTION_BYTES } from './transcription.ts';
import { createQuota, consumeQuota } from './quota.ts';
import { ApiError, errorResponse } from './errors.ts';

interface Env {
  ASSETS: Fetcher;
  TTS_DAILY_REQUESTS_PER_SHARD?: string;
}
const recognizers = new Map<string, Promise<asr.Recognizer>>();
let loading = Promise.resolve();
function getRecognizer(env: Env, model: string): Promise<asr.Recognizer> {
  const { name, type } = modelVariant(model, 'asr', 'chibi-asr');
  const key = `${name}:${type}`;
  let pending = recognizers.get(key);
  if (!pending) {
    pending = loading.then(async () => {
      for (const [previousKey, previous] of recognizers) {
        if (previousKey !== key) {
          (await previous).free();
          recognizers.delete(previousKey);
        }
      }
      asr.initSync({ module: asrWasm });
      await loadWeights(env.ASSETS, asr, name, type);
      return asr.Recognizer.from_reserved();
    });
    loading = pending.then(
      () => {},
      () => {},
    );
    recognizers.set(key, pending);
    void pending.catch(() => {
      if (recognizers.get(key) === pending) recognizers.delete(key);
    });
  }
  return pending;
}

export class AsrEngine extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    createQuota(ctx);
  }
  async fetch(request: Request): Promise<Response> {
    const requestId = request.headers.get('X-Request-Id') ?? crypto.randomUUID();
    try {
      if (request.method !== 'POST' || new URL(request.url).pathname !== '/transcriptions')
        throw new ApiError(404, 'Unknown endpoint.', 'not_found');
      const bytes = await readBody(request, MAX_TRANSCRIPTION_BYTES);
      const audio = await readTranscription(
        new Request(request.url, { method: 'POST', headers: request.headers, body: bytes }),
      );
      request.signal.throwIfAborted();
      consumeQuota(this.ctx, this.env.TTS_DAILY_REQUESTS_PER_SHARD);
      const model = await getRecognizer(this.env, audio.model);
      request.signal.throwIfAborted();
      const result = JSON.parse(
        audio.mode === 'stream' ? model.stream(audio.samples) : model.recognize(audio.samples),
      );
      const text = result.sel ?? result.ctc ?? '';
      return audio.response_format === 'text'
        ? new Response(text, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
        : Response.json({ text, ...result });
    } catch (error) {
      return errorResponse(error, requestId);
    }
  }
}

export default {
  fetch() {
    return new Response('Not found', { status: 404 });
  },
};
