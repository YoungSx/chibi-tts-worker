import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
if (!files.length) throw new Error('No tracked repository files found. Stage the public source before checking it.');
const privatePath = /^(?:\.secrets|\.wrangler|node_modules|dist|research|samples|test\/output)(?:\/|$)|^deployment\.json$|^\.dev\.vars(?!\.example$)/;
const patterns = [
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/,
  /\/(?:home|Users)\/[^/]+\/(?:\.t3|\.codex)\//,
];
const optionalFile = async (name) => readFile(new URL(name, root), 'utf8').catch((error) => {
  if (error.code === 'ENOENT') return null;
  throw error;
});
const key = (await optionalFile('.secrets/api-key'))?.trim();
const local = await optionalFile('deployment.json');
const deploymentHost = local ? new URL(JSON.parse(local).url).host : null;
const errors = [];
for (const name of files) {
  if (privatePath.test(name)) errors.push(`${name}: private or generated path is tracked`);
  const bytes = await readFile(new URL(name, root));
  if (bytes.byteLength > 1024 * 1024) errors.push(`${name}: exceeds the 1 MiB source artifact limit`);
  if (key && bytes.includes(Buffer.from(key))) errors.push(`${name}: contains the local API key`);
  if (!name.endsWith('.wav')) {
    const text = bytes.toString('utf8');
    if (patterns.some((pattern) => pattern.test(text))) errors.push(`${name}: contains a credential or a local workspace path`);
    if (deploymentHost && text.includes(deploymentHost)) errors.push(`${name}: contains the personal deployment hostname`);
  }
}
if (errors.length) throw new Error(errors.join('\n'));
console.log(`Checked ${files.length} tracked files: no private configuration, local API key or generated model binaries.`);
