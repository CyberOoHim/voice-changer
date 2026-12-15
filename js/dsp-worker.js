/* VoxClip Studio — Off-main-thread DSP Preview Web Worker */
'use strict';

importScripts('./fx-engine.js');

class WorkerAudioBuffer {
  constructor(numChannels, length, sampleRate) {
    this.numberOfChannels = numChannels;
    this.length = length;
    this.sampleRate = sampleRate;
    this.duration = length / sampleRate;
    this._channels = [];
    for (let c = 0; c < numChannels; c++) {
      this._channels.push(new Float32Array(length));
    }
  }
  getChannelData(c) {
    return this._channels[c];
  }
  copyToChannel(src, c) {
    this._channels[c].set(src.subarray(0, this.length));
  }
}

const workerCtx = {
  sampleRate: 48000,
  destination: { channelCount: 1 },
  createBuffer(ch, len, sr) {
    return new WorkerAudioBuffer(ch, len, sr);
  }
};

const fxApi = self.VoxFx.createFxEngine({
  ensureAudioCtx: () => workerCtx,
  getInputGain: () => 1,
  LIMITER_PEAK: 0.89,
  TARGET_PEAK: 0.95,
  MAX_NORM_GAIN: 32,
  SKIP_NORM_PEAK: 0.9
});

self.onmessage = function (e) {
  const msg = e.data;
  if (!msg || msg.type !== 'bakePreview') return;
  const { jobId, channelData, sampleRate, fx, eco } = msg;

  try {
    workerCtx.sampleRate = sampleRate || 48000;
    const src = new WorkerAudioBuffer(1, channelData.length, workerCtx.sampleRate);
    src.copyToChannel(channelData, 0);

    let b = src;
    if ((fx.humNotch || 0) > 0) b = fxApi.applyHumNotch(b, fx.humNotch);
    if ((fx.gateThreshold || -100) > -95) {
      b = fxApi.applyNoiseGate(b, { thresholdDb: fx.gateThreshold, releaseSec: fx.gateRelease });
    }
    if ((fx.deEssAmount || 0) > 0.01) {
      b = fxApi.applyDeEsser(b, { amount: fx.deEssAmount, freq: fx.deEssFreq || 6500 });
    }
    if (fx.reverse) b = fxApi.reverseBuffer(b);

    const semi = fx.pitchSemi || 0;
    const cents = fx.pitchCents || 0;
    const formant = fx.formant || 0;
    if (Math.abs(semi) > 1e-4 || Math.abs(cents) > 1e-4 || Math.abs(formant) > 1e-4) {
      b = fxApi.pitchShiftKeepLength(b, semi, {
        mode: fx.pitchMode || 'hq',
        cents,
        formantSemi: formant,
        preserveFormants: true,
        eco: !!eco
      });
    }

    if ((fx.harmonyMix || 0) > 0.01 && fx.harmonyPreset && fx.harmonyPreset !== 'none') {
      b = fxApi.applyHarmonizer(b, fx);
    }
    if ((fx.vocoderMix || 0) > 0.01) {
      b = fxApi.applyVocoder(b, fx);
    }
    if ((fx.bitcrush || 0) > 0.001 || (fx.sampleRateCrush || 0) > 0.001) {
      b = fxApi.applyFadesAndCrush(b, fx, { skipFades: true });
    }

    const outData = b.getChannelData(0);
    // Transfer a clean standalone ArrayBuffer back to main thread
    const transferable = outData.slice();
    self.postMessage(
      { type: 'bakeResult', jobId, channelData: transferable, sampleRate: b.sampleRate },
      [transferable.buffer]
    );
  } catch (err) {
    self.postMessage({
      type: 'bakeError',
      jobId,
      message: err && err.message ? err.message : 'DSP worker failed'
    });
  }
};
