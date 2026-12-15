/* VoxClip Studio — Lossless 32-bit Float PCM Microphone Capture AudioWorklet */
'use strict';

class VoxClipPcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._chunkSize = 2048;
    this._buf = new Float32Array(this._chunkSize);
    this._offset = 0;
    this._active = true;

    this.port.onmessage = (e) => {
      if (e.data && e.data.type === 'stop') {
        this._flush();
        this._active = false;
      }
    };
  }

  _flush() {
    if (this._offset <= 0) return;
    const out = this._buf.slice(0, this._offset);
    let peak = 0;
    for (let i = 0; i < out.length; i++) {
      const a = Math.abs(out[i]);
      if (a > peak) peak = a;
    }
    this.port.postMessage({ type: 'pcm', samples: out, peak }, [out.buffer]);
    this._offset = 0;
  }

  process(inputs) {
    if (!this._active) return false;
    const input = inputs[0];
    if (!input || !input.length) return true;

    // Downmix multi-channel mic input cleanly to mono Float32 PCM
    const chCount = input.length;
    const ch0 = input[0];
    if (!ch0 || !ch0.length) return true;
    const frames = ch0.length;

    let framePeak = 0;
    for (let i = 0; i < frames; i++) {
      let s = ch0[i];
      if (chCount > 1) {
        for (let c = 1; c < chCount; c++) s += input[c][i];
        s /= chCount;
      }
      const a = Math.abs(s);
      if (a > framePeak) framePeak = a;
      this._buf[this._offset++] = s;
      if (this._offset >= this._chunkSize) {
        const out = this._buf;
        this._buf = new Float32Array(this._chunkSize);
        this._offset = 0;
        this.port.postMessage({ type: 'pcm', samples: out, peak: framePeak }, [out.buffer]);
        framePeak = 0;
      }
    }
    return true;
  }
}

registerProcessor('voxclip-pcm-capture', VoxClipPcmCaptureProcessor);
