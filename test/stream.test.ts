import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { encodeAudio } from '../src/audio.ts';
import { ApiError } from '../src/errors.ts';
import { streamAudio } from '../src/stream.ts';

function decodeEvent(bytes: Uint8Array) {
  const text = new TextDecoder().decode(bytes);
  const [event, data] = text.trim().split('\n');
  const value = JSON.parse(data.slice('data: '.length));
  assert.equal(event, `event: ${value.type}`);
  return value;
}

test('audio pulls retain one utterance and stop inference when the reader stops', async () => {
  const audio = [new Float32Array(4802).fill(0.25), new Float32Array([2, -2, 1])];
  let generated = 0;
  let closed = false;
  function* source() {
    try {
      for (const chunk of audio) {
        generated++;
        yield chunk;
      }
    } finally {
      closed = true;
    }
  }
  const response = streamAudio(source(), 24000, 'test-request', new AbortController().signal);
  assert.equal(response.headers.get('Content-Length'), null);
  assert.equal(response.headers.get('X-Audio-Duration'), null);
  assert.equal(response.headers.get('X-Audio-Sample-Rate'), '24000');
  assert.equal(generated, 1);
  await delay(10);
  assert.equal(generated, 1);
  const reader = response.body!.getReader();
  const packets: Uint8Array[] = [];
  for (let i = 0; i < 3; i++) {
    const { value, done } = await reader.read();
    assert.equal(done, false);
    const packet = Buffer.from(decodeEvent(value!).audio, 'base64');
    assert.ok(packet.length <= 4800 && packet.length % 2 === 0);
    packets.push(packet);
    await delay(5);
    assert.equal(generated, 1);
  }
  assert.equal(closed, false);
  packets.push(Buffer.from(decodeEvent((await reader.read()).value!).audio, 'base64'));
  assert.equal(generated, 2);
  assert.equal(decodeEvent((await reader.read()).value!).type, 'speech.audio.done');
  assert.equal((await reader.read()).done, true);
  assert.equal(closed, true);
  const expected = Buffer.concat(audio.map((chunk) => Buffer.from(encodeAudio(chunk, 24000, 'pcm'))));
  assert.deepEqual(Buffer.concat(packets), expected);
});

test('SSE frames carry PCM and a single completion event with final metadata', async () => {
  const audio = new Float32Array(2501).fill(-0.5);
  function* source() { yield audio; }
  const response = streamAudio(source(), 24000, 'test-request', new AbortController().signal);
  assert.equal(response.headers.get('Content-Type'), 'text/event-stream');
  const reader = response.body!.getReader();
  const packets: Buffer[] = [];
  const types: string[] = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    const event = decodeEvent(value);
    types.push(event.type);
    if (event.type === 'speech.audio.delta') packets.push(Buffer.from(event.audio, 'base64'));
    else assert.deepEqual(event, {
      type: 'speech.audio.done', samples: 2501, sample_rate: 24000, audio_duration: 2501 / 24000,
    });
  }
  assert.deepEqual(types, ['speech.audio.delta', 'speech.audio.delta', 'speech.audio.done']);
  assert.deepEqual(Buffer.concat(packets), Buffer.from(encodeAudio(audio, 24000, 'pcm')));
});

test('canceling a queued pull releases the generator without synthesizing the next utterance', async () => {
  let generated = 0;
  let closed = false;
  function* source() {
    try {
      generated++;
      yield new Float32Array([0.25]);
      generated++;
      yield new Float32Array([0.5]);
    } finally {
      closed = true;
    }
  }
  const response = streamAudio(source(), 24000, 'test-request', new AbortController().signal);
  const reader = response.body!.getReader();
  await reader.read();
  const pending = reader.read();
  await reader.cancel();
  assert.equal((await pending).done, true);
  await delay(10);
  assert.equal(generated, 1);
  assert.equal(closed, true);
});

test('abort signals stop active and unread streams and release their generators', async () => {
  for (const readFirst of [false, true]) {
    let generated = 0;
    let closed = false;
    function* source() {
      try {
        generated++;
        yield new Float32Array([0.25]);
        generated++;
        yield new Float32Array([0.5]);
      } finally {
        closed = true;
      }
    }
    const abort = new AbortController();
    const response = streamAudio(source(), 24000, 'test-request', abort.signal);
    const reader = response.body!.getReader();
    if (readFirst) await reader.read();
    const pending = reader.read();
    abort.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    await delay(10);
    assert.equal(generated, 1);
    assert.equal(closed, true);
  }
});

test('an already aborted request never invokes the synthesizer', () => {
  let generated = false;
  function* source() { generated = true; yield new Float32Array([0.25]); }
  const abort = new AbortController();
  abort.abort();
  assert.throws(() => streamAudio(source(), 24000, 'test-request', abort.signal), { name: 'AbortError' });
  assert.equal(generated, false);
});

test('invalid first output fails before sending headers and closes the generator', () => {
  let closed = false;
  function* source() {
    try { yield new Float32Array([NaN]); }
    finally { closed = true; }
  }
  assert.throws(() => streamAudio(source(), 24000, 'test-request', new AbortController().signal), /Nonfinite/);
  assert.equal(closed, true);
});

test('empty synthesis fails before a response is returned', () => {
  function* source(): Generator<Float32Array, void> { return; }
  assert.throws(() => streamAudio(source(), 24000, 'test-request', new AbortController().signal),
    { code: 'unreadable_input', status: 422 });
});

test('SSE failures end with a sanitized error and omit the completion event', async () => {
  for (const error of [new ApiError(422, 'Unreadable text.', 'unreadable_input', 'input'), new Error('private details')]) {
    function* source() { yield new Float32Array([0.25]); throw error; }
    const response = streamAudio(source(), 24000, 'test-request', new AbortController().signal);
    const reader = response.body!.getReader();
    assert.equal(decodeEvent((await reader.read()).value!).type, 'speech.audio.delta');
    const final = decodeEvent((await reader.read()).value!);
    assert.equal(final.type, 'error');
    assert.equal(final.error.code, error instanceof ApiError ? 'unreadable_input' : 'service_unavailable');
    assert.ok(!JSON.stringify(final).includes('private details'));
    assert.equal((await reader.read()).done, true);
  }
});
