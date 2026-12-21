let catalog;
async function checked(url, file) {
  const cache = await caches.open('chibi-runtime');
  const key = `https://chibi-runtime.invalid/${file.sha256}/${url.split('/').pop()}`;
  async function verified(response) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    const hash = [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, '0')).join('');
    if (bytes.length !== file.size || hash !== file.sha256) throw new Error('Model checksum mismatch.');
    return bytes;
  }
  const kept = await cache.match(key);
  if (kept) {
    try {
      return await verified(kept);
    } catch {
      await cache.delete(key);
    }
  }
  const response = await fetch(url);
  if (!response.ok) throw new Error('Model download failed.');
  const bytes = await verified(response);
  await cache.put(key, new Response(bytes));
  return bytes;
}
export async function modelBytes(id) {
  catalog ??= await (await fetch('/browser-models.json')).json();
  const [name, variant] = id.split(':');
  const entry = catalog.models.find((entry) => entry.name === name);
  const type = variant ?? entry?.type;
  const file = entry?.files.find((file) => file.type === type);
  if (!file) throw new Error('Unknown model variant.');
  const bytes = await checked(`/model-data/${name}.gguf?type=${type}`, file);
  let dictionary;
  if (entry.crate === 'yomi') {
    const words =
      entry.files.find((file) => file.type === 'words') ??
      catalog.models.find((entry) => entry.name === 'chibi-yomi').files.find((file) => file.type === 'words');
    dictionary = new TextDecoder().decode(await checked('/' + words.assets[0].path, words));
  }
  return { name, variant: type, bytes, dictionary };
}
