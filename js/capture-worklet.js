/* VoxClip Studio — Lossless 32-bit Float PCM Microphone Capture AudioWorklet
   Captures uncompressed mono Float32 PCM chunks with real-time Peak/RMS/Clip telemetry */
'use strict';

class VoxClipPcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._chunkSize = 2048;
    this._meterInterval = 512;
    this._buf = new Float32Array(this._chunkSize);
    this._offset = 0;
    this._meterSamples = 0;
    this._meterPeak = 0;
    this._meterSumSq = 0;
    this._meterClipped = 0;
    this._chunkPeak = 0;
    this._chunkSumSq = 0;
    this._chunkClipped = 0;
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
    const rms = Math.sqrt(this._chunkSumSq / Math.max(1, out.length));
    this.port.postMessage(
      {
        type: 'pcm',
        samples: out,
        peak: this._chunkPeak,
        rms,
        clipped: this._chunkClipped
      },
      [out.buffer]
    );
    this._offset = 0;
    this._chunkPeak = 0;
    this._chunkSumSq = 0;
    this._chunkClipped = 0;
  }

  process(inputs) {
    if (!this._active) return false;
    const input = inputs[0];
    if (!input || !input.length) return true;

    const chCount = input.length;
    const ch0 = input[0];
    if (!ch0 || !ch0.length) return true;
    const frames = ch0.length;
    const clipThresh = 0.944; // -0.5 dBFS studio clip warning threshold

    for (let i = 0; i < frames; i++) {
      let s = ch0[i];
      if (chCount > 1) {
        for (let c = 1; c < chCount; c++) s += input[c][i];
        s /= chCount;
      }
      const a = Math.abs(s);
      if (a > this._chunkPeak) this._chunkPeak = a;
      if (a > this._meterPeak) this._meterPeak = a;
      const s2 = s * s;
      this._chunkSumSq += s2;
      this._meterSumSq += s2;
      if (a >= clipThresh) {
        this._chunkClipped++;
        this._meterClipped++;
      }

      this._buf[this._offset++] = s;
      this._meterSamples++;

      if (this._meterSamples >= this._meterInterval) {
        const mRms = Math.sqrt(this._meterSumSq / this._meterSamples);
        this.port.postMessage({
          type: 'meter',
          peak: this._meterPeak,
          rms: mRms,
          clipped: this._meterClipped
        });
        this._meterSamples = 0;
        this._meterPeak = 0;
        this._meterSumSq = 0;
        this._meterClipped = 0;
      }

      if (this._offset >= this._chunkSize) {
        const out = this._buf;
        const rms = Math.sqrt(this._chunkSumSq / this._chunkSize);
        this._buf = new Float32Array(this._chunkSize);
        this._offset = 0;
        this.port.postMessage(
          {
            type: 'pcm',
            samples: out,
            peak: this._chunkPeak,
            rms,
            clipped: this._chunkClipped
          },
          [out.buffer]
        );
        this._chunkPeak = 0;
        this._chunkSumSq = 0;
        this._chunkClipped = 0;
      }
    }
    return true;
  }
}

registerProcessor('voxclip-pcm-capture', VoxClipPcmCaptureProcessor);
