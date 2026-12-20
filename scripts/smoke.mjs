import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';

const root = new URL('../', import.meta.url);
const deployment = await readFile(new URL('deployment.json', root), 'utf8').then(JSON.parse).catch((error) => {
  if (error.code === 'ENOENT') return null;
  throw error;
});
const address = process.env.TTS_BASE_URL ?? deployment?.url;
if (!address) throw new Error('Set TTS_BASE_URL to the origin of your deployed Worker.');
const parsed = new URL(address);
if (!['http:', 'https:'].includes(parsed.protocol) || parsed.pathname !== '/' || parsed.search || parsed.hash || parsed.username || parsed.password) {
  throw new Error('TTS_BASE_URL must be an HTTP(S) origin, without a path or credentials.');
}
const base = parsed.origin;
const key = (process.env.TTS_API_KEY ?? await readFile(new URL('.secrets/api-key', root), 'utf8')).trim();
if (!key) throw new Error('Set TTS_API_KEY or generate a private key with npm run key.');
const output = new URL('test/output/', root);
await mkdir(output, { recursive: true });
const results = [];
const health = await fetch(`${base}/health`, { signal: AbortSignal.timeout(20_000) });
assert.equal(health.status, 200, 'The deployed Worker is not live.');
const unauthorized = await fetch(`${base}/v1/audio/speech`, { method: 'POST', signal: AbortSignal.timeout(20_000) });
assert.equal(unauthorized.status, 401, 'The API must reject unauthenticated speech requests.');
const unsupported = await fetch(`${base}/v1/audio/speech`, { method: 'POST',
  headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ input: '今日はいい天気ですね。', response_format: 'mp3' }), signal: AbortSignal.timeout(20_000) });
assert.equal(unsupported.status, 400, 'The API must reject unsupported output formats.');

for (const parameters of [
  { voice: 'mio', speed: 1, response_format: 'wav' },
  { voice: 'yamato', speed: 1, response_format: 'wav' },
  { voice: 'mio', speed: 1.5, response_format: 'wav' },
  { voice: 'yamato', speed: 1, response_format: 'pcm' },
]) {
  const started = performance.now();
  const response = await fetch(`${base}/v1/audio/speech`, {
    method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'chibi-tts', input: '今日はいい天気ですね。', ...parameters }),
    signal: AbortSignal.timeout(20_000),
  });
  const bytes = Buffer.from(await response.arrayBuffer());
  const elapsedMs = performance.now() - started;
  assert.equal(response.status, 200, `Speech request failed: HTTP ${response.status}.`);
  let pcm = bytes;
  if (parameters.response_format === 'wav') {
    assert.equal(bytes.subarray(0, 4).toString(), 'RIFF');
    assert.equal(bytes.subarray(8, 12).toString(), 'WAVE');
    assert.equal(bytes.readUInt32LE(24), 24000);
    assert.equal(bytes.readUInt16LE(22), 1);
    assert.equal(bytes.readUInt16LE(34), 16);
    assert.equal(bytes.readUInt32LE(40), bytes.length - 44);
    pcm = bytes.subarray(44);
  }
  assert.ok(pcm.length > 0 && pcm.length % 2 === 0 && pcm.some((byte) => byte !== 0));
  const original = await readFile(new URL(`${parameters.voice}-${parameters.speed}.wav`, output)).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  const byteExact = original ? pcm.equals(original.subarray(44)) : null;
  if (original) assert.ok(byteExact, 'Cloud PCM differs from the validated upstream reference.');
  const name = `cloud-${parameters.voice}-${parameters.speed}.${parameters.response_format}`;
  await writeFile(new URL(name, output), bytes);
  const result = { ...parameters, status: response.status, samples: pcm.length / 2, audioSeconds: pcm.length / 2 / 24000,
    roundTripMs: elapsedMs, sha256: createHash('sha256').update(bytes).digest('hex'), upstreamPcmByteExact: byteExact };
  results.push(result);
  console.log(JSON.stringify(result));
}
await writeFile(new URL('cloud-results.json', output), JSON.stringify({ url: base, healthStatus: health.status,
  unauthenticatedStatus: unauthorized.status, unsupportedFormatStatus: unsupported.status, results }, null, 2) + '\n');
