import manifest from '../models/manifest.json' with { type: 'json' };

export function publicModel(request: Request, assets: Fetcher, ctx?: ExecutionContext): Response {
  const url = new URL(request.url);
  const name = url.pathname.slice('/model-data/'.length).replace(/\.gguf$/, '');
  const type = url.searchParams.get('type') ?? 'int4';
  const file = manifest.models.find((model) => model.name === name)?.files.find((file) => file.type === type);
  if (!file) return new Response('Not found', { status: 404 });
  const { readable, writable } = new FixedLengthStream(file.size);
  const pipe = (async () => {
    try {
      for (const part of file.assets) {
        const response = await assets.fetch(
          new Request(`https://models.internal/${part.path}`, { signal: request.signal }),
        );
        if (!response.ok || !response.body) throw new Error('Model asset unavailable.');
        await response.body.pipeTo(writable, { preventClose: true });
      }
      await writable.getWriter().close();
    } catch (error) {
      await writable.abort(error);
    }
  })();
  ctx?.waitUntil(pipe);
  return new Response(readable, {
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(file.size),
      'Cache-Control': 'no-cache',
    },
  });
}
