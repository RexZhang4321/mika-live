/**
 * Groups word-by-word transcript deltas into turns.
 *
 * In a full-duplex call the two transcripts overlap: a "mm-hm" lands in the
 * middle of your sentence. So each speaker has their own lane, and a new turn
 * starts only after that speaker has been quiet for a while.
 */
export interface Turn {
  id: number;
  who: "you" | "mika";
  text: string;
  /** How many times they've laughed so far. */
  laughs: number;
  /** Milliseconds on the call's timeline. */
  start: number;
  end: number;
}

const NEW_TURN_AFTER_MS = 1600;

export class Turns {
  readonly all: Turn[] = [];
  private readonly latest: Partial<Record<Turn["who"], { turn: Turn; raw: string }>> = {};

  add(who: Turn["who"], delta: string, start: number, end: number): Turn | undefined {
    const current = this.latest[who];
    if (current && start - current.turn.end < NEW_TURN_AFTER_MS) {
      // Sentences with a pause between them arrive without the space.
      if (start > current.turn.end && /[.!?…]$/.test(current.raw) && /^\p{L}/u.test(delta)) current.raw += " ";
      current.raw += delta;
      current.turn.text = tidy(current.raw);
      current.turn.laughs = laughs(current.raw);
      current.turn.end = end;
      return current.turn;
    }
    if (!delta.trim()) return current?.turn;
    const turn = { id: this.all.length + 1, who, text: tidy(delta), laughs: laughs(delta), start, end };
    this.all.push(turn);
    this.latest[who] = { turn, raw: delta };
    return turn;
  }

  /** Adds a message you typed. Whatever you say next starts a new turn. */
  type(text: string, at: number): Turn {
    const turn: Turn = { id: this.all.length + 1, who: "you", text, laughs: 0, start: at, end: at };
    this.all.push(turn);
    delete this.latest.you;
    return turn;
  }
}

const laughs = (raw: string) => raw.match(/\[(laugh|chuckl|giggl)\w*|\b(ha(ha)+|he(he)+|heh)\b/gi)?.length ?? 0;

/** Drops *emphasis* marks and [stage directions], and closes up spaces left before punctuation. */
function tidy(raw: string): string {
  return raw
    .replace(/\[[^\]]*(\]|$)|\*/g, "")
    .replace(/\s+([.,!?;:]+)(?=[^\s.,!?;:\d])/g, "$1 ")
    .replace(/\s+([.,!?;:]+)(?=\s|$)/g, "$1")
    .replace(/\s+/g, " ")
    .trimStart();
}
