import { parseArgs } from 'node:util';
import { readFile, writeFile, rename } from 'node:fs/promises';
import { createHash } from 'node:crypto';

const { values } = parseArgs({
  options: {
    id: { type: 'string' },
    family: { type: 'string', default: 'tts' },
    dictionary: { type: 'string' },
    file: { type: 'string' },
    quantization: { type: 'string', default: 'int4' },
  },
});
if (
  !values.id ||
  !/^[a-z][a-z0-9-]{0,63}$/.test(values.id) ||
  values.id.startsWith('chibi-') ||
  !values.file ||
  !['tts', 'yomi', 'asr', 'llm'].includes(values.family) ||
  !['int4', 'int8'].includes(values.quantization)
) {
  throw new Error(
    'Usage: npm run import:model -- --family tts|yomi|asr|llm --id my-model --file model.gguf --quantization int4',
  );
}
const bytes = await readFile(values.file);
const config = new URL('../models/custom.json', import.meta.url);
const models = await readFile(config, 'utf8')
  .then(JSON.parse)
  .catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
const other = models.filter((model) => model.name !== values.id);
const family = values.family;
const runtime = await import(`../node_modules/chibi-runtime/dist/${family}/web/simd/chibi_${family}.js`);
const wasm = await readFile(
  new URL(`../node_modules/chibi-runtime/dist/${family}/web/simd/chibi_${family}_bg.wasm`, import.meta.url),
);
runtime.initSync({ module: new WebAssembly.Module(wasm) });
const pointer = runtime.reserve(bytes.length);
new Uint8Array(runtime.wasm_memory().buffer, pointer, bytes.length).set(bytes);
const classes = { tts: 'Synthesizer', yomi: 'Reader', asr: 'Recognizer', llm: 'Llm' };
const model = runtime[classes[family]].from_reserved(...(family === 'llm' ? [0] : []));
try {
  if (family === 'tts' && model.sample_rate() !== 24000)
    throw new Error('The model must output 24 kHz audio.');
  const assets = [];
  const step = 16 * 1024 * 1024;
  for (let at = 0; at < bytes.length; at += step) {
    const part = bytes.subarray(at, at + step);
    const name = `${values.id}-${values.quantization}-${createHash('sha256').update(part).digest('hex').slice(0, 16)}.${at / step}.bin`;
    await writeFile(new URL(`../models/${name}`, import.meta.url), part);
    assets.push({ path: name, size: part.length, sha256: createHash('sha256').update(part).digest('hex') });
  }
  const entry = {
    name: values.id,
    crate: family,
    repository: 'local',
    revision: null,
    type: values.quantization,
    ...(family === 'tts' ? { voices: model.voices() } : {}),
    files: [
      {
        type: values.quantization,
        file: `${values.id}.gguf`,
        size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        assets,
      },
    ],
  };
  if (family === 'yomi' && values.dictionary) {
    const dictionary = await readFile(values.dictionary);
    model.set_dictionary(dictionary.toString('utf8'));
    const path = `${values.id}-words.tsv`;
    await writeFile(new URL(`../models/${path}`, import.meta.url), dictionary);
    entry.files.push({
      type: 'words',
      file: 'words.tsv',
      size: dictionary.length,
      sha256: createHash('sha256').update(dictionary).digest('hex'),
      assets: [
        { path, size: dictionary.length, sha256: createHash('sha256').update(dictionary).digest('hex') },
      ],
    });
  }
  const temporary = new URL('custom.json.tmp', config);
  await writeFile(temporary, JSON.stringify([...other, entry], null, 2) + '\n');
  await rename(temporary, config);
  console.log(`Imported ${values.id} (${family}), ${bytes.length} bytes.`);
} finally {
  model.free();
}
