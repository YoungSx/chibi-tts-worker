import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import catalog from '../node_modules/chibi-runtime/js/catalog.mjs';

const root = new URL('../models/', import.meta.url);
const chosen = catalog.models.filter(({ name }) => ['chibi-tts', 'chibi-yomi'].includes(name));
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
await mkdir(root, { recursive: true });

async function prepare(model, file) {
  const name = file.type === 'words' ? 'words.tsv' : `${model.name}.gguf`;
  const target = new URL(name, root);
  const matches = (bytes) => bytes.length === file.size && sha256(bytes) === file.sha256;
  const existing = await readFile(target).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (existing && matches(existing)) {
    console.log(`${name}: verified`);
    return;
  }

  const url = `https://huggingface.co/${model.repository}/resolve/${model.revision}/${file.file}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok || !response.body) throw new Error(`${name}: download returned ${response.status}`);
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > file.size) {
        await reader.cancel();
        throw new Error(`${name}: download exceeds pinned size`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = Buffer.concat(chunks);
  if (!matches(bytes)) throw new Error(`${name}: size or SHA-256 differs from the pinned release`);
  const temporary = new URL(`${name}.${process.pid}.tmp`, root);
  try {
    await writeFile(temporary, bytes);
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
  console.log(`${name}: downloaded and verified`);
}

await Promise.all(chosen.flatMap((model) => model.files
  .filter(({ type }) => type === 'int4' || type === 'words')
  .map((file) => prepare(model, file))));
await writeFile(new URL('manifest.json', root), JSON.stringify({ runtime: 'chibi-runtime@0.2.0', models: chosen }, null, 2) + '\n');
