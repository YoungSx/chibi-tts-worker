# Architecture and porting work

The upstream project already provides small, single-threaded SIMD WASM modules. This repository reuses its int4 model files, generated wasm-bindgen glue, Japanese phoneme frontend, and speech kernels unchanged.

## Request path

1. The ordinary Worker checks the Bearer key, JSON body, model, voice, speed, and text bounds.
2. A stable, bounded pool of SQLite Durable Objects receives validated requests. The default pool has one object.
3. The object consumes a persisted UTC daily request allowance.
4. The engine fetches the pinned models and dictionary through its Static Assets binding, verifies size and SHA-256, and initializes precompiled WASM with `initSync`.
5. The upstream frontend converts each sentence into phonemes and pitch marks. The adapter splits long segments and enforces the model token limit.
6. Synchronous WASM inference produces float32 samples. The server preserves the upstream peak-limiting behavior and encodes complete PCM/WAV output.

The engine promise is reused within an isolate and cleared if initialization fails. No `await` occurs during actual shared WASM inference. Objects can be evicted; SQLite retains only quota state, and models are reloaded when needed.

## Why Durable Objects

Workers Free gives ordinary HTTP handlers a 10 ms CPU budget, which is too small for these synthesis workloads. A SQLite DO provides the execution context for heavier inference. The deployed Free-account samples successfully consumed more than 10 ms of DO CPU; the full platform timeout has not been stress-tested.

Static Assets keeps model files out of the Worker bundle and keeps runtime model loading on Cloudflare. The tested bundle was approximately 455 KiB and passed Cloudflare startup validation in 3 ms. The application does not require Workers AI, R2, an external inference server, or Python at runtime.

## Service boundaries

The adapter adds OpenAI-style HTTP fields, authentication, structured errors, input/output limits, audio serialization, and persisted quotas. It does not retrain the model or add Chinese speech, new voices, emotions, voice cloning, or incremental audio generation.

The tests compare actual PCM against upstream `Speaker` output using the same pinned SIMD modules. This verifies the adaptation for the tested samples; it is not a benchmark of pronunciation accuracy or a subjective voice-quality evaluation.
