import { HOP_SECONDS } from "./viseme-features.ts";

const VOWELS = ["A", "I", "U", "E", "O"] as const;
export type Vowel = (typeof VOWELS)[number];

/**
 * What the mouth does for each sound, as a mix of the avatar's five vowel
 * shapes. Order matches `classes` in viseme-model.json. M (also P and B) is
 * lips together, which is the one shape people notice when it's missing.
 */
const SHAPES: Record<Vowel, number>[] = [
  /* A */ { A: 0.85, I: 0, U: 0, E: 0.05, O: 0 },
  /* E */ { A: 0.12, I: 0.1, U: 0, E: 0.68, O: 0 },
  /* I */ { A: 0.06, I: 0.55, U: 0, E: 0.26, O: 0 },
  /* O */ { A: 0.12, I: 0, U: 0, E: 0, O: 0.72 },
  /* U */ { A: 0.04, I: 0, U: 0.72, E: 0, O: 0.14 },
  /* M */ { A: 0, I: 0, U: 0, E: 0, O: 0 },
  /* N */ { A: 0.14, I: 0.14, U: 0, E: 0.3, O: 0 },
  /* S */ { A: 0, I: 0.4, U: 0.04, E: 0.16, O: 0 },
  /* F */ { A: 0.04, I: 0.12, U: 0.22, E: 0, O: 0 },
];
const M = 5;

/** Loudness range, below the loudest recent moment, that opens the mouth. */
const RANGE_DB = 32;
const QUIETEST_PEAK_DB = -34;
const PEAK_FALL_DB_PER_S = 2.5;

const OPENING_S = 0.02;
const CLOSING_S = 0.045;
const LIPS_TOGETHER_S = 0.012;

/** Above 1, favours the likeliest sound over an average of several, which looks like mumbling. */
const DECISIVENESS = 1.7;

const ease = (seconds: number) => 1 - Math.exp(-HOP_SECONDS / seconds);
const clamp01 = (x: number) => Math.min(1, Math.max(0, x));

/** Turns the analysis of her voice into mouth shapes, one 10 ms frame at a time. */
export class Mouth {
  readonly shape: Record<Vowel, number> = { A: 0, I: 0, U: 0, E: 0, O: 0 };
  /** How loud she is relative to her own recent peak, 0 to 1. */
  level = 0;
  speaking = false;

  private peak = QUIETEST_PEAK_DB;
  private quietFor = 1;
  private readonly odds = new Float32Array(SHAPES.length);

  hear(frame: Float32Array): void {
    const db = frame[1]!;
    this.peak = Math.max(QUIETEST_PEAK_DB, db, this.peak - PEAK_FALL_DB_PER_S * HOP_SECONDS);
    const target = clamp01((db - (this.peak - RANGE_DB)) / RANGE_DB);
    this.level += (target - this.level) * ease(target > this.level ? OPENING_S : CLOSING_S);

    this.quietFor = target > 0.12 ? 0 : this.quietFor + HOP_SECONDS;
    if (this.level > 0.2) this.speaking = true;
    else if (this.quietFor > 0.28) this.speaking = false;

    let total = 0;
    for (let c = 0; c < SHAPES.length; c++) total += this.odds[c] = frame[2 + c]! ** DECISIVENESS;

    // Syllables open the mouth and the gaps between them close it.
    const size = target < 0.1 ? 0 : 0.25 + 0.95 * target ** 1.5;
    const lipsTogether = frame[2 + M]! > 0.5;
    for (const vowel of VOWELS) {
      let want = 0;
      for (let c = 0; c < SHAPES.length; c++) want += (this.odds[c]! / total) * SHAPES[c]![vowel];
      want *= size;
      const now = this.shape[vowel];
      this.shape[vowel] = now + (want - now) * ease(want > now ? OPENING_S : lipsTogether ? LIPS_TOGETHER_S : CLOSING_S);
    }
  }

  /** How far the jaw is open overall. */
  get open(): number {
    const { A, I, U, E, O } = this.shape;
    return clamp01(A + 0.35 * I + 0.45 * U + 0.75 * E + 0.85 * O);
  }

  rest(): void {
    for (const vowel of VOWELS) this.shape[vowel] = 0;
    this.level = 0;
    this.speaking = false;
  }
}
