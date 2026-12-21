import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile, cp, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const revision = '2f92f5b1e471a8f871525d7263858e7fcabace5b';
const root = new URL('../', import.meta.url);
const source = new URL('research/runtime-rebuild/', root);
await rm(source, { recursive: true, force: true });
await mkdir(source, { recursive: true });
const response = await fetch(`https://codeload.github.com/simulacra-inc/chibi-runtime/tar.gz/${revision}`, {
  signal: AbortSignal.timeout(120_000),
});
if (!response.ok) throw new Error(`Runtime source download returned ${response.status}.`);
const archive = new URL('research/runtime-source.tar.gz', root);
await writeFile(archive, new Uint8Array(await response.arrayBuffer()));
execFileSync('tar', ['-xzf', fileURLToPath(archive), '--strip-components=1', '-C', fileURLToPath(source)]);
execFileSync('git', ['apply', '--unidiff-zero', fileURLToPath(new URL('runtime/advanced.patch', root))], { cwd: source });
const toolRoot = new URL('research/tools/', root);
try {
  execFileSync(fileURLToPath(new URL('bin/wasm-bindgen', toolRoot)), ['--version']);
} catch {
  execFileSync(
    'cargo',
    ['install', 'wasm-bindgen-cli', '--version', '0.2.130', '--locked', '--root', fileURLToPath(toolRoot)],
    { stdio: 'inherit' },
  );
}
const compiler = execFileSync('rustc', ['--version'], { encoding: 'utf8' });
if (!compiler.startsWith('rustc 1.98.0 ')) throw new Error('Runtime rebuilding requires Rust 1.98.0.');
execFileSync('node', ['tools/build.mjs', 'tts', 'yomi', 'asr', 'llm'], {
  cwd: source,
  stdio: 'inherit',
  env: {
    ...process.env,
    RUSTUP_TOOLCHAIN: 'stable',
    PATH: fileURLToPath(new URL('bin/', toolRoot)) + ':' + process.env.PATH,
  },
});
for (const family of ['tts', 'yomi', 'asr', 'llm'])
  await cp(new URL(`dist/${family}/`, source), new URL(`runtime/${family}/`, root), { recursive: true });
const manifest = JSON.parse(await readFile(new URL('runtime/manifest.json', root), 'utf8'));
for (const [name, expected] of Object.entries(manifest.sha256)) {
  const bytes = await readFile(new URL(`runtime/${name}`, root));
  if (createHash('sha256').update(bytes).digest('hex') !== expected)
    throw new Error(`Rebuilt artifact ${name} differs from its recorded SHA-256.`);
}
await rm(archive);
console.log(`Rebuilt runtime bindings from ${revision}.`);
