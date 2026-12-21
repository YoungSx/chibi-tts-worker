import type { AudioFormat } from './request.ts';

/** Mono signed 16-bit little-endian PCM, with an optional standard WAV header. */
export function encodeAudio(
  audio: Float32Array,
  sampleRate: number,
  format: AudioFormat,
  targetPeak: number | null = 0.99,
): ArrayBuffer {
  if (!audio.length || !Number.isInteger(sampleRate) || sampleRate <= 0)
    throw new Error('Invalid audio output.');
  let peak = 0;
  for (const value of audio) {
    if (!Number.isFinite(value)) throw new Error('Nonfinite audio output.');
    peak = Math.max(peak, Math.abs(value));
  }
  const gain = targetPeak !== null && peak > targetPeak ? targetPeak / peak : 1;
  const header = format === 'wav' ? 44 : 0;
  const buffer = new ArrayBuffer(header + audio.length * 2);
  const view = new DataView(buffer);
  if (header) {
    const label = (offset: number, text: string) => {
      for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
    };
    label(0, 'RIFF');
    view.setUint32(4, buffer.byteLength - 8, true);
    label(8, 'WAVE');
    label(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    label(36, 'data');
    view.setUint32(40, audio.length * 2, true);
  }
  for (let i = 0; i < audio.length; i++) {
    // Match the upstream Float32Array peak limiter before converting to PCM.
    const sample = gain === 1 ? audio[i] : Math.fround(audio[i] * gain);
    view.setInt16(header + i * 2, Math.max(-32768, Math.min(32767, Math.round(sample * 32767))), true);
  }
  return buffer;
}
