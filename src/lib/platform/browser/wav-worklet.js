// The audio-thread half of the WAV recorder (wav-recorder.ts). It runs inside an AudioWorklet, so it has no access to the page: it averages the input channels to mono,
// collects 1024-frame blocks and posts each to the page as a Float32Array. The page sends 'flush' when the recording ends and gets the last partial block, then 'flushed'.
// It is a file of its own because a worklet module must come from a URL the page's policy allows (script-src 'self'); a blob: URL would need the policy loosened.
/* global AudioWorkletProcessor, registerProcessor */
const BLOCK = 1024;

class FathomWavTap extends AudioWorkletProcessor {
  constructor() {
    super();
    this.block = new Float32Array(BLOCK);
    this.filled = 0;
    this.port.onmessage = (event) => {
      if (event.data !== 'flush') return;
      if (this.filled > 0) this.port.postMessage(this.block.slice(0, this.filled));
      this.filled = 0;
      this.port.postMessage('flushed');
    };
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    const frames = input[0].length;
    for (let i = 0; i < frames; i++) {
      let sum = 0;
      for (let c = 0; c < input.length; c++) sum += input[c][i];
      this.block[this.filled++] = sum / input.length;
      if (this.filled === BLOCK) {
        this.port.postMessage(this.block, [this.block.buffer]);
        this.block = new Float32Array(BLOCK);
        this.filled = 0;
      }
    }
    return true;
  }
}

registerProcessor('fathom-wav-tap', FathomWavTap);
