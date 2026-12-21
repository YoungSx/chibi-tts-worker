# chibi-tts-worker

[![CI](https://github.com/YoungSx/chibi-tts-worker/actions/workflows/ci.yml/badge.svg)](https://github.com/YoungSx/chibi-tts-worker/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)

English · [简体中文](README.zh-CN.md) · [日本語](README.ja.md)

A Japanese text-to-speech API for Cloudflare Workers, using the [chibi-tts and chibi-yomi](https://nyosegawa.com/posts/chibi-tts-and-chibi-yomi/) WASM runtimes. A SQLite Durable Object runs inference, and Cloudflare Static Assets supplies the pinned models. Runtime requests stay on Cloudflare; no GPU server or external TTS API is needed.

The service has been tested on Workers Free with real audio and the official OpenAI Python SDK. The tested PCM outputs match the upstream runtime byte for byte. See [validation records](docs/deployment-validation.md) for the scope of those checks.

[Listen to mio](examples/mio.wav) · [Sample transcript](examples/mio.txt)

## Architecture

```text
Client → Worker (authentication and validation) → SQLite Durable Object (WASM inference) → WAV / PCM
                                                       ↓
                                                Static Assets (models)
```

The Worker stays within the small CPU budget of Workers Free. Model loading, synthesis, and audio encoding run in the Durable Object. The model weights, Japanese frontend, and Rust/WASM kernels come from `chibi-runtime@0.2.0` without modification. This repository adds the server adapter and API, not a new speech model.

## Quick start

Requires Node.js 24 or later.

```bash
git clone https://github.com/YoungSx/chibi-tts-worker.git
cd chibi-tts-worker
npm ci
npm test
```

`npm test` downloads the pinned int4 weights and dictionary, verifies their sizes and SHA-256 hashes, checks TypeScript and API boundaries, builds the Worker, and runs real workerd integration tests against upstream PCM. It does not need Cloudflare credentials or deploy a service.

For local development, copy `.dev.vars.example` to `.dev.vars`, replace its `TTS_API_KEY`, then run:

```bash
npm run dev
```

## Deploy to your account

SQLite Durable Objects and Static Assets have Free plan allowances. The project does not require Workers AI, R2, or an external database. Deployment does not upgrade your account plan.

```bash
npx wrangler login
npm run key
npm run build
npm run deploy
npx wrangler secret put TTS_API_KEY < .secrets/api-key
```

Wrangler prints your Worker URL. The deployment name defaults to `chibi-tts-api`; change `name` in `wrangler.jsonc` if you need another name. The API returns 503 until its secret is configured.

`npm run key` generates a 256-bit random key in `.secrets/api-key`, with file permissions 0600. It does not print the key or overwrite an existing one. Private keys, local deployment snapshots, model binaries, and generated test output are excluded from Git.

## API

Pitch controls, seeds, dictionaries, explicit readings, phoneme timing, int8, ASR, character chat and a browser interface are described in [Capabilities and APIs](docs/capabilities.md).


`POST /v1/audio/speech` accepts OpenAI-style fields. Use `Authorization: Bearer <your API key>` and `Content-Type: application/json`.

```json
{
  "model": "chibi-tts",
  "input": "今日はいい天気ですね。",
  "voice": "mio",
  "speed": 1,
  "response_format": "wav"
}
```

| Field | Supported values |
| --- | --- |
| `input` | Required; at most 4,096 Unicode code points, including after NFKC normalization |
| `model` | `chibi-tts`, the default |
| `voice` | `mio` (default) or `yamato` |
| `speed` | 0.25–4, default 1 |
| `response_format` | `wav` (default) or `pcm` |
| `stream_format` | `audio` (default) or `sse`. SSE requires `response_format=pcm` |

Output is mono, 24 kHz, signed 16-bit little-endian PCM. WAV includes a standard header. Responses provide `X-Audio-Sample-Rate` and `X-Request-Id`. Complete WAV/PCM responses also provide `Content-Length` and `X-Audio-Duration`.

Set `TTS_BASE_URL` to your Worker origin, without `/v1`, and set `TTS_API_KEY` to your private key:

```bash
curl --fail-with-body "$TTS_BASE_URL/v1/audio/speech" \
  -H "Authorization: Bearer $TTS_API_KEY" \
  -H "Content-Type: application/json" \
  --data @examples/request.json \
  --output speech.wav
```

With the official OpenAI Python SDK:

```python
import os
from openai import OpenAI

client = OpenAI(
    base_url=os.environ["TTS_BASE_URL"] + "/v1",
    api_key=os.environ["TTS_API_KEY"],
)
with client.audio.speech.with_streaming_response.create(
    model="chibi-tts", voice="mio", input="今日はいい天気ですね。",
    response_format="pcm",
) as response:
    response.stream_to_file("speech.pcm")
```

### Streaming audio

With `response_format=pcm` and `stream_format=sse`, audio is sent as each utterance finishes synthesizing. The server holds one utterance at a time, follows downstream backpressure, and stops further synthesis when the client cancels. Each audio event contains at most 100 ms of PCM. Network reads can combine or split events, so consumers should parse complete SSE events before decoding their base64 audio. PCM playback needs mono 24 kHz signed 16-bit little-endian audio.

For SSE, send `response_format=pcm` and `stream_format=sse` to the same endpoint.

```bash
curl --no-buffer --fail-with-body "$TTS_BASE_URL/v1/audio/speech" \
  -H "Authorization: Bearer $TTS_API_KEY" \
  -H "Content-Type: application/json" \
  --data '{"input":"こんにちは。音声を少しずつ届けます。","response_format":"pcm","stream_format":"sse"}'
```

`speech.audio.delta` events carry base64 PCM in `audio`. A single `speech.audio.done` event supplies `samples`, `sample_rate`, and `audio_duration` in seconds. An `error` event carries the structured API error and ends the stream without a completion event. Clients should require `speech.audio.done` before accepting an SSE result as complete. Before audio starts, failures use the usual HTTP status and JSON error.

Streaming responses omit `Content-Length` and `X-Audio-Duration` because the final length is unknown. SSE PCM peak limiting applies to each utterance. Complete WAV/PCM responses apply the upstream limiter to the whole clip, so their gain can differ from SSE audio. With `stream_format=audio`, synthesis completes before audio is returned with its exact length. Cloudflare can expose a failed raw stream as a successful EOF, so SSE supplies explicit completion and error events for incremental synthesis. Each WASM synthesis call produces a complete utterance, and the first audio event waits for that call and any cold model loading.

`GET /v1/models` requires the same key. `GET /health` is public liveness only and does not run inference. The publicly licensed model assets are downloadable; the speech API always requires authentication.

## Limits and Free plan usage

- Japanese speech with two voices. No Chinese TTS, emotion instructions, zero-shot voice cloning, or MP3 encoding.
- SSE supports incremental delivery between utterance synthesis calls. The official SDK accepts `response_format=pcm` and `stream_format=sse`, and clients decode the audio events.
- Request bodies are limited to 64 KiB and audio output to 30 seconds. Excess output terminates a stream with an error or returns a JSON error for WAV.
- Defaults: one fixed DO and 1,000 synthesis attempts per day, shared by the service. SQLite preserves the counter across eviction; it resets at 00:00 UTC. Attempts that enter synthesis count even if they later fail.
- `TTS_SHARDS` accepts 1–8 and `TTS_DAILY_REQUESTS_PER_SHARD` accepts 1–10,000. More shards increase the total allowance, but do not guarantee more parallel CPU capacity.

The documented DO Free allowances include 100,000 requests and 13,000 GB-s of active duration per day. These and other platform allowances are shared with your account's other services. The application quota is a request guard, not an account-wide spending limit. Large-concurrency load testing and the full platform CPU timeout are outside the current validation scope.

Errors use an OpenAI-style JSON structure: 400 for invalid parameters/JSON, 401 for authentication, 413 for oversized bodies, 415 for content type, 422 for unreadable input, 429 for the daily quota, and 503 for an unavailable or unconfigured service.

After deployment, `npm run smoke` checks your endpoint using `TTS_BASE_URL` and either `TTS_API_KEY` or `.secrets/api-key`. If local upstream reference samples exist, it also compares cloud PCM with them.

## Credits and license

Apache-2.0. See [LICENSE](LICENSE) and [third-party notices](THIRD_PARTY_NOTICES.md). Model weights retain their upstream licenses and are fetched at build time, not distributed in this Git repository.

- [chibi-runtime](https://github.com/simulacra-inc/chibi-runtime) — Rust/WASM inference and Japanese frontend
- [chibi-tts](https://huggingface.co/simulacra-inc/chibi-tts) / [chibi-yomi](https://huggingface.co/simulacra-inc/chibi-yomi) — model weights and dictionary
- [Original article](https://nyosegawa.com/posts/chibi-tts-and-chibi-yomi/)
- [DO limits](https://developers.cloudflare.com/durable-objects/platform/limits/) / [pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)
- [Architecture](docs/architecture.md) / [validation](docs/deployment-validation.md) / [contributing](CONTRIBUTING.md)

This is a community integration, not an official OpenAI, Cloudflare, or Simulacra service.
