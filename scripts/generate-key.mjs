import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const directory = new URL('../.secrets/', import.meta.url);
const target = new URL('api-key', directory);
await mkdir(directory, { recursive: true, mode: 0o700 });
await chmod(directory, 0o700);
try {
  await writeFile(target, randomBytes(32).toString('base64url') + '\n', { flag: 'wx', mode: 0o600 });
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
}
await chmod(target, 0o600);
const key = (await readFile(target, 'utf8')).trim();
if (!/^[A-Za-z0-9_-]{43}$/.test(key)) throw new Error('The existing key file is not a generated API key; keep it private and check it manually.');
console.log(`API key stored privately at ${fileURLToPath(target)}; its value is not printed.`);
