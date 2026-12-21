class Microphone extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = new Float32Array(1024);
    this.filled = 0;
    this.port.onmessage = ({ data }) => {
      if (data === 'flush') {
        if (this.filled) {
          this.port.postMessage(this.buffer.slice(0, this.filled));
          this.filled = 0;
        }
        this.port.postMessage({ flushed: true });
      }
    };
  }
  process(inputs) {
    const input = inputs[0]?.[0];
    if (!input) return true;
    let at = 0;
    while (at < input.length) {
      const length = Math.min(input.length - at, this.buffer.length - this.filled);
      this.buffer.set(input.subarray(at, at + length), this.filled);
      this.filled += length;
      at += length;
      if (this.filled === this.buffer.length) {
        this.port.postMessage(this.buffer);
        this.buffer = new Float32Array(1024);
        this.filled = 0;
      }
    }
    return true;
  }
}
registerProcessor('chibi-microphone', Microphone);
