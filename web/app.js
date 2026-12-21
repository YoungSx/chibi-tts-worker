const field = (id) => document.getElementById(id);
let worker;
let pending;
let audioUrl;
let audioPlayer;
let active;
let microphone;
let messages = [];
function createWorker() {
  worker = new Worker('/app.worker.js', { type: 'module' });
  worker.onmessage = ({ data }) => {
    if (data.audioChunk) {
      audioPlayer?.node.port.postMessage({ audio: data.audioChunk });
      return;
    }
    if (data.chatDelta !== undefined) {
      field('reply').textContent += data.chatDelta;
      return;
    }
    if (data.partial !== undefined) {
      field('transcript').textContent = data.partial;
      return;
    }
    if (data.error) {
      pending?.reject(new Error(data.error));
      worker.terminate();
      createWorker();
    } else pending?.resolve(data);
    pending = undefined;
  };
  worker.onerror = (error) => {
    pending?.reject(new Error(error.message));
    pending = undefined;
    worker.terminate();
    createWorker();
  };
}
createWorker();
function local(value) {
  if (active?.signal.aborted) return Promise.reject(active.signal.reason);
  return new Promise((resolve, reject) => {
    pending = { resolve, reject };
    worker.postMessage(value);
  });
}
async function api(path, body, json = true) {
  const response = await fetch(path, {
    method: 'POST',
    signal: active?.signal,
    headers: {
      Authorization: `Bearer ${field('key').value}`,
      ...(json ? { 'Content-Type': 'application/json' } : {}),
    },
    body: json ? JSON.stringify(body) : body,
  });
  if (!response.ok) throw new Error((await response.json()).error.message);
  return response;
}
async function events(response, receive) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      let end;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const raw = buffer
          .slice(0, end)
          .split('\n')
          .filter((line) => line.startsWith('data: '))
          .map((line) => line.slice(6))
          .join('\n');
        buffer = buffer.slice(end + 2);
        if (!raw) continue;
        if (raw === '[DONE]') receive({ done: true });
        else {
          const event = JSON.parse(raw);
          if (event.error) throw new Error(event.error.message);
          receive(event);
        }
      }
      if (done) {
        if (buffer.trim()) throw new Error('Incomplete stream.');
        return;
      }
    }
  } finally {
    await reader.cancel();
  }
}
function wave(audio, rate) {
  const bytes = new ArrayBuffer(44 + audio.length * 2);
  const view = new DataView(bytes);
  const text = (at, value) =>
    [...value].forEach((letter, index) => view.setUint8(at + index, letter.charCodeAt(0)));
  text(0, 'RIFF');
  view.setUint32(4, bytes.byteLength - 8, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, audio.length * 2, true);
  audio.forEach((value, index) =>
    view.setInt16(44 + index * 2, Math.max(-32768, Math.min(32767, Math.round(value * 32767))), true),
  );
  return new Blob([bytes], { type: 'audio/wav' });
}
async function player() {
  await audioPlayer?.context.close();
  const context = new AudioContext({ sampleRate: 24000 });
  await context.audioWorklet.addModule('/pcm.worklet.js');
  const node = new AudioWorkletNode(context, 'chibi-pcm-player', { processorOptions: { rate: 24000 } });
  node.connect(context.destination);
  node.port.onmessage = ({ data }) => {
    if (data.done) {
      void context.close();
      if (audioPlayer?.context === context) audioPlayer = undefined;
    }
  };
  audioPlayer = { context, node };
  await context.resume();
}
async function run(action) {
  document.querySelectorAll('button').forEach((button) => {
    button.disabled = button.id !== 'cancel';
  });
  active = new AbortController();
  field('status').textContent = '処理中…';
  try {
    await action();
    field('status').textContent = '完了';
  } catch (error) {
    await audioPlayer?.context.close();
    audioPlayer = undefined;
    field('status').textContent = error.name === 'AbortError' ? '停止しました' : error.message;
  } finally {
    active = undefined;
    document.querySelectorAll('button').forEach((button) => {
      button.disabled = microphone ? !['record', 'cancel'].includes(button.id) : false;
    });
  }
}
field('speak').onclick = () =>
  run(async () => {
    await player();
    const input = field('text').value;
    const voice = field('voice').value;
    const speed = Number(field('speed').value);
    const reader = field('reader').value;
    let audio;
    if (field('mode').value === 'browser') {
      const result = await local({
        action: 'speak',
        input,
        voice,
        speed,
        reader,
        model: field('tts-model').value,
      });
      audio = result.audio;
      field('reading').textContent = JSON.stringify(result.phonemes, null, 2);
    } else {
      const reading =
        reader === 'mecari' ? (await local({ action: 'read', input, reader })).reading : undefined;
      const response = await api('/v1/audio/speech', {
        input,
        voice,
        speed,
        model: field('tts-model').value,
        reader_model: reader === 'mecari' ? 'chibi-yomi' : reader,
        ...(reading ? { reading } : {}),
        response_format: 'pcm',
        stream_format: 'sse',
      });
      const chunks = [];
      let completed = false;
      await events(response, (event) => {
        if (event.type === 'speech.audio.done') completed = true;
        if (event.type !== 'speech.audio.delta') return;
        const raw = Uint8Array.from(atob(event.audio), (letter) => letter.charCodeAt(0));
        const view = new DataView(raw.buffer);
        const samples = Float32Array.from(
          { length: raw.length / 2 },
          (_, index) => view.getInt16(index * 2, true) / 32767,
        );
        chunks.push(samples);
        audioPlayer?.node.port.postMessage({ audio: samples });
      });
      if (!completed) throw new Error('Audio stream did not complete.');
      audio = new Float32Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
      let offset = 0;
      for (const chunk of chunks) {
        audio.set(chunk, offset);
        offset += chunk.length;
      }
    }
    audioPlayer?.node.port.postMessage({ done: true });
    if (audioUrl) URL.revokeObjectURL(audioUrl);
    audioUrl = URL.createObjectURL(wave(audio, 24000));
    field('audio').src = audioUrl;
    field('audio').hidden = false;
    field('download').href = audioUrl;
    field('download').hidden = false;
  });
field('read').onclick = () =>
  run(async () => {
    const input = field('text').value;
    const reader = field('reader').value;
    const result =
      field('mode').value === 'browser' || reader === 'mecari'
        ? await local({ action: 'read', input, reader })
        : await (await api('/v1/audio/readings', { input, model: reader })).json();
    field('reading').textContent = JSON.stringify(result, null, 2);
  });
field('recognize').onclick = () =>
  run(async () => {
    const file = field('file').files[0];
    if (!file) throw new Error('音声ファイルを選択してください。');
    let result;
    const model = field('asr-model').value;
    if (field('mode').value === 'browser') {
      const context = new AudioContext({ sampleRate: 16000 });
      try {
        const decoded = await context.decodeAudioData(await file.arrayBuffer());
        if (decoded.duration > 30) throw new Error('音声は30秒以内にしてください。');
        const samples = Int16Array.from(decoded.getChannelData(0), (value) =>
          Math.max(-32768, Math.min(32767, Math.round(value * 32767))),
        );
        result = await local({ action: 'recognize', samples, model });
      } finally {
        await context.close();
      }
    } else {
      const form = new FormData();
      form.set('file', file);
      form.set('model', model);
      result = await (await api('/v1/audio/transcriptions', form, false)).json();
    }
    field('transcript').textContent = result.text ?? result.sel ?? result.ctc;
  });
field('chat').onclick = () =>
  run(async () => {
    const card = field('card').value;
    const message = field('message').value.trim();
    if (!message) throw new Error('メッセージを入力してください。');
    const conversation = [...messages, { role: 'user', content: message }];
    field('reply').textContent = '';
    const model = field('llm-model').value;
    let reply;
    if (field('mode').value === 'browser')
      reply = (await local({ action: 'chat', card, messages: conversation, model })).text;
    else {
      let completed = false;
      await events(
        await api('/v1/chat/completions', { card, messages: conversation, model, stream: true }),
        (event) => {
          if (event.done) completed = true;
          field('reply').textContent += event.choices?.[0]?.delta.content ?? '';
        },
      );
      if (!completed) throw new Error('Chat stream did not complete.');
      reply = field('reply').textContent.trim();
    }
    messages = [...conversation, { role: 'assistant', content: reply }];
    field('reply').textContent = reply;
    const turn = document.createElement('p');
    turn.textContent = `${message}\n${reply}`;
    field('history').append(turn);
    field('reply').textContent = '';
    field('message').value = '';
  });
field('reset-chat').onclick = () =>
  run(async () => {
    messages = [];
    field('history').replaceChildren();
    field('reply').textContent = '';
    await local({ action: 'reset-chat', model: field('llm-model').value });
  });
async function stopMicrophone() {
  if (!microphone) return;
  const current = microphone;
  microphone = undefined;
  current.stream?.getTracks().forEach((track) => track.stop());
  await current.context.suspend();
  await new Promise((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error('Microphone flush timed out.')), 2000);
    current.node.port.onmessage = ({ data }) => {
      if (data.flushed) {
        clearTimeout(deadline);
        resolve();
      } else worker.postMessage({ action: 'mic-feed', samples: data });
    };
    current.node.port.postMessage('flush');
  }).finally(() => current.context.close());
  clearTimeout(current.timer);
  field('record').textContent = 'マイク（ブラウザ）';
  return local({ action: 'mic-stop' });
}
field('record').onclick = () => {
  if (microphone) {
    void run(async () => {
      const result = await stopMicrophone();
      field('transcript').textContent = result.text ?? result.sel ?? result.ctc;
    });
    return;
  }
  void run(async () => {
    await local({ action: 'mic-start', model: field('asr-model').value });
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
    });
    if (active?.signal.aborted) {
      stream.getTracks().forEach((track) => track.stop());
      throw active.signal.reason;
    }
    const context = new AudioContext({ sampleRate: 16000 });
    try {
      await context.audioWorklet.addModule('/mic.worklet.js');
      const node = new AudioWorkletNode(context, 'chibi-microphone');
      const silent = context.createGain();
      silent.gain.value = 0;
      context.createMediaStreamSource(stream).connect(node).connect(silent).connect(context.destination);
      node.port.onmessage = ({ data }) => {
        if (data instanceof Float32Array) worker.postMessage({ action: 'mic-feed', samples: data });
      };
      await context.resume();
      microphone = { context, stream, node, timer: setTimeout(() => field('record').click(), 30000) };
      field('record').textContent = '録音を終了';
      field('transcript').textContent = '';
    } catch (error) {
      stream.getTracks().forEach((track) => track.stop());
      await context.close();
      throw error;
    }
  });
};
field('cancel').onclick = () => {
  active?.abort();
  pending?.reject(new DOMException('Canceled.', 'AbortError'));
  pending = undefined;
  worker.terminate();
  createWorker();
  void audioPlayer?.context.close();
  audioPlayer = undefined;
  if (microphone) {
    microphone.stream.getTracks().forEach((track) => track.stop());
    void microphone.context.close();
    clearTimeout(microphone.timer);
    microphone = undefined;
    field('record').textContent = 'マイク（ブラウザ）';
  }
};
field('clear-cache').onclick = () =>
  run(async () => {
    await caches.delete('chibi-runtime');
    worker.terminate();
    createWorker();
  });
field('mode').onchange = () => {
  field('key').disabled = field('mode').value === 'browser';
};
field('card').onchange = () => field('reset-chat').click();
field('llm-model').onchange = () => field('reset-chat').click();
async function models() {
  const catalog = await (await fetch('/browser-models.json')).json();
  for (const [family, target] of [
    ['tts', 'tts-model'],
    ['yomi', 'reader'],
    ['asr', 'asr-model'],
    ['llm', 'llm-model'],
  ]) {
    field(target).replaceChildren();
    for (const entry of catalog.models.filter((entry) => entry.crate === family)) {
      const files = entry.files.filter((file) => ['int4', 'int8'].includes(file.type));
      files.sort((a, b) => (a.type === entry.type ? -1 : b.type === entry.type ? 1 : 0));
      for (const file of files) {
        const option = document.createElement('option');
        option.value = `${entry.name}:${file.type}`;
        option.textContent = `${entry.name} (${file.type})`;
        field(target).append(option);
      }
    }
    if (family === 'yomi') {
      const option = document.createElement('option');
      option.value = 'mecari';
      option.textContent = 'Mecari';
      field(target).append(option);
    }
  }
  field('tts-model').onchange = () => {
    const entry = catalog.models.find((entry) => entry.name === field('tts-model').value.split(':')[0]);
    field('voice').replaceChildren(
      ...(entry.voices ?? ['mio', 'yamato']).map((name) => {
        const option = document.createElement('option');
        option.value = name;
        option.textContent = name;
        return option;
      }),
    );
  };
}
document.querySelectorAll('button').forEach((button) => {
  button.disabled = true;
});
void models()
  .then(() => {
    document.querySelectorAll('button').forEach((button) => {
      button.disabled = false;
    });
  })
  .catch((error) => {
    field('status').textContent = error.message;
  });
