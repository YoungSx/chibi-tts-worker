# Runtime bindings

These files extend the bindings of chibi-runtime v0.2.0, source commit `2f92f5b1e471a8f871525d7263858e7fcabace5b`.

The patch exposes reference TTS stages, fixed durations and phase-noise controls. It gives each binding ownership of its model allocation so freeing a model releases its weights. The LLM binding exposes the model context size and an optional exact float32 KV cache backed by Durable Object SQLite. The attention and model computations retain their upstream implementation.

`manifest.json` records SHA-256 for the patch and built files. Model preparation verifies them. `npm run build:runtime` downloads the pinned source, applies `advanced.patch`, and reproduces the artifacts with Rust 1.98.0 and wasm-bindgen 0.2.130. The build script checks the resulting hashes.

The original Apache-2.0 license is included in `licenses/chibi-runtime.txt`. The model weights keep their separate upstream licenses.
