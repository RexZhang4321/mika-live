/** Messages between the browser and the local server, over one WebSocket. */

/** Where your OpenAI key came from: the file this app saves it in, or an environment variable. */
export type KeySource = ".env" | "OPENAI_API_KEY";

export interface Task {
  id: string;
  kind: "work" | "reminder";
  title: string;
  status: "working" | "done" | "failed" | "cancelled";
  /** Stages in order while status is "working"; the last one is always "Write it up". */
  plan?: string[];
  /** Index of the current stage in `plan`, while status is "working". */
  stage?: number;
  /** What she's doing right now, while status is "working". */
  step?: string;
  startedAt: number;
  finishedAt?: number;
  /** Reminders only: when it goes off. */
  dueAt?: number;
  /** The short version she says out loud. */
  spoken?: string;
  /** The full write-up, in Markdown. */
  report?: string;
  /** Pictures that aren't already in the report. */
  images?: string[];
}

/** The first of our own pictures shown in a note's Markdown. */
export const pictureIn = (report: string): string | undefined => /!\[[^\]]*\]\((\/files\/[\w-]+)\)/.exec(report)?.[1];

export interface CallCost {
  seconds: number;
  dollars: number;
}

/** What her face and body should do, as probabilities. */
export interface Cue {
  emotion: Record<string, number>;
  gesture: Record<string, number>;
}

export type EndReason = "you" | "mika" | "silence" | "limit" | "dropped";

export type ToServer =
  /** A key you pasted, to check and save. */
  | { type: "key"; value: string }
  | { type: "call"; sdp: string }
  | { type: "hangup" }
  | { type: "screen"; on: boolean }
  | { type: "muted"; on: boolean }
  | { type: "typed"; text: string }
  | { type: "frame"; id: string; image?: string; error?: string }
  | { type: "cancel_task"; id: string }
  | { type: "forget_task"; id: string };

export type ToBrowser =
  /** No key means there isn't one yet. */
  | { type: "hello"; key?: KeySource; tasks: Task[] }
  /** The key was saved, or it doesn't work. */
  | { type: "key"; source: KeySource }
  | { type: "key_problem"; message: string }
  | { type: "answer"; sdp: string }
  | { type: "call_failed"; message: string }
  | { type: "need_frame"; id: string }
  | { type: "task"; task: Task }
  | { type: "task_forgotten"; id: string }
  | { type: "show_task"; id: string }
  | { type: "looking"; on: boolean }
  | { type: "cue"; cue: Cue }
  | { type: "cost"; cost: CallCost }
  | { type: "ended"; reason: EndReason; cost: CallCost };
