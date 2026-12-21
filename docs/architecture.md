# Architecture and porting work

The upstream project already provides small, single-threaded SIMD WASM modules. This repository reuses the pinned model weights, Japanese frontend and model computations. Extended wasm-bindgen interfaces expose advanced TTS controls and reclaim model allocations. LLM contexts can store exact float32 KV data in SQLite and prefill through local DO RPC events.

## Request path

1. The ordinary Worker checks the Bearer key, JSON body, model, voice, speed, and text bounds.
2. A stable, bounded pool of SQLite Durable Objects receives validated requests. The default pool has one object.
3. The object consumes a persisted UTC daily request allowance.
4. The engine fetches the pinned models and dictionary through its Static Assets binding, verifies size and SHA-256, and initializes precompiled WASM with `initSync`.
5. The upstream frontend converts each sentence into phonemes and pitch marks. The adapter splits long segments and enforces the model token limit.
6. Synchronous WASM inference produces float32 samples for one utterance. Complete WAV/PCM collects the whole clip before applying the upstream peak limiter. SSE limits each utterance separately and streams its PCM before synthesizing the next one.

The engine promise is reused within an isolate and cleared if initialization fails. No `await` occurs during actual shared WASM inference. Objects can be evicted; SQLite retains only quota state, and models are reloaded when needed.

## Streaming

`response_format=pcm` and `stream_format=sse` returns a pull-driven `ReadableStream` with a zero high-water mark. The first utterance is synthesized and encoded before committing HTTP headers so initial inference failures can return a structured JSON error. Each pull yields to runtime I/O before sending at most 2,400 PCM samples in an audio event. The generator advances only after the current utterance has been consumed, and closes when the reader cancels or the request is aborted. The entry Worker forwards the body directly.

SSE wraps PCM packets in `speech.audio.delta` events and ends with `speech.audio.done`, including final sample count, sample rate and duration. A later synthesis failure ends with a sanitized `error` event. The stream enforces the cumulative 30-second output limit before sending an overflowing utterance, and all attempts consume the same persisted request quota.

The stream has no final `Content-Length` or duration header. Cloudflare deployment testing exposed raw stream errors as a successful EOF, so complete WAV/PCM responses finish synthesis before returning a length-bearing body or a structured HTTP error. Per-utterance SSE limiting can produce different gain from complete-clip limiting. The pinned model exposes synchronous whole-utterance inference, so first-audio latency includes one inference call and any cold initialization. Output event size is a transport bound and does not change the model's synthesis granularity.

## Why Durable Objects

Workers Free gives ordinary HTTP handlers a 10 ms CPU budget, which is too small for these synthesis workloads. A SQLite DO provides the execution context for heavier inference. The deployed Free-account samples successfully consumed more than 10 ms of DO CPU; the full platform timeout has not been stress-tested.

Static Assets keeps model files out of the Worker bundle and keeps runtime model loading on Cloudflare. The tested bundle was approximately 455 KiB and passed Cloudflare startup validation in 3 ms. The application does not require Workers AI, R2, an external inference server, or Python at runtime.

## Service boundaries

The adapter adds OpenAI-style HTTP fields, authentication, structured errors, input/output limits, incremental PCM delivery, SSE events, and persisted quotas. The model supplies Japanese speech with its existing voices.

The tests compare actual PCM against upstream `Speaker` output using the same pinned SIMD modules. This verifies the adaptation for the tested samples; it is not a benchmark of pronunciation accuracy or a subjective voice-quality evaluation.

## Companion models

ASR and LLM execute in separate Worker isolates and SQLite Durable Objects. The entry Worker authenticates and bounds requests, then calls their DO namespaces. Model assets larger than 16 MiB are split during preparation and copied into reserved WASM memory after each part passes its size and SHA-256 check. The LLM releases its model after each request and uses an explicit DO cancellation RPC for streamed responses.

The browser page runs upstream modules in a Web Worker and selects SIMD through the upstream loader. Mecari runs there, and can supply an explicit reading to server TTS. Offline Python commands are available through the pinned upstream CLI launcher.
