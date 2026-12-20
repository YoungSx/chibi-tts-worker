import { ApiError, errorResponse } from './errors.ts';
import { MODEL, readSpeech } from './request.ts';

export interface Env {
  ASSETS: Fetcher;
  TTS_ENGINE: DurableObjectNamespace;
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

export async function handleRequest(request: Request, env: Env): Promise<Response> {
  const requestId = crypto.randomUUID();
  const path = new URL(request.url).pathname;
  try {
    if (path === '/health' && (request.method === 'GET' || request.method === 'HEAD')) {
      return Response.json({ status: 'ok' }, { headers: { 'Cache-Control': 'no-store', 'X-Request-Id': requestId } });
    }
    if (path !== '/v1/audio/speech' && path !== '/v1/models') {
      throw new ApiError(404, 'The requested endpoint does not exist.', 'not_found');
    }
    if (!authenticated(request, env.TTS_API_KEY)) {
      throw new ApiError(401, 'A valid Bearer API key is required.', 'invalid_api_key');
    }
    if (path === '/v1/models' && request.method === 'GET') {
      return Response.json({ object: 'list', data: [{ id: MODEL, object: 'model', created: 0, owned_by: 'simulacra-inc' }] },
        { headers: { 'Cache-Control': 'no-store', 'X-Request-Id': requestId } });
    }
    if (path === '/v1/models') throw new ApiError(405, 'Use GET for this endpoint.', 'method_not_allowed', null, 'GET');
    if (request.method !== 'POST') throw new ApiError(405, 'Use POST for this endpoint.', 'method_not_allowed');
    const speech = await readSpeech(request);
    const id = env.TTS_ENGINE.idFromName(`tts-v1:${shardFor(requestId, env.TTS_SHARDS)}`);
    const result = await env.TTS_ENGINE.get(id).fetch(new Request('https://tts.internal/speech', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Request-Id': requestId },
      body: JSON.stringify(speech),
      signal: request.signal,
    }));
    const headers = new Headers(result.headers);
    headers.set('X-Request-Id', requestId);
    headers.set('Cache-Control', 'no-store, no-transform');
    return new Response(result.body, { status: result.status, headers });
  } catch (error) {
    if (!(error instanceof ApiError)) console.error('tts_request_failed', { requestId, errorType: error instanceof Error ? error.name : 'unknown' });
    return errorResponse(error, requestId);
  }
}
