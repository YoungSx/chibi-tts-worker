import { DurableObject } from 'cloudflare:workers';
import type { Env } from './api.ts';
import { encodeAudio } from './audio.ts';
import { getEngine } from './engine.ts';
import { ApiError, errorResponse } from './errors.ts';
import { readJson, validateSpeech, validateReading } from './request.ts';
import { streamAudio } from './stream.ts';
import { createQuota, consumeQuota } from './quota.ts';
import { readings } from './readings.ts';

export class TtsEngine extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    createQuota(ctx);
  }

  async fetch(request: Request): Promise<Response> {
    const requestId = request.headers.get('X-Request-Id') ?? crypto.randomUUID();
    try {
      const path = new URL(request.url).pathname;
      if (request.method !== 'POST' || !['/speech', '/readings', '/phonemes', '/voices'].includes(path)) {
        throw new ApiError(404, 'The requested endpoint does not exist.', 'not_found');
      }
      const value = await readJson(request);
      const speech = path === '/readings' ? validateReading(value) : validateSpeech(value);
      request.signal.throwIfAborted();
      consumeQuota(this.ctx, this.env.TTS_DAILY_REQUESTS_PER_SHARD);
      if (path === '/readings') return Response.json(await readings(this.env, speech));
      const engine = await getEngine(this.env, speech.model, speech.reader_model);
      request.signal.throwIfAborted();
      if (path === '/phonemes')
        return Response.json({ model: speech.model, segments: engine.phonemes(speech) });
      if (path === '/voices')
        return Response.json({
          model: speech.model,
          voices: engine.synthesizer.voices(),
          sample_rate: engine.sampleRate,
        });
      if (speech.stream_format === 'sse') {
        let segment: import('./engine.ts').SpeechSegment | undefined;
        return streamAudio(
          engine.chunks(speech, (value) => {
            segment = value;
          }),
          engine.sampleRate,
          requestId,
          request.signal,
          speech.include_metadata || speech.include_stages ? () => segment : undefined,
          speech.peak,
        );
      }
      const { audio, sampleRate } = engine.speak(speech);
      const body = encodeAudio(audio, sampleRate, speech.response_format, speech.peak);
      return new Response(body, {
        headers: {
          'Content-Type': speech.response_format === 'wav' ? 'audio/wav' : 'audio/pcm',
          'Content-Length': String(body.byteLength),
          'Cache-Control': 'no-store',
          'X-Request-Id': requestId,
          'X-Audio-Sample-Rate': String(sampleRate),
          'X-Audio-Duration': (audio.length / sampleRate).toFixed(6),
        },
      });
    } catch (error) {
      if (!(error instanceof ApiError))
        console.error('tts_engine_failed', {
          requestId,
          errorType: error instanceof Error ? error.name : 'unknown',
        });
      return errorResponse(error, requestId);
    }
  }
}
