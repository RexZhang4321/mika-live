import type OpenAI from "openai";
import type { DecisionCreateParams } from "openai/resources/decisions";
import type { Cue } from "../shared/protocol.ts";
import type { Turn, Turns } from "../shared/turns.ts";

const MODEL = "gpt-6-luna";
const DOLLARS_PER_TOKEN = 0.1 / 1e6;
const LINES = 5;
const WORDS_PER_LINE = 45;
const MIN_GAP_MS = 170;
const MAX_AT_ONCE = 2;

const EMOTIONS = ["neutral", "happy", "amused", "surprised", "concerned", "sad", "thinking"];
const GESTURES = ["none", "nod", "shake", "tilt", "lean_in", "laugh"];

const questions = (when: string): DecisionCreateParams["questions"] => [
  {
    type: "choice",
    name: "emotion",
    instructions: `Pick the facial expression Mika shows ${when}.`,
    choices: EMOTIONS.map((value) => ({ value })),
  },
  {
    type: "choice",
    name: "gesture",
    instructions: `Pick the head or body gesture that fits ${when}. Prefer none.`,
    choices: GESTURES.map((value) => ({ value })),
  },
];
const QUESTIONS = {
  you: questions("while listening to her friend's latest words"),
  mika: questions("while saying her own latest words"),
};

/**
 * Reads the room. After every few words, from either side, it asks a small fast
 * model what Mika's face and body would be doing, about 150 ms behind the talk.
 *
 * gpt-live can do this itself with transcript triggers, but each one re-reads
 * the whole call at full price. Ten minutes in, her expressions would cost more
 * than her voice. This only looks at the last few lines, so it stays under a
 * cent a minute however long you talk.
 */
export class Acting {
  dollars = 0;
  private readonly openai: OpenAI;
  private readonly turns: Turns;
  private readonly onCue: (cue: Cue) => void;
  private latest?: Turn["who"];
  private running = 0;
  private started = 0;
  private shown = 0;
  private lastAt = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;

  constructor(openai: OpenAI, turns: Turns, onCue: (cue: Cue) => void) {
    this.openai = openai;
    this.turns = turns;
    this.onCue = onCue;
  }

  /** Call when someone says something new. */
  hear(who: Turn["who"]): void {
    this.latest = who;
    if (this.timer || this.stopped) return;
    this.timer = setTimeout(() => void this.read(), Math.max(0, this.lastAt + MIN_GAP_MS - Date.now()));
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  private async read(): Promise<void> {
    this.timer = undefined;
    // When both slots are busy, the next one to finish picks up the newest words.
    if (!this.latest || this.running >= MAX_AT_ONCE || this.stopped) return;
    const who = this.latest;
    this.latest = undefined;
    this.running++;
    this.lastAt = Date.now();
    const turn = ++this.started;
    try {
      const { answers, usage } = await this.openai.decisions.create(
        { model: MODEL, input: `A video call between Mika and her friend, up to the word being spoken now.\n\n${this.recent()}`, questions: QUESTIONS[who] },
        { maxRetries: 0, timeout: 2_000 },
      );
      this.dollars += usage.input_tokens * DOLLARS_PER_TOKEN;
      if (turn < this.shown || this.stopped) return;
      this.shown = turn;
      const cue: Cue = { emotion: {}, gesture: {} };
      for (const answer of answers) {
        if (answer.type !== "choice" || (answer.name !== "emotion" && answer.name !== "gesture")) continue;
        for (const { value, probability } of answer.probabilities) cue[answer.name][String(value)] = probability;
      }
      this.onCue(cue);
    } catch {
      // A missed beat. Her face keeps its last expression and the next words try again.
    } finally {
      this.running--;
      if (this.latest) this.hear(this.latest);
    }
  }

  private recent(): string {
    return this.turns.all
      .slice(-LINES)
      .sort((a, b) => a.end - b.end)
      .map(({ who, text }) => `${who === "you" ? "Friend" : "Mika"}: ${text.split(" ").slice(-WORDS_PER_LINE).join(" ")}`)
      .join("\n");
  }
}
