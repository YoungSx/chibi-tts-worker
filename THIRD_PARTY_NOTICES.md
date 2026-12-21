# Third-party notices

This service uses unmodified `chibi-runtime@0.2.0` from Simulacra, Inc., including its Rust/WebAssembly runtime, generated wasm-bindgen glue, and Japanese text frontend. Its source is licensed under Apache-2.0. The license text is included in `licenses/chibi-runtime.txt`.

The chibi-tts and chibi-yomi model cards identify their weights as Apache-2.0. The model revisions and SHA-256 hashes are pinned by the runtime package's catalog and recorded in `models/manifest.json`. The English dictionary comes from the pinned chibi-yomi repository.

- Runtime: https://github.com/simulacra-inc/chibi-runtime
- TTS model: https://huggingface.co/simulacra-inc/chibi-tts
- Reading model and dictionary: https://huggingface.co/simulacra-inc/chibi-yomi

The original runtime acknowledges wasm-bindgen and serde_json (MIT or Apache-2.0) and the GGUF format from ggml (MIT). Consult the upstream repositories for the full notices. This community integration is not an official OpenAI, Cloudflare, or Simulacra product.

The browser reader also uses Google Mecari, through the pinned simulacra-inc/mecari-web assets and chibi-runtime adapter. Its sources and notices are available at https://github.com/google/mecari and https://huggingface.co/simulacra-inc/mecari-web.
