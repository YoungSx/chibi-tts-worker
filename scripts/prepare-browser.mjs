import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import catalog from '../node_modules/chibi-runtime/js/catalog.mjs';

const root = new URL('../models/', import.meta.url);
await mkdir(new URL('runtime/', root), { recursive: true });
await cp(new URL('../node_modules/chibi-runtime/js/', import.meta.url), new URL('runtime/js/', root), {
  recursive: true,
});
await cp(new URL('../node_modules/chibi-runtime/dist/', import.meta.url), new URL('runtime/dist/', root), {
  recursive: true,
});
for (const name of [
  'index.html',
  'app.js',
  'app.worker.js',
  'model-cache.js',
  'mic.worklet.js',
  'pcm.worklet.js',
])
  await cp(new URL(`../web/${name}`, import.meta.url), new URL(name, root));
for (const model of catalog.models.filter(({ crate }) => ['tts', 'yomi'].includes(crate))) {
  for (const file of model.files.filter(({ type }) => type === 'int4' || type === 'words')) {
    const source = file.type === 'words' ? 'words.tsv' : `${model.name}.gguf`;
    const target = new URL(`browser-models/${model.name}/${file.file}`, root);
    await mkdir(new URL('.', target), { recursive: true });
    await cp(new URL(source, root), target);
  }
}
await cp(new URL('../runtime/', import.meta.url), new URL('runtime/dist/', root), {
  recursive: true,
  filter: (source) =>
    !source.endsWith('.patch') && !source.endsWith('manifest.json') && !source.endsWith('README.md'),
});
await cp(new URL('manifest.json', root), new URL('browser-models.json', root));
const mecari = catalog.models.find(({ name }) => name === 'mecari-web');
for (const file of mecari.files) {
  const target = new URL(`browser-models/mecari-web/${file.file}`, root);
  await mkdir(new URL('.', target), { recursive: true });
  const valid = (bytes) =>
    bytes.length === file.size && createHash('sha256').update(bytes).digest('hex') === file.sha256;
  const current = await readFile(target).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!current || !valid(current)) {
    const response = await fetch(
      `https://huggingface.co/${mecari.repository}/resolve/${mecari.revision}/${file.file}`,
      { signal: AbortSignal.timeout(120000) },
    );
    if (!response.ok) throw new Error(`Mecari asset returned ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!valid(bytes)) throw new Error('Mecari asset differs from its pinned size or hash.');
    await writeFile(target, bytes);
  }
}
console.log('Browser modules, model files and Mecari assets verified.');
