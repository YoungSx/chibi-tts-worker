class PcmPlayer extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.queue = [];
    this.offset = 0;
    this.phase = 0;
    this.step = options.processorOptions.rate / sampleRate;
    this.finished = false;
    this.port.onmessage = ({ data }) => {
      if (data.done) this.finished = true;
      if (data.audio) this.queue.push(data.audio);
    };
  }
  process(_inputs, outputs) {
    const output = outputs[0][0];
    for (let at = 0; at < output.length; at++) {
      if (!this.queue.length) {
        if (this.finished) {
          this.port.postMessage({ done: true });
          return false;
        }
        break;
      }
      const chunk = this.queue[0];
      output[at] = chunk[this.offset];
      this.phase += this.step;
      while (this.phase >= 1 && this.queue.length) {
        this.phase--;
        this.offset++;
        if (this.offset === this.queue[0].length) {
          this.queue.shift();
          this.offset = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor('chibi-pcm-player', PcmPlayer);
