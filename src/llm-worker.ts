import { DurableObject } from 'cloudflare:workers';
import * as llm from '../runtime/llm/web/simd/chibi_llm.js';
import llmWasm from '../runtime/llm/web/simd/chibi_llm_bg.wasm?module';
import { prompt } from '../node_modules/chibi-runtime/js/llm.mjs';
import { modelVariant } from './models.ts';
import { installKvCache } from './kv-cache.ts';
import { loadWeights } from './model-assets.ts';
import { readJson } from './request.ts';
import { validateChat } from './chat-request.ts';
import { createQuota, consumeQuota } from './quota.ts';
import { ApiError, errorResponse, errorBody } from './errors.ts';

interface Env {
  ASSETS: Fetcher;
  TTS_DAILY_REQUESTS_PER_SHARD?: string;
  MODEL_ENGINE: DurableObjectNamespace;
}
let active = false;
let activeStream: { requestId: string; cancel(): void } | undefined;
const encoder = new TextEncoder();

export class LlmEngine extends DurableObject<Env> {
  private inference?: { requestId: string; model: llm.Llm };
  prefill(requestId: string, ids: number[]): void {
    if (this.inference?.requestId !== requestId)
      throw new Error('The inference request is no longer active.');
    this.inference.model.prefill(Uint32Array.from(ids));
  }
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    createQuota(ctx);
  }
  cancel(requestId: string): void {
    if (activeStream?.requestId === requestId) activeStream.cancel();
  }
  async fetch(request: Request): Promise<Response> {
    const requestId = request.headers.get('X-Request-Id') ?? crypto.randomUUID();
    let model: llm.Llm | undefined;
    let owned = false;
    let clearKv: (() => void) | undefined;
    const release = () => {
      if (!owned) return;
      owned = false;
      model?.free();
      model = undefined;
      if (this.inference?.requestId === requestId) this.inference = undefined;
      clearKv?.();
      clearKv = undefined;
      active = false;
      if (activeStream?.requestId === requestId) activeStream = undefined;
    };
    try {
      if (request.method !== 'POST' || new URL(request.url).pathname !== '/chat')
        throw new ApiError(404, 'Unknown endpoint.', 'not_found');
      const chat = validateChat(await readJson(request));
      request.signal.throwIfAborted();
      if (active)
        throw new ApiError(
          429,
          'The chat model is processing another request. Retry after it completes.',
          'model_busy',
        );
      active = true;
      owned = true;
      consumeQuota(this.ctx, this.env.TTS_DAILY_REQUESTS_PER_SHARD);
      llm.initSync({ module: llmWasm });
      const { name, type } = modelVariant(chat.model, 'llm', 'chibi-llm');
      await loadWeights(this.env.ASSETS, llm, name, type);
      request.signal.throwIfAborted();
      model = llm.Llm.from_reserved(chat.seed);
      const defaults = JSON.parse(model.defaults());
      const ids = model.encode(prompt(defaults.chat, chat.card, chat.messages));
      const contextSize = model.context_size();
      if (ids.length >= contextSize)
        throw new ApiError(
          400,
          `The formatted conversation exceeds the model context of ${contextSize} tokens.`,
          'context_too_long',
          'messages',
        );
      if (ids.length > 768) {
        clearKv = installKvCache(this.ctx);
        model.external_cache(true);
      }
      // Each local RPC is a DO event, giving a long prefill a fresh CPU budget.
      this.inference = { requestId, model };
      const self = this.env.MODEL_ENGINE.get(this.ctx.id) as unknown as {
        prefill(requestId: string, ids: number[]): Promise<void>;
      };
      for (let offset = 0; offset < ids.length; offset += 32) {
        const chunk = ids.subarray(offset, offset + 32);
        if (clearKv) await self.prefill(requestId, [...chunk]);
        else model.prefill(chunk);
        request.signal.throwIfAborted();
      }
      const limit = Math.min(chat.max_tokens, contextSize - ids.length);
      const created = Math.floor(Date.now() / 1000);
      const id = `chatcmpl-${requestId}`;
      const base = { id, created, model: chat.model };
      if (!chat.stream) {
        const result = JSON.parse(
          model.reply(ids, limit, chat.temperature, chat.top_k, chat.top_p, chat.repetition_penalty),
        );
        const tokens = result.tokens.length;
        const response = Response.json({
          ...base,
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: result.text.trim() },
              finish_reason: tokens >= limit ? 'length' : 'stop',
            },
          ],
          usage: { prompt_tokens: ids.length, completion_tokens: tokens, total_tokens: ids.length + tokens },
        });
        release();
        return response;
      }
      model.begin(ids);
      const tokens: number[] = [];
      let decoded = '';
      let stopped = false;
      let controller: ReadableStreamDefaultController<Uint8Array>;
      const abort = () => {
        stopped = true;
        release();
        controller.error(request.signal.reason);
      };
      const finish = () => {
        stopped = true;
        request.signal.removeEventListener('abort', abort);
        release();
      };
      const chunk = (delta: unknown, reason: string | null = null) =>
        encoder.encode(
          `data: ${JSON.stringify({
            ...base,
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta, finish_reason: reason }],
          })}\n\n`,
        );
      const body = new ReadableStream<Uint8Array>(
        {
          start(output) {
            controller = output;
            request.signal.addEventListener('abort', abort, { once: true });
            if (request.signal.aborted) abort();
          },
          async pull(output) {
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
            if (stopped) return;
            try {
              const token =
                tokens.length >= limit
                  ? -1
                  : model!.next(chat.temperature, chat.top_k, chat.top_p, chat.repetition_penalty);
              if (token < 0) {
                const final = model!.decode(Uint32Array.from(tokens));
                if (final.length > decoded.length)
                  output.enqueue(chunk({ content: final.slice(decoded.length) }));
                output.enqueue(chunk({}, tokens.length >= limit ? 'length' : 'stop'));
                output.enqueue(encoder.encode('data: [DONE]\n\n'));
                finish();
                output.close();
                return;
              }
              tokens.push(token);
              const text = model!.decode(Uint32Array.from(tokens));
              // Hold an unfinished byte token until the decoded UTF-8 character is complete.
              const stable = text.endsWith('\ufffd') ? text.replace(/\ufffd+$/, '') : text;
              if (stable.length > decoded.length)
                output.enqueue(
                  chunk({
                    ...(tokens.length === 1 ? { role: 'assistant' } : {}),
                    content: stable.slice(decoded.length),
                  }),
                );
              decoded = stable;
            } catch (error) {
              output.enqueue(encoder.encode(`data: ${JSON.stringify(errorBody(error))}\n\n`));
              finish();
              output.close();
            }
          },
          cancel() {
            finish();
          },
        },
        { highWaterMark: 0 },
      );
      activeStream = {
        requestId,
        cancel() {
          if (!stopped) {
            finish();
            controller.close();
          }
        },
      };
      return new Response(body, {
        headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store, no-transform' },
      });
    } catch (error) {
      console.error('llm_error', { errorType: error instanceof Error ? error.name : 'unknown' });
      release();
      return errorResponse(error, requestId);
    }
  }
}

export default {
  fetch() {
    return new Response('Not found', { status: 404 });
  },
};
