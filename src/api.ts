import { publicModel } from './public-model.ts';
import { ApiError, errorResponse } from './errors.ts';
import { MODEL, readSpeech, readBody, readJson, validateSpeech } from './request.ts';
import { validateReading } from './request.ts';
import { validateChat } from './chat-request.ts';
import { MAX_TRANSCRIPTION_BYTES } from './transcription.ts';
import manifest from '../models/manifest.json' with { type: 'json' };

export interface Env {
  ASSETS: Fetcher;
  TTS_ENGINE: DurableObjectNamespace;
  ASR_ENGINE?: DurableObjectNamespace;
  LLM_ENGINE?: DurableObjectNamespace;
  TTS_API_KEY: string;
  TTS_SHARDS?: string;
  TTS_DAILY_REQUESTS_PER_SHARD?: string;
}

function authenticated(request: Request, expected: string | undefined): boolean {
  if (!expected) throw new ApiError(503, 'The speech service is not configured.', 'service_unavailable');
  const authorization = request.headers.get('Authorization') ?? '';
  if (!/^Bearer /i.test(authorization)) return false;
  const provided = authorization.slice(7);
  if (provided.length !== expected.length) return false;
  let difference = 0;
  for (let i = 0; i < expected.length; i++) difference |= provided.charCodeAt(i) ^ expected.charCodeAt(i);
  return difference === 0;
}

function shardFor(requestId: string, configured: string | undefined): number {
  const count = Number(configured ?? '1');
  if (!Number.isInteger(count) || count < 1 || count > 8) return 0;
  let hash = 0;
  for (let i = 0; i < requestId.length; i++) hash = (Math.imul(hash, 31) + requestId.charCodeAt(i)) >>> 0;
  return hash % count;
}

export async function handleRequest(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const requestId = crypto.randomUUID();
  const path = new URL(request.url).pathname;
  try {
    if (path.startsWith('/model-data/') && request.method === 'GET')
      return publicModel(request, env.ASSETS, ctx);
    if (path === '/health' && (request.method === 'GET' || request.method === 'HEAD')) {
      return Response.json(
        { status: 'ok' },
        { headers: { 'Cache-Control': 'no-store', 'X-Request-Id': requestId } },
      );
    }
    const routes: Record<string, string> = {
      '/v1/audio/speech': '/speech',
      '/v1/audio/readings': '/readings',
      '/v1/audio/phonemes': '/phonemes',
      '/v1/audio/voices': '/voices',
      '/v1/audio/transcriptions': '/transcriptions',
      '/v1/chat/completions': '/chat',
    };
    if (!(path in routes) && path !== '/v1/models') {
      throw new ApiError(404, 'The requested endpoint does not exist.', 'not_found');
    }
    if (!authenticated(request, env.TTS_API_KEY)) {
      throw new ApiError(401, 'A valid Bearer API key is required.', 'invalid_api_key');
    }
    if (path === '/v1/models' && request.method === 'GET') {
      return Response.json(
        {
          object: 'list',
          data: manifest.models
            .filter(
              (model) =>
                ['tts', 'yomi'].includes(model.crate) ||
                (model.crate === 'asr' && env.ASR_ENGINE) ||
                (model.crate === 'llm' && env.LLM_ENGINE),
            )
            .map((model) => ({ id: model.name, object: 'model', created: 0, owned_by: 'simulacra-inc' })),
        },
        { headers: { 'Cache-Control': 'no-store', 'X-Request-Id': requestId } },
      );
    }
    if (path === '/v1/models')
      throw new ApiError(405, 'Use GET for this endpoint.', 'method_not_allowed', null, 'GET');
    const voices = path === '/v1/audio/voices';
    if (request.method !== (voices ? 'GET' : 'POST'))
      throw new ApiError(
        405,
        `Use ${voices ? 'GET' : 'POST'} for this endpoint.`,
        'method_not_allowed',
        null,
        voices ? 'GET' : 'POST',
      );
    const target =
      path === '/v1/audio/transcriptions'
        ? env.ASR_ENGINE
        : path === '/v1/chat/completions'
          ? env.LLM_ENGINE
          : env.TTS_ENGINE;
    if (!target) throw new ApiError(503, 'This model service is not configured.', 'service_unavailable');
    let body: BodyInit;
    let contentType = 'application/json';
    if (path === '/v1/audio/transcriptions') {
      contentType = request.headers.get('Content-Type') ?? '';
      if (!contentType.startsWith('multipart/form-data'))
        throw new ApiError(415, 'Use multipart/form-data for transcription.', 'unsupported_media_type');
      body = await readBody(request, MAX_TRANSCRIPTION_BYTES);
    } else if (path === '/v1/chat/completions') {
      body = JSON.stringify(validateChat(await readJson(request)));
    } else if (path === '/v1/audio/readings') {
      const value = await readJson(request);
      validateReading(value);
      body = JSON.stringify(value);
    } else {
      const speech = voices
        ? validateSpeech({ input: '音声', model: new URL(request.url).searchParams.get('model') ?? MODEL })
        : await readSpeech(request);
      body = JSON.stringify(speech);
    }
    const id = target.idFromName(`tts-v1:${shardFor(requestId, env.TTS_SHARDS)}`);
    const stub = target.get(id);
    const result = await stub.fetch(
      new Request(`https://tts.internal${routes[path]}`, {
        method: 'POST',
        headers: { 'Content-Type': contentType, 'X-Request-Id': requestId },
        body,
        signal: request.signal,
      }),
    );
    const headers = new Headers(result.headers);
    headers.set('X-Request-Id', requestId);
    headers.set('Cache-Control', 'no-store, no-transform');
    let output = result.body;
    if (
      path === '/v1/chat/completions' &&
      result.headers.get('Content-Type') === 'text/event-stream' &&
      output
    ) {
      const source = output.getReader();
      const cancelModel = () => {
        const canceled = (stub as unknown as { cancel(requestId: string): Promise<void> }).cancel(requestId);
        ctx?.waitUntil(canceled);
        void canceled.catch(() => {});
      };
      request.signal.addEventListener('abort', cancelModel, { once: true });
      if (request.signal.aborted) cancelModel();
      output = new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            const next = await source.read();
            if (next.done) {
              request.signal.removeEventListener('abort', cancelModel);
              controller.close();
            } else controller.enqueue(next.value);
          },
          async cancel(reason) {
            request.signal.removeEventListener('abort', cancelModel);
            try {
              await (stub as unknown as { cancel(requestId: string): Promise<void> }).cancel(requestId);
            } finally {
              await source.cancel(reason);
            }
          },
        },
        { highWaterMark: 0 },
      );
    }
    return new Response(output, { status: result.status, headers });
  } catch (error) {
    if (!(error instanceof ApiError))
      console.error('tts_request_failed', {
        requestId,
        errorType: error instanceof Error ? error.name : 'unknown',
      });
    return errorResponse(error, requestId);
  }
}
