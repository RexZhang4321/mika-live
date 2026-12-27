/**
 * Trains the tiny lip-sync classifier in src/avatar/viseme-model.json.
 *
 *   node scripts/train-visemes.ts <clips.json>
 *
 * <clips.json> lists { voice, label, file } for WAVs of sustained sounds (vowels,
 * hums, hisses) spoken by several text-to-speech voices. Sustained sounds
 * label themselves: every loud frame of an "aaaah" clip is an A.
 *
 * You don't need this to run the app, which ships with the resulting weights.
 * The recordings aren't in this repository, so to retrain, make your own.
 */
import fs from "node:fs";
import { BANDS, HOP_SECONDS, VisemeFeatures } from "../src/avatar/viseme-features.ts";

const CLASSES = ["A", "E", "I", "O", "U", "M", "N", "S", "F"] as const;
const LABEL_OF: Record<string, (typeof CLASSES)[number]> = { O2: "O", SH: "S" };
const HIDDEN = 20;

interface Clip { voice: string; label: string; file: string }
interface Frame { voice: string; clip: number; y: number; x: Float32Array }
export interface VisemeModel { classes: string[]; hidden: number; w1: number[]; b1: number[]; w2: number[]; b2: number[] }

function readWav(file: string) {
  const b = fs.readFileSync(file);
  let sampleRate = 24000;
  for (let o = 12; o < b.length; ) {
    const id = b.toString("latin1", o, o + 4);
    const size = Math.min(b.readUInt32LE(o + 4), b.length - o - 8);
    if (id === "fmt ") sampleRate = b.readUInt32LE(o + 12);
    if (id === "data") {
      const samples = new Float32Array(size >> 1);
      for (let i = 0; i < samples.length; i++) samples[i] = b.readInt16LE(o + 8 + i * 2) / 32768;
      return { samples, sampleRate };
    }
    o += 8 + size + (size & 1);
  }
  throw new Error(`No audio in ${file}`);
}

function framesOf(clip: Clip, index: number): Frame[] {
  const { samples, sampleRate } = readWav(clip.file);
  const fx = new VisemeFeatures(sampleRate);
  const hop = Math.round(sampleRate * HOP_SECONDS);
  const all: { db: number; x: Float32Array }[] = [];
  for (let at = 0; at + fx.windowSize <= samples.length; at += hop) {
    const x = fx.compute((i) => samples[at + i]!).slice();
    all.push({ db: fx.db, x });
  }
  const peak = Math.max(...all.map((f) => f.db));
  const y = CLASSES.indexOf(LABEL_OF[clip.label] ?? (clip.label as (typeof CLASSES)[number]));
  return all.filter((f) => f.db > peak - 16).map((f) => ({ voice: clip.voice, clip: index, y, x: f.x }));
}

let seed = 7;
const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
const gauss = () => Math.sqrt(-2 * Math.log(rand() + 1e-9)) * Math.cos(2 * Math.PI * rand());

function train(frames: Frame[], steps: number) {
  const C = CLASSES.length;
  const sizes = [BANDS * HIDDEN, HIDDEN, HIDDEN * C, C];
  const params = sizes.map((n, k) => Float64Array.from({ length: n }, () => (k % 2 ? 0 : gauss() * 0.15)));
  const m = sizes.map((n) => new Float64Array(n));
  const v = sizes.map((n) => new Float64Array(n));
  // Sample evenly by class, then by clip, so long clips don't dominate.
  const byClass = CLASSES.map((_, y) => [...Map.groupBy(frames.filter((f) => f.y === y), (f) => f.clip).values()]);
  const x = new Float64Array(BANDS);
  const h = new Float64Array(HIDDEN);
  const p = new Float64Array(C);
  for (let step = 1; step <= steps; step++) {
    const grads = sizes.map((n) => new Float64Array(n));
    const batch = 48;
    for (let b = 0; b < batch; b++) {
      const y = b % C;
      const clips = byClass[y]!;
      const clip = clips[Math.floor(rand() * clips.length)]!;
      const f = clip[Math.floor(rand() * clip.length)]!;
      // Jitter stands in for codec colour, mics and voices we haven't heard.
      const tilt = gauss() * 0.25;
      for (let i = 0; i < BANDS; i++) x[i] = f.x[i]! + gauss() * 0.16 + tilt * (i / BANDS - 0.5);
      forward(params as unknown as number[][], x, h, p);
      for (let c = 0; c < C; c++) {
        const e = (p[c]! - (c === y ? 1 : 0)) / batch;
        grads[3]![c]! += e;
        for (let j = 0; j < HIDDEN; j++) grads[2]![c * HIDDEN + j]! += e * h[j]!;
      }
      for (let j = 0; j < HIDDEN; j++) {
        let e = 0;
        for (let c = 0; c < C; c++) e += (p[c]! - (c === y ? 1 : 0)) * params[2]![c * HIDDEN + j]!;
        e *= (1 - h[j]! * h[j]!) / batch;
        grads[1]![j]! += e;
        for (let i = 0; i < BANDS; i++) grads[0]![j * BANDS + i]! += e * x[i]!;
      }
    }
    const lr = 0.012 * Math.min(1, 2 * (1 - step / (steps + 1)));
    params.forEach((w, k) => {
      for (let i = 0; i < w.length; i++) {
        const g = grads[k]![i]! + (k % 2 ? 0 : 2e-4 * w[i]!);
        m[k]![i] = 0.9 * m[k]![i]! + 0.1 * g;
        v[k]![i] = 0.999 * v[k]![i]! + 0.001 * g * g;
        w[i]! -= (lr * (m[k]![i]! / (1 - 0.9 ** step))) / (Math.sqrt(v[k]![i]! / (1 - 0.999 ** step)) + 1e-8);
      }
    });
  }
  return params as unknown as number[][];
}

function forward([w1, b1, w2, b2]: number[][], x: ArrayLike<number>, h: Float64Array, p: Float64Array) {
  for (let j = 0; j < HIDDEN; j++) {
    let s = b1![j]!;
    for (let i = 0; i < BANDS; i++) s += w1![j * BANDS + i]! * x[i]!;
    h[j] = Math.tanh(s);
  }
  let max = -Infinity;
  for (let c = 0; c < p.length; c++) {
    let s = b2![c]!;
    for (let j = 0; j < HIDDEN; j++) s += w2![c * HIDDEN + j]! * h[j]!;
    p[c] = s;
    max = Math.max(max, s);
  }
  let z = 0;
  for (let c = 0; c < p.length; c++) z += p[c] = Math.exp(p[c]! - max);
  for (let c = 0; c < p.length; c++) p[c]! /= z;
}

function confusion(params: number[][], frames: Frame[]) {
  const C = CLASSES.length;
  const table = Array.from({ length: C }, () => new Array<number>(C).fill(0));
  const h = new Float64Array(HIDDEN);
  const p = new Float64Array(C);
  for (const f of frames) {
    forward(params, f.x, h, p);
    table[f.y]![p.indexOf(Math.max(...p))]!++;
  }
  return table.map((row) => { const n = row.reduce((a, b) => a + b, 0) || 1; return row.map((c) => c / n); });
}

const clips: Clip[] = JSON.parse(fs.readFileSync(process.argv[2]!, "utf8"));
let frames = clips.flatMap(framesOf);
console.log(`${clips.length} clips, ${frames.length} frames`);

// Some clips won't be what was asked for (a voice may read letters aloud).
// Drop clips that a first pass, trained on every OTHER voice, can't recognise.
const voices = [...new Set(clips.map((c) => c.voice))];
const steps = Number(process.env.STEPS ?? 1500);
const good = new Set<number>();
for (const voice of voices) {
  const params = train(frames.filter((f) => f.voice !== voice), steps / 3);
  for (const [clip, fs_] of Map.groupBy(frames.filter((f) => f.voice === voice), (f) => f.clip)) {
    const share = confusion(params, fs_)[fs_[0]!.y]![fs_[0]!.y]!;
    if (share >= 0.3) good.add(clip);
    else console.log(`  dropped ${voice}/${clips[clip]!.label} (only ${(share * 100).toFixed(0)}% recognisable)`);
  }
}
frames = frames.filter((f) => good.has(f.clip));

console.log("\nHeld-out accuracy (voice never seen in training):");
const total = CLASSES.map(() => new Array<number>(CLASSES.length).fill(0));
for (const voice of voices) {
  const table = confusion(train(frames.filter((f) => f.voice !== voice), steps), frames.filter((f) => f.voice === voice));
  table.forEach((row, y) => row.forEach((v, c) => (total[y]![c]! += v / voices.length)));
  const present = table.map((r, y) => ({ s: r[y]!, n: r.reduce((a, b) => a + b, 0) })).filter((r) => r.n > 0);
  console.log(`  ${voice.padEnd(8)} ${((present.reduce((a, r) => a + r.s, 0) / present.length) * 100).toFixed(0)}%`);
}
console.log("\nrows = truth, columns = heard as\n     " + CLASSES.map((c) => c.padStart(4)).join(""));
total.forEach((row, y) => { const n = row.reduce((a, b) => a + b, 0) || 1; console.log(`  ${CLASSES[y]}  ` + row.map((v) => String(Math.round((v / n) * 100)).padStart(4)).join("")); });

const [w1, b1, w2, b2] = train(frames, steps * 2).map((w) => Array.from(w, (n) => Number(n.toFixed(4))));
const model: VisemeModel = { classes: [...CLASSES], hidden: HIDDEN, w1: w1!, b1: b1!, w2: w2!, b2: b2! };
fs.writeFileSync(new URL("../src/avatar/viseme-model.json", import.meta.url), JSON.stringify(model));
console.log("\nWrote src/avatar/viseme-model.json");
