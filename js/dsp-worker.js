/* VoxClip Studio — Off-main-thread DSP Preview Web Worker
   Handles spectral denoising, vocal clarity, gender-aware adaptive pitch/formant shifting,
   breathiness, harmonizer, vocoder, crush/fades, and soundscape baking without UI blocking */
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
  if (!msg || (msg.type !== 'bakePreview' && msg.type !== 'bake')) return;
  const { jobId, channelData, sampleRate, fx, eco, speakerProfile, detectedF0Hz } = msg;

  try {
    workerCtx.sampleRate = sampleRate || 48000;
    const src = new WorkerAudioBuffer(1, channelData.length, workerCtx.sampleRate);
    src.copyToChannel(channelData, 0);

    let b = src;
    // 1. Pre-FX Cleanup & Speech Polish
    if ((fx.humNotch || 0) > 0) b = fxApi.applyHumNotch(b, fx.humNotch);
    if ((fx.denoiseAmount || 0) > 0.01) {
      b = fxApi.applySpectralDenoiser(b, { amount: fx.denoiseAmount });
    }
    if ((fx.gateThreshold || -100) > -95) {
      b = fxApi.applyNoiseGate(b, { thresholdDb: fx.gateThreshold, releaseSec: fx.gateRelease });
    }
    if ((fx.deEssAmount || 0) > 0.01) {
      b = fxApi.applyDeEsser(b, { amount: fx.deEssAmount, freq: fx.deEssFreq || 6500 });
    }
    if ((fx.vocalClarity || 0) > 0.01) {
      b = fxApi.applyVocalClarity(b, { amount: fx.vocalClarity });
    }

    if (fx.reverse) b = fxApi.reverseBuffer(b);

    // 2. Gender-aware natural pitch + adaptive true-envelope formant shifting
    const gender = fxApi.resolveGenderTransform(fx, {
      speakerProfile: speakerProfile || 'auto',
      detectedF0Hz: detectedF0Hz || 0
    });
    const totalPitchSemi = (fx.pitchSemi || 0) + gender.pitchSemiDelta;
    const totalFormantSemi = (fx.formant || 0) + gender.formantSemiDelta;
    const cents = fx.pitchCents || 0;

    if (Math.abs(totalPitchSemi) > 1e-4 || Math.abs(cents) > 1e-4 || Math.abs(totalFormantSemi) > 1e-4) {
      b = fxApi.pitchShiftKeepLength(b, totalPitchSemi, {
        mode: fx.pitchMode || 'natural',
        cents,
        formantSemi: totalFormantSemi,
        preserveFormants: fx.preserveFormants !== false,
        sibilanceProtect: fx.sibilanceProtect != null ? fx.sibilanceProtect : 0.72,
        speakerF0: gender.sourceF0,
        eco: !!eco
      });
    }

    if (gender.breathiness > 0.01) {
      b = fxApi.applyBreathinessLayer(b, gender.breathiness);
    }

    // 3. Creative vocal synthesis & modulation
    if ((fx.harmonyMix || 0) > 0.01 && fx.harmonyPreset && fx.harmonyPreset !== 'none') {
      b = fxApi.applyHarmonizer(b, fx);
    }
    if ((fx.vocoderMix || 0) > 0.01) {
      b = fxApi.applyVocoder(b, fx);
    }
    if ((fx.fadeIn || 0) > 0.001 || (fx.fadeOut || 0) > 0.001 || (fx.bitcrush || 0) > 0.001 || (fx.sampleRateCrush || 0) > 0.001) {
      b = fxApi.applyFadesAndCrush(b, fx);
    }
    if ((fx.ambienceMix || 0) > 0.001 && fx.ambiencePreset && fx.ambiencePreset !== 'none') {
      b = fxApi.applyAmbienceSoundscape(b, fx);
    }

    const numCh = b.numberOfChannels || 1;
    const outLeft = b.getChannelData(0).slice();
    const transfers = [outLeft.buffer];
    let outRight = null;
    if (numCh > 1) {
      outRight = b.getChannelData(1).slice();
      transfers.push(outRight.buffer);
    }
    self.postMessage(
      { type: 'bakeResult', jobId, channelData: outLeft, rightChannelData: outRight, sampleRate: b.sampleRate, gender },
      transfers
    );
  } catch (err) {
    self.postMessage({
      type: 'bakeError',
      jobId,
      message: err && err.message ? err.message : 'DSP worker failed'
    });
  }
};
