import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import catalog from '../node_modules/chibi-runtime/js/catalog.mjs';

const runtimeManifest = JSON.parse(
  await readFile(new URL('../runtime/manifest.json', import.meta.url), 'utf8'),
);
for (const [name, expected] of Object.entries(runtimeManifest.sha256)) {
  const bytes = await readFile(new URL(`../runtime/${name}`, import.meta.url));
  if (createHash('sha256').update(bytes).digest('hex') !== expected)
    throw new Error(`Runtime artifact ${name} differs from its manifest.`);
}
const root = new URL('../models/', import.meta.url);
const full = new URL('../research/models/', import.meta.url);
const PART_SIZE = 16 * 1024 * 1024;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
await mkdir(root, { recursive: true });
await mkdir(full, { recursive: true });
const custom = await readFile(new URL('custom.json', root), 'utf8')
  .then(JSON.parse)
  .catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
const chosen = catalog.models.filter(({ crate }) => ['tts', 'yomi', 'asr', 'llm'].includes(crate));
const prepared = [];

async function prepare(model, file) {
  const name =
    file.type === 'words'
      ? `${model.name === 'chibi-yomi' ? '' : model.name + '-'}words.tsv`
      : `${model.name}${file.type === 'int4' ? '' : '-int8'}.gguf`;
  const target = new URL(name, file.size > PART_SIZE ? full : root);
  const matches = (bytes) => bytes.length === file.size && sha256(bytes) === file.sha256;
  let bytes = await readFile(target).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!bytes || !matches(bytes)) {
    const url = `https://huggingface.co/${model.repository}/resolve/${model.revision}/${file.file}`;
    const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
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
    bytes = Buffer.concat(chunks);
    if (!matches(bytes)) throw new Error(`${name}: size or SHA-256 differs from the pinned release`);
    const temporary = new URL(`${name}.${process.pid}.tmp`, file.size > PART_SIZE ? full : root);
    try {
      await writeFile(temporary, bytes);
      await rename(temporary, target);
    } finally {
      await rm(temporary, { force: true });
    }
  }
  const assets = [];
  for (let offset = 0; offset < bytes.length; offset += PART_SIZE) {
    const part = bytes.subarray(offset, offset + PART_SIZE);
    const path = bytes.length > PART_SIZE ? `${name}.${offset / PART_SIZE}.bin` : name;
    if (bytes.length > PART_SIZE) await writeFile(new URL(path, root), part);
    assets.push({ path, size: part.length, sha256: sha256(part) });
  }
  console.log(`${name}: verified`);
  return { ...file, assets };
}

// Keep transient download memory bounded while preparing the larger companion models.
for (const model of chosen) {
  const files = [];
  for (const file of model.files.filter(
    ({ type }) => type === 'int4' || type === 'words' || type === 'int8',
  )) {
    files.push(await prepare(model, file));
  }
  prepared.push({ ...model, type: ['asr', 'llm'].includes(model.crate) ? 'int4' : model.type, files });
}
for (const model of custom) {
  if (prepared.some(({ name }) => name === model.name)) throw new Error('Custom model IDs must be unique.');
  prepared.push(model);
}
await writeFile(
  new URL('manifest.json', root),
  JSON.stringify({ runtime: 'chibi-runtime@0.2.0', models: prepared }, null, 2) + '\n',
);
