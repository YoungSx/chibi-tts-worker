import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    family: { type: 'string' },
    checkpoint: { type: 'string' },
    output: { type: 'string' },
    quantization: { type: 'string', default: 'int4' },
    id: { type: 'string' },
  },
});
if (
  !['tts', 'yomi', 'asr', 'llm'].includes(values.family) ||
  !values.checkpoint ||
  !values.output ||
  !['int4', 'int8'].includes(values.quantization)
) {
  throw new Error(
    'Usage: npm run convert:model -- --family tts|yomi|asr|llm --checkpoint folder --output model.gguf [--id my-model]',
  );
}
const root = new URL('../', import.meta.url);
const source = new URL('research/converter/', root);
const revision = '2f92f5b1e471a8f871525d7263858e7fcabace5b';
try {
  await readFile(new URL('Cargo.toml', source));
} catch {
  await mkdir(source, { recursive: true });
  const response = await fetch(`https://codeload.github.com/simulacra-inc/chibi-runtime/tar.gz/${revision}`);
  if (!response.ok) throw new Error('Converter download failed.');
  const archive = new URL('research/converter.tar.gz', root);
  await writeFile(archive, new Uint8Array(await response.arrayBuffer()));
  execFileSync('tar', ['-xzf', fileURLToPath(archive), '--strip-components=1', '-C', fileURLToPath(source)]);
}
execFileSync(
  'uv',
  [
    'run',
    'python',
    'convert.py',
    resolve(values.checkpoint),
    resolve(values.output),
    '--weights',
    values.quantization === 'int4' ? 'q4' : 'q8',
  ],
  { cwd: new URL(`reference/${values.family}/`, source), stdio: 'inherit' },
);
if (values.id)
  execFileSync(
    process.execPath,
    [
      fileURLToPath(new URL('scripts/import-model.mjs', root)),
      '--family',
      values.family,
      '--id',
      values.id,
      '--file',
      resolve(values.output),
      '--quantization',
      values.quantization,
    ],
    { cwd: root, stdio: 'inherit' },
  );
