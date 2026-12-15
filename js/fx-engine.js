/* VoxClip FX engine — buffer ops, phase-locked STFT pitch+formant vocoder, harmonizer, PolyBLEP vocoder, BS.1770-4 LUFS & true-peak limiter, dithered WAV */
(function (root) {
  'use strict';

  /* ---------------------------------------------------------------
     Interpolation (4-point Catmull-Rom / Cubic Hermite)
     --------------------------------------------------------------- */
  function interpSample(data, pos) {
    const len = data.length;
    if (len === 0) return 0;
    if (pos <= 0) return data[0] || 0;
    if (pos >= len - 1) return data[len - 1] || 0;
    const i = Math.floor(pos);
    const t = pos - i;
    if (t === 0) return data[i];
    const y0 = data[i > 0 ? i - 1 : 0];
    const y1 = data[i];
    const y2 = data[i + 1];
    const y3 = data[i + 2 < len ? i + 2 : len - 1];
    const a0 = -0.5 * y0 + 1.5 * y1 - 1.5 * y2 + 0.5 * y3;
    const a1 = y0 - 2.5 * y1 + 2.0 * y2 - 0.5 * y3;
    const a2 = -0.5 * y0 + 0.5 * y2;
    const a3 = y1;
    return ((a0 * t + a1) * t + a2) * t + a3;
  }

  function dbToLin(db) {
    return Math.pow(10, db / 20);
  }

  function linToDb(lin) {
    return 20 * Math.log10(Math.max(1e-9, lin));
  }

  function clampNum(v, min, max, fallback) {
    const n = Number(v);
    if (!isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  }

  function softClipSample(s, threshold = 0.95) {
    const a = Math.abs(s);
    if (a <= threshold) return s;
    const headroom = 1 - threshold;
    if (headroom <= 1e-6) return s > 0 ? 1 : -1;
    const excess = (a - threshold) / headroom;
    const out = threshold + headroom * Math.tanh(excess);
    return s >= 0 ? Math.min(1, out) : Math.max(-1, -out);
  }

  /* ---------------------------------------------------------------
     Cached Radix-2 Cooley-Tukey FFT (in-place, power-of-2 sizes)
     --------------------------------------------------------------- */
  const _fftCache = Object.create(null);

  function getFftTables(n) {
    let tbl = _fftCache[n];
    if (tbl) return tbl;
    const bits = Math.round(Math.log2(n));
    const rev = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
      let x = i;
      let r = 0;
      for (let b = 0; b < bits; b++) {
        r = (r << 1) | (x & 1);
        x >>>= 1;
      }
      rev[i] = r;
    }
    const half = n >> 1;
    const cos = new Float64Array(half);
    const sin = new Float64Array(half);
    for (let i = 0; i < half; i++) {
      const ang = (-2 * Math.PI * i) / n;
      cos[i] = Math.cos(ang);
      sin[i] = Math.sin(ang);
    }
    tbl = { n, rev, cos, sin };
    _fftCache[n] = tbl;
    return tbl;
  }

  function fftRadix2(re, im, inverse) {
    const n = re.length;
    const { rev, cos, sin } = getFftTables(n);
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) {
        const tr = re[i]; re[i] = re[j]; re[j] = tr;
        const ti = im[i]; im[i] = im[j]; im[j] = ti;
      }
    }
    const sign = inverse ? -1 : 1;
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1;
      const step = n / size;
      for (let i = 0; i < n; i += size) {
        for (let k = 0; k < half; k++) {
          const idx = k * step;
          const wr = cos[idx];
          const wi = sign * sin[idx];
          const u = i + k;
          const v = u + half;
          const tr = wr * re[v] - wi * im[v];
          const ti = wr * im[v] + wi * re[v];
          re[v] = re[u] - tr;
          im[v] = im[u] - ti;
          re[u] += tr;
          im[u] += ti;
        }
      }
    }
    if (inverse) {
      const invN = 1 / n;
      for (let i = 0; i < n; i++) {
        re[i] *= invN;
        im[i] *= invN;
      }
    }
  }

  function wrapPhase(p) {
    const TWO_PI = 2 * Math.PI;
    p = (p + Math.PI) % TWO_PI;
    if (p < 0) p += TWO_PI;
    return p - Math.PI;
  }

  /* ---------------------------------------------------------------
     4x Oversampled Polyphase Sinc FIR for ITU-R BS.1770-4 True Peak
     --------------------------------------------------------------- */
  const _tpPhases = (function buildTruePeakKernels() {
    const taps = 12;
    const half = taps / 2;
    const kernels = [];
    for (let p = 1; p <= 3; p++) {
      const frac = p * 0.25;
      const k = new Float64Array(taps);
      let sum = 0;
      for (let i = 0; i < taps; i++) {
        const x = (i - half + 1) - frac;
        const sinc = Math.abs(x) < 1e-12 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
        const win = 0.5 * (1 - Math.cos((2 * Math.PI * (i + 0.5)) / taps));
        k[i] = sinc * win;
        sum += k[i];
      }
      for (let i = 0; i < taps; i++) k[i] /= sum;
      kernels.push(k);
    }
    return kernels;
  })();

  function computeTruePeakOfChannel(data) {
    const n = data.length;
    if (n === 0) return { samplePeak: 0, truePeak: 0 };
    let samplePeak = 0;
    let truePeak = 0;
    const k1 = _tpPhases[0];
    const k2 = _tpPhases[1];
    const k3 = _tpPhases[2];
    const taps = 12;
    const offset = 5;

    for (let i = 0; i < n; i++) {
      const a = Math.abs(data[i]);
      if (a > samplePeak) samplePeak = a;
      if (a > truePeak) truePeak = a;

      if (a > truePeak * 0.55 && i >= offset && i + taps - offset <= n) {
        let s1 = 0, s2 = 0, s3 = 0;
        const base = i - offset;
        for (let t = 0; t < taps; t++) {
          const v = data[base + t];
          s1 += v * k1[t];
          s2 += v * k2[t];
          s3 += v * k3[t];
        }
        const m1 = Math.abs(s1);
        const m2 = Math.abs(s2);
        const m3 = Math.abs(s3);
        if (m1 > truePeak) truePeak = m1;
        if (m2 > truePeak) truePeak = m2;
        if (m3 > truePeak) truePeak = m3;
      }
    }
    return { samplePeak, truePeak };
  }

  /* ---------------------------------------------------------------
     PolyBLEP helper for alias-free vocoder oscillators
     --------------------------------------------------------------- */
  function polyBlep(t, dt) {
    if (t < dt) {
      const x = t / dt;
      return x + x - x * x - 1;
    } else if (t > 1 - dt) {
      const x = (t - 1) / dt;
      return x * x + x + x + 1;
    }
    return 0;
  }

  /* ---------------------------------------------------------------
     Forward 2-pole Butterworth Low-pass (Anti-aliasing)
     --------------------------------------------------------------- */
  function applyLowpassArray(input, sr, cutoffHz) {
    const fc = Math.max(100, Math.min(sr * 0.46, cutoffHz));
    const w0 = (2 * Math.PI * fc) / sr;
    const cosW = Math.cos(w0);
    const alpha = Math.sin(w0) / Math.SQRT2;
    const b0 = (1 - cosW) * 0.5;
    const b1 = 1 - cosW;
    const b2 = b0;
    const a0 = 1 + alpha;
    const a1 = -2 * cosW;
    const a2 = 1 - alpha;
    const nb0 = b0 / a0, nb1 = b1 / a0, nb2 = b2 / a0;
    const na1 = a1 / a0, na2 = a2 / a0;

    const n = input.length;
    const out = new Float32Array(n);
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < n; i++) {
      const x0 = input[i];
      const y0 = nb0 * x0 + nb1 * x1 + nb2 * x2 - na1 * y1 - na2 * y2;
      x2 = x1; x1 = x0;
      y2 = y1; y1 = y0;
      out[i] = y0;
    }
    return out;
  }

  /* ---------------------------------------------------------------
     Exact ITU-R BS.1770-4 K-Weighting Biquad Coefficients for any SR
     --------------------------------------------------------------- */
  function getBs1770KWeightCoeffs(sr) {
    const db = 3.999843853973347;
    const f0 = 1681.974450955533;
    const Q = 0.7071752369554196;
    const K = Math.tan((Math.PI * f0) / sr);
    const Vh = Math.pow(10, db / 20);
    const Vb = Math.pow(Vh, 0.4996667741545416);
    const a0s = 1 + K / Q + K * K;
    const stage1 = {
      b0: (Vh + (Vb * K) / Q + K * K) / a0s,
      b1: (2 * (K * K - Vh)) / a0s,
      b2: (Vh - (Vb * K) / Q + K * K) / a0s,
      a1: (2 * (K * K - 1)) / a0s,
      a2: (1 - K / Q + K * K) / a0s
    };

    const f0h = 38.13547087602444;
    const Qh = 0.5003270373238773;
    const Kh = Math.tan((Math.PI * f0h) / sr);
    const a0h = 1 + Kh / Qh + Kh * Kh;
    const stage2 = {
      b0: 1 / a0h,
      b1: -2 / a0h,
      b2: 1 / a0h,
      a1: (2 * (Kh * Kh - 1)) / a0h,
      a2: (1 - Kh / Qh + Kh * Kh) / a0h
    };
    return { stage1, stage2 };
  }

  function createFxEngine(deps) {
    const ensureAudioCtx = deps.ensureAudioCtx;
    const getInputGain = deps.getInputGain || (() => 1);
    const LIMITER_PEAK = deps.LIMITER_PEAK;
    const TARGET_PEAK = deps.TARGET_PEAK;
    const MAX_NORM_GAIN = deps.MAX_NORM_GAIN;
    const SKIP_NORM_PEAK = deps.SKIP_NORM_PEAK;

    function cloneBuffer(src) {
      const ctx = ensureAudioCtx();
      const out = ctx.createBuffer(src.numberOfChannels, src.length, src.sampleRate);
      for (let c = 0; c < src.numberOfChannels; c++) {
        out.copyToChannel(src.getChannelData(c), c);
      }
      return out;
    }

    function removeDcOffset(buf, cutoffHz = 15) {
      if (!buf || !buf.length) return buf;
      const ctx = ensureAudioCtx();
      const sr = buf.sampleRate;
      const numCh = buf.numberOfChannels;
      const R = Math.exp((-2 * Math.PI * cutoffHz) / sr);
      const out = ctx.createBuffer(numCh, buf.length, sr);
      for (let c = 0; c < numCh; c++) {
        const src = buf.getChannelData(c);
        const dest = out.getChannelData(c);
        let x1 = 0;
        let y1 = 0;
        for (let i = 0; i < src.length; i++) {
          const x0 = src[i];
          const y0 = x0 - x1 + R * y1;
          x1 = x0;
          y1 = y0;
          dest[i] = y0;
        }
      }
      return out;
    }

    function concatBuffersWithCrossfade(bufA, bufB, crossfadeSec = 0.04) {
      if (!bufA || !bufA.length) return bufB ? cloneBuffer(bufB) : null;
      if (!bufB || !bufB.length) return bufA ? cloneBuffer(bufA) : null;
      const ctx = ensureAudioCtx();
      const sr = bufA.sampleRate;
      const maxFadeSec = Math.min(crossfadeSec, bufA.duration * 0.4, bufB.duration * 0.4);
      const fadeFrames = Math.max(1, Math.floor(maxFadeSec * sr));
      const totalFrames = bufA.length + bufB.length - fadeFrames;

      const out = ctx.createBuffer(1, totalFrames, sr);
      const outData = out.getChannelData(0);
      const dataA = bufA.getChannelData(0);
      const dataB = bufB.getChannelData(0);

      const aHeadLen = bufA.length - fadeFrames;
      outData.set(dataA.subarray(0, aHeadLen), 0);

      for (let i = 0; i < fadeFrames; i++) {
        const t = i / fadeFrames;
        const gainA = Math.cos(t * 0.5 * Math.PI);
        const gainB = Math.sin(t * 0.5 * Math.PI);
        outData[aHeadLen + i] = dataA[aHeadLen + i] * gainA + dataB[i] * gainB;
      }

      outData.set(dataB.subarray(fadeFrames), aHeadLen + fadeFrames);
      return out;
    }

    function toMonoBuffer(src) {
      const ctx = ensureAudioCtx();
      if (src.numberOfChannels === 1) {
        const out = ctx.createBuffer(1, src.length, src.sampleRate);
        out.copyToChannel(src.getChannelData(0), 0);
        return out;
      }
      const out = ctx.createBuffer(1, src.length, src.sampleRate);
      const dest = out.getChannelData(0);
      const chans = [];
      for (let c = 0; c < src.numberOfChannels; c++) chans.push(src.getChannelData(c));
      const n = chans.length;
      for (let i = 0; i < src.length; i++) {
        let sum = 0;
        for (let c = 0; c < n; c++) sum += chans[c][i];
        dest[i] = sum / n;
      }
      return out;
    }

    function applyBufferGain(buf, gain) {
      if (!buf || !isFinite(gain) || Math.abs(gain - 1) < 1e-6) return buf;
      const ctx = ensureAudioCtx();
      const numCh = buf.numberOfChannels;
      const out = ctx.createBuffer(numCh, buf.length, buf.sampleRate);
      for (let c = 0; c < numCh; c++) {
        const src = buf.getChannelData(c);
        const dest = out.getChannelData(c);
        for (let i = 0; i < src.length; i++) {
          dest[i] = softClipSample(src[i] * gain, 0.95);
        }
      }
      return out;
    }

    function normalizeRecordingBuffer(buf, opts) {
      opts = opts || {};
      const maxGain = opts.maxGain != null ? opts.maxGain : MAX_NORM_GAIN;
      const targetPeak = opts.targetPeak != null ? opts.targetPeak : TARGET_PEAK;
      const extraGain = opts.extraGain != null ? opts.extraGain : 1;
      const data = buf.getChannelData(0);
      let peak = 0;
      for (let i = 0; i < data.length; i++) {
        const a = Math.abs(data[i]);
        if (a > peak) peak = a;
      }
      if (peak < 1e-8) return buf;
      let gain = 1;
      if (peak < SKIP_NORM_PEAK) {
        gain = targetPeak / peak;
        if (gain > maxGain) gain = maxGain;
      }
      gain *= extraGain;
      if (Math.abs(gain - 1) < 1e-6) return buf;
      return applyBufferGain(buf, gain);
    }

    function peakOf(buf) {
      let p = 0;
      for (let c = 0; c < buf.numberOfChannels; c++) {
        const d = buf.getChannelData(c);
        for (let i = 0; i < d.length; i++) {
          const a = Math.abs(d[i]);
          if (a > p) p = a;
        }
      }
      return p;
    }

    /* -------------------------------------------------------------
       Lookahead True-Peak Brickwall Limiter (5 ms lookahead)
       ------------------------------------------------------------- */
    function applyLookaheadLimiter(buf, ceilingLin, opts) {
      if (!buf || !buf.length) return buf;
      opts = opts || {};
      const ceiling = ceilingLin != null ? ceilingLin : (LIMITER_PEAK || 0.891);
      const sr = buf.sampleRate;
      const numCh = buf.numberOfChannels;
      const n = buf.length;

      let maxTp = 0;
      for (let c = 0; c < numCh; c++) {
        const tp = computeTruePeakOfChannel(buf.getChannelData(c)).truePeak;
        if (tp > maxTp) maxTp = tp;
      }
      if (maxTp <= ceiling || maxTp < 1e-8) return buf;

      const lookahead = Math.max(1, Math.min(n - 1, Math.floor((opts.lookaheadSec || 0.005) * sr)));
      const releaseCoeff = Math.exp(-1 / ((opts.releaseSec || 0.06) * sr));
      const attackCoeff = Math.exp(-1 / ((opts.attackSec || 0.0015) * sr));

      const env = new Float32Array(n);
      const k1 = _tpPhases[0], k2 = _tpPhases[1], k3 = _tpPhases[2];
      const chans = [];
      for (let c = 0; c < numCh; c++) chans.push(buf.getChannelData(c));

      for (let i = 0; i < n; i++) {
        let p = 0;
        for (let c = 0; c < numCh; c++) {
          const ch = chans[c];
          const a = Math.abs(ch[i]);
          if (a > p) p = a;
          if (a > ceiling * 0.7 && i >= 5 && i + 7 <= n) {
            const base = i - 5;
            let s1 = 0, s2 = 0, s3 = 0;
            for (let t = 0; t < 12; t++) {
              const v = ch[base + t];
              s1 += v * k1[t];
              s2 += v * k2[t];
              s3 += v * k3[t];
            }
            const m = Math.max(Math.abs(s1), Math.abs(s2), Math.abs(s3));
            if (m > p) p = m;
          }
        }
        env[i] = p;
      }

      const winMax = new Float32Array(n);
      const dq = new Int32Array(n);
      let head = 0, tail = 0;
      for (let i = 0; i < n + lookahead; i++) {
        if (i < n) {
          const v = env[i];
          while (tail > head && env[dq[tail - 1]] <= v) tail--;
          dq[tail++] = i;
        }
        const outIdx = i - lookahead;
        if (outIdx >= 0) {
          while (head < tail && dq[head] < outIdx) head++;
          winMax[outIdx] = head < tail ? env[dq[head]] : 0;
        }
      }

      const gainCurve = new Float32Array(n);
      let g = 1.0;
      for (let i = 0; i < n; i++) {
        const targetG = winMax[i] > ceiling ? (ceiling / winMax[i]) : 1.0;
        if (targetG < g) {
          g = attackCoeff * g + (1 - attackCoeff) * targetG;
          if (targetG < g && env[i] * g > ceiling) g = targetG;
        } else {
          g = releaseCoeff * g + (1 - releaseCoeff) * targetG;
        }
        gainCurve[i] = g;
      }

      const ctx = ensureAudioCtx();
      const out = ctx.createBuffer(numCh, n, sr);
      for (let c = 0; c < numCh; c++) {
        const src = chans[c];
        const dest = out.getChannelData(c);
        for (let i = 0; i < n; i++) {
          let v = src[i] * gainCurve[i];
          if (v > ceiling) v = ceiling;
          else if (v < -ceiling) v = -ceiling;
          dest[i] = v;
        }
      }
      return out;
    }

    function applyPeakLimiter(buf, target) {
      if (target == null) target = LIMITER_PEAK;
      return applyLookaheadLimiter(buf, target);
    }

    function reverseBuffer(buf) {
      const ctx = ensureAudioCtx();
      const numCh = buf.numberOfChannels;
      const out = ctx.createBuffer(numCh, buf.length, buf.sampleRate);
      for (let c = 0; c < numCh; c++) {
        const s = buf.getChannelData(c);
        const d = out.getChannelData(c);
        for (let i = 0; i < s.length; i++) d[i] = s[s.length - 1 - i];
      }
      return out;
    }

    /* -------------------------------------------------------------
       Audio Cut, Trim & Silence Stripping (Click-Free Splicing)
       ------------------------------------------------------------- */
    function findZeroCrossing(channelData, targetFrame, maxSearchFrames = 96) {
      if (!channelData || !channelData.length) return targetFrame;
      const n = channelData.length;
      const clampedTarget = Math.max(0, Math.min(n - 1, targetFrame));
      if (Math.abs(channelData[clampedTarget]) < 1e-4) return clampedTarget;

      let bestFrame = clampedTarget;
      let minAbs = Math.abs(channelData[clampedTarget]);
      const start = Math.max(0, clampedTarget - maxSearchFrames);
      const end = Math.min(n - 1, clampedTarget + maxSearchFrames);

      for (let i = start; i < end; i++) {
        const s1 = channelData[i];
        const s2 = channelData[i + 1];
        if ((s1 <= 0 && s2 >= 0) || (s1 >= 0 && s2 <= 0)) {
          return Math.abs(s1) <= Math.abs(s2) ? i : (i + 1);
        }
        const a = Math.abs(s1);
        if (a < minAbs) {
          minAbs = a;
          bestFrame = i;
        }
      }
      return bestFrame;
    }

    function trimBuffer(buf, startSec, endSec, opts = {}) {
      if (!buf || !buf.length) return buf;
      const sr = buf.sampleRate;
      const numCh = buf.numberOfChannels;
      const dur = buf.duration;
      const inSec = Math.max(0, Math.min(dur, Math.min(startSec, endSec)));
      const outSec = Math.max(0, Math.min(dur, Math.max(startSec, endSec)));
      if (outSec - inSec <= 0.001) return buf;

      const ch0 = buf.getChannelData(0);
      const searchRadius = Math.max(1, Math.floor(0.002 * sr));
      const inFrame = findZeroCrossing(ch0, Math.floor(inSec * sr), searchRadius);
      const outFrame = findZeroCrossing(ch0, Math.ceil(outSec * sr), searchRadius);
      const cropLen = Math.max(1, outFrame - inFrame);

      const ctx = ensureAudioCtx();
      const out = ctx.createBuffer(numCh, cropLen, sr);
      const fadeFrames = Math.min(Math.floor(cropLen * 0.45), Math.max(1, Math.floor((opts.fadeSec || 0.005) * sr)));

      for (let c = 0; c < numCh; c++) {
        const srcData = buf.getChannelData(c);
        const destData = out.getChannelData(c);
        destData.set(srcData.subarray(inFrame, inFrame + cropLen));

        for (let i = 0; i < fadeFrames; i++) {
          const t = i / fadeFrames;
          destData[i] *= Math.sin(t * 0.5 * Math.PI);
        }
        for (let i = 0; i < fadeFrames; i++) {
          const t = i / fadeFrames;
          destData[cropLen - 1 - i] *= Math.cos(t * 0.5 * Math.PI);
        }
      }
      return out;
    }

    function cutBufferRegion(buf, startSec, endSec, opts = {}) {
      if (!buf || !buf.length) return buf;
      const sr = buf.sampleRate;
      const numCh = buf.numberOfChannels;
      const dur = buf.duration;
      const inSec = Math.max(0, Math.min(dur, Math.min(startSec, endSec)));
      const outSec = Math.max(0, Math.min(dur, Math.max(startSec, endSec)));
      if (outSec - inSec <= 0.001) return cloneBuffer(buf);

      const ch0 = buf.getChannelData(0);
      const searchRadius = Math.max(1, Math.floor(0.002 * sr));
      const inFrame = findZeroCrossing(ch0, Math.floor(inSec * sr), searchRadius);
      const outFrame = findZeroCrossing(ch0, Math.ceil(outSec * sr), searchRadius);

      const headLen = inFrame;
      const tailLen = buf.length - outFrame;
      const fadeFrames = Math.min(
        Math.floor(headLen * 0.4),
        Math.floor(tailLen * 0.4),
        Math.max(1, Math.floor((opts.crossfadeSec || 0.005) * sr))
      );

      const totalFrames = Math.max(1, headLen + tailLen - fadeFrames);
      const ctx = ensureAudioCtx();
      const out = ctx.createBuffer(numCh, totalFrames, sr);

      for (let c = 0; c < numCh; c++) {
        const srcData = buf.getChannelData(c);
        const destData = out.getChannelData(c);

        if (headLen > fadeFrames) {
          destData.set(srcData.subarray(0, headLen - fadeFrames), 0);
        }

        const junctionStart = Math.max(0, headLen - fadeFrames);
        for (let i = 0; i < fadeFrames; i++) {
          const t = i / fadeFrames;
          const gainHead = Math.cos(t * 0.5 * Math.PI);
          const gainTail = Math.sin(t * 0.5 * Math.PI);
          const hSample = (junctionStart + i < headLen) ? srcData[junctionStart + i] : 0;
          const tSample = (outFrame + i < buf.length) ? srcData[outFrame + i] : 0;
          destData[junctionStart + i] = hSample * gainHead + tSample * gainTail;
        }

        if (tailLen > fadeFrames) {
          destData.set(srcData.subarray(outFrame + fadeFrames), headLen);
        }
      }
      return out;
    }

    function trimSilence(buf, opts = {}) {
      if (!buf || !buf.length) return { buffer: buf, trimmedStartSec: 0, trimmedEndSec: 0 };
      const threshDb = opts.thresholdDb != null ? opts.thresholdDb : -45;
      const threshLin = dbToLin(threshDb);
      const padSec = opts.padSec != null ? opts.padSec : 0.02;
      const sr = buf.sampleRate;
      const padFrames = Math.floor(padSec * sr);
      const numCh = buf.numberOfChannels;
      const n = buf.length;
      const ch0 = buf.getChannelData(0);

      const winSize = Math.max(1, Math.floor(0.01 * sr));
      let startFrame = 0;
      let endFrame = n - 1;

      for (let i = 0; i < n - winSize; i += Math.floor(winSize / 2)) {
        let maxVal = 0;
        for (let j = 0; j < winSize; j++) {
          const a = Math.abs(ch0[i + j]);
          if (a > maxVal) maxVal = a;
        }
        if (maxVal >= threshLin) {
          startFrame = Math.max(0, i - padFrames);
          break;
        }
      }

      for (let i = n - 1; i >= winSize; i -= Math.floor(winSize / 2)) {
        let maxVal = 0;
        for (let j = 0; j < winSize; j++) {
          const a = Math.abs(ch0[i - j]);
          if (a > maxVal) maxVal = a;
        }
        if (maxVal >= threshLin) {
          endFrame = Math.min(n - 1, i + padFrames);
          break;
        }
      }

      if (startFrame >= endFrame || (endFrame - startFrame) < sr * 0.05) {
        return { buffer: cloneBuffer(buf), trimmedStartSec: 0, trimmedEndSec: 0 };
      }

      const searchRadius = Math.max(1, Math.floor(0.002 * sr));
      startFrame = findZeroCrossing(ch0, startFrame, searchRadius);
      endFrame = findZeroCrossing(ch0, endFrame, searchRadius);

      const croppedLen = endFrame - startFrame + 1;
      const ctx = ensureAudioCtx();
      const out = ctx.createBuffer(numCh, croppedLen, sr);
      const fadeFrames = Math.min(Math.floor(croppedLen * 0.4), Math.max(1, Math.floor(0.008 * sr)));

      for (let c = 0; c < numCh; c++) {
        const src = buf.getChannelData(c);
        const dest = out.getChannelData(c);
        dest.set(src.subarray(startFrame, endFrame + 1));

        for (let i = 0; i < fadeFrames; i++) {
          const t = i / fadeFrames;
          dest[i] *= Math.sin(t * 0.5 * Math.PI);
          dest[croppedLen - 1 - i] *= Math.sin(t * 0.5 * Math.PI);
        }
      }

      const trimmedStartSec = startFrame / sr;
      const trimmedEndSec = (n - 1 - endFrame) / sr;
      return { buffer: out, trimmedStartSec, trimmedEndSec };
    }

    /* -------------------------------------------------------------
       Vocal Cleanup: Hysteresis/Lookahead Noise Gate, Hum Notch,
       Split-Band Dynamic De-Esser
       ------------------------------------------------------------- */
    function applyNoiseGate(buf, opts) {
      opts = opts || {};
      const thresholdDb = opts.thresholdDb != null ? opts.thresholdDb : -100;
      if (thresholdDb <= -90) return buf;
      const releaseSec = Math.max(0.01, opts.releaseSec || 0.05);
      const holdSec = opts.holdSec != null ? opts.holdSec : 0.04;
      const lookaheadSec = opts.lookaheadSec != null ? opts.lookaheadSec : 0.003;
      const hysteresisDb = opts.hysteresisDb != null ? opts.hysteresisDb : 6;

      const ctx = ensureAudioCtx();
      const sr = buf.sampleRate;
      const src = buf.getChannelData(0);
      const n = src.length;
      const out = ctx.createBuffer(1, n, sr);
      const dest = out.getChannelData(0);

      const openThresh = dbToLin(thresholdDb);
      const closeThresh = dbToLin(thresholdDb - hysteresisDb);
      const lookaheadFrames = Math.min(n - 1, Math.max(0, Math.floor(lookaheadSec * sr)));
      const holdFrames = Math.max(0, Math.floor(holdSec * sr));

      const envAttack = Math.exp(-1 / (0.002 * sr));
      const envRelease = Math.exp(-1 / (0.015 * sr));
      const gainAttack = Math.exp(-1 / (0.002 * sr));
      const gainRelease = Math.exp(-1 / (releaseSec * sr));

      const envArr = new Float32Array(n);
      let env = 0;
      for (let i = 0; i < n; i++) {
        const a = Math.abs(src[i]);
        env = a > env ? (envAttack * env + (1 - envAttack) * a) : (envRelease * env + (1 - envRelease) * a);
        envArr[i] = env;
      }

      let gateOpen = false;
      let holdCounter = 0;
      let gain = 0;

      for (let i = 0; i < n; i++) {
        const probe = envArr[Math.min(n - 1, i + lookaheadFrames)];
        if (gateOpen) {
          if (probe >= closeThresh) {
            holdCounter = holdFrames;
          } else if (holdCounter > 0) {
            holdCounter--;
          } else {
            gateOpen = false;
          }
        } else if (probe >= openThresh) {
          gateOpen = true;
          holdCounter = holdFrames;
        }

        let targetGain = 1;
        if (!gateOpen) {
          const ratio = probe / (openThresh + 1e-9);
          targetGain = Math.max(0, Math.min(1, ratio * ratio * ratio));
        }

        gain = targetGain > gain
          ? (gainAttack * gain + (1 - gainAttack) * targetGain)
          : (gainRelease * gain + (1 - gainRelease) * targetGain);

        dest[i] = src[i] * gain;
      }
      return out;
    }

    function applyHumNotch(buf, freq) {
      const f0 = Number(freq) || 0;
      if (f0 !== 50 && f0 !== 60) return buf;
      const ctx = ensureAudioCtx();
      const sr = buf.sampleRate;
      const src = buf.getChannelData(0);
      const out = ctx.createBuffer(1, buf.length, sr);
      const dest = out.getChannelData(0);

      function runNotch(input, notchFreq, q = 12) {
        const w0 = (2 * Math.PI * notchFreq) / sr;
        const alpha = Math.sin(w0) / (2 * q);
        const b0 = 1;
        const b1 = -2 * Math.cos(w0);
        const b2 = 1;
        const a0 = 1 + alpha;
        const a1 = -2 * Math.cos(w0);
        const a2 = 1 - alpha;

        const output = new Float32Array(input.length);
        let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
        for (let i = 0; i < input.length; i++) {
          const x0 = input[i];
          const y0 = (b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0;
          x2 = x1; x1 = x0;
          y2 = y1; y1 = y0;
          output[i] = y0;
        }
        return output;
      }

      const pass1 = runNotch(src, f0, 6);
      const pass2 = runNotch(pass1, f0 * 2, 5);
      const pass3 = runNotch(pass2, f0 * 3, 8);
      dest.set(pass3);
      return out;
    }

    function applyDeEsser(buf, opts) {
      opts = opts || {};
      const amount = opts.amount != null ? opts.amount : 0;
      if (amount <= 0.01) return buf;
      const ctx = ensureAudioCtx();
      const sr = buf.sampleRate;
      const deEssFreq = Math.max(2000, Math.min(sr * 0.44, opts.freq || 6500));
      const src = buf.getChannelData(0);
      const n = src.length;
      const out = ctx.createBuffer(1, n, sr);
      const dest = out.getChannelData(0);

      const w0 = (2 * Math.PI * deEssFreq) / sr;
      const q = 1.6;
      const alpha = Math.sin(w0) / (2 * q);
      const b0 = alpha;
      const b1 = 0;
      const b2 = -alpha;
      const a0 = 1 + alpha;
      const a1 = -2 * Math.cos(w0);
      const a2 = 1 - alpha;
      const nb0 = b0 / a0, nb1 = b1 / a0, nb2 = b2 / a0;
      const na1 = a1 / a0, na2 = a2 / a0;

      let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
      let sibilanceEnv = 0;
      const attackCoeff = Math.exp(-1 / (0.0015 * sr));
      const releaseCoeff = Math.exp(-1 / (0.03 * sr));
      const thresh = 0.06 * (1.15 - amount * 0.85);
      const maxAtten = Math.min(0.88, amount * 0.95);

      for (let i = 0; i < n; i++) {
        const x0 = src[i];
        const bandSample = nb0 * x0 + nb1 * x1 + nb2 * x2 - na1 * y1 - na2 * y2;
        x2 = x1; x1 = x0;
        y2 = y1; y1 = bandSample;

        const bandAbs = Math.abs(bandSample);
        if (bandAbs > sibilanceEnv) {
          sibilanceEnv = attackCoeff * sibilanceEnv + (1 - attackCoeff) * bandAbs;
        } else {
          sibilanceEnv = releaseCoeff * sibilanceEnv + (1 - releaseCoeff) * bandAbs;
        }

        let bandGain = 1;
        if (sibilanceEnv > thresh) {
          const excess = (sibilanceEnv - thresh) / (thresh + 1e-6);
          const reduction = Math.min(maxAtten, (excess / (1 + excess)) * amount * 1.15);
          bandGain = 1 - reduction;
        }
        dest[i] = x0 - bandSample * (1 - bandGain);
      }
      return out;
    }

    function applyFades(buf, fadeInSec, fadeOutSec) {
      if (!buf || !buf.length) return buf;
      const fIn = Number(fadeInSec) || 0;
      const fOut = Number(fadeOutSec) || 0;
      if (fIn <= 0.001 && fOut <= 0.001) return buf;
      const ctx = ensureAudioCtx();
      const sr = buf.sampleRate;
      const numCh = buf.numberOfChannels;
      const n = buf.length;
      const out = ctx.createBuffer(numCh, n, sr);
      const fadeInN = Math.min(n, Math.floor(fIn * sr));
      const fadeOutN = Math.min(n, Math.floor(fOut * sr));
      for (let c = 0; c < numCh; c++) {
        const s = buf.getChannelData(c);
        const d = out.getChannelData(c);
        d.set(s);
        for (let i = 0; i < fadeInN; i++) {
          const t = i / fadeInN;
          d[i] *= 0.5 * (1 - Math.cos(Math.PI * t));
        }
        for (let i = 0; i < fadeOutN; i++) {
          const t = i / fadeOutN;
          d[n - 1 - i] *= 0.5 * (1 - Math.cos(Math.PI * t));
        }
      }
      return out;
    }

    function applyFadesAndCrush(buf, fx, opts) {
      opts = opts || {};
      const ctx = ensureAudioCtx();
      const numCh = buf.numberOfChannels;
      const out = ctx.createBuffer(numCh, buf.length, buf.sampleRate);
      const sr = buf.sampleRate;
      const skipFades = !!opts.skipFades;
      const fadeInN = skipFades ? 0 : Math.min(buf.length, Math.floor((fx.fadeIn || 0) * sr));
      const fadeOutN = skipFades ? 0 : Math.min(buf.length, Math.floor((fx.fadeOut || 0) * sr));
      const bit = fx.bitcrush || 0;
      const levels = bit > 0 ? Math.max(2, Math.round(Math.pow(2, 16 - bit * 14))) : 0;
      const crush = fx.sampleRateCrush || 0;
      const holdEvery = crush > 0 ? Math.max(1, Math.round(1 + crush * 24)) : 1;

      for (let c = 0; c < numCh; c++) {
        const s = buf.getChannelData(c);
        const d = out.getChannelData(c);
        let holdVal = 0;
        for (let i = 0; i < s.length; i++) {
          let v = s[i];
          if (holdEvery > 1) {
            if (i % holdEvery === 0) holdVal = v;
            v = holdVal;
          }
          if (levels > 0) v = Math.round(v * levels) / levels;
          if (fadeInN > 0 && i < fadeInN) {
            v *= 0.5 * (1 - Math.cos((Math.PI * i) / fadeInN));
          }
          if (fadeOutN > 0 && i >= s.length - fadeOutN) {
            v *= 0.5 * (1 - Math.cos((Math.PI * (s.length - 1 - i)) / fadeOutN));
          }
          d[i] = v;
        }
      }
      return out;
    }

    /* -------------------------------------------------------------
       Automatic Speaker Pitch (F0) & Register Estimator
       ------------------------------------------------------------- */
    function estimateSpeakerPitch(buf) {
      if (!buf || !buf.length) {
        return { f0Hz: 0, confidence: 0, register: 'unknown', voicedFrames: 0 };
      }
      const sr = buf.sampleRate || 48000;
      const src = buf.getChannelData(0);
      const n = src.length;
      const winSize = Math.max(512, Math.min(2048, Math.floor(0.04 * sr)));
      if (n < winSize) {
        return { f0Hz: 0, confidence: 0, register: 'unknown', voicedFrames: 0 };
      }

      const minLag = Math.max(8, Math.floor(sr / 360)); // 360 Hz ceiling
      const maxLag = Math.min(winSize - 16, Math.floor(sr / 70)); // 70 Hz floor
      const maxFrames = 48;
      const step = Math.max(Math.floor(0.025 * sr), Math.floor((n - winSize) / maxFrames));

      const f0s = [];
      let confSum = 0;

      for (let pos = 0; pos + winSize <= n && f0s.length < maxFrames; pos += step) {
        let energy = 0;
        let zcr = 0;
        let mean = 0;
        for (let i = 0; i < winSize; i++) mean += src[pos + i];
        mean /= winSize;

        for (let i = 0; i < winSize; i++) {
          const v = src[pos + i] - mean;
          energy += v * v;
          if (i > 0) {
            const p = src[pos + i - 1] - mean;
            if ((p >= 0 && v < 0) || (p < 0 && v >= 0)) zcr++;
          }
        }
        const rms = Math.sqrt(energy / winSize);
        const zcrHz = (zcr * sr) / (2 * winSize);
        if (rms < 0.008 || zcrHz > 3000) continue; // skip silence & pure fricatives

        // Normalized autocorrelation (YIN-like cumulative mean normalized difference)
        const cmnd = new Float64Array(maxLag + 1);
        cmnd[0] = 1;
        let runningSum = 0;
        const corrLen = winSize - maxLag;
        for (let tau = 1; tau <= maxLag; tau++) {
          let diff = 0;
          for (let i = 0; i < corrLen; i++) {
            const d = (src[pos + i] - mean) - (src[pos + i + tau] - mean);
            diff += d * d;
          }
          runningSum += diff;
          cmnd[tau] = runningSum > 1e-12 ? (diff * tau) / runningSum : 1;
        }

        let bestTau = -1;
        let bestVal = 1;
        for (let tau = minLag; tau < maxLag; tau++) {
          if (cmnd[tau] < 0.22 && cmnd[tau] <= cmnd[tau - 1] && cmnd[tau] <= cmnd[tau + 1]) {
            bestTau = tau;
            bestVal = cmnd[tau];
            break; // first local dip below threshold avoids subharmonic octave errors
          }
          if (cmnd[tau] < bestVal) {
            bestVal = cmnd[tau];
            bestTau = tau;
          }
        }

        if (bestTau >= minLag && bestTau < maxLag && bestVal < 0.38) {
          const sL = cmnd[bestTau - 1];
          const sC = cmnd[bestTau];
          const sR = cmnd[bestTau + 1];
          const denom = sL - 2 * sC + sR;
          const shift = Math.abs(denom) > 1e-9 ? Math.max(-0.5, Math.min(0.5, 0.5 * (sL - sR) / denom)) : 0;
          const f0 = sr / (bestTau + shift);
          if (f0 >= 72 && f0 <= 355) {
            f0s.push(f0);
            confSum += Math.max(0, 1 - bestVal);
          }
        }
      }

      if (!f0s.length) {
        return { f0Hz: 0, confidence: 0, register: 'unknown', voicedFrames: 0 };
      }

      f0s.sort((a, b) => a - b);
      const medianF0 = f0s[Math.floor(f0s.length / 2)];
      const confidence = Math.min(1, confSum / f0s.length);
      let register = 'neutral';
      if (medianF0 < 148) register = 'male';
      else if (medianF0 > 182) register = 'female';

      return { f0Hz: medianF0, confidence, register, voicedFrames: f0s.length };
    }

    /* -------------------------------------------------------------
       Gender-Aware Voice Calibration (Coupled F0 + VTL + Glottal Tilt)
       ------------------------------------------------------------- */
    function resolveGenderTransform(fx, opts) {
      fx = fx || {};
      opts = opts || {};
      const genderShift = clampNum(fx.genderShift != null ? fx.genderShift : 0, -1, 1, 0);
      const genderTarget = String(fx.genderTarget || 'none');
      const speakerProfile = String(opts.speakerProfile || 'auto');
      const detectedF0 = Number(opts.detectedF0Hz || opts.speakerF0 || 0);

      let sourceF0 = 155;
      if (speakerProfile === 'male') sourceF0 = 115;
      else if (speakerProfile === 'neutral') sourceF0 = 165;
      else if (speakerProfile === 'female') sourceF0 = 215;
      else if (detectedF0 >= 72 && detectedF0 <= 350) sourceF0 = detectedF0;

      let pitchSemiDelta = 0;
      let formantSemiDelta = 0;
      let chestDb = 0;
      let presenceDb = 0;
      let airDb = 0;
      let autoBreathiness = 0;

      // Smart target-calibrated gender steering (prevents chipmunk/muddy overshift on matching speakers)
      const hasTarget = genderTarget === 'masculine' || genderTarget === 'neutral' || genderTarget === 'feminine';
      if (hasTarget) {
        const targetHz = genderTarget === 'masculine' ? 108 : (genderTarget === 'feminine' ? 212 : 162);
        const rawSemi = 12 * Math.log2(targetHz / Math.max(70, sourceF0));
        // Softly compress extreme intervals so voice stays believably human
        pitchSemiDelta += clampNum(rawSemi * 0.88, -7.5, 7.5, 0);
        // Vocal-tract length (VTL) shifts ~15-20% (~2.6-3.4 st) between typical adult male & female tracts
        const vtlBias = genderTarget === 'feminine' ? 0.45 : (genderTarget === 'masculine' ? -0.45 : 0);
        formantSemiDelta += clampNum(pitchSemiDelta * 0.46 + vtlBias, -3.8, 3.8, 0);

        if (genderTarget === 'feminine') {
          chestDb -= 2.2;
          presenceDb += 1.4;
          airDb += 2.0;
          autoBreathiness = 0.12;
        } else if (genderTarget === 'masculine') {
          chestDb += 2.8;
          presenceDb += 0.6;
          airDb -= 1.0;
          autoBreathiness = 0;
        } else {
          chestDb += pitchSemiDelta < 0 ? 0.8 : -0.8;
          presenceDb += 0.8;
        }
      }

      // Manual continuous Gender Morph fader (-1 Masculine .. 0 Natural .. +1 Feminine)
      // When a calibrated target is also active, treat genderShift as a gentle fine-trim rather than double-stacking.
      if (Math.abs(genderShift) > 0.005) {
        const effectiveF0 = sourceF0 * Math.pow(2, pitchSemiDelta / 12);
        const headroomScale = genderShift > 0
          ? clampNum((242 - effectiveF0) / 115, 0.22, 1.15, 1)
          : clampNum((effectiveF0 - 88) / 95, 0.22, 1.15, 1);
        const trimFactor = hasTarget ? 0.32 : 1.0;
        const gPitch = genderShift * 5.2 * headroomScale * trimFactor;
        const gFormant = genderShift * 3.1 * (hasTarget ? 0.35 * headroomScale : Math.max(0.45, headroomScale));
        pitchSemiDelta = clampNum(pitchSemiDelta + gPitch, -8.5, 8.5, 0);
        formantSemiDelta = clampNum(formantSemiDelta + gFormant, -4.8, 4.8, 0);

        chestDb += (genderShift < 0 ? (-genderShift * 2.8) : (-genderShift * 2.4)) * trimFactor;
        presenceDb += (genderShift > 0 ? (genderShift * 1.4) : (Math.abs(genderShift) * 0.5)) * trimFactor;
        airDb += (genderShift > 0 ? (genderShift * 2.2) : (genderShift * 1.2)) * trimFactor;
        if (genderShift > 0) autoBreathiness = Math.max(autoBreathiness, genderShift * 0.14);
      }

      const breathiness = clampNum((Number(fx.breathiness) || 0) + autoBreathiness, 0, 1, 0);
      const targetF0 = sourceF0 * Math.pow(2, pitchSemiDelta / 12);

      return {
        active: Math.abs(pitchSemiDelta) > 0.01 || Math.abs(formantSemiDelta) > 0.01 || Math.abs(chestDb) > 0.05 || breathiness > 0.01,
        pitchSemiDelta,
        formantSemiDelta,
        chestDb,
        presenceDb,
        airDb,
        breathiness,
        sourceF0,
        targetF0
      };
    }

    /* -------------------------------------------------------------
       Spectral Noise Floor Estimator & On-Device Wiener Speech Denoiser
       ------------------------------------------------------------- */
    function estimateNoiseFloorDb(buf) {
      if (!buf || !buf.length) return { noiseFloorDb: -70, recommendedDenoise: 0 };
      const sr = buf.sampleRate || 48000;
      const src = buf.getChannelData(0);
      const n = src.length;
      const frameLen = Math.max(256, Math.floor(0.025 * sr));
      const frameRms = [];

      for (let i = 0; i + frameLen <= n; i += frameLen) {
        let sumSq = 0;
        for (let j = 0; j < frameLen; j++) {
          const s = src[i + j];
          sumSq += s * s;
        }
        const rms = Math.sqrt(sumSq / frameLen);
        if (rms > 1e-6) frameRms.push(rms);
      }

      if (!frameRms.length) return { noiseFloorDb: -80, recommendedDenoise: 0 };
      frameRms.sort((a, b) => a - b);
      const idx = Math.min(frameRms.length - 1, Math.max(0, Math.floor(frameRms.length * 0.12)));
      const floorLin = frameRms[idx];
      const noiseFloorDb = linToDb(floorLin);

      let recommendedDenoise = 0;
      if (noiseFloorDb > -58) {
        recommendedDenoise = clampNum((noiseFloorDb + 60) / 36, 0.15, 0.85, 0.35);
        recommendedDenoise = Math.round(recommendedDenoise * 20) / 20;
      }
      return { noiseFloorDb, recommendedDenoise };
    }

    function applySpectralDenoiser(buf, opts) {
      opts = opts || {};
      const amount = clampNum(opts.amount != null ? opts.amount : 0, 0, 1, 0);
      if (!buf || !buf.length || amount <= 0.01) return buf;

      const sr = buf.sampleRate;
      const src = buf.getChannelData(0);
      const n = src.length;
      const ctx = ensureAudioCtx();

      const N = 1024;
      const halfN = N >> 1;
      const hop = N >> 2; // 75% overlap
      if (n < N) return buf;

      const win = new Float64Array(N);
      for (let i = 0; i < N; i++) win[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / N));

      const numFrames = Math.ceil((n + N) / hop);
      const re = new Float64Array(N);
      const im = new Float64Array(N);

      // Pass 1: Gather frame energies to estimate stationary noise spectrum from quietest 12% frames
      const framePowers = [];
      for (let f = 0; f < numFrames; f++) {
        const pos = f * hop - (N >> 1);
        let e = 0;
        for (let i = 0; i < N; i++) {
          const idx = pos + i;
          const v = (idx >= 0 && idx < n) ? src[idx] * win[i] : 0;
          e += v * v;
        }
        if (e > 1e-10) framePowers.push({ f, e });
      }
      if (framePowers.length < 4) return buf;

      framePowers.sort((a, b) => a.e - b.e);
      const quietCount = Math.max(4, Math.min(36, Math.ceil(framePowers.length * 0.14)));
      const noisePow = new Float64Array(halfN + 1);

      for (let q = 0; q < quietCount; q++) {
        const pos = framePowers[q].f * hop - (N >> 1);
        for (let i = 0; i < N; i++) {
          const idx = pos + i;
          re[i] = (idx >= 0 && idx < n) ? src[idx] * win[i] : 0;
          im[i] = 0;
        }
        fftRadix2(re, im, false);
        for (let k = 0; k <= halfN; k++) {
          noisePow[k] += re[k] * re[k] + im[k] * im[k];
        }
      }
      for (let k = 0; k <= halfN; k++) {
        noisePow[k] = (noisePow[k] / quietCount) * (1.05 + amount * 1.15) + 1e-12;
      }

      // Pass 2: Decision-Directed Wiener suppression (prevents musical-noise warble)
      const outAccum = new Float64Array(n + N);
      const normW = new Float64Array(n + N);
      const prevGain = new Float64Array(halfN + 1);
      const prevGamma = new Float64Array(halfN + 1);
      const gainBuf = new Float64Array(halfN + 1);
      prevGain.fill(1);
      prevGamma.fill(1);

      const alphaDD = 0.94;
      const minGain = dbToLin(-(10 + amount * 18)); // gentle floor preserves speech naturalness
      const pad = N >> 1;

      for (let f = 0; f < numFrames; f++) {
        const pos = f * hop - pad;
        for (let i = 0; i < N; i++) {
          const idx = pos + i;
          re[i] = (idx >= 0 && idx < n) ? src[idx] * win[i] : 0;
          im[i] = 0;
        }
        fftRadix2(re, im, false);

        for (let k = 0; k <= halfN; k++) {
          const magSq = re[k] * re[k] + im[k] * im[k];
          const gamma = Math.min(200, magSq / noisePow[k]);
          const xi = Math.max(0, alphaDD * (prevGain[k] * prevGain[k] * prevGamma[k]) + (1 - alphaDD) * Math.max(0, gamma - 1));
          const wiener = xi / (1 + xi);
          const shaped = Math.pow(Math.max(minGain, wiener), 0.65 + amount * 0.6);
          gainBuf[k] = (1 - amount) + amount * Math.max(minGain, Math.min(1, shaped));
          prevGamma[k] = gamma;
        }

        // Mild 3-bin frequency smoothing eliminates isolated tonal chirps
        for (let k = 0; k <= halfN; k++) {
          const gL = k > 0 ? gainBuf[k - 1] : gainBuf[k];
          const gC = gainBuf[k];
          const gR = k < halfN ? gainBuf[k + 1] : gainBuf[k];
          const g = 0.2 * gL + 0.6 * gC + 0.2 * gR;
          prevGain[k] = g;
          re[k] *= g;
          im[k] *= g;
          if (k > 0 && k < halfN) {
            re[N - k] = re[k];
            im[N - k] = -im[k];
          }
        }

        fftRadix2(re, im, true);
        const outBase = pos + pad;
        for (let i = 0; i < N; i++) {
          const oi = outBase + i;
          if (oi >= 0 && oi < outAccum.length) {
            const w = win[i];
            outAccum[oi] += re[i] * w;
            normW[oi] += w * w;
          }
        }
      }

      const out = ctx.createBuffer(1, n, sr);
      const dest = out.getChannelData(0);
      for (let i = 0; i < n; i++) {
        const w = normW[i + pad];
        dest[i] = w > 1e-4 ? outAccum[i + pad] / w : src[i];
      }
      return out;
    }

    /* -------------------------------------------------------------
       Vocal Clarity & Podcast Speech Polish (Plosive HPF + Mud Cut +
       Presence Lift + Air Sheen + Smooth Speech Leveler)
       ------------------------------------------------------------- */
    function runBiquad(input, b0, b1, b2, a1, a2) {
      const n = input.length;
      const out = new Float32Array(n);
      let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
      for (let i = 0; i < n; i++) {
        const x0 = input[i];
        const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
        x2 = x1; x1 = x0;
        y2 = y1; y1 = y0;
        out[i] = y0;
      }
      return out;
    }

    function applyPeakingArray(input, sr, freq, q, gainDb) {
      if (Math.abs(gainDb) < 0.05) return input;
      const fc = Math.max(40, Math.min(sr * 0.45, freq));
      const A = Math.pow(10, gainDb / 40);
      const w0 = (2 * Math.PI * fc) / sr;
      const cosW = Math.cos(w0);
      const alpha = Math.sin(w0) / (2 * Math.max(0.2, q));
      const a0 = 1 + alpha / A;
      return runBiquad(
        input,
        (1 + alpha * A) / a0,
        (-2 * cosW) / a0,
        (1 - alpha * A) / a0,
        (-2 * cosW) / a0,
        (1 - alpha / A) / a0
      );
    }

    function applyHighpassArray(input, sr, cutoffHz) {
      const fc = Math.max(20, Math.min(sr * 0.44, cutoffHz));
      const w0 = (2 * Math.PI * fc) / sr;
      const cosW = Math.cos(w0);
      const alpha = Math.sin(w0) / Math.SQRT2;
      const a0 = 1 + alpha;
      return runBiquad(
        input,
        ((1 + cosW) * 0.5) / a0,
        -(1 + cosW) / a0,
        ((1 + cosW) * 0.5) / a0,
        (-2 * cosW) / a0,
        (1 - alpha) / a0
      );
    }

    function applyHighShelfArray(input, sr, freq, gainDb) {
      if (Math.abs(gainDb) < 0.05) return input;
      const fc = Math.max(1000, Math.min(sr * 0.45, freq));
      const A = Math.pow(10, gainDb / 40);
      const w0 = (2 * Math.PI * fc) / sr;
      const cosW = Math.cos(w0);
      const alpha = (Math.sin(w0) / 2) * Math.sqrt(2);
      const sqA = Math.sqrt(A);
      const a0 = (A + 1) - (A - 1) * cosW + 2 * sqA * alpha;
      return runBiquad(
        input,
        (A * ((A + 1) + (A - 1) * cosW + 2 * sqA * alpha)) / a0,
        (-2 * A * ((A - 1) + (A + 1) * cosW)) / a0,
        (A * ((A + 1) + (A - 1) * cosW - 2 * sqA * alpha)) / a0,
        (2 * ((A - 1) - (A + 1) * cosW)) / a0,
        ((A + 1) - (A - 1) * cosW - 2 * sqA * alpha) / a0
      );
    }

    function applyVocalClarity(buf, opts) {
      opts = opts || {};
      const amount = clampNum(opts.amount != null ? opts.amount : 0, 0, 1, 0);
      if (!buf || !buf.length || amount <= 0.01) return buf;

      const sr = buf.sampleRate;
      const src = buf.getChannelData(0);
      const n = src.length;
      const ctx = ensureAudioCtx();

      // 1. Plosive & sub-rumble high-pass (78 Hz)
      let x = applyHighpassArray(src, sr, 65 + amount * 22);
      // 2. Boxy low-mid mud reduction (280 Hz)
      x = applyPeakingArray(x, sr, 280, 1.15, -3.4 * amount);
      // 3. Speech intelligibility presence lift (3.1 kHz)
      x = applyPeakingArray(x, sr, 3100, 1.05, 3.2 * amount);
      // 4. Gentle condenser air sheen (9.5 kHz)
      x = applyHighShelfArray(x, sr, 9500, 2.0 * amount);

      // 5. Smooth speech leveler (avoids pulling up silent room noise floor)
      const envAtk = Math.exp(-1 / (0.018 * sr));
      const envRel = Math.exp(-1 / (0.18 * sr));
      const floorLin = dbToLin(-46);
      const targetRms = dbToLin(-18);
      const maxBoost = 1 + amount * 0.9; // up to ~+5.5 dB on soft syllables
      const out = ctx.createBuffer(1, n, sr);
      const dest = out.getChannelData(0);

      let envSq = 0;
      let smoothGain = 1;
      const gAtk = Math.exp(-1 / (0.025 * sr));
      const gRel = Math.exp(-1 / (0.22 * sr));
      let peak = 0;

      for (let i = 0; i < n; i++) {
        const s = x[i];
        const s2 = s * s;
        envSq = s2 > envSq ? (envAtk * envSq + (1 - envAtk) * s2) : (envRel * envSq + (1 - envRel) * s2);
        const rms = Math.sqrt(envSq);

        let desiredGain = 1;
        if (rms > floorLin) {
          const ratio = targetRms / (rms + 1e-6);
          const comp = Math.pow(ratio, 0.35 * amount);
          desiredGain = Math.max(0.55, Math.min(maxBoost, comp));
        }
        smoothGain = desiredGain < smoothGain
          ? (gAtk * smoothGain + (1 - gAtk) * desiredGain)
          : (gRel * smoothGain + (1 - gRel) * desiredGain);

        const v = softClipSample(s * smoothGain, 0.94);
        dest[i] = v;
        const a = Math.abs(v);
        if (a > peak) peak = a;
      }

      if (peak > 0.96) {
        const g = 0.95 / peak;
        for (let i = 0; i < n; i++) dest[i] *= g;
      }
      return out;
    }

    /* -------------------------------------------------------------
       Speech-Correlated Glottal Breathiness / Intimate Air Layer
       ------------------------------------------------------------- */
    function applyBreathinessLayer(buf, breathiness) {
      const amt = clampNum(breathiness, 0, 1, 0);
      if (!buf || !buf.length || amt <= 0.01) return buf;
      const sr = buf.sampleRate;
      const src = buf.getChannelData(0);
      const n = src.length;
      const ctx = ensureAudioCtx();

      // Band-shaped aspirated breath noise (3200 - 9000 Hz)
      const rawNoise = new Float32Array(n);
      for (let i = 0; i < n; i++) rawNoise[i] = Math.random() * 2 - 1;
      let airNoise = applyHighpassArray(rawNoise, sr, 2800);
      airNoise = applyLowpassArray(airNoise, sr, Math.min(9200, sr * 0.44));

      const atk = Math.exp(-1 / (0.012 * sr));
      const rel = Math.exp(-1 / (0.075 * sr));
      const floor = dbToLin(-44);
      const out = ctx.createBuffer(1, n, sr);
      const dest = out.getChannelData(0);

      let env = 0;
      for (let i = 0; i < n; i++) {
        const s = src[i];
        const a = Math.abs(s);
        env = a > env ? (atk * env + (1 - atk) * a) : (rel * env + (1 - rel) * a);
        const gate = env > floor ? Math.min(1, (env - floor) / (floor * 3)) : 0;
        dest[i] = softClipSample(s + airNoise[i] * env * gate * amt * 0.42, 0.96);
      }
      return out;
    }

    /* -------------------------------------------------------------
       Phase-Locked STFT Phase Vocoder + Adaptive True-Envelope Formant
       Shifting + Voiced/Unvoiced Sibilance Protection
       ------------------------------------------------------------- */
    function pitchShiftPhaseVocoder(buf, semitones, cents = 0, opts = {}) {
      const totalSemitones = (Number(semitones) || 0) + (Number(cents) || 0) / 100;
      const formantSemi = opts && opts.formantSemi != null ? Number(opts.formantSemi) : (opts && opts.formant != null ? Number(opts.formant) : 0);
      const preserveFormants = opts && opts.preserveFormants != null ? !!opts.preserveFormants : true;
      const naturalMode = !opts || opts.mode !== 'hq';
      const sibilanceProtect = clampNum(opts && opts.sibilanceProtect != null ? opts.sibilanceProtect : (naturalMode ? 0.72 : 0), 0, 1, 0);

      if (Math.abs(totalSemitones) < 1e-4 && Math.abs(formantSemi) < 1e-4) return buf;

      const pitchRatio = Math.pow(2, totalSemitones / 12);
      const formantRatio = Math.pow(2, formantSemi / 12);
      const envWarp = preserveFormants ? (formantRatio / pitchRatio) : formantRatio;
      const doFormantWarp = Math.abs(envWarp - 1) > 0.005;

      const src = buf.getChannelData(0);
      const n = src.length;
      const sr = buf.sampleRate;
      const ctx = ensureAudioCtx();

      let N = (opts && opts.fftSize) ? Number(opts.fftSize) : (opts && opts.eco ? 1024 : 2048);
      if (N > 4096) N = 4096;
      if (N < 512) N = 512;
      while (N > 512 && N > n) N >>= 1;

      const halfN = N >> 1;
      const Hs = N >> 2;
      const HaExact = Hs / pitchRatio;

      // Speaker-adaptive cepstral liftering cutoff prevents harmonic ripple on female voices
      // and formant smearing on deep male voices
      const speakerF0 = clampNum(opts && opts.speakerF0 ? opts.speakerF0 : 155, 80, 320, 155);
      const adaptiveQuefrency = Math.round((sr / speakerF0) * 0.78);
      const cepCutoff = naturalMode
        ? Math.max(16, Math.min(Math.floor(halfN * 0.24), adaptiveQuefrency))
        : Math.max(12, Math.min(Math.floor(halfN * 0.25), Math.round(sr / 220)));

      const win = new Float64Array(N);
      for (let i = 0; i < N; i++) {
        win[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / N));
      }

      const stretchedLen = Math.max(N, Math.ceil(n * pitchRatio) + N);
      const stretched = new Float64Array(stretchedLen);
      const normW = new Float64Array(stretchedLen);

      const re = new Float64Array(N);
      const im = new Float64Array(N);
      const mag = new Float64Array(halfN + 1);
      const phase = new Float64Array(halfN + 1);
      const prevPhase = new Float64Array(halfN + 1);
      const synthPhase = new Float64Array(halfN + 1);
      const prevMag = new Float64Array(halfN + 1);

      const cepRe = doFormantWarp ? new Float64Array(N) : null;
      const cepIm = doFormantWarp ? new Float64Array(N) : null;
      const logMagOrig = doFormantWarp ? new Float64Array(halfN + 1) : null;
      const envLog = doFormantWarp ? new Float64Array(halfN + 1) : null;
      const prevDeltaLog = doFormantWarp ? new Float64Array(halfN + 1) : null;

      const peaks = new Int32Array(halfN + 1);
      const omegaBin = new Float64Array(halfN + 1);
      for (let k = 0; k <= halfN; k++) omegaBin[k] = (2 * Math.PI * k) / N;

      // Frequency bin thresholds for voiced/unvoiced & sibilance protection
      const sibStartBin = Math.max(8, Math.floor((4200 * N) / sr));
      const sibFullBin = Math.max(sibStartBin + 4, Math.floor((6800 * N) / sr));
      const voicedLowBin = Math.max(2, Math.floor((95 * N) / sr));
      const voicedHighBin = Math.min(halfN - 2, Math.floor((3200 * N) / sr));

      const pad = N >> 1;
      const numFrames = Math.ceil((n + pad) / Math.max(1, HaExact)) + 1;
      let prevAnaPos = 0;

      function computeLifteredEnvelope(logInput, outEnv) {
        for (let k = 0; k <= halfN; k++) {
          const lm = logInput[k];
          cepRe[k] = lm;
          cepIm[k] = 0;
          if (k > 0 && k < halfN) {
            cepRe[N - k] = lm;
            cepIm[N - k] = 0;
          }
        }
        fftRadix2(cepRe, cepIm, true);

        const taper = Math.max(4, Math.floor(cepCutoff * 0.28));
        const cutEnd = cepCutoff + taper;
        for (let q = cepCutoff; q <= halfN; q++) {
          let w = 0;
          if (q < cutEnd) {
            w = 0.5 * (1 + Math.cos((Math.PI * (q - cepCutoff)) / taper));
          }
          cepRe[q] *= w;
          cepIm[q] = 0;
          if (q > 0 && q < halfN) {
            cepRe[N - q] *= w;
            cepIm[N - q] = 0;
          }
        }
        for (let q = 0; q < cepCutoff; q++) {
          cepIm[q] = 0;
          if (q > 0) cepIm[N - q] = 0;
        }
        fftRadix2(cepRe, cepIm, false);
        for (let k = 0; k <= halfN; k++) outEnv[k] = cepRe[k];
      }

      for (let f = 0; f < numFrames; f++) {
        const anaPos = Math.round(f * HaExact);
        const synPos = f * Hs;
        if (synPos + N > stretchedLen) break;

        const startIdx = anaPos - pad;
        for (let i = 0; i < N; i++) {
          const idx = startIdx + i;
          re[i] = (idx >= 0 && idx < n) ? src[idx] * win[i] : 0;
          im[i] = 0;
        }

        fftRadix2(re, im, false);

        let flux = 0;
        let totalEnergy = 0;
        let lowBandE = 0;
        let highBandE = 0;
        for (let k = 0; k <= halfN; k++) {
          const m = Math.hypot(re[k], im[k]);
          mag[k] = m;
          phase[k] = Math.atan2(im[k], re[k]);
          totalEnergy += m;
          if (k > 8 && m > prevMag[k]) flux += (m - prevMag[k]);
          if (k >= voicedLowBin && k <= voicedHighBin) lowBandE += m;
          else if (k >= sibStartBin) highBandE += m;
        }

        const hfRatio = highBandE / (lowBandE + highBandE + 1e-9);
        const isUnvoicedSibilant = sibilanceProtect > 0.05 && hfRatio > 0.42;
        const isTransient = (f === 0) || (totalEnergy > 1e-4 && flux / (totalEnergy + 1e-9) > 0.48);
        const dHa = f === 0 ? HaExact : Math.max(1, anaPos - prevAnaPos);
        prevAnaPos = anaPos;

        if (isTransient || Math.abs(pitchRatio - 1) < 1e-5) {
          for (let k = 0; k <= halfN; k++) synthPhase[k] = phase[k];
        } else {
          let peakCount = 0;
          for (let k = 2; k < halfN - 1; k++) {
            const m = mag[k];
            if (m >= mag[k - 1] && m >= mag[k + 1] && m >= mag[k - 2] && m >= mag[k + 2] && m > 1e-7) {
              peaks[peakCount++] = k;
            }
          }

          if (peakCount === 0) {
            for (let k = 0; k <= halfN; k++) {
              const dp = phase[k] - prevPhase[k] - omegaBin[k] * dHa;
              const trueFreq = omegaBin[k] + wrapPhase(dp) / dHa;
              synthPhase[k] = synthPhase[k] + trueFreq * Hs;
            }
          } else {
            for (let pIdx = 0; pIdx < peakCount; pIdx++) {
              const p = peaks[pIdx];
              const dp = phase[p] - prevPhase[p] - omegaBin[p] * dHa;
              const trueFreq = omegaBin[p] + wrapPhase(dp) / dHa;
              const newPeakPhase = synthPhase[p] + trueFreq * Hs;
              const phaseRot = newPeakPhase - phase[p];

              const lo = pIdx === 0 ? 0 : ((peaks[pIdx - 1] + p) >> 1) + 1;
              const hi = pIdx === peakCount - 1 ? halfN : ((p + peaks[pIdx + 1]) >> 1);
              for (let k = lo; k <= hi; k++) {
                // Keep unvoiced sibilance bins crisp with original local phase relationships
                if (isUnvoicedSibilant && k >= sibStartBin) {
                  synthPhase[k] = phase[k];
                } else {
                  synthPhase[k] = phase[k] + phaseRot;
                }
              }
            }
          }
        }

        if (doFormantWarp) {
          const eps = 1e-7;
          for (let k = 0; k <= halfN; k++) {
            logMagOrig[k] = Math.log(mag[k] + eps);
          }
          // Pass 1 cepstral envelope
          computeLifteredEnvelope(logMagOrig, envLog);

          // Pass 2 True-Envelope refinement (hugs harmonic peaks instead of dipping into valleys)
          if (naturalMode) {
            for (let k = 0; k <= halfN; k++) {
              if (envLog[k] > logMagOrig[k]) logMagOrig[k] = envLog[k];
            }
            computeLifteredEnvelope(logMagOrig, envLog);
          }

          // Smoothly attenuate formant warping on high-frequency sibilants/fricatives
          const unvoicedAtten = isUnvoicedSibilant ? (1 - sibilanceProtect * 0.72) : 1;

          for (let k = 1; k < halfN; k++) {
            let binWeight = unvoicedAtten;
            if (sibilanceProtect > 0.05 && k > sibStartBin) {
              const sibT = Math.min(1, (k - sibStartBin) / Math.max(1, sibFullBin - sibStartBin));
              binWeight *= (1 - sibT * sibilanceProtect * 0.65);
            }

            const effectiveWarp = 1 + (envWarp - 1) * binWeight;
            const srcK = k / effectiveWarp;
            let warpedLog;
            if (srcK <= 0) {
              warpedLog = envLog[0];
            } else if (srcK >= halfN) {
              warpedLog = envLog[halfN] - (srcK - halfN) * 0.06;
            } else {
              const ki = Math.floor(srcK);
              const kf = srcK - ki;
              warpedLog = envLog[ki] * (1 - kf) + envLog[ki + 1] * kf;
            }
            let deltaLog = Math.max(-2.2, Math.min(2.2, warpedLog - envLog[k]));
            // Mild temporal smoothing suppresses frame-to-frame spectral flutter
            if (naturalMode && f > 0) {
              deltaLog = 0.76 * deltaLog + 0.24 * prevDeltaLog[k];
            }
            prevDeltaLog[k] = deltaLog;
            mag[k] *= Math.exp(deltaLog);
          }
        }

        prevPhase.set(phase);
        prevMag.set(mag);

        re[0] = mag[0] * Math.cos(synthPhase[0]);
        im[0] = 0;
        re[halfN] = mag[halfN] * Math.cos(synthPhase[halfN]);
        im[halfN] = 0;
        for (let k = 1; k < halfN; k++) {
          const m = mag[k];
          const sp = synthPhase[k];
          const rv = m * Math.cos(sp);
          const iv = m * Math.sin(sp);
          re[k] = rv;
          im[k] = iv;
          re[N - k] = rv;
          im[N - k] = -iv;
        }

        fftRadix2(re, im, true);

        for (let i = 0; i < N; i++) {
          const w = win[i];
          stretched[synPos + i] += re[i] * w;
          normW[synPos + i] += w * w;
        }
      }

      const stretchedFloat = new Float32Array(stretchedLen);
      for (let i = 0; i < stretchedLen; i++) {
        const w = normW[i];
        stretchedFloat[i] = w > 1e-4 ? stretched[i] / w : 0;
      }

      let resampSrc = stretchedFloat;
      if (pitchRatio > 1.01) {
        const aaCutoff = Math.min(sr * 0.45, (sr * 0.46) / pitchRatio);
        resampSrc = applyLowpassArray(stretchedFloat, sr, aaCutoff);
      }

      const out = ctx.createBuffer(1, n, sr);
      const dest = out.getChannelData(0);
      if (Math.abs(pitchRatio - 1) < 1e-5) {
        for (let i = 0; i < n; i++) {
          const idx = i + pad;
          dest[i] = idx < resampSrc.length ? resampSrc[idx] : 0;
        }
      } else {
        for (let i = 0; i < n; i++) {
          const pos = pad + i * pitchRatio;
          dest[i] = interpSample(resampSrc, pos);
        }
      }

      let peak = 0;
      for (let i = 0; i < n; i++) {
        const a = Math.abs(dest[i]);
        if (a > peak) peak = a;
      }
      if (peak > 0.99) {
        const g = 0.98 / peak;
        for (let i = 0; i < n; i++) dest[i] *= g;
      }
      return out;
    }

    function pitchShiftGranular(buf, semitones) {
      const st = Number(semitones) || 0;
      if (Math.abs(st) < 1e-4) return buf;
      const ratio = Math.pow(2, st / 12);
      const rawSrc = buf.getChannelData(0);
      const n = rawSrc.length;
      const sr = buf.sampleRate;
      const src = ratio > 1.01 ? applyLowpassArray(rawSrc, sr, (sr * 0.46) / ratio) : rawSrc;

      const ctx = ensureAudioCtx();
      const out = ctx.createBuffer(1, n, sr);
      const dest = out.getChannelData(0);
      const weights = new Float32Array(n);
      const grain = Math.max(128, Math.floor(sr * 0.045));
      const hop = Math.max(32, Math.floor(grain / 4));
      const win = new Float32Array(grain);
      for (let i = 0; i < grain; i++) {
        win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (grain - 1));
      }
      for (let t = 0; t < n; t += hop) {
        const center = t;
        for (let i = 0; i < grain; i++) {
          const oi = t + i - Math.floor(grain / 2);
          if (oi < 0 || oi >= n) continue;
          const w = win[i];
          dest[oi] += interpSample(src, center + (i - grain / 2) * ratio) * w;
          weights[oi] += w;
        }
      }
      let peak = 0;
      for (let i = 0; i < n; i++) {
        if (weights[i] > 1e-4) dest[i] /= weights[i];
        const a = Math.abs(dest[i]);
        if (a > peak) peak = a;
      }
      if (peak > 1) {
        const g = 0.98 / peak;
        for (let i = 0; i < n; i++) dest[i] *= g;
      }
      return out;
    }

    function pitchShiftKeepLength(buf, semitones, opts) {
      if (opts && typeof opts === 'object') {
        const mode = opts.mode || opts.pitchMode || 'natural';
        const cents = opts.cents != null ? opts.cents : (opts.pitchCents || 0);
        if (mode === 'granular') return pitchShiftGranular(buf, (Number(semitones) || 0) + (Number(cents) || 0) / 100);
        return pitchShiftPhaseVocoder(buf, semitones, cents, Object.assign({}, opts, { mode }));
      }
      return pitchShiftPhaseVocoder(buf, semitones, 0, { mode: 'natural' });
    }

    /* -------------------------------------------------------------
       Harmonizer & Multi-Voice Choir Synthesis (Formant-Preserving)
       ------------------------------------------------------------- */
    function applyHarmonizer(buf, fx) {
      const mix = Number(fx.harmonyMix) || 0;
      const preset = String(fx.harmonyPreset || 'none');
      if (mix <= 0.001 || preset === 'none') return buf;

      let intervals = [];
      if (preset === 'octave-down') intervals = [-12];
      else if (preset === 'octave-up') intervals = [12];
      else if (preset === 'power-fifth') intervals = [7];
      else if (preset === 'major-chord') intervals = [4, 7];
      else if (preset === 'minor-chord') intervals = [3, 7];
      else if (preset === 'choir-wide') intervals = [-12, -5, 7, 12];
      else intervals = [];

      if (!intervals.length) return buf;

      const ctx = ensureAudioCtx();
      const sr = buf.sampleRate;
      const n = buf.length;
      const out = ctx.createBuffer(1, n, sr);
      const dest = out.getChannelData(0);
      const src = buf.getChannelData(0);

      const harmonyBuffers = intervals.map((st, idx) =>
        pitchShiftPhaseVocoder(buf, st, (idx % 2 === 0 ? 4 : -4), { preserveFormants: true })
      );
      const voiceGain = (1 / Math.sqrt(intervals.length)) * mix;

      let peak = 0;
      for (let i = 0; i < n; i++) {
        let harmSum = 0;
        for (let v = 0; v < harmonyBuffers.length; v++) {
          harmSum += harmonyBuffers[v].getChannelData(0)[i];
        }
        const s = src[i] * (1 - mix * 0.4) + harmSum * voiceGain;
        dest[i] = s;
        const a = Math.abs(s);
        if (a > peak) peak = a;
      }
      if (peak > 0.98) {
        const g = 0.96 / peak;
        for (let i = 0; i < n; i++) dest[i] *= g;
      }

      return out;
    }

    /* -------------------------------------------------------------
       High-Clarity PolyBLEP 8/16/24-Band Vocoder Engine
       ------------------------------------------------------------- */
    function applyVocoder(buf, fx) {
      const mix = Number(fx.vocoderMix) || 0;
      if (mix <= 0.001) return buf;
      const carrierType = fx.vocoderCarrier || 'saw';
      const rawBands = Number(fx.vocoderBands);
      const numBands = rawBands === 8 ? 8 : (rawBands === 24 ? 24 : 16);
      const ctx = ensureAudioCtx();
      const sr = buf.sampleRate;
      const n = buf.length;
      const out = ctx.createBuffer(1, n, sr);
      const dest = out.getChannelData(0);
      const modSrc = buf.getChannelData(0);

      const minF = 110;
      const maxF = Math.min(7600, sr * 0.42);
      const centerFreqs = [];
      for (let b = 0; b < numBands; b++) {
        centerFreqs.push(minF * Math.pow(maxF / minF, b / (numBands - 1)));
      }

      const carrier = new Float32Array(n);
      if (carrierType === 'pulse') {
        const baseFreq = 110;
        const dt = baseFreq / sr;
        const pw = 0.25;
        let phase = 0;
        for (let i = 0; i < n; i++) {
          let v = phase < pw ? 1 : -1;
          v += polyBlep(phase, dt);
          let p2 = phase - pw;
          if (p2 < 0) p2 += 1;
          v -= polyBlep(p2, dt);
          carrier[i] = v * 0.65;
          phase += dt;
          if (phase >= 1) phase -= 1;
        }
      } else if (carrierType === 'chord') {
        const freqs = [130.81, 155.56, 196.0];
        const phases = [0, 0.33, 0.66];
        const dts = freqs.map((f) => f / sr);
        for (let i = 0; i < n; i++) {
          let sum = 0;
          for (let j = 0; j < 3; j++) {
            let ph = phases[j];
            let s = 2 * ph - 1 - polyBlep(ph, dts[j]);
            sum += s;
            ph += dts[j];
            if (ph >= 1) ph -= 1;
            phases[j] = ph;
          }
          carrier[i] = sum * 0.28;
        }
      } else if (carrierType === 'noise') {
        for (let i = 0; i < n; i++) carrier[i] = (Math.random() * 2 - 1) * 0.7;
      } else {
        const baseFreq = 98;
        const dt = baseFreq / sr;
        let phase = 0;
        for (let i = 0; i < n; i++) {
          const v = 2 * phase - 1 - polyBlep(phase, dt);
          carrier[i] = v * 0.72;
          phase += dt;
          if (phase >= 1) phase -= 1;
        }
      }

      const vocoderOut = new Float32Array(n);
      const q = numBands === 8 ? 3.8 : (numBands === 24 ? 9.5 : 6.8);
      const envAttack = Math.exp(-1 / (0.004 * sr));
      const envRelease = Math.exp(-1 / (0.018 * sr));
      const bandScale = numBands === 8 ? 2.4 : (numBands === 24 ? 1.85 : 2.1);

      for (let b = 0; b < numBands; b++) {
        const cf = centerFreqs[b];
        const w0 = (2 * Math.PI * cf) / sr;
        const alpha = Math.sin(w0) / (2 * q);
        const a0 = 1 + alpha;
        const nb0 = alpha / a0;
        const nb2 = -alpha / a0;
        const na1 = (-2 * Math.cos(w0)) / a0;
        const na2 = (1 - alpha) / a0;

        let mx1a = 0, mx2a = 0, my1a = 0, my2a = 0;
        let mx1b = 0, mx2b = 0, my1b = 0, my2b = 0;
        let cx1a = 0, cx2a = 0, cy1a = 0, cy2a = 0;
        let cx1b = 0, cx2b = 0, cy1b = 0, cy2b = 0;
        let env = 0;

        for (let i = 0; i < n; i++) {
          const mx0 = modSrc[i];
          const mya = nb0 * mx0 + nb2 * mx2a - na1 * my1a - na2 * my2a;
          mx2a = mx1a; mx1a = mx0; my2a = my1a; my1a = mya;
          const myb = nb0 * mya + nb2 * mx2b - na1 * my1b - na2 * my2b;
          mx2b = mx1b; mx1b = mya; my2b = my1b; my1b = myb;

          const rect = Math.abs(myb);
          env = rect > env ? (envAttack * env + (1 - envAttack) * rect) : (envRelease * env + (1 - envRelease) * rect);

          const cx0 = carrier[i];
          const cya = nb0 * cx0 + nb2 * cx2a - na1 * cy1a - na2 * cy2a;
          cx2a = cx1a; cx1a = cx0; cy2a = cy1a; cy1a = cya;
          const cyb = nb0 * cya + nb2 * cx2b - na1 * cy1b - na2 * cy2b;
          cx2b = cx1b; cx1b = cya; cy2b = cy1b; cy1b = cyb;

          vocoderOut[i] += cyb * env * bandScale;
        }
      }

      const hpW0 = (2 * Math.PI * Math.min(5200, sr * 0.4)) / sr;
      const hpCos = Math.cos(hpW0);
      const hpAlpha = Math.sin(hpW0) / Math.SQRT2;
      const hpA0 = 1 + hpAlpha;
      const hb0 = ((1 + hpCos) * 0.5) / hpA0;
      const hb1 = -(1 + hpCos) / hpA0;
      const hb2 = hb0;
      const ha1 = (-2 * hpCos) / hpA0;
      const ha2 = (1 - hpAlpha) / hpA0;
      let hx1 = 0, hx2 = 0, hy1 = 0, hy2 = 0;

      let peak = 0;
      for (let i = 0; i < n; i++) {
        const mx0 = modSrc[i];
        const hy0 = hb0 * mx0 + hb1 * hx1 + hb2 * hx2 - ha1 * hy1 - ha2 * hy2;
        hx2 = hx1; hx1 = mx0; hy2 = hy1; hy1 = hy0;

        const wet = vocoderOut[i] + hy0 * 0.22;
        const blended = mx0 * (1 - mix) + wet * mix;
        dest[i] = blended;
        const a = Math.abs(blended);
        if (a > peak) peak = a;
      }

      if (peak > 0.98) {
        const g = 0.96 / peak;
        for (let i = 0; i < n; i++) dest[i] *= g;
      }

      return out;
    }

    function buildPeakPyramid(buf) {
      if (!buf) return null;
      const data = buf.getChannelData(0);
      const n = data.length;
      const cols = Math.min(4096, Math.max(256, Math.ceil(n / 64)));
      const step = n / cols;
      const mins = new Float32Array(cols);
      const maxs = new Float32Array(cols);
      for (let x = 0; x < cols; x++) {
        const start = Math.floor(x * step);
        const end = Math.min(n, Math.floor((x + 1) * step));
        let mn = 1, mx = -1;
        for (let i = start; i < end; i++) {
          const v = data[i];
          if (v < mn) mn = v;
          if (v > mx) mx = v;
        }
        mins[x] = mn;
        maxs[x] = mx;
      }
      return { cols, mins, maxs, length: n };
    }

    /* -------------------------------------------------------------
       Acoustic Reverb Impulse (Pre-delay + Early Reflections + HF Damping)
       ------------------------------------------------------------- */
    function makeImpulse(ctx, seconds, decay, size) {
      const sr = ctx.sampleRate;
      const sz = clampNum(size, 0.1, 1, 0.45);
      const dec = clampNum(decay, 0.2, 6, 1.4);
      const len = Math.max(1, Math.floor(sr * seconds * (0.5 + sz * 0.5)));
      const chCount = Math.min(2, Math.max(1, ctx.destination && ctx.destination.channelCount ? ctx.destination.channelCount : 2));
      const impulse = ctx.createBuffer(chCount, len, sr);
      const preDelay = Math.min(Math.floor(len * 0.15), Math.floor((0.008 + sz * 0.022) * sr));

      const erTapsL = [0.004, 0.011, 0.019, 0.029, 0.037, 0.049];
      const erTapsR = [0.006, 0.013, 0.023, 0.031, 0.043, 0.053];

      for (let c = 0; c < chCount; c++) {
        const ch = impulse.getChannelData(c);
        const taps = c === 0 ? erTapsL : erTapsR;
        for (let tIdx = 0; tIdx < taps.length; tIdx++) {
          const idx = preDelay + Math.floor(taps[tIdx] * sz * sr);
          if (idx > 0 && idx < len) {
            const sign = (tIdx + c) % 2 === 0 ? 1 : -1;
            ch[idx] += sign * (0.45 / (1 + tIdx * 0.45));
          }
        }

        let lpState = 0;
        const tailLen = Math.max(1, len - preDelay);
        for (let i = preDelay; i < len; i++) {
          const prog = (i - preDelay) / tailLen;
          const env = Math.pow(1 - prog, 1.6 + dec * 0.85);
          const damp = 0.18 + prog * 0.64;
          const white = Math.random() * 2 - 1;
          lpState = lpState * damp + white * (1 - damp);
          const onset = i - preDelay < sr * 0.012 ? (i - preDelay) / (sr * 0.012) : 1;
          ch[i] += lpState * env * onset * 0.85;
        }
      }
      return impulse;
    }

    function buildFxChain(ctx, fx, opts) {
      opts = opts || {};
      const nodes = [];
      const input = ctx.createGain();
      const preGain = opts.inputGain != null ? opts.inputGain : (getInputGain() || 1);
      input.gain.value = Math.max(0.01, preGain);

      let head = input;

      if (!opts.preBaked && fx.humNotch && (fx.humNotch === 50 || fx.humNotch === 60)) {
        const notch1 = ctx.createBiquadFilter();
        notch1.type = 'notch';
        notch1.frequency.value = fx.humNotch;
        notch1.Q.value = 10;

        const notch2 = ctx.createBiquadFilter();
        notch2.type = 'notch';
        notch2.frequency.value = fx.humNotch * 2;
        notch2.Q.value = 8;

        head.connect(notch1);
        notch1.connect(notch2);
        head = notch2;
      }

      if (!opts.preBaked && (fx.deEssAmount || 0) > 0.001) {
        const deEsser = ctx.createBiquadFilter();
        deEsser.type = 'peaking';
        deEsser.frequency.value = fx.deEssFreq || 6500;
        deEsser.Q.value = 2.5;
        deEsser.gain.value = -Math.min(18, (fx.deEssAmount || 0) * 14);
        head.connect(deEsser);
        head = deEsser;
      }

      const hp = ctx.createBiquadFilter();
      hp.type = 'highpass';
      hp.frequency.value = Math.max(20, fx.highpass);
      hp.Q.value = 0.707;

      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = Math.min(20000, fx.lowpass);
      lp.Q.value = 0.707;

      const genderInfo = resolveGenderTransform(fx, opts);
      const eqFormantScale = opts.preBaked
        ? Math.pow(2, (((fx.formant || 0) + genderInfo.formantSemiDelta) * 0.25) / 12)
        : Math.pow(2, ((fx.formant || 0) + genderInfo.formantSemiDelta) / 12);
      const bass = ctx.createBiquadFilter();
      bass.type = 'lowshelf';
      bass.frequency.value = Math.max(40, Math.min(500, 145 * eqFormantScale));
      bass.gain.value = (fx.bass || 0) + genderInfo.chestDb;

      const mid = ctx.createBiquadFilter();
      mid.type = 'peaking';
      mid.frequency.value = Math.max(200, Math.min(4500, 1250 * eqFormantScale));
      mid.Q.value = 1;
      mid.gain.value = (fx.mid || 0) + genderInfo.presenceDb;

      const treble = ctx.createBiquadFilter();
      treble.type = 'highshelf';
      treble.frequency.value = Math.max(1500, Math.min(12000, 5200 * eqFormantScale));
      treble.gain.value = (fx.treble || 0) + genderInfo.airDb;

      head.connect(hp);
      hp.connect(lp);
      lp.connect(bass);
      bass.connect(mid);
      mid.connect(treble);

      head = treble;

      if ((fx.bpMix || 0) > 0.001) {
        const dryG = ctx.createGain();
        const wetG = ctx.createGain();
        dryG.gain.value = 1 - fx.bpMix;
        wetG.gain.value = fx.bpMix;
        const bp = ctx.createBiquadFilter();
        bp.type = 'bandpass';
        bp.frequency.value = Math.max(80, Math.min(12000, fx.bpFreq * eqFormantScale));
        bp.Q.value = Math.max(0.2, fx.bpQ);
        const merge = ctx.createGain();
        head.connect(dryG);
        head.connect(bp);
        bp.connect(wetG);
        dryG.connect(merge);
        wetG.connect(merge);
        head = merge;
      }

      if ((fx.distortion || 0) > 0.001) {
        const shaper = ctx.createWaveShaper();
        const amount = fx.distortion;
        const n = 4096;
        const curve = new Float32Array(n);
        const k = amount * 4;
        for (let i = 0; i < n; i++) {
          const x = (i * 2) / (n - 1) - 1;
          curve[i] = ((1 + k) * x) / (1 + k * Math.abs(x));
        }
        shaper.curve = curve;
        shaper.oversample = '4x';
        head.connect(shaper);
        head = shaper;
      }

      if ((fx.ringFreq || 0) > 0.1) {
        const dry = ctx.createGain();
        dry.gain.value = 0.35;
        const vca = ctx.createGain();
        vca.gain.value = 0;
        const osc = ctx.createOscillator();
        osc.frequency.value = fx.ringFreq;
        osc.type = 'sine';
        const depth = ctx.createGain();
        depth.gain.value = 0.65;
        const merge = ctx.createGain();
        head.connect(dry);
        head.connect(vca);
        osc.connect(depth);
        depth.connect(vca.gain);
        dry.connect(merge);
        vca.connect(merge);
        try { osc.start(0); } catch (_) {}
        nodes.push(osc);
        head = merge;
      }

      if ((fx.noiseMix || 0) > 0.001) {
        const noiseGain = ctx.createGain();
        noiseGain.gain.value = fx.noiseMix;
        const merge = ctx.createGain();
        head.connect(merge);
        const bufferSize = Math.floor(ctx.sampleRate * 2);
        const noiseBuf = ctx.createBuffer(1, bufferSize, ctx.sampleRate);
        const nd = noiseBuf.getChannelData(0);
        for (let i = 0; i < bufferSize; i++) nd[i] = Math.random() * 2 - 1;
        const noiseSrc = ctx.createBufferSource();
        noiseSrc.buffer = noiseBuf;
        noiseSrc.loop = true;
        noiseSrc.connect(noiseGain);
        noiseGain.connect(merge);
        try { noiseSrc.start(0); } catch (_) {}
        nodes.push(noiseSrc);
        head = merge;
      }

      if (!opts.preBaked && (fx.harmonyMix || 0) > 0.001 && fx.harmonyPreset && fx.harmonyPreset !== 'none') {
        const harmMerge = ctx.createGain();
        const dryBranch = ctx.createGain();
        const wetBranch = ctx.createGain();
        const hMix = Math.min(1, Math.max(0, fx.harmonyMix));
        dryBranch.gain.value = 1 - hMix * 0.4;
        wetBranch.gain.value = hMix;

        const detuneDelay1 = ctx.createDelay(0.06);
        detuneDelay1.delayTime.value = 0.025;
        const detuneLfo = ctx.createOscillator();
        detuneLfo.frequency.value = 2.4;
        const detuneLfoGain = ctx.createGain();
        detuneLfoGain.gain.value = 0.004;
        detuneLfo.connect(detuneLfoGain);
        detuneLfoGain.connect(detuneDelay1.delayTime);
        try { detuneLfo.start(0); } catch (_) {}
        nodes.push(detuneLfo);

        head.connect(dryBranch);
        head.connect(detuneDelay1);
        detuneDelay1.connect(wetBranch);

        dryBranch.connect(harmMerge);
        wetBranch.connect(harmMerge);
        head = harmMerge;
      }

      if ((fx.delayMix || 0) > 0.001 && (fx.delayTime || 0) > 0) {
        const dry = ctx.createGain();
        const wet = ctx.createGain();
        dry.gain.value = 1 - fx.delayMix;
        wet.gain.value = fx.delayMix;
        const delay = ctx.createDelay(2);
        delay.delayTime.value = Math.min(1.5, Math.max(0, fx.delayTime));
        const fb = ctx.createGain();
        fb.gain.value = Math.min(0.9, fx.delayFeedback || 0);
        const merge = ctx.createGain();
        head.connect(dry);
        head.connect(delay);
        delay.connect(fb);
        fb.connect(delay);
        delay.connect(wet);
        dry.connect(merge);
        wet.connect(merge);
        head = merge;
      }

      const canStereo = typeof ctx.createChannelMerger === 'function' &&
        ctx.destination && ctx.destination.channelCount >= 2;

      function attachModDelay(from, mix, rate, baseDelay, depth) {
        if (mix <= 0.001) return from;
        const dry = ctx.createGain();
        const wet = ctx.createGain();
        dry.gain.value = 1 - mix * 0.7;
        wet.gain.value = mix * 0.7;
        const merge = ctx.createGain();

        if (canStereo) {
          const delayL = ctx.createDelay(0.05);
          const delayR = ctx.createDelay(0.05);
          delayL.delayTime.value = baseDelay;
          delayR.delayTime.value = baseDelay * 1.12;
          const lfo = ctx.createOscillator();
          lfo.type = 'sine';
          lfo.frequency.value = rate;
          const lfoGainL = ctx.createGain();
          const lfoGainR = ctx.createGain();
          lfoGainL.gain.value = depth;
          lfoGainR.gain.value = -depth;
          lfo.connect(lfoGainL);
          lfo.connect(lfoGainR);
          lfoGainL.connect(delayL.delayTime);
          lfoGainR.connect(delayR.delayTime);
          const chMerge = ctx.createChannelMerger(2);
          from.connect(delayL);
          from.connect(delayR);
          delayL.connect(chMerge, 0, 0);
          delayR.connect(chMerge, 0, 1);
          chMerge.connect(wet);
          from.connect(dry);
          dry.connect(merge);
          wet.connect(merge);
          try { lfo.start(0); } catch (_) {}
          nodes.push(lfo);
          return merge;
        }

        const delay = ctx.createDelay(0.05);
        delay.delayTime.value = baseDelay;
        const lfo = ctx.createOscillator();
        lfo.type = 'sine';
        lfo.frequency.value = rate;
        const lfoGain = ctx.createGain();
        lfoGain.gain.value = depth;
        lfo.connect(lfoGain);
        lfoGain.connect(delay.delayTime);
        from.connect(dry);
        from.connect(delay);
        delay.connect(wet);
        dry.connect(merge);
        wet.connect(merge);
        try { lfo.start(0); } catch (_) {}
        nodes.push(lfo);
        return merge;
      }
      head = attachModDelay(head, fx.chorus || 0, 1.4, 0.012, 0.004);
      head = attachModDelay(head, fx.flanger || 0, 0.35, 0.004, 0.0025);

      if ((fx.tremolo || 0) > 0.001) {
        const tGain = ctx.createGain();
        tGain.gain.value = 1 - (fx.tremolo * 0.5);
        const lfo = ctx.createOscillator();
        lfo.frequency.value = fx.tremoloRate || 5;
        const depth = ctx.createGain();
        depth.gain.value = fx.tremolo * 0.5;
        lfo.connect(depth);
        depth.connect(tGain.gain);
        head.connect(tGain);
        head = tGain;
        try { lfo.start(0); } catch (_) {}
        nodes.push(lfo);
      }

      if ((fx.reverbMix || 0) > 0.001) {
        const dry = ctx.createGain();
        const wet = ctx.createGain();
        dry.gain.value = 1 - fx.reverbMix;
        wet.gain.value = fx.reverbMix;
        const conv = ctx.createConvolver();
        conv.buffer = makeImpulse(ctx, Math.max(0.2, fx.reverbDecay || 1.4), fx.reverbDecay || 1.4, fx.reverbSize || 0.45);
        const merge = ctx.createGain();
        head.connect(dry);
        head.connect(conv);
        conv.connect(wet);
        dry.connect(merge);
        wet.connect(merge);
        head = merge;
      }

      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = fx.compressorThresh ?? -18;
      comp.ratio.value = fx.compressorRatio ?? 3;
      comp.attack.value = 0.005;
      comp.release.value = 0.12;
      const outGain = ctx.createGain();
      outGain.gain.value = fx.gain ?? 1;
      head.connect(comp);
      comp.connect(outGain);

      return {
        input,
        output: outGain,
        rate: Math.max(0.25, Math.min(4, fx.speed || 1)),
        vibrato: fx.vibrato || 0,
        vibratoRate: fx.vibratoRate || 5,
        updateLiveParams(nextFx, nextOpts) {
          if (!nextFx) return;
          const pre = (nextOpts && nextOpts.inputGain != null) ? nextOpts.inputGain : (getInputGain() || 1);
          if (input && input.gain) {
            if (typeof input.gain.setTargetAtTime === 'function') input.gain.setTargetAtTime(Math.max(0.01, pre), ctx.currentTime, 0.015);
            else input.gain.value = Math.max(0.01, pre);
          }
          if (hp && hp.frequency) hp.frequency.value = Math.max(20, nextFx.highpass || 20);
          if (lp && lp.frequency) lp.frequency.value = Math.min(20000, nextFx.lowpass || 20000);
          const nextGender = resolveGenderTransform(nextFx, nextOpts || opts);
          const fScale = opts.preBaked
            ? Math.pow(2, (((nextFx.formant || 0) + nextGender.formantSemiDelta) * 0.25) / 12)
            : Math.pow(2, ((nextFx.formant || 0) + nextGender.formantSemiDelta) / 12);
          if (bass && bass.gain) {
            bass.frequency.value = Math.max(40, Math.min(500, 145 * fScale));
            bass.gain.value = (nextFx.bass || 0) + nextGender.chestDb;
          }
          if (mid && mid.gain) {
            mid.frequency.value = Math.max(200, Math.min(4500, 1250 * fScale));
            mid.gain.value = (nextFx.mid || 0) + nextGender.presenceDb;
          }
          if (treble && treble.gain) {
            treble.frequency.value = Math.max(1500, Math.min(12000, 5200 * fScale));
            treble.gain.value = (nextFx.treble || 0) + nextGender.airDb;
          }
          if (comp && comp.threshold) comp.threshold.value = nextFx.compressorThresh ?? -18;
          if (comp && comp.ratio) comp.ratio.value = nextFx.compressorRatio ?? 3;
          if (outGain && outGain.gain) {
            if (typeof outGain.gain.setTargetAtTime === 'function') outGain.gain.setTargetAtTime(nextFx.gain ?? 1, ctx.currentTime, 0.015);
            else outGain.gain.value = nextFx.gain ?? 1;
          }
        },
        stopExtras() {
          for (const n of nodes) {
            try { n.stop(); } catch (_) {}
            try { n.disconnect(); } catch (_) {}
          }
          nodes.length = 0;
        }
      };
    }

    /* -------------------------------------------------------------
       Mastering: Exact ITU-R BS.1770-4 LUFS, 4x True Peak & Limiter
       ------------------------------------------------------------- */
    function computeLUFS(buf) {
      if (!buf || !buf.length) return { lufs: -70, truePeakDb: -100, peak: 0, truePeak: 0 };
      const sr = buf.sampleRate;
      const numCh = Math.min(2, buf.numberOfChannels);
      const n = buf.length;

      const { stage1: s1, stage2: s2 } = getBs1770KWeightCoeffs(sr);

      const filteredChans = [];
      let peak = 0;
      let truePeak = 0;

      for (let c = 0; c < numCh; c++) {
        const data = buf.getChannelData(c);
        const tpRes = computeTruePeakOfChannel(data);
        if (tpRes.samplePeak > peak) peak = tpRes.samplePeak;
        if (tpRes.truePeak > truePeak) truePeak = tpRes.truePeak;

        const filtered = new Float32Array(n);
        let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
        let hp_x1 = 0, hp_x2 = 0, hp_y1 = 0, hp_y2 = 0;

        for (let i = 0; i < n; i++) {
          const x = data[i];
          const y = s1.b0 * x + s1.b1 * x1 + s1.b2 * x2 - s1.a1 * y1 - s1.a2 * y2;
          x2 = x1; x1 = x; y2 = y1; y1 = y;

          const hy = s2.b0 * y + s2.b1 * hp_x1 + s2.b2 * hp_x2 - s2.a1 * hp_y1 - s2.a2 * hp_y2;
          hp_x2 = hp_x1; hp_x1 = y; hp_y2 = hp_y1; hp_y1 = hy;

          filtered[i] = hy;
        }
        filteredChans.push(filtered);
      }

      const blockSize = Math.floor(0.4 * sr);
      const stepSize = Math.floor(0.1 * sr);
      const blockPowers = [];

      for (let pos = 0; pos + blockSize <= n; pos += stepSize) {
        let blockSum = 0;
        for (let c = 0; c < numCh; c++) {
          const flt = filteredChans[c];
          let sumSq = 0;
          for (let i = 0; i < blockSize; i++) {
            const s = flt[pos + i];
            sumSq += s * s;
          }
          blockSum += sumSq / blockSize;
        }
        blockPowers.push(blockSum);
      }

      if (!blockPowers.length) {
        let totalSum = 0;
        for (let c = 0; c < numCh; c++) {
          const flt = filteredChans[c];
          let sumSq = 0;
          for (let i = 0; i < n; i++) sumSq += flt[i] * flt[i];
          totalSum += sumSq / Math.max(1, n);
        }
        const lufs = -0.691 + 10 * Math.log10(Math.max(1e-9, totalSum));
        return { lufs, truePeakDb: linToDb(truePeak), peak, truePeak };
      }

      const absThreshold = Math.pow(10, (-70 + 0.691) / 10);
      let sumAbs = 0;
      let countAbs = 0;
      for (let i = 0; i < blockPowers.length; i++) {
        if (blockPowers[i] > absThreshold) {
          sumAbs += blockPowers[i];
          countAbs++;
        }
      }

      if (countAbs === 0) {
        return { lufs: -70, truePeakDb: linToDb(truePeak), peak, truePeak };
      }

      const avgPowerAbs = sumAbs / countAbs;
      const relThreshold = avgPowerAbs * 0.1;

      let sumRel = 0;
      let countRel = 0;
      for (let i = 0; i < blockPowers.length; i++) {
        if (blockPowers[i] > relThreshold && blockPowers[i] > absThreshold) {
          sumRel += blockPowers[i];
          countRel++;
        }
      }

      const finalPower = countRel > 0 ? sumRel / countRel : avgPowerAbs;
      const lufs = -0.691 + 10 * Math.log10(Math.max(1e-9, finalPower));
      return { lufs, truePeakDb: linToDb(truePeak), peak, truePeak };
    }

    function normalizeToLUFS(buf, targetLUFS, maxTruePeak = -1.0) {
      if (!buf || !isFinite(targetLUFS)) return buf;
      const targetPeakLin = dbToLin(maxTruePeak);
      const ctx = ensureAudioCtx();
      let cur = buf;

      for (let pass = 0; pass < 3; pass++) {
        const stats = computeLUFS(cur);
        if (stats.lufs <= -69) return cur;
        const deltaDb = targetLUFS - stats.lufs;
        if (pass > 0 && Math.abs(deltaDb) <= 0.25) break;
        const gain = dbToLin(Math.max(-24, Math.min(24, deltaDb)));
        const numCh = cur.numberOfChannels;
        const scaled = ctx.createBuffer(numCh, cur.length, cur.sampleRate);
        for (let c = 0; c < numCh; c++) {
          const src = cur.getChannelData(c);
          const dest = scaled.getChannelData(c);
          for (let i = 0; i < src.length; i++) dest[i] = src[i] * gain;
        }
        cur = applyLookaheadLimiter(scaled, targetPeakLin, { lookaheadSec: 0.005, releaseSec: 0.06 });
      }
      return cur;
    }

    /* -------------------------------------------------------------
       WAV Encoders (TPDF-Dithered 16-bit PCM & Rounded 24-bit PCM)
       Supports both mono and stereo buffers seamlessly
       ------------------------------------------------------------- */
    function bufferToWav(buf, opts) {
      opts = opts || {};
      const numCh = Math.min(2, Math.max(1, buf.numberOfChannels || 1));
      const sr = buf.sampleRate;
      const len = buf.length;
      const chans = [];
      for (let c = 0; c < numCh; c++) chans.push(buf.getChannelData(c));
      const useDither = opts.dither !== false;

      const bytesPerSample = 2;
      const dataSize = len * numCh * bytesPerSample;
      const buffer = new ArrayBuffer(44 + dataSize);
      const view = new DataView(buffer);
      const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
      writeStr(0, 'RIFF');
      view.setUint32(4, 36 + dataSize, true);
      writeStr(8, 'WAVE');
      writeStr(12, 'fmt ');
      view.setUint32(16, 16, true);
      view.setUint16(20, 1, true);
      view.setUint16(22, numCh, true);
      view.setUint32(24, sr, true);
      view.setUint32(28, sr * numCh * bytesPerSample, true);
      view.setUint16(32, numCh * bytesPerSample, true);
      view.setUint16(34, 16, true);
      writeStr(36, 'data');
      view.setUint32(40, dataSize, true);

      let offset = 44;
      for (let i = 0; i < len; i++) {
        for (let c = 0; c < numCh; c++) {
          let s = chans[c][i];
          if (useDither) {
            s += (Math.random() - Math.random()) / 32768;
          }
          s = Math.max(-1, Math.min(1, s));
          const intVal = Math.max(-32768, Math.min(32767, Math.round(s * 32767)));
          view.setInt16(offset, intVal, true);
          offset += 2;
        }
      }
      return new Blob([buffer], { type: 'audio/wav' });
    }

    function bufferToWav24(buf) {
      const numCh = Math.min(2, Math.max(1, buf.numberOfChannels || 1));
      const sr = buf.sampleRate;
      const len = buf.length;
      const chans = [];
      for (let c = 0; c < numCh; c++) chans.push(buf.getChannelData(c));

      const bytesPerSample = 3;
      const dataSize = len * numCh * bytesPerSample;
      const buffer = new ArrayBuffer(44 + dataSize);
      const view = new DataView(buffer);
      const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
      writeStr(0, 'RIFF');
      view.setUint32(4, 36 + dataSize, true);
      writeStr(8, 'WAVE');
      writeStr(12, 'fmt ');
      view.setUint32(16, 16, true);
      view.setUint16(20, 1, true);
      view.setUint16(22, numCh, true);
      view.setUint32(24, sr, true);
      view.setUint32(28, sr * numCh * bytesPerSample, true);
      view.setUint16(32, numCh * bytesPerSample, true);
      view.setUint16(34, 24, true);
      writeStr(36, 'data');
      view.setUint32(40, dataSize, true);

      let offset = 44;
      for (let i = 0; i < len; i++) {
        for (let c = 0; c < numCh; c++) {
          const s = Math.max(-1, Math.min(1, chans[c][i]));
          const intVal = Math.max(-8388608, Math.min(8388607, Math.round(s * 8388607)));
          view.setUint8(offset, intVal & 0xff);
          view.setUint8(offset + 1, (intVal >> 8) & 0xff);
          view.setUint8(offset + 2, (intVal >> 16) & 0xff);
          offset += 3;
        }
      }
      return new Blob([buffer], { type: 'audio/wav' });
    }

    async function bufferToBase64Wav(buf) {
      if (!buf) return '';
      const blob = bufferToWav(buf, { dither: false });
      if (typeof blob.arrayBuffer === 'function') {
        const ab = await blob.arrayBuffer();
        const bytes = new Uint8Array(ab);
        if (typeof Buffer !== 'undefined') {
          return 'data:audio/wav;base64,' + Buffer.from(bytes).toString('base64');
        }
        let binary = '';
        const len = bytes.byteLength;
        for (let i = 0; i < len; i++) {
          binary += String.fromCharCode(bytes[i]);
        }
        return 'data:audio/wav;base64,' + (typeof btoa === 'function' ? btoa(binary) : '');
      }
      return new Promise((resolve, reject) => {
        if (typeof FileReader === 'undefined') return resolve('');
        const reader = new FileReader();
        reader.onloadend = () => resolve(reader.result);
        reader.onerror = reject;
        reader.readAsDataURL(blob);
      });
    }

    function base64ToArrayBuffer(base64) {
      if (!base64 || typeof base64 !== 'string') return new ArrayBuffer(0);
      const clean = base64.replace(/^data:audio\/[a-z0-9-+.]+;base64,/, '');
      if (typeof Buffer !== 'undefined') {
        const buf = Buffer.from(clean, 'base64');
        const ab = new ArrayBuffer(buf.length);
        const view = new Uint8Array(ab);
        for (let i = 0; i < buf.length; ++i) {
          view[i] = buf[i];
        }
        return ab;
      }
      const binaryString = typeof atob === 'function' ? atob(clean) : '';
      const len = binaryString.length;
      const bytes = new Uint8Array(len);
      for (let i = 0; i < len; i++) {
        bytes[i] = binaryString.charCodeAt(i);
      }
      return bytes.buffer;
    }

    async function bufferToOpus(buf) {
      if (!buf) return null;
      let mime = '';
      if (typeof MediaRecorder !== 'undefined' && typeof MediaRecorder.isTypeSupported === 'function') {
        if (MediaRecorder.isTypeSupported('audio/webm;codecs=opus')) mime = 'audio/webm;codecs=opus';
        else if (MediaRecorder.isTypeSupported('audio/ogg;codecs=opus')) mime = 'audio/ogg;codecs=opus';
        else if (MediaRecorder.isTypeSupported('audio/webm')) mime = 'audio/webm';
      }
      if (!mime) {
        return { blob: bufferToWav(buf), extension: 'wav', mime: 'audio/wav', isFallback: true };
      }

      const ctx = ensureAudioCtx();
      if (typeof ctx.createMediaStreamDestination !== 'function') {
        return { blob: bufferToWav(buf), extension: 'wav', mime: 'audio/wav', isFallback: true };
      }
      const dest = ctx.createMediaStreamDestination();
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(dest);

      const recorder = new MediaRecorder(dest.stream, { mimeType: mime, audioBitsPerSecond: 128000 });
      const chunks = [];
      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) chunks.push(e.data);
      };

      return new Promise((resolve, reject) => {
        recorder.onstop = () => {
          const blob = new Blob(chunks, { type: mime });
          const ext = mime.includes('ogg') ? 'opus' : 'webm';
          resolve({ blob, extension: ext, mime, isFallback: false });
        };
        recorder.onerror = (e) => reject(e);
        recorder.start();
        src.start(0);
        src.onended = () => {
          setTimeout(() => {
            try { recorder.stop(); } catch (_) {}
            try { src.disconnect(); } catch (_) {}
          }, 80);
        };
      });
    }

    /* -------------------------------------------------------------
       Procedural Demo Voice Synthesis (Time-Varying Formant Articulation)
       ------------------------------------------------------------- */
    const DEMO_VOICE_CATALOG = [
      { id: 'baritone', name: 'Baritone Narrative', emoji: '🎙️', desc: 'Warm male speech phrase' },
      { id: 'alto', name: 'Alto Melodic Voice', emoji: '✨', desc: 'Bright female vocal phrase' },
      { id: 'storyteller', name: 'Expressive Storyteller', emoji: '📖', desc: 'Dynamic cadence & sibilants' },
      { id: 'whisper', name: 'Intimate Whisper', emoji: '🤫', desc: 'Aspirated breath speech' },
      { id: 'scifi', name: 'Sci-Fi Comms Check', emoji: '🛸', desc: 'Staccato technical phrase' }
    ];

    function getDemoVoices() {
      return DEMO_VOICE_CATALOG.map((v) => ({ ...v }));
    }

    function runDynamicFormantResonator(input, sr, freqArr, bw, gain = 1) {
      const n = input.length;
      const out = new Float32Array(n);
      const r = Math.exp((-Math.PI * bw) / sr);
      const a2 = r * r;
      let y1 = 0, y2 = 0;
      let smoothF = freqArr[0] || 500;
      const block = 64;

      for (let start = 0; start < n; start += block) {
        const end = Math.min(n, start + block);
        const targetF = Math.max(80, Math.min(sr * 0.45, freqArr[start] || smoothF));
        smoothF = smoothF * 0.72 + targetF * 0.28;
        const theta = (2 * Math.PI * smoothF) / sr;
        const a1 = -2 * r * Math.cos(theta);
        const b0 = (1 - r) * Math.sqrt(Math.max(1e-6, 1 - 2 * r * Math.cos(2 * theta) + a2)) * gain;

        for (let i = start; i < end; i++) {
          const y0 = b0 * input[i] - a1 * y1 - a2 * y2;
          y2 = y1;
          y1 = y0;
          out[i] = y0;
        }
      }
      return out;
    }

    function synthesizeDemoVoice(voiceType = 'baritone', opts = {}) {
      const ctx = ensureAudioCtx();
      const sr = opts.sampleRate || (ctx && ctx.sampleRate) || 48000;
      const type = DEMO_VOICE_CATALOG.some((v) => v.id === voiceType) ? voiceType : 'baritone';

      let syllables = [];
      let baseF0 = 110;
      let totalDuration = 3.6;

      if (type === 'alto') {
        baseF0 = 210;
        totalDuration = 3.7;
        syllables = [
          { dur: 0.28, f: [340, 2200, 2900], pitch: 0, c: 'l', voiced: true },
          { dur: 0.24, f: [450, 1800, 2700], pitch: 2, c: 's', voiced: true },
          { dur: 0.28, f: [380, 1100, 2400], pitch: 4, c: 't', voiced: true },
          { dur: 0.15, pause: true },
          { dur: 0.22, f: [500, 1600, 2600], pitch: 3, c: 'th', voiced: true },
          { dur: 0.32, f: [750, 1300, 2700], pitch: 5, c: 'h', voiced: true },
          { dur: 0.26, f: [450, 1200, 2500], pitch: 4, c: 'm', voiced: true },
          { dur: 0.35, f: [360, 2300, 3100], pitch: 2, c: 'n', voiced: true },
          { dur: 0.18, pause: true },
          { dur: 0.22, f: [550, 1150, 2500], pitch: 1, c: 'v', voiced: true },
          { dur: 0.55, f: [650, 1100, 2400], pitch: 0, c: 's', voiced: true }
        ];
      } else if (type === 'storyteller') {
        baseF0 = 145;
        totalDuration = 4.0;
        syllables = [
          { dur: 0.32, f: [550, 1050, 2400], pitch: 1, c: 'w', voiced: true },
          { dur: 0.26, f: [650, 1250, 2500], pitch: 3, c: 'p', voiced: true },
          { dur: 0.30, f: [500, 1100, 2400], pitch: 4, c: 'n', voiced: true },
          { dur: 0.15, pause: true },
          { dur: 0.20, f: [600, 1400, 2500], pitch: 2, c: 't', voiced: true },
          { dur: 0.38, f: [700, 1200, 2600], pitch: 5, c: 't', voiced: true },
          { dur: 0.22, f: [350, 2100, 2700], pitch: 3, c: 'n', voiced: true },
          { dur: 0.14, pause: true },
          { dur: 0.25, f: [400, 2000, 2600], pitch: 1, c: 'd', voiced: true },
          { dur: 0.30, f: [650, 1300, 2500], pitch: -1, c: 't', voiced: true },
          { dur: 0.18, pause: true },
          { dur: 0.35, f: [380, 2150, 2750], pitch: 2, c: 'r', voiced: true },
          { dur: 0.55, f: [500, 1500, 2500], pitch: 0, c: 'l', voiced: true }
        ];
      } else if (type === 'whisper') {
        baseF0 = 120;
        totalDuration = 3.5;
        syllables = [
          { dur: 0.34, f: [360, 2150, 2750], pitch: 0, c: 's', voiced: false },
          { dur: 0.28, f: [480, 1800, 2600], pitch: 1, c: 'k', voiced: false },
          { dur: 0.32, f: [380, 2000, 2700], pitch: 2, c: 'w', voiced: false },
          { dur: 0.34, f: [420, 1750, 2550], pitch: 1, c: 'p', voiced: false },
          { dur: 0.18, pause: true },
          { dur: 0.24, f: [360, 2050, 2650], pitch: 0, c: 'n', voiced: false },
          { dur: 0.24, f: [500, 1600, 2500], pitch: -1, c: 'th', voiced: false },
          { dur: 0.36, f: [650, 1400, 2600], pitch: 1, c: 'sh', voiced: false },
          { dur: 0.55, f: [480, 1050, 2350], pitch: 0, c: 'd', voiced: false }
        ];
      } else if (type === 'scifi') {
        baseF0 = 128;
        totalDuration = 3.6;
        syllables = [
          { dur: 0.28, f: [550, 1100, 2300], pitch: 0, c: 'k', voiced: true },
          { dur: 0.26, f: [600, 1150, 2400], pitch: 0, c: 'm', voiced: true },
          { dur: 0.28, f: [500, 1100, 2350], pitch: 2, c: 'n', voiced: true },
          { dur: 0.36, f: [400, 2100, 2600], pitch: 4, c: 'l', voiced: true },
          { dur: 0.20, pause: true },
          { dur: 0.26, f: [380, 2000, 2600], pitch: 2, c: 's', voiced: true },
          { dur: 0.28, f: [480, 1750, 2500], pitch: 3, c: 't', voiced: true },
          { dur: 0.30, f: [420, 2050, 2650], pitch: 2, c: 'm', voiced: true },
          { dur: 0.16, pause: true },
          { dur: 0.32, f: [460, 1950, 2600], pitch: 1, c: 'r', voiced: true },
          { dur: 0.45, f: [350, 2200, 2750], pitch: 0, c: 'd', voiced: true }
        ];
      } else {
        baseF0 = 112;
        totalDuration = 3.8;
        syllables = [
          { dur: 0.30, f: [500, 1050, 2350], pitch: 0, c: 'v', voiced: true },
          { dur: 0.28, f: [360, 2050, 2600], pitch: 1, c: 'k', voiced: true },
          { dur: 0.15, pause: true },
          { dur: 0.26, f: [320, 950, 2250], pitch: 2, c: 's', voiced: true },
          { dur: 0.24, f: [450, 1750, 2500], pitch: 3, c: 'd', voiced: true },
          { dur: 0.32, f: [500, 1050, 2300], pitch: 1, c: 'o', voiced: true },
          { dur: 0.20, pause: true },
          { dur: 0.32, f: [620, 1250, 2450], pitch: 2, c: 't', voiced: true },
          { dur: 0.30, f: [500, 1050, 2350], pitch: 1, c: 'f', voiced: true },
          { dur: 0.28, f: [400, 1150, 2300], pitch: 0, c: 'y', voiced: true },
          { dur: 0.55, f: [480, 1100, 2400], pitch: -1, c: 'v', voiced: true }
        ];
      }

      const totalFrames = Math.floor(totalDuration * sr);
      const excitation = new Float32Array(totalFrames);
      const f1Target = new Float32Array(totalFrames);
      const f2Target = new Float32Array(totalFrames);
      const f3Target = new Float32Array(totalFrames);
      const ampEnvelope = new Float32Array(totalFrames);

      let currentFrame = Math.floor(0.1 * sr);
      let phase = 0;

      for (const syl of syllables) {
        const sylFrames = Math.floor(syl.dur * sr);
        if (syl.pause) {
          currentFrame += sylFrames;
          continue;
        }

        const isVoiced = syl.voiced !== false;
        const targetPitchHz = baseF0 * Math.pow(2, (syl.pitch || 0) / 12);
        const [f1, f2, f3] = syl.f || [500, 1500, 2500];

        for (let i = 0; i < sylFrames && (currentFrame + i) < totalFrames; i++) {
          const idx = currentFrame + i;
          const pos = i / sylFrames;

          let env = 1;
          if (pos < 0.15) env = pos / 0.15;
          else if (pos > 0.8) env = (1 - pos) / 0.2;
          ampEnvelope[idx] = env;

          f1Target[idx] = f1;
          f2Target[idx] = f2;
          f3Target[idx] = f3;

          if (isVoiced) {
            const vibrato = Math.sin(2 * Math.PI * 5.2 * (idx / sr)) * 0.015;
            const pitchInc = (targetPitchHz * (1 + vibrato)) / sr;
            phase += pitchInc;
            if (phase >= 1) phase -= 1;

            let pulse = 0;
            if (phase < 0.4) {
              const t = phase / 0.4;
              pulse = 3 * t * t - 2 * t * t * t;
            } else if (phase < 0.55) {
              pulse = 1 - (phase - 0.4) / 0.15;
            } else {
              pulse = 0;
            }
            const breath = (Math.random() * 2 - 1) * 0.05;
            excitation[idx] = (pulse * 2 - 1) * 0.8 + breath;
          } else {
            excitation[idx] = (Math.random() * 2 - 1) * 0.75;
          }

          if (pos < 0.08 && syl.c) {
            if (syl.c === 's' || syl.c === 'sh') {
              excitation[idx] += (Math.random() * 2 - 1) * 0.6;
            } else if (syl.c === 't' || syl.c === 'k' || syl.c === 'p') {
              excitation[idx] += Math.sin(2 * Math.PI * 2200 * pos) * (1 - pos / 0.08) * 0.5;
            }
          }
        }
        currentFrame += sylFrames;
      }

      let lastF1 = 500, lastF2 = 1500, lastF3 = 2500;
      for (let i = 0; i < totalFrames; i++) {
        if (f1Target[i] > 0) lastF1 = f1Target[i]; else f1Target[i] = lastF1;
        if (f2Target[i] > 0) lastF2 = f2Target[i]; else f2Target[i] = lastF2;
        if (f3Target[i] > 0) lastF3 = f3Target[i]; else f3Target[i] = lastF3;
      }

      const res1 = runDynamicFormantResonator(excitation, sr, f1Target, 75, 1.2);
      const res2 = runDynamicFormantResonator(excitation, sr, f2Target, 105, 0.78);
      const res3 = runDynamicFormantResonator(excitation, sr, f3Target, 145, 0.45);

      const out = ctx.createBuffer(1, totalFrames, sr);
      const dest = out.getChannelData(0);

      let peak = 0;
      for (let i = 0; i < totalFrames; i++) {
        const raw = (res1[i] + res2[i] + res3[i]) * ampEnvelope[i];
        dest[i] = raw;
        const absVal = Math.abs(raw);
        if (absVal > peak) peak = absVal;
      }

      if (peak > 1e-6) {
        const normGain = 0.92 / peak;
        for (let i = 0; i < totalFrames; i++) dest[i] *= normGain;
      }

      return out;
    }

    /* -------------------------------------------------------------
       Background Ambience & Soundscape Generator + Auto-Ducker
       ------------------------------------------------------------- */
    const AMBIENCE_SCENES = [
      { id: 'none', name: 'Off (No Soundscape)', emoji: '🔇', desc: 'Silence' },
      { id: 'vinyl', name: 'Vinyl & Tape Crackle', emoji: '💿', desc: 'Warm 60Hz hum and authentic dust clicks' },
      { id: 'rain', name: 'Rain & Distant Thunder', emoji: '🌧️', desc: 'Smooth rainfall and rolling sub rumbles' },
      { id: 'starship', name: 'Starship Bridge Hum', emoji: '🛸', desc: 'Deep reactor drone and air ventilation' },
      { id: 'static', name: 'Radio Telemetry Static', emoji: '📻', desc: 'AM shortwave hiss with drifting whistles' },
      { id: 'dungeon', name: 'Dungeon Cavern Wind', emoji: '🏰', desc: 'Resonant stone howl and droplet pings' },
      { id: 'cyberpunk', name: 'Cyberpunk Neon Rain', emoji: '🌆', desc: 'Heavy street downpour and synth pad bed' },
      { id: 'campfire', name: 'Campfire Crackles', emoji: '🔥', desc: 'Wood snaps, popping sparks and draft roar' }
    ];

    function getAmbienceScenes() {
      return AMBIENCE_SCENES.map((s) => ({ ...s }));
    }

    function generateSoundscapeTrack(sceneId, numFrames, sr, toneDb = 0) {
      const out = new Float32Array(numFrames);
      if (!sceneId || sceneId === 'none') return out;

      if (sceneId === 'vinyl') {
        let humPhase = 0;
        const humInc = 60 / sr;
        for (let i = 0; i < numFrames; i++) {
          humPhase += humInc;
          const hum = Math.sin(2 * Math.PI * humPhase) * 0.08;
          const hiss = (Math.random() * 2 - 1) * 0.04;
          const pop = Math.random() < 0.0018 ? (Math.random() * 2 - 1) * 0.55 : 0;
          out[i] = hum + hiss + pop;
        }
      } else if (sceneId === 'rain') {
        let b0 = 0, b1 = 0, b2 = 0;
        let thunderPhase = 0;
        for (let i = 0; i < numFrames; i++) {
          const white = Math.random() * 2 - 1;
          b0 = 0.99765 * b0 + white * 0.0990460;
          b1 = 0.96300 * b1 + white * 0.2965164;
          b2 = 0.57000 * b2 + white * 1.0526913;
          const rain = (b0 + b1 + b2 + white * 0.5362) * 0.08;

          const t = i / sr;
          const thunderEnv = Math.max(0, Math.sin(t * 0.45) * Math.sin(t * 1.8));
          thunderPhase += 55 / sr;
          const thunder = Math.sin(2 * Math.PI * thunderPhase) * thunderEnv * 0.18;
          out[i] = rain + thunder;
        }
      } else if (sceneId === 'starship') {
        let p1 = 0, p2 = 0, p3 = 0;
        let noiseFilter = 0;
        for (let i = 0; i < numFrames; i++) {
          p1 += 42 / sr;
          p2 += 84 / sr;
          p3 += 126 / sr;
          const drone = Math.sin(2 * Math.PI * p1) * 0.12 + Math.sin(2 * Math.PI * p2) * 0.06 + Math.sin(2 * Math.PI * p3) * 0.03;
          const white = Math.random() * 2 - 1;
          noiseFilter = noiseFilter * 0.94 + white * 0.06;
          out[i] = drone + noiseFilter * 0.14;
        }
      } else if (sceneId === 'static') {
        let tonePhase = 0;
        let b0 = 0, b1 = 0;
        for (let i = 0; i < numFrames; i++) {
          const t = i / sr;
          const driftFreq = 1150 + Math.sin(t * 0.8) * 220;
          tonePhase += driftFreq / sr;
          const whistle = Math.sin(2 * Math.PI * tonePhase) * 0.04;
          const white = Math.random() * 2 - 1;
          b0 = b0 * 0.85 + white * 0.15;
          b1 = b1 * 0.85 + b0 * 0.15;
          out[i] = (b1 * 0.4) + whistle;
        }
      } else if (sceneId === 'dungeon') {
        let windFilter = 0;
        let dropDecay = 0;
        let dropFreq = 1800;
        let dropPhase = 0;
        for (let i = 0; i < numFrames; i++) {
          const t = i / sr;
          const sweep = 0.92 + Math.sin(t * 0.35) * 0.04;
          const white = Math.random() * 2 - 1;
          windFilter = windFilter * sweep + white * (1 - sweep);

          if (Math.random() < 0.0004 && dropDecay <= 0.01) {
            dropDecay = 0.45;
            dropFreq = 1400 + Math.random() * 800;
          }
          let ping = 0;
          if (dropDecay > 0.001) {
            dropPhase += dropFreq / sr;
            ping = Math.sin(2 * Math.PI * dropPhase) * dropDecay * 0.2;
            dropDecay *= 0.9992;
          }
          out[i] = (windFilter * 0.22) + ping;
        }
      } else if (sceneId === 'cyberpunk') {
        let padPhase1 = 0, padPhase2 = 0;
        let noiseF = 0;
        for (let i = 0; i < numFrames; i++) {
          padPhase1 += 65 / sr;
          padPhase2 += 97.5 / sr;
          const pad = Math.sin(2 * Math.PI * padPhase1) * 0.1 + Math.sin(2 * Math.PI * padPhase2) * 0.07;
          const white = Math.random() * 2 - 1;
          noiseF = noiseF * 0.92 + white * 0.08;
          out[i] = pad + (noiseF * 0.25);
        }
      } else if (sceneId === 'campfire') {
        let roar = 0;
        for (let i = 0; i < numFrames; i++) {
          const white = Math.random() * 2 - 1;
          roar = roar * 0.96 + white * 0.04;
          const snap = Math.random() < 0.006 ? (Math.random() * 2 - 1) * 0.45 : 0;
          out[i] = (roar * 0.22) + snap;
        }
      }

      if (Math.abs(toneDb) > 0.1) {
        const toneGain = dbToLin(toneDb);
        let y1 = 0;
        for (let i = 0; i < numFrames; i++) {
          if (toneDb > 0) {
            const hp = out[i] - y1;
            y1 = y1 * 0.9 + out[i] * 0.1;
            out[i] = out[i] + hp * (toneGain - 1) * 0.5;
          } else {
            y1 = y1 * 0.85 + out[i] * 0.15;
            out[i] = y1 * toneGain + out[i] * (1 - toneGain * 0.5);
          }
        }
      }

      return out;
    }

    function applyAmbienceSoundscape(voiceBuf, fx, opts = {}) {
      if (!voiceBuf) return voiceBuf;
      const sceneId = fx.ambiencePreset || 'none';
      const mix = Number(fx.ambienceMix) || 0;
      if (sceneId === 'none' || mix <= 0.001) return voiceBuf;

      const duckAmount = clampNum(fx.ambienceDuck != null ? fx.ambienceDuck : 0.55, 0, 1, 0.55);
      const toneDb = clampNum(fx.ambienceTone != null ? fx.ambienceTone : 0, -12, 12, 0);

      const ctx = ensureAudioCtx();
      const sr = voiceBuf.sampleRate;
      const n = voiceBuf.length;
      const numCh = voiceBuf.numberOfChannels;
      const out = ctx.createBuffer(numCh, n, sr);

      const attackCoeff = Math.exp(-1 / (0.008 * sr));
      const releaseCoeff = Math.exp(-1 / (0.28 * sr));

      const voiceCh0 = voiceBuf.getChannelData(0);
      const voiceCh1 = numCh > 1 ? voiceBuf.getChannelData(1) : null;
      const duckGains = new Float32Array(n);
      let voiceEnv = 0;
      for (let i = 0; i < n; i++) {
        let absV = Math.abs(voiceCh0[i]);
        if (voiceCh1) {
          const a1 = Math.abs(voiceCh1[i]);
          if (a1 > absV) absV = a1;
        }
        if (absV > voiceEnv) {
          voiceEnv = attackCoeff * voiceEnv + (1 - attackCoeff) * absV;
        } else {
          voiceEnv = releaseCoeff * voiceEnv + (1 - releaseCoeff) * absV;
        }
        const speechActivity = Math.min(1, voiceEnv * 3.5);
        duckGains[i] = 1 - (speechActivity * duckAmount * 0.85);
      }

      let peak = 0;
      for (let c = 0; c < numCh; c++) {
        const soundscape = generateSoundscapeTrack(sceneId, n, sr, toneDb);
        const voiceSrc = voiceBuf.getChannelData(c);
        const dest = out.getChannelData(c);
        for (let i = 0; i < n; i++) {
          const blended = voiceSrc[i] + soundscape[i] * mix * duckGains[i];
          dest[i] = blended;
          const a = Math.abs(blended);
          if (a > peak) peak = a;
        }
      }

      if (peak > 0.95) {
        const limiter = 0.95 / peak;
        for (let c = 0; c < numCh; c++) {
          const dest = out.getChannelData(c);
          for (let i = 0; i < n; i++) dest[i] *= limiter;
        }
      }

      return out;
    }

    return {
      cloneBuffer,
      removeDcOffset,
      concatBuffersWithCrossfade,
      toMonoBuffer,
      applyBufferGain,
      normalizeRecordingBuffer,
      peakOf,
      applyPeakLimiter,
      applyLookaheadLimiter,
      reverseBuffer,
      findZeroCrossing,
      trimBuffer,
      cutBufferRegion,
      trimSilence,
      estimateSpeakerPitch,
      resolveGenderTransform,
      estimateNoiseFloorDb,
      applySpectralDenoiser,
      applyVocalClarity,
      applyBreathinessLayer,
      applyNoiseGate,
      applyHumNotch,
      applyDeEsser,
      applyFades,
      applyFadesAndCrush,
      pitchShiftKeepLength,
      pitchShiftPhaseVocoder,
      pitchShiftGranular,
      applyHarmonizer,
      applyVocoder,
      computeLUFS,
      normalizeToLUFS,
      buildPeakPyramid,
      buildFxChain,
      getDemoVoices,
      synthesizeDemoVoice,
      getAmbienceScenes,
      generateSoundscapeTrack,
      applyAmbienceSoundscape,
      bufferToWav,
      bufferToWav24,
      bufferToOpus,
      bufferToBase64Wav,
      base64ToArrayBuffer
    };
  }

  root.VoxFx = { createFxEngine, fftRadix2, softClipSample, computeTruePeakOfChannel };
})(typeof window !== 'undefined' ? window : (typeof self !== 'undefined' ? self : globalThis));
