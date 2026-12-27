/**
 * Acoustic features for lip-sync, shared by the trainer (Node) and the live
 * AudioWorklet so both see exactly the same numbers.
 *
 * Each hop: 32 ms Hann window -> power spectrum -> log energy in mel bands,
 * with the frame's mean removed so the shape of the sound is separated from
 * how loud it is. Bands are defined in Hz, so any sample rate >= 16 kHz works.
 */
export const BANDS = 22;
const MIN_HZ = 90;
const MAX_HZ = 7200;
const WINDOW_SECONDS = 0.032;
export const HOP_SECONDS = 0.01;

const toMel = (hz: number) => 2595 * Math.log10(1 + hz / 700);
const toHz = (mel: number) => 700 * (10 ** (mel / 2595) - 1);

export class VisemeFeatures {
  readonly windowSize: number;
  readonly features = new Float32Array(BANDS);
  /** Loudness of the latest frame, in dB relative to full scale. */
  db = -100;

  private readonly n: number;
  private readonly window: Float32Array;
  private readonly re: Float32Array;
  private readonly im: Float32Array;
  private readonly cos: Float32Array;
  private readonly sin: Float32Array;
  private readonly bands: { from: number; weights: Float32Array }[] = [];

  constructor(sampleRate: number) {
    this.windowSize = Math.round(sampleRate * WINDOW_SECONDS);
    this.n = 2 ** Math.ceil(Math.log2(this.windowSize));
    this.window = Float32Array.from(
      { length: this.windowSize },
      (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (this.windowSize - 1)),
    );
    this.re = new Float32Array(this.n);
    this.im = new Float32Array(this.n);
    this.cos = Float32Array.from({ length: this.n / 2 }, (_, i) => Math.cos((2 * Math.PI * i) / this.n));
    this.sin = Float32Array.from({ length: this.n / 2 }, (_, i) => Math.sin((2 * Math.PI * i) / this.n));

    const lo = toMel(MIN_HZ);
    const step = (toMel(MAX_HZ) - lo) / (BANDS + 1);
    const binHz = sampleRate / this.n;
    for (let b = 0; b < BANDS; b++) {
      const [left, mid, right] = [0, 1, 2].map((k) => toHz(lo + (b + k) * step)) as [number, number, number];
      const from = Math.max(1, Math.floor(left / binHz));
      const to = Math.min(this.n / 2 - 1, Math.ceil(right / binHz));
      const weights = new Float32Array(to - from + 1);
      let sum = 0;
      for (let i = from; i <= to; i++) {
        const hz = i * binHz;
        const w = Math.max(0, hz <= mid ? (hz - left) / (mid - left) : (right - hz) / (right - mid));
        weights[i - from] = w;
        sum += w;
      }
      for (let i = 0; i < weights.length; i++) weights[i]! /= sum || 1;
      this.bands.push({ from, weights });
    }
  }

  /** `read(i)` returns sample i of the window, oldest first. */
  compute(read: (i: number) => number): Float32Array {
    const { n, re, im } = this;
    re.fill(0);
    im.fill(0);
    let energy = 0;
    for (let i = 0; i < this.windowSize; i++) {
      const s = read(i);
      energy += s * s;
      re[i] = s * this.window[i]!;
    }
    this.db = 10 * Math.log10(energy / this.windowSize + 1e-10);
    this.fft();

    let mean = 0;
    for (let b = 0; b < BANDS; b++) {
      const { from, weights } = this.bands[b]!;
      let p = 0;
      for (let i = 0; i < weights.length; i++) {
        const k = from + i;
        p += weights[i]! * (re[k]! * re[k]! + im[k]! * im[k]!);
      }
      // The floor sits ~55 dB under a loud frame, hiding codec noise.
      const v = Math.log10(p / n + 1e-7);
      this.features[b] = v;
      mean += v / BANDS;
    }
    for (let b = 0; b < BANDS; b++) this.features[b]! -= mean;
    return this.features;
  }

  private fft() {
    const { n, re, im, cos, sin } = this;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) {
        [re[i], re[j]] = [re[j]!, re[i]!];
        [im[i], im[j]] = [im[j]!, im[i]!];
      }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const half = len >> 1;
      const stride = n / len;
      for (let i = 0; i < n; i += len) {
        for (let k = 0; k < half; k++) {
          const c = cos[k * stride]!;
          const s = sin[k * stride]!;
          const a = i + k;
          const b = a + half;
          const xr = re[b]! * c + im[b]! * s;
          const xi = im[b]! * c - re[b]! * s;
          re[b] = re[a]! - xr;
          im[b] = im[a]! - xi;
          re[a]! += xr;
          im[a]! += xi;
        }
      }
    }
  }
}
