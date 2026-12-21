# Contributing

Use Node.js 24 or later. Install with `npm ci` and run `npm test` before submitting a change. CI runs the same checks without Cloudflare credentials.

Keep the architecture small:

- Authentication and cheap request validation belong in `src/api.ts` and `src/request.ts`.
- Model loading, inference, and encoding must run inside a Durable Object event, not the ordinary Worker handler.
- Keep `chibi-runtime` pinned. An upstream update must regenerate the manifest and pass PCM comparisons for both voices and speed control.
- Preserve bounded input, complete output, and persisted UTC quota semantics. Unreadable sentences may be skipped only through the explicit skip_unreadable option. Keep output complete within the requested duration bound.
- Do not add keepalive timers or connections to keep model memory resident. Accept the platform's eviction and cold-start behavior.

`npm run build` is a local dry run. `npm run deploy` changes your Cloudflare account; run it only when you intend to deploy. No CI job deploys a service.

Never commit `.secrets/`, `.dev.vars`, `deployment.json`, Cloudflare credentials, raw request logs, model binaries, or personal deployment addresses. `.dev.vars.example` must contain placeholders only. Stage changes and run `npm run check:repository` before pushing.

The public records in `docs/evidence/` are sanitized validation examples. New records must remove URLs, request headers, credentials, input content containing private data, local filesystem paths, and deployment version identifiers.
