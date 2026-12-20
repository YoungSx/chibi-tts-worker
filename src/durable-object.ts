import { DurableObject } from 'cloudflare:workers';
import type { Env } from './api.ts';
import { encodeAudio } from './audio.ts';
import { getEngine } from './engine.ts';
import { ApiError, errorResponse } from './errors.ts';
import { readSpeech } from './request.ts';
import { streamAudio } from './stream.ts';

export class TtsEngine extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS quota (id INTEGER PRIMARY KEY CHECK(id = 1), day TEXT NOT NULL, used INTEGER NOT NULL)');
  }

  private consumeQuota(): void {
    const configured = Number(this.env.TTS_DAILY_REQUESTS_PER_SHARD ?? '1000');
    const limit = Number.isInteger(configured) && configured >= 1 && configured <= 10_000 ? configured : 1000;
    const day = new Date().toISOString().slice(0, 10);
    const updated = this.ctx.storage.sql.exec<{ used: number }>(
      `INSERT INTO quota(id, day, used) VALUES (1, ?, 1)
       ON CONFLICT(id) DO UPDATE SET day = excluded.day,
         used = CASE WHEN quota.day = excluded.day THEN quota.used + 1 ELSE 1 END
       WHERE quota.day != excluded.day OR quota.used < ? RETURNING used`, day, limit,
    ).toArray();
    if (!updated.length) throw new ApiError(429, 'The daily speech request limit has been reached. It resets at 00:00 UTC.', 'daily_limit_exceeded');
  }

  async fetch(request: Request): Promise<Response> {
    const requestId = request.headers.get('X-Request-Id') ?? crypto.randomUUID();
    try {
      if (request.method !== 'POST' || new URL(request.url).pathname !== '/speech') {
        throw new ApiError(404, 'The requested endpoint does not exist.', 'not_found');
      }
      const speech = await readSpeech(request);
      request.signal.throwIfAborted();
      this.consumeQuota();
      const engine = await getEngine(this.env);
      request.signal.throwIfAborted();
      if (speech.stream_format === 'sse') {
        return streamAudio(engine.chunks(speech), engine.sampleRate, requestId, request.signal);
      }
      const { audio, sampleRate } = engine.speak(speech);
      const body = encodeAudio(audio, sampleRate, speech.response_format);
      return new Response(body, { headers: {
        'Content-Type': speech.response_format === 'wav' ? 'audio/wav' : 'audio/pcm',
        'Content-Length': String(body.byteLength),
        'Cache-Control': 'no-store',
        'X-Request-Id': requestId,
        'X-Audio-Sample-Rate': String(sampleRate),
        'X-Audio-Duration': (audio.length / sampleRate).toFixed(6),
      } });
    } catch (error) {
      if (!(error instanceof ApiError)) console.error('tts_engine_failed', { requestId, errorType: error instanceof Error ? error.name : 'unknown' });
      return errorResponse(error, requestId);
    }
  }
}
