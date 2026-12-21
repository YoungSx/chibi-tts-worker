import manifest from '../models/manifest.json';

export interface ModelRuntime {
  reserve(length: number): number;
  wasm_memory(): WebAssembly.Memory;
  discard_reserved(): void;
}

export async function loadWeights(
  assets: Fetcher,
  runtime: ModelRuntime,
  name: string,
  type: string,
): Promise<void> {
  const model = manifest.models.find((entry) => entry.name === name);
  const file = model?.files.find((entry) => entry.type === type);
  if (!file) throw new Error('The configured model variant is unavailable.');
  const pointer = runtime.reserve(file.size);
  try {
    let offset = 0;
    for (const part of file.assets) {
      const bytes = await verifiedAsset(assets, part);
      new Uint8Array(runtime.wasm_memory().buffer, pointer + offset, bytes.byteLength).set(
        new Uint8Array(bytes),
      );
      offset += bytes.byteLength;
    }
    if (offset !== file.size) throw new Error('The configured model parts are incomplete.');
  } catch (error) {
    runtime.discard_reserved();
    throw error;
  }
}

export async function verifiedAsset(
  assets: Fetcher,
  file: { path: string; size: number; sha256: string },
): Promise<ArrayBuffer> {
  const response = await assets.fetch(`https://models.internal/${file.path}`);
  if (!response.ok) throw new Error('A configured model asset is unavailable.');
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength !== file.size) throw new Error('A model asset differs from its pinned size.');
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const actual = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  if (actual !== file.sha256) throw new Error('A model asset differs from its pinned SHA-256.');
  return bytes;
}

export async function loadDictionary(assets: Fetcher, name = 'chibi-yomi'): Promise<string> {
  const file = manifest.models
    .find((entry) => entry.name === name)
    ?.files.find((entry) => entry.type === 'words');
  if (!file && name !== 'chibi-yomi') return loadDictionary(assets);
  if (!file) throw new Error('The configured dictionary is unavailable.');
  return new TextDecoder('utf-8', { fatal: true }).decode(await verifiedAsset(assets, file.assets[0]));
}
