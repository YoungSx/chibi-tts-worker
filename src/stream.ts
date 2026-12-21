import { encodeAudio } from './audio.ts';
import { ApiError, errorBody } from './errors.ts';

const AUDIO_CHUNK_SAMPLES = 2400;
const encoder = new TextEncoder();

function event(type: string, fields: Record<string, unknown>): Uint8Array {
  return encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
}

/** Pull-driven SSE audio. Only one synthesized utterance is retained at a time. */
export function streamAudio(
  chunks: Generator<Float32Array, void>,
  sampleRate: number,
  requestId: string,
  signal: AbortSignal,
  metadata?: () => unknown,
  peak: number | null = 0.99,
): Response {
  signal.throwIfAborted();
  const first = chunks.next();
  if (first.done) throw new ApiError(422, 'The model produced no audio.', 'unreadable_input', 'input');
  let pending: Uint8Array | undefined;
  try {
    pending = new Uint8Array(encodeAudio(first.value, sampleRate, 'pcm', peak));
  } catch (error) {
    chunks.return();
    throw error;
  }
  let samples = first.value.length;
  let offset = 0;
  let active = true;
  let output: ReadableStreamDefaultController<Uint8Array>;

  function finish(): void {
    active = false;
    pending = undefined;
    chunks.return();
    signal.removeEventListener('abort', abort);
  }

  function abort(): void {
    if (!active) return;
    finish();
    output.error(signal.reason);
  }

  const body = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        output = controller;
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
      },
      async pull(controller) {
        // Yield to network I/O and cancellation before doing more synchronous WASM work.
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        if (!active) return;
        try {
          if (!pending) {
            const next = chunks.next();
            if (next.done) {
              controller.enqueue(
                event('speech.audio.done', {
                  samples,
                  sample_rate: sampleRate,
                  audio_duration: samples / sampleRate,
                }),
              );
              finish();
              controller.close();
              return;
            }
            pending = new Uint8Array(encodeAudio(next.value, sampleRate, 'pcm', peak));
            samples += next.value.length;
            offset = 0;
          }
          const end = Math.min(offset + AUDIO_CHUNK_SAMPLES * 2, pending.length);
          const packet = pending.subarray(offset, end);
          controller.enqueue(
            event('speech.audio.delta', {
              audio: btoa(String.fromCharCode(...packet)),
              ...(offset === 0 && metadata ? { segment: metadata() } : {}),
            }),
          );
          offset = end;
          if (offset === pending.length) pending = undefined;
        } catch (error) {
          if (!(error instanceof ApiError))
            console.error('tts_stream_failed', {
              requestId,
              errorType: error instanceof Error ? error.name : 'unknown',
            });
          finish();
          controller.enqueue(event('error', errorBody(error)));
          controller.close();
        }
      },
      cancel() {
        finish();
      },
    },
    { highWaterMark: 0 },
  );

  return new Response(body, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store, no-transform',
      'X-Request-Id': requestId,
      'X-Audio-Sample-Rate': String(sampleRate),
    },
  });
}
