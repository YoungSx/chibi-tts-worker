import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeAudio } from '../src/audio.ts';

test('WAV is a standard mono 24 kHz PCM container with exact payload bytes', () => {
  const bytes = Buffer.from(encodeAudio(new Float32Array([0, 0.5, -0.5]), 24000, 'wav'));
  assert.equal(bytes.subarray(0, 4).toString(), 'RIFF');
  assert.equal(bytes.subarray(8, 12).toString(), 'WAVE');
  assert.equal(bytes.readUInt32LE(4), bytes.length - 8);
  assert.equal(bytes.readUInt16LE(20), 1);
  assert.equal(bytes.readUInt16LE(22), 1);
  assert.equal(bytes.readUInt32LE(24), 24000);
  assert.equal(bytes.readUInt32LE(28), 48000);
  assert.equal(bytes.readUInt16LE(32), 2);
  assert.equal(bytes.readUInt16LE(34), 16);
  assert.equal(bytes.readUInt32LE(40), 6);
  assert.deepEqual([...bytes.subarray(44)], [0, 0, 0, 64, 1, 192]);
  assert.deepEqual(Buffer.from(encodeAudio(new Float32Array([0, 0.5, -0.5]), 24000, 'pcm')), bytes.subarray(44));
});

test('peak limiting preserves relative loudness and cannot overflow the PCM range', () => {
  const bytes = Buffer.from(encodeAudio(new Float32Array([2, -2, 1]), 24000, 'pcm'));
  assert.equal(bytes.readInt16LE(0), 32439);
  assert.equal(bytes.readInt16LE(2), -32439);
  assert.equal(bytes.readInt16LE(4), 16220);
});

test('invalid output is rejected instead of silently encoding corrupt samples', () => {
  for (const values of [[], [NaN], [Infinity]]) assert.throws(() => encodeAudio(new Float32Array(values), 24000, 'wav'));
});
