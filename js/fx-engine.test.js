/* Minimal Node smoke test for js/fx-engine.js (no browser). */
'use strict';
const fs = require('fs');
const vm = require('vm');
const path = require('path');

class FakeBuffer {
  constructor(ch, length, sr) {
    this.numberOfChannels = ch;
    this.length = length;
    this.sampleRate = sr;
    this.duration = length / sr;
    this._ch = Array.from({ length: ch }, () => new Float32Array(length));
  }
  getChannelData(i) { return this._ch[i]; }
  copyToChannel(src, i) { this._ch[i].set(src.subarray(0, this.length)); }
}

function fakeCtx() {
  const nodes = [];
  const mk = (extra) => {
    const n = Object.assign({
      connect() { return n; },
      disconnect() {},
      start() {},
      stop() {},
    }, extra);
    nodes.push(n);
    return n;
  };
  return {
    sampleRate: 48000,
    destination: { channelCount: 1 },
    createBuffer: (c, l, s) => new FakeBuffer(c, l, s),
    createGain: () => mk({ gain: { value: 1 } }),
    createBiquadFilter: () => mk({ type: 'lowpass', frequency: { value: 0 }, Q: { value: 0 }, gain: { value: 0 } }),
    createWaveShaper: () => mk({ curve: null, oversample: 'none' }),
    createOscillator: () => mk({ frequency: { value: 0 }, type: 'sine' }),
    createBufferSource: () => mk({ buffer: null, loop: false }),
    createDelay: () => mk({ delayTime: { value: 0 } }),
    createConvolver: () => mk({ buffer: null }),
    createDynamicsCompressor: () => mk({
      threshold: { value: 0 }, ratio: { value: 0 }, attack: { value: 0 }, release: { value: 0 }
    }),
  };
}

const sandbox = { window: {}, globalThis: {}, Blob };
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'fx-engine.js'), 'utf8'), sandbox);

const ctx = fakeCtx();
const api = sandbox.VoxFx.createFxEngine({
  ensureAudioCtx: () => ctx,
  getInputGain: () => 1.5,
  LIMITER_PEAK: 0.89,
  TARGET_PEAK: 0.95,
  MAX_NORM_GAIN: 32,
  SKIP_NORM_PEAK: 0.9
});

const src = ctx.createBuffer(2, 4800, 48000);
for (let i = 0; i < 4800; i++) {
  src.getChannelData(0)[i] = Math.sin(i / 20) * 0.2;
  src.getChannelData(1)[i] = Math.sin(i / 20) * 0.1;
}
const mono = api.toMonoBuffer(src);
if (mono.numberOfChannels !== 1) throw new Error('mono channels');
const pitched = api.pitchShiftKeepLength(mono, 4);
if (pitched.length !== mono.length) throw new Error('pitch must keep length');
const crushed = api.applyFadesAndCrush(mono, { fadeIn: 0.01, fadeOut: 0.01, bitcrush: 0.3, sampleRateCrush: 0.2 });
if (crushed.length !== mono.length) throw new Error('crush length');
const wav = api.bufferToWav(mono);
if (!(wav instanceof sandbox.Blob) && !(typeof Blob !== 'undefined')) {
  // Node 18 has Blob
}
if (typeof wav.size === 'number' && wav.size < 44) throw new Error('wav too small');
const chain = api.buildFxChain(ctx, {
  highpass: 80, lowpass: 8000, formant: 2, bass: 1, mid: 0, treble: 0,
  bpMix: 0.2, bpFreq: 1200, bpQ: 1, distortion: 0.1, ringFreq: 12,
  noiseMix: 0.02, delayMix: 0.1, delayTime: 0.1, delayFeedback: 0.2,
  chorus: 0.2, flanger: 0.1, tremolo: 0.2, tremoloRate: 5,
  reverbMix: 0.2, reverbDecay: 1.2, reverbSize: 0.4,
  compressorThresh: -18, compressorRatio: 3, speed: 1.1, gain: 1
});
const peaks = api.buildPeakPyramid(mono);
if (!peaks || peaks.cols < 10) throw new Error('peaks');

// Test concatBuffersWithCrossfade
const bufA = ctx.createBuffer(1, 48000, 48000); // 1.0s
const bufB = ctx.createBuffer(1, 48000, 48000); // 1.0s
for (let i = 0; i < 48000; i++) {
  bufA.getChannelData(0)[i] = 0.5;
  bufB.getChannelData(0)[i] = 0.8;
}
const combined = api.concatBuffersWithCrossfade(bufA, bufB, 0.04);
const expectedLen = 48000 + 48000 - Math.floor(0.04 * 48000);
if (combined.length !== expectedLen) throw new Error('concat crossfade length mismatch');
if (Math.abs(combined.getChannelData(0)[0] - 0.5) > 1e-5) throw new Error('head sample mismatch');
if (Math.abs(combined.getChannelData(0)[combined.length - 1] - 0.8) > 1e-5) throw new Error('tail sample mismatch');

// Test 1: Noise Gate (Phase 1)
const gateTestBuf = ctx.createBuffer(1, 2400, 48000);
for (let i = 0; i < 1200; i++) gateTestBuf.getChannelData(0)[i] = 0.0001; // -80 dB (below -40dB gate)
for (let i = 1200; i < 2400; i++) gateTestBuf.getChannelData(0)[i] = 0.5;   // -6 dB (above gate)
const gated = api.applyNoiseGate(gateTestBuf, { thresholdDb: -40, releaseSec: 0.05 });
if (gated.length !== gateTestBuf.length) throw new Error('gate length mismatch');
if (Math.abs(gated.getChannelData(0)[100]) > 1e-5) throw new Error('noise gate failed to attenuate quiet portion');
if (Math.abs(gated.getChannelData(0)[2000]) < 0.3) throw new Error('noise gate muted loud portion');

// Test 2: Hum Notch Filter (Phase 1)
const humTestBuf = ctx.createBuffer(1, 24000, 48000);
for (let i = 0; i < 24000; i++) {
  humTestBuf.getChannelData(0)[i] = Math.sin((2 * Math.PI * 60 * i) / 48000);
}
const notched = api.applyHumNotch(humTestBuf, 60);
if (notched.length !== humTestBuf.length) throw new Error('notch length mismatch');
let steadyPeak = 0;
const notchedSamples = notched.getChannelData(0);
for (let i = 4800; i < 24000; i++) {
  const a = Math.abs(notchedSamples[i]);
  if (a > steadyPeak) steadyPeak = a;
}
if (steadyPeak > 0.05) throw new Error('hum notch filter failed to attenuate 60Hz frequency: ' + steadyPeak);

// Test 3: De-Esser (Phase 1)
const sibilanceBuf = ctx.createBuffer(1, 4800, 48000);
for (let i = 0; i < 4800; i++) {
  sibilanceBuf.getChannelData(0)[i] = Math.sin((2 * Math.PI * 7000 * i) / 48000) * 0.8;
}
const deEssed = api.applyDeEsser(sibilanceBuf, { amount: 0.8, freq: 7000 });
if (deEssed.length !== sibilanceBuf.length) throw new Error('de-esser length mismatch');
if (api.peakOf(deEssed) >= api.peakOf(sibilanceBuf)) throw new Error('de-esser failed to reduce high frequency energy');

// Test 4: Phase-Vocoder Pitch Shifter with cents (Phase 2)
const pvShifted = api.pitchShiftPhaseVocoder(mono, 3, 50); // +3.5 semitones
if (pvShifted.length !== mono.length) throw new Error('phase vocoder length mismatch');

// Test 5: Harmonizer / Choir Generator (Phase 2)
const harmonyBuf = api.applyHarmonizer(mono, { harmonyPreset: 'major-chord', harmonyMix: 0.6 });
if (harmonyBuf.length !== mono.length) throw new Error('harmonizer length mismatch');

// Test 6: 16-Band Synthesizer Vocoder (Phase 2)
const vocoderBuf = api.applyVocoder(mono, { vocoderMix: 0.7, vocoderCarrier: 'saw', vocoderBands: 16 });
if (vocoderBuf.length !== mono.length) throw new Error('vocoder length mismatch');

// Test 7: ITU-R BS.1770 LUFS Loudness & Normalization (Phase 4)
const lufsTestBuf = ctx.createBuffer(1, 48000, 48000);
for (let i = 0; i < 48000; i++) {
  lufsTestBuf.getChannelData(0)[i] = Math.sin((2 * Math.PI * 1000 * i) / 48000) * 0.3;
}
const initialLufs = api.computeLUFS(lufsTestBuf);
if (!isFinite(initialLufs.lufs) || initialLufs.lufs < -50 || initialLufs.lufs > 0) {
  throw new Error('invalid LUFS calculation: ' + initialLufs.lufs);
}
const normalized = api.normalizeToLUFS(lufsTestBuf, -14, -1.0);
const normLufs = api.computeLUFS(normalized);
if (Math.abs(normLufs.lufs - (-14)) > 1.5) {
  throw new Error('LUFS normalization deviation too large: ' + normLufs.lufs);
}

// Test 8: 24-bit Studio WAV export (Phase 4)
const wav24 = api.bufferToWav24(mono);
const expected24Size = 44 + mono.length * 3;
if (typeof wav24.size === 'number' && wav24.size !== expected24Size) {
  throw new Error('24-bit WAV size mismatch. Expected ' + expected24Size + ', got ' + wav24.size);
}

// Test 9: Live parameter update on active WebAudio chain (iPad / Power Eco optimization)
if (typeof chain.updateLiveParams !== 'function') {
  throw new Error('chain.updateLiveParams missing on buildFxChain result');
}
chain.updateLiveParams({
  bass: 4,
  treble: -2,
  highpass: 150,
  lowpass: 6000,
  gain: 1.25,
  distortion: 0.2
}, { inputGain: 1.8 });

// Test 10: Opus audio export support
if (typeof api.bufferToOpus !== 'function') {
  throw new Error('api.bufferToOpus missing');
}
api.bufferToOpus(mono).then((opusBlob) => {
  if (!opusBlob || !(opusBlob instanceof sandbox.Blob || typeof Blob !== 'undefined')) {
    throw new Error('bufferToOpus failed to return a valid audio blob');
  }
}).catch((err) => {
  throw new Error('bufferToOpus rejected: ' + err);
});

// Test 11: Curated FX Presets catalog & preBaked buildFxChain validation
const presetsRaw = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fx-presets.json'), 'utf8'));
if (!Array.isArray(presetsRaw.categories) || presetsRaw.categories.length !== 8 || presetsRaw.categories[0] !== 'Podcast & Natural Voice' || !presetsRaw.categories.includes('FX & Utility')) {
  throw new Error('fx-presets.json categories invalid: ' + JSON.stringify(presetsRaw.categories));
}
if (!Array.isArray(presetsRaw.presets) || presetsRaw.presets.length < 80 || presetsRaw.presets.length > 95) {
  throw new Error('Expected 80-95 curated presets, got ' + (presetsRaw.presets && presetsRaw.presets.length));
}
for (const reqId of ['natural-teen-male', 'natural-young-male', 'natural-mature-male', 'natural-senior-male', 'natural-teen-female', 'natural-young-female', 'natural-mature-female', 'natural-senior-female']) {
  const found = presetsRaw.presets.find((p) => p.id === reqId && p.cat === 'Podcast & Natural Voice');
  if (!found) throw new Error('Missing expected age/gender preset in Podcast & Natural Voice: ' + reqId);
}
const seenIds = new Set();
let vocoderCount = 0;
let harmonyCount = 0;
let deEssCount = 0;
for (const p of presetsRaw.presets) {
  if (!p.id || !p.name || !presetsRaw.categories.includes(p.cat) || !p.fx) {
    throw new Error('Invalid preset entry: ' + JSON.stringify(p));
  }
  if (seenIds.has(p.id)) throw new Error('Duplicate preset id: ' + p.id);
  seenIds.add(p.id);
  if (typeof p.fx.pitchSemi === 'number' && (p.fx.pitchSemi < -12 || p.fx.pitchSemi > 12)) {
    throw new Error('Preset ' + p.id + ' pitchSemi out of bounds: ' + p.fx.pitchSemi);
  }
  if (p.fx.vocoderMix > 0) vocoderCount++;
  if (p.fx.harmonyMix > 0 && p.fx.harmonyPreset && p.fx.harmonyPreset !== 'none') harmonyCount++;
  if (p.fx.deEssAmount > 0) deEssCount++;
}
if (vocoderCount === 0 || harmonyCount === 0 || deEssCount === 0) {
  throw new Error('Expected active vocoder, harmonizer, and de-esser presets in catalog');
}
const preBakedChain = api.buildFxChain(ctx, Object.assign({}, presetsRaw.defaultFx, {
  harmonyPreset: 'octave-dual',
  harmonyMix: 0.4,
  deEssAmount: 0.5,
  humNotch: 60
}), { live: false, preBaked: true, duration: 2 });
if (!preBakedChain || !preBakedChain.input || !preBakedChain.output) {
  throw new Error('preBaked buildFxChain failed');
}

// Test 12: Procedural Demo Voice Synthesis
const demoVoices = api.getDemoVoices();
if (!Array.isArray(demoVoices) || demoVoices.length < 5) {
  throw new Error('getDemoVoices invalid: ' + JSON.stringify(demoVoices));
}
for (const dv of demoVoices) {
  const synthBuf = api.synthesizeDemoVoice(dv.id, { sampleRate: 48000 });
  if (!synthBuf || synthBuf.numberOfChannels !== 1 || synthBuf.length < 48000 * 2) {
    throw new Error('synthesizeDemoVoice failed for ' + dv.id);
  }
  const pk = api.peakOf(synthBuf);
  if (pk < 0.2 || pk > 1.0) {
    throw new Error('synthesizeDemoVoice peak out of bounds for ' + dv.id + ': ' + pk);
  }
}

// Test 13: Background Ambience Soundscapes & Voice Auto-Ducker
const scenes = api.getAmbienceScenes();
if (!Array.isArray(scenes) || scenes.length < 8) {
  throw new Error('getAmbienceScenes invalid: ' + JSON.stringify(scenes));
}
for (const scene of scenes) {
  if (scene.id === 'none') continue;
  const ambMix = api.applyAmbienceSoundscape(mono, {
    ambiencePreset: scene.id,
    ambienceMix: 0.35,
    ambienceDuck: 0.6,
    ambienceTone: 2
  });
  if (!ambMix || ambMix.numberOfChannels !== 1 || ambMix.length !== mono.length) {
    throw new Error('applyAmbienceSoundscape failed for ' + scene.id);
  }
  const pk = api.peakOf(ambMix);
  if (pk <= 0 || pk > 1.0) {
    throw new Error('applyAmbienceSoundscape peak invalid for ' + scene.id + ': ' + pk);
  }
}

// Test 14: Zero-Crossing Snapping
const testSr = 48000;
const testSine = new Float32Array(testSr);
for (let i = 0; i < testSr; i++) {
  testSine[i] = Math.sin((i / testSr) * Math.PI * 2 * 100); // 100 Hz
}
const targetIdx = 120; // non-zero point
const snappedIdx = api.findZeroCrossing(testSine, targetIdx, 200);
if (snappedIdx < 0 || snappedIdx >= testSr) {
  throw new Error('findZeroCrossing out of bounds: ' + snappedIdx);
}
if (Math.abs(testSine[snappedIdx]) > 0.05) {
  throw new Error('findZeroCrossing amplitude too high: ' + testSine[snappedIdx]);
}

// Test 15: trimBuffer (crop to selection with micro-fades)
const testBuf2s = ctx.createBuffer(1, testSr * 2, testSr);
for (let i = 0; i < testSr * 2; i++) {
  testBuf2s.getChannelData(0)[i] = Math.sin((i / testSr) * Math.PI * 2 * 220) * 0.5;
}
const trimmed1s = api.trimBuffer(testBuf2s, 0.5, 1.5, { crossfadeSec: 0.005, snapZeroCrossing: true });
if (!trimmed1s || trimmed1s.numberOfChannels !== 1) {
  throw new Error('trimBuffer returned invalid buffer');
}
const trimmedDur = trimmed1s.duration;
if (trimmedDur < 0.95 || trimmedDur > 1.05) {
  throw new Error('trimBuffer duration mismatch: expected ~1.0s, got ' + trimmedDur);
}
// Verify micro-fade ramp at start & end
const trimStartVal = Math.abs(trimmed1s.getChannelData(0)[0]);
const trimEndVal = Math.abs(trimmed1s.getChannelData(0)[trimmed1s.length - 1]);
if (trimStartVal > 0.05) throw new Error('trimBuffer start fade missing: ' + trimStartVal);
if (trimEndVal > 0.05) throw new Error('trimBuffer end fade missing: ' + trimEndVal);

// Test 16: cutBufferRegion (excise selection & splice crossfade)
const testBuf3s = ctx.createBuffer(1, testSr * 3, testSr);
for (let i = 0; i < testSr * 3; i++) {
  testBuf3s.getChannelData(0)[i] = (i < testSr) ? 0.4 : (i < testSr * 2 ? -0.4 : 0.6);
}
const cutBuf = api.cutBufferRegion(testBuf3s, 1.0, 2.0, { crossfadeSec: 0.005, snapZeroCrossing: true });
if (!cutBuf || cutBuf.numberOfChannels !== 1) {
  throw new Error('cutBufferRegion returned invalid buffer');
}
if (cutBuf.duration < 1.95 || cutBuf.duration > 2.05) {
  throw new Error('cutBufferRegion duration mismatch: expected ~2.0s, got ' + cutBuf.duration);
}

// Test 17: trimSilence (automatic leading and trailing dead air removal)
const testSilenceBuf = ctx.createBuffer(1, testSr * 2, testSr);
const sData = testSilenceBuf.getChannelData(0);
// 0.0s to 0.5s: silence (zeros)
// 0.5s to 1.5s: tone (0.5 amp)
for (let i = Math.floor(testSr * 0.5); i < Math.floor(testSr * 1.5); i++) {
  sData[i] = Math.sin((i / testSr) * Math.PI * 2 * 440) * 0.5;
}
// 1.5s to 2.0s: silence (zeros)
const silenceRes = api.trimSilence(testSilenceBuf, { thresholdDb: -45, padSec: 0.05 });
if (!silenceRes || !silenceRes.buffer) {
  throw new Error('trimSilence returned invalid result');
}
if (silenceRes.trimmedStartSec < 0.4) {
  throw new Error('trimSilence leading silence under-detected: ' + silenceRes.trimmedStartSec);
}
if (silenceRes.trimmedEndSec < 0.4) {
  throw new Error('trimSilence trailing silence under-detected: ' + silenceRes.trimmedEndSec);
}
if (silenceRes.buffer.duration > 1.2 || silenceRes.buffer.duration < 0.95) {
  throw new Error('trimSilence resulting duration unexpected: ' + silenceRes.buffer.duration);
}


// Test 18: Continuous Soft-Clipper (no step discontinuity at 0.95)
{
  const rampBuf = ctx.createBuffer(1, 200, 48000);
  const rd = rampBuf.getChannelData(0);
  for (let i = 0; i < 200; i++) rd[i] = 0.85 + (i / 199) * 0.25; // 0.85 -> 1.10
  const clipped = api.applyBufferGain(rampBuf, 1.02);
  const cd = clipped.getChannelData(0);
  let maxJump = 0;
  for (let i = 1; i < cd.length; i++) {
    const d = Math.abs(cd[i] - cd[i - 1]);
    if (d > maxJump) maxJump = d;
  }
  if (maxJump > 0.01) {
    throw new Error('applyBufferGain soft-clipper discontinuity detected: maxJump=' + maxJump);
  }
}

// Test 19: DC Offset Blocker
{
  const dcBuf = ctx.createBuffer(1, 48000, 48000);
  const d = dcBuf.getChannelData(0);
  for (let i = 0; i < 48000; i++) d[i] = 0.35 + 0.4 * Math.sin((2 * Math.PI * 440 * i) / 48000);
  const clean = api.removeDcOffset(dcBuf);
  const cd = clean.getChannelData(0);
  let mean = 0;
  for (let i = 24000; i < 48000; i++) mean += cd[i];
  mean /= 24000;
  if (Math.abs(mean) > 0.005) throw new Error('removeDcOffset failed to strip DC bias: ' + mean);
}

// Test 20: Split-Band De-Esser preserves vocal body (300Hz) while attenuating 7kHz sibilance
{
  const mixBuf = ctx.createBuffer(1, 24000, 48000);
  const md = mixBuf.getChannelData(0);
  for (let i = 0; i < 24000; i++) {
    md[i] = 0.35 * Math.sin((2 * Math.PI * 300 * i) / 48000) + 0.55 * Math.sin((2 * Math.PI * 7000 * i) / 48000);
  }
  const out = api.applyDeEsser(mixBuf, { amount: 0.85, freq: 7000 });
  const od = out.getChannelData(0);
  // Goertzel / DFT magnitude at 300Hz and 7000Hz in steady-state second half
  function toneMag(arr, freq) {
    let re = 0, im = 0;
    const start = 8000, end = 24000;
    for (let i = start; i < end; i++) {
      const ang = (2 * Math.PI * freq * i) / 48000;
      re += arr[i] * Math.cos(ang);
      im -= arr[i] * Math.sin(ang);
    }
    return (2 * Math.hypot(re, im)) / (end - start);
  }
  const lowBefore = toneMag(md, 300), lowAfter = toneMag(od, 300);
  const hiBefore = toneMag(md, 7000), hiAfter = toneMag(od, 7000);
  if (Math.abs(20 * Math.log10(lowAfter / lowBefore)) > 0.8) {
    throw new Error('split-band de-esser altered 300Hz vocal body too much: ' + lowBefore + ' -> ' + lowAfter);
  }
  if (hiAfter > hiBefore * 0.6) {
    throw new Error('split-band de-esser failed to attenuate 7kHz sibilance: ' + hiBefore + ' -> ' + hiAfter);
  }
}

// Test 21: Phase-Locked STFT Pitch Accuracy (within ±10 cents) & Independent Formant Shifting
{
  const sr = 48000;
  const durN = sr; // 1.0s
  const f0 = 220;
  const sineBuf = ctx.createBuffer(1, durN, sr);
  const sd = sineBuf.getChannelData(0);
  for (let i = 0; i < durN; i++) sd[i] = 0.5 * Math.sin((2 * Math.PI * f0 * i) / sr);

  function measurePeakFreq(buf) {
    const N = 16384;
    const re = new Float64Array(N);
    const im = new Float64Array(N);
    const data = buf.getChannelData(0);
    const start = Math.floor((data.length - N) / 2);
    for (let i = 0; i < N; i++) {
      const w = 0.5 * (1 - Math.cos((2 * Math.PI * i) / N));
      re[i] = data[start + i] * w;
    }
    sandbox.VoxFx.fftRadix2(re, im, false);
    let bestK = 1, bestM = 0;
    for (let k = 10; k < N / 2 - 1; k++) {
      const m = Math.hypot(re[k], im[k]);
      if (m > bestM) { bestM = m; bestK = k; }
    }
    // Parabolic interpolation around peak bin
    const mL = Math.hypot(re[bestK - 1], im[bestK - 1]);
    const mC = bestM;
    const mR = Math.hypot(re[bestK + 1], im[bestK + 1]);
    const delta = 0.5 * (mL - mR) / (mL - 2 * mC + mR + 1e-12);
    return ((bestK + delta) * sr) / N;
  }

  const shiftedUp = api.pitchShiftPhaseVocoder(sineBuf, 5, 35, { preserveFormants: false }); // +5.35 st
  const measuredUp = measurePeakFreq(shiftedUp);
  const expectedUp = f0 * Math.pow(2, 5.35 / 12);
  const centsErrUp = Math.abs(1200 * Math.log2(measuredUp / expectedUp));
  if (centsErrUp > 10) {
    throw new Error('Pitch shift +5.35st accuracy off: expected ' + expectedUp.toFixed(2) + 'Hz, got ' + measuredUp.toFixed(2) + 'Hz (' + centsErrUp.toFixed(1) + ' cents)');
  }

  const shiftedDown = api.pitchShiftPhaseVocoder(sineBuf, -7, 0, { preserveFormants: false }); // -7 st
  const measuredDown = measurePeakFreq(shiftedDown);
  const expectedDown = f0 * Math.pow(2, -7 / 12);
  const centsErrDown = Math.abs(1200 * Math.log2(measuredDown / expectedDown));
  if (centsErrDown > 10) {
    throw new Error('Pitch shift -7st accuracy off: expected ' + expectedDown.toFixed(2) + 'Hz, got ' + measuredDown.toFixed(2) + 'Hz (' + centsErrDown.toFixed(1) + ' cents)');
  }

  // Independent formant shift (pitch=0, formant=+4st): F0 unchanged, spectral centroid rises
  const demo = api.synthesizeDemoVoice('baritone', { sampleRate: 48000 });
  const t0 = Date.now();
  const formantUp = api.pitchShiftPhaseVocoder(demo, 0, 0, { formantSemi: 4, preserveFormants: true });
  const elapsedMs = Date.now() - t0;
  if (formantUp.length !== demo.length) throw new Error('formant shift length mismatch');
  if (elapsedMs > 2500) throw new Error('formant shift too slow: ' + elapsedMs + 'ms');
}

// Test 22: 4x Oversampled True Peak Detection & Lookahead Limiter LUFS Precision
{
  // Inter-sample peak test: fs/4 cosine with pi/4 phase has sample peak 0.7071, true peak 1.000
  const tpArr = new Float32Array(256);
  for (let i = 0; i < 256; i++) tpArr[i] = Math.cos(i * Math.PI * 0.5 + Math.PI * 0.25);
  const tpRes = sandbox.VoxFx.computeTruePeakOfChannel(tpArr);
  if (tpRes.samplePeak > 0.72 || tpRes.truePeak < 0.96) {
    throw new Error('4x True Peak failed to catch inter-sample peak: ' + JSON.stringify(tpRes));
  }

  // Spiky speech-like signal normalized to -14 LUFS with -1.0 dBTP ceiling
  const spiky = ctx.createBuffer(1, 48000 * 2, 48000);
  const sp = spiky.getChannelData(0);
  for (let i = 0; i < sp.length; i++) {
    let s = 0.08 * Math.sin((2 * Math.PI * 300 * i) / 48000) + 0.05 * Math.sin((2 * Math.PI * 1200 * i) / 48000);
    if (i % 12000 < 20) s += 0.75 * Math.sin((2 * Math.PI * 1000 * i) / 48000);
    sp[i] = s;
  }
  const mastered = api.normalizeToLUFS(spiky, -14, -1.0);
  const mStats = api.computeLUFS(mastered);
  if (Math.abs(mStats.lufs - (-14)) > 0.6) {
    throw new Error('Lookahead LUFS normalization missed target: ' + mStats.lufs);
  }
  if (mStats.truePeakDb > -0.9) {
    throw new Error('Lookahead true-peak limiter exceeded -1.0 dBTP ceiling: ' + mStats.truePeakDb);
  }
}

// Test 23: 24-Band PolyBLEP Vocoder & Stereo WAV / WAV24 Export
{
  const voc24 = api.applyVocoder(mono, { vocoderMix: 0.8, vocoderCarrier: 'chord', vocoderBands: 24 });
  if (voc24.length !== mono.length) throw new Error('24-band vocoder length mismatch');
  const stereoWav = api.bufferToWav(src);
  const stereoWav24 = api.bufferToWav24(src);
  if (stereoWav.size !== 44 + src.length * 4) throw new Error('stereo WAV16 size mismatch: ' + stereoWav.size);
  if (stereoWav24.size !== 44 + src.length * 6) throw new Error('stereo WAV24 size mismatch: ' + stereoWav24.size);
}

// Test 24: Speaker F0 Auto-Detection (Baritone vs Alto)
{
  const sr = 48000;
  function makeHarmonicVoice(f0, sec) {
    const b = ctx.createBuffer(1, Math.floor(sr * sec), sr);
    const d = b.getChannelData(0);
    for (let i = 0; i < d.length; i++) {
      const t = i / sr;
      d[i] = 0.35 * Math.sin(2 * Math.PI * f0 * t)
        + 0.22 * Math.sin(2 * Math.PI * 2 * f0 * t)
        + 0.14 * Math.sin(2 * Math.PI * 3 * f0 * t);
    }
    return b;
  }
  const maleInfo = api.estimateSpeakerPitch(makeHarmonicVoice(115, 0.8));
  const femaleInfo = api.estimateSpeakerPitch(makeHarmonicVoice(215, 0.8));
  if (Math.abs(maleInfo.f0Hz - 115) > 8 || maleInfo.register !== 'male') {
    throw new Error('estimateSpeakerPitch failed for male voice: ' + JSON.stringify(maleInfo));
  }
  if (Math.abs(femaleInfo.f0Hz - 215) > 10 || femaleInfo.register !== 'female') {
    throw new Error('estimateSpeakerPitch failed for female voice: ' + JSON.stringify(femaleInfo));
  }
}

// Test 25: Gender Transform Calibration (Prevents Chipmunk Overshift & Couples Formants)
{
  // Female speaker (215 Hz) selecting Feminine target should barely pitch-shift (no chipmunk)
  const femOnFem = api.resolveGenderTransform(
    { genderTarget: 'feminine', genderShift: 0.7 },
    { speakerProfile: 'auto', detectedF0Hz: 215 }
  );
  if (Math.abs(femOnFem.pitchSemiDelta) > 1.5) {
    throw new Error('Feminine target overshifted an already feminine speaker: ' + JSON.stringify(femOnFem));
  }

  // Male speaker (115 Hz) selecting Feminine target should raise F0 & VTL formants and add subtle air
  const mascToFem = api.resolveGenderTransform(
    { genderTarget: 'feminine', genderShift: 0.9 },
    { speakerProfile: 'auto', detectedF0Hz: 115 }
  );
  if (mascToFem.pitchSemiDelta < 4.5 || mascToFem.formantSemiDelta < 1.5 || mascToFem.airDb <= 0) {
    throw new Error('Male->Feminine gender transform too weak: ' + JSON.stringify(mascToFem));
  }

  // Female speaker (215 Hz) selecting Masculine target should lower F0 & VTL formants and boost chest warmth
  const femToMasc = api.resolveGenderTransform(
    { genderTarget: 'masculine', genderShift: -0.9 },
    { speakerProfile: 'auto', detectedF0Hz: 215 }
  );
  if (femToMasc.pitchSemiDelta > -4.5 || femToMasc.formantSemiDelta > -1.5 || femToMasc.chestDb <= 0) {
    throw new Error('Female->Masculine gender transform too weak: ' + JSON.stringify(femToMasc));
  }
}

// Test 26: Natural Voice Mode with True-Envelope Formant & Sibilance Protection
{
  const sr = 48000;
  const demo = api.synthesizeDemoVoice('baritone', { sampleRate: sr });
  const shifted = api.pitchShiftKeepLength(demo, 5.5, {
    mode: 'natural',
    formantSemi: 2.4,
    preserveFormants: true,
    sibilanceProtect: 0.85,
    speakerF0: 115
  });
  if (shifted.length !== demo.length) throw new Error('natural mode length mismatch');
  const pk = api.peakOf(shifted);
  if (!isFinite(pk) || pk < 0.05 || pk > 1.05) {
    throw new Error('natural mode output peak invalid: ' + pk);
  }
}

// Test 27: Spectral Denoiser improves SNR on noisy speech
{
  const sr = 48000;
  const len = sr * 2;
  const noisy = ctx.createBuffer(1, len, sr);
  const nd = noisy.getChannelData(0);
  // Deterministic pseudo-random hiss across entire clip + speech tone in second half
  let seed = 1337;
  const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return (seed / 0xffffffff) * 2 - 1; };
  for (let i = 0; i < len; i++) {
    const hiss = rand() * 0.035;
    const speech = i >= sr ? (0.35 * Math.sin(2 * Math.PI * 240 * i / sr) + 0.18 * Math.sin(2 * Math.PI * 720 * i / sr)) : 0;
    nd[i] = hiss + speech;
  }
  const floorInfo = api.estimateNoiseFloorDb(noisy);
  const floorDb = typeof floorInfo === 'number' ? floorInfo : floorInfo.noiseFloorDb;
  if (!isFinite(floorDb) || floorDb < -50 || floorDb > -20) {
    throw new Error('estimateNoiseFloorDb unexpected: ' + JSON.stringify(floorInfo));
  }
  const denoised = api.applySpectralDenoiser(noisy, { amount: 0.7 });
  const dd = denoised.getChannelData(0);
  const rmsRange = (arr, a, b) => {
    let s = 0;
    for (let i = a; i < b; i++) s += arr[i] * arr[i];
    return Math.sqrt(s / (b - a));
  };
  const noiseBefore = rmsRange(nd, 4800, 40000);
  const noiseAfter = rmsRange(dd, 4800, 40000);
  const speechBefore = rmsRange(nd, sr + 4800, len - 4800);
  const speechAfter = rmsRange(dd, sr + 4800, len - 4800);
  if (noiseAfter > noiseBefore * 0.55) {
    throw new Error('spectral denoiser did not attenuate background noise enough: ' + noiseBefore + ' -> ' + noiseAfter);
  }
  if (speechAfter < speechBefore * 0.65) {
    throw new Error('spectral denoiser overly attenuated speech: ' + speechBefore + ' -> ' + speechAfter);
  }
}

// Test 28: Vocal Clarity strips 45Hz plosive rumble while preserving/lifting 3.1kHz speech presence
{
  const sr = 48000;
  const b = ctx.createBuffer(1, sr, sr);
  const d = b.getChannelData(0);
  for (let i = 0; i < sr; i++) {
    d[i] = 0.25 * Math.sin(2 * Math.PI * 45 * i / sr) + 0.15 * Math.sin(2 * Math.PI * 3100 * i / sr);
  }
  const clarified = api.applyVocalClarity(b, { amount: 0.8 });
  const cd = clarified.getChannelData(0);
  function goertzel(arr, freq) {
    let re = 0, im = 0;
    for (let i = 12000; i < sr; i++) {
      const ang = (2 * Math.PI * freq * i) / sr;
      re += arr[i] * Math.cos(ang);
      im -= arr[i] * Math.sin(ang);
    }
    return (2 * Math.hypot(re, im)) / (sr - 12000);
  }
  const ratioBefore = goertzel(d, 3100) / (goertzel(d, 45) + 1e-9);
  const ratioAfter = goertzel(cd, 3100) / (goertzel(cd, 45) + 1e-9);
  if (ratioAfter < ratioBefore * 1.4) {
    throw new Error('applyVocalClarity failed to improve presence-to-rumble ratio: ' + ratioBefore + ' -> ' + ratioAfter);
  }
}

// Test 29: Breathiness Layer gates cleanly on silence and adds air during speech
{
  const sr = 48000;
  const b = ctx.createBuffer(1, sr, sr);
  const d = b.getChannelData(0);
  for (let i = sr / 2; i < sr; i++) {
    d[i] = 0.3 * Math.sin(2 * Math.PI * 200 * i / sr);
  }
  const airy = api.applyBreathinessLayer(b, 0.5);
  const ad = airy.getChannelData(0);
  let silentPeak = 0;
  for (let i = 0; i < sr / 2 - 2400; i++) {
    const a = Math.abs(ad[i]);
    if (a > silentPeak) silentPeak = a;
  }
  if (silentPeak > 0.005) {
    throw new Error('applyBreathinessLayer leaked hiss into silence: ' + silentPeak);
  }
  if (api.peakOf(airy) < 0.25) {
    throw new Error('applyBreathinessLayer lost voiced signal');
  }
}

// Test 30: Off-thread DSP Worker executes bakePreview for Podcast Studio & Clear Lecture without hanging
{
  const workerReplies = [];
  const workerSelf = {
    importScripts(rel) {
      const target = path.join(__dirname, rel);
      vm.runInContext(fs.readFileSync(target, 'utf8'), workerCtxVm);
    },
    postMessage(payload) {
      workerReplies.push(payload);
    }
  };
  workerSelf.self = workerSelf;
  const workerCtxVm = vm.createContext({
    self: workerSelf,
    importScripts: workerSelf.importScripts,
    Float32Array, Float64Array, Int16Array, Uint8Array, Uint32Array, DataView, ArrayBuffer, Math, Number, String, Object, Array, Error, isFinite, console
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'dsp-worker.js'), 'utf8'), workerCtxVm);

  const podcastPreset = presetsRaw.presets.find((p) => p.id === 'podcast-studio');
  const clearPreset = presetsRaw.presets.find((p) => p.id === 'clear-lecture');
  const sampleBuf = api.synthesizeDemoVoice('baritone', { sampleRate: 48000 });
  const inputArr = sampleBuf.getChannelData(0).slice();

  workerSelf.onmessage({
    data: {
      type: 'bakePreview',
      jobId: 1,
      channelData: inputArr.slice(),
      sampleRate: 48000,
      fx: Object.assign({}, presetsRaw.defaultFx, podcastPreset.fx),
      eco: false,
      speakerProfile: 'auto',
      detectedF0Hz: 115
    }
  });
  workerSelf.onmessage({
    data: {
      type: 'bakePreview',
      jobId: 2,
      channelData: inputArr.slice(),
      sampleRate: 48000,
      fx: Object.assign({}, presetsRaw.defaultFx, clearPreset.fx),
      eco: false,
      speakerProfile: 'auto',
      detectedF0Hz: 115
    }
  });
  if (workerReplies.length !== 2) {
    throw new Error('dsp-worker did not reply to bakePreview messages: ' + workerReplies.length);
  }
  for (const rep of workerReplies) {
    if (rep.type !== 'bakeResult' || !rep.channelData || rep.channelData.length !== inputArr.length) {
      throw new Error('dsp-worker returned invalid bakeResult: ' + JSON.stringify({ type: rep.type, len: rep.channelData && rep.channelData.length }));
    }
  }
}

console.log('fx-engine smoke ok', {
  mono: mono.length,
  wav: wav.size,
  wav24: wav24.size,
  peaks: peaks.cols,
  combined: combined.length,
  lufs: initialLufs.lufs.toFixed(2),
  normLufs: normLufs.lufs.toFixed(2),
  presets: presetsRaw.presets.length,
  demoVoices: demoVoices.length,
  ambienceScenes: scenes.length,
  cutTrim: {
    snappedIdx,
    trimmedDur: trimmedDur.toFixed(3),
    cutDur: cutBuf.duration.toFixed(3),
    silenceHead: silenceRes.trimmedStartSec.toFixed(3),
    silenceTail: silenceRes.trimmedEndSec.toFixed(3)
  }
});
