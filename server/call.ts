import { randomUUID } from "node:crypto";
import type OpenAI from "openai";
import type { MediaSessionConfig } from "openai/resources/live/live";
import type { ConnectClientEvent, ConnectServerEvent } from "openai/resources/live/sideband/sideband";
import { SidebandWS } from "openai/resources/live/sideband/ws";
import type { ResponseFunctionToolCall, ResponseStreamEvent } from "openai/resources/responses/responses";
import type { CallCost, EndReason, Task, ToBrowser } from "../shared/protocol.ts";
import { Turns, type Turn } from "../shared/turns.ts";
import { Acting } from "./acting.ts";
import { VOICE_MODEL } from "./key.ts";
import { BACKEND, MIKA, TOOLS } from "./persona.ts";
import { clip, type Tasks } from "./tasks.ts";

const BACKEND_MODEL = "gpt-6-luna";
const VOICE = "marin";

const PER_MINUTE = { voice: 0.05, video: 0.07 };
const LUNA = { input: 0.1, cached: 0.01, output: 0.5 };

/** She checks in after this long without hearing from you, then hangs up. */
const QUIET = { alone: 4 * 60_000, watchingScreen: 12 * 60_000, afterCheckIn: 60_000 };
const LONGEST_CALL_MS = 2 * 60 * 60_000;
const PROGRESS_EVERY_MS = 12_000;

/**
 * OpenAI refuses more than 500 tokens in one message during a call, and more
 * than 8,192 in all that she starts it with. A token is never shorter than a
 * byte, so counting bytes is always safe. Both leave room for the words around them.
 */
const TYPED_BYTES = 400;
const MEMORY_BYTES = 6_000;

type FunctionOutput = string | Array<{ type: "input_text"; text: string } | { type: "input_image"; image_url: string; detail: "high" }>;

interface CallContext {
  openai: OpenAI;
  tasks: Tasks;
  /** What was said on earlier calls, oldest first. */
  memory: Turn[];
  tell: (message: ToBrowser) => void;
  /** Asks the browser for a full-resolution frame of the shared screen. */
  captureScreen: () => Promise<string>;
  onEnded: (reason: EndReason, said: Turn[]) => void;
}

/**
 * One live call. The browser streams audio and video straight to OpenAI over
 * WebRTC; this holds the trusted side channel to the same session, which runs
 * her tools, feeds her context, keeps track of cost, and hangs up.
 */
export class Call {
  private readonly context: CallContext;
  private readonly turns = new Turns();
  private readonly acting: Acting;
  private readonly seen = new Set<string>();
  /** Function calls from the backend response in progress, by delegation. */
  private readonly pending = new Map<string, Promise<{ callId: string; output: FunctionOutput }>[]>();
  private readonly toldProgress = new Map<string, { at: number; stage?: number }>();
  private readonly cleanups: (() => void)[] = [];
  private side?: SidebandWS;
  private ended = false;
  private endingAs?: EndReason;

  private sharing = false;
  private sharingSince = 0;
  private sharedSeconds = 0;
  private startedAt = 0;
  private voiceSeconds = 0;
  private extraDollars = 0;
  private readonly taskDollarsBefore: number;
  private lastHeardAt = Date.now();
  private lastSpokeAt = 0;
  private checkedIn = false;

  constructor(context: CallContext) {
    this.context = context;
    this.taskDollarsBefore = context.tasks.dollars;
    this.acting = new Acting(context.openai, this.turns, (cue) => context.tell({ type: "cue", cue }));
    this.cleanups.push(() => this.acting.stop());
  }

  /** Opens the session and returns the SDP answer for the browser. */
  async start(sdp: string): Promise<string> {
    const { openai, tasks } = this.context;
    const { session, transport } = await openai.live.create(
      { session: this.config(), transport: { type: "webrtc", sdp } },
      { maxRetries: 1, timeout: 20_000 },
    );

    const side = new SidebandWS(openai, { session_id: session.id }, { reconnect: { onReconnecting: () => {} } });
    this.side = side;
    side.on("event", (event) => this.receive(event));
    side.on("error", (error) => this.report(error.message));
    side.on("close", () => this.finish("dropped"));
    if (this.ended) {
      // They gave up while it was connecting, so don't leave the line open.
      side.send({ type: "session.close" });
      setTimeout(() => side.close(), 3_000);
      return transport.sdp;
    }

    const progress = (task: Task) => this.shareProgress(task);
    const finished = (task: Task) => this.announce(task);
    tasks.on("changed", progress).on("finished", finished);
    this.cleanups.push(() => void tasks.off("changed", progress).off("finished", finished));

    const heartbeat = setInterval(() => {
      this.context.tell({ type: "cost", cost: this.cost() });
      this.checkOnThem();
    }, 3_000);
    const limit = setTimeout(() => this.hangUp("limit"), LONGEST_CALL_MS);
    this.cleanups.push(() => (clearInterval(heartbeat), clearTimeout(limit)));
    return transport.sdp;
  }

  hangUp(reason: EndReason): void {
    if (this.ended || this.endingAs) return;
    if (this.side) this.send({ type: "session.close" });
    this.endingAs = reason;
    if (!this.side) return this.finish(reason);
    const giveUp = setTimeout(() => this.finish(reason), 4_000);
    this.cleanups.push(() => clearTimeout(giveUp));
  }

  setSharing(on: boolean): void {
    if (on === this.sharing) return;
    this.lastHeardAt = Date.now();
    this.sharing = on;
    if (on) {
      this.sharingSince = Date.now();
      this.instruct(
        "They just started sharing their screen and you can see it live. In one short, natural sentence, react to what you actually see.",
      );
    } else {
      this.sharedSeconds += (Date.now() - this.sharingSince) / 1000;
      this.inform("They stopped sharing their screen. You can't see it anymore.");
    }
  }

  setMuted(on: boolean): void {
    this.inform(on ? "They muted their microphone, so you won't hear them for now. Don't comment on the silence." : "They unmuted their microphone.");
  }

  type(text: string): void {
    this.lastHeardAt = Date.now();
    this.checkedIn = false;
    this.turns.type(text, this.startedAt ? Date.now() - this.startedAt : 0);
    this.acting.hear("you");
    const parts = cut(text, TYPED_BYTES);
    parts.forEach((part, i) => {
      const typed = parts.length === 1 ? `They typed "${part}".` : `They typed a long message. Part ${i + 1} of ${parts.length}: "${part}".`;
      this.inform(i === parts.length - 1 ? `${typed} Reply aloud now.` : typed);
    });
    // The backend needs the exact characters, not her paraphrase of them.
    this.send({ type: "response.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text: `Typed in chat: ${text}` }] } });
  }

  private config(): MediaSessionConfig {
    const { tasks } = this.context;
    const memory = latest(this.context.memory, MEMORY_BYTES);
    const now = new Date();
    const when = now.toLocaleString("en-US", { dateStyle: "full", timeStyle: "short" });
    const news = tasks.takeUntold().map((task) => `- ${outcome(task)}`);
    const running = tasks.list().filter((task) => task.status === "working").map((task) => `- ${task.title}`);

    const opening = [
      `It's ${when} where your friend is.`,
      memory.length
        ? "Your friend just called you back. The messages above are from your last call; pick up naturally from there."
        : "Your friend just called you. This is the start of the call.",
      running.length && `Still going in the background:\n${running.join("\n")}`,
      news.length && `Finished since you last talked:\n${news.join("\n")}`,
      news.length
        ? "Say hi first in a few words, then tell them the news from the finished jobs."
        : "Pick up now: say hi first, in a few casual words, like answering a friend's video call.",
    ];

    return {
      model: VOICE_MODEL,
      instructions: MIKA,
      audio: { output: { voice: VOICE } },
      input: [
        ...memory.map(({ who, text }) =>
          who === "you"
            ? { type: "message" as const, role: "user" as const, content: [{ type: "input_text" as const, text }] }
            : { type: "message" as const, role: "assistant" as const, content: [{ type: "output_text" as const, text }] },
        ),
        { type: "message", role: "developer", content: [{ type: "input_text", text: opening.filter(Boolean).join("\n\n") }] },
      ],
      delegation: {
        type: "responses",
        responses: {
          model: BACKEND_MODEL,
          instructions: `${BACKEND}\n\nIt's ${when} for them.`,
          reasoning: { effort: "low" },
          text: { verbosity: "low" },
          tools: TOOLS,
        },
      },
      // The page only listens. Everything that steers the session comes from here.
      client: { data_channel: { allowed_client_events: [] } },
    };
  }

  private receive(event: ConnectServerEvent): void {
    // Reconnecting replays the last few seconds.
    if ("event_id" in event && event.event_id) {
      if (this.seen.has(event.event_id)) return;
      this.seen.add(event.event_id);
    }
    switch (event.type) {
      case "session.started":
        this.startedAt ||= Date.now();
        break;
      case "session.input_transcript.delta":
        this.lastHeardAt = Date.now();
        this.checkedIn = false;
        this.turns.add("you", event.delta, event.start_ms, event.end_ms);
        this.acting.hear("you");
        break;
      case "session.output_transcript.delta":
        this.lastSpokeAt = Date.now();
        this.turns.add("mika", event.delta, event.start_ms, event.end_ms);
        this.acting.hear("mika");
        break;
      case "session.usage.updated":
        this.voiceSeconds = event.usage.seconds;
        break;
      case "response.event":
        this.backend(event.delegation_id ?? "", event.event as unknown as ResponseStreamEvent);
        break;
      case "session.closed":
        this.voiceSeconds = event.usage?.seconds ?? this.voiceSeconds;
        this.finish(this.endingAs ?? "dropped");
        break;
    }
  }

  private report(problem: string): void {
    // Whatever was in flight when the call ended can't land anymore, and that's fine.
    if (!this.endingAs && !this.ended) console.error("Live session:", problem);
  }

  /** Follows one backend response: runs its function calls, then lets it continue. */
  private backend(delegation: string, event: ResponseStreamEvent): void {
    if (event.type === "response.output_item.done" && event.item.type === "function_call") {
      const call = event.item;
      const running = this.pending.get(delegation) ?? [];
      running.push(this.perform(call).then((output) => ({ callId: call.call_id, output })));
      this.pending.set(delegation, running);
    } else if (event.type === "response.output_item.done" && event.item.type === "web_search_call") {
      this.extraDollars += 0.01;
    } else if (event.type === "response.completed" || event.type === "response.incomplete") {
      const { usage } = event.response;
      const cached = usage?.input_tokens_details?.cached_tokens ?? 0;
      this.extraDollars +=
        (((usage?.input_tokens ?? 0) - cached) * LUNA.input + cached * LUNA.cached + (usage?.output_tokens ?? 0) * LUNA.output) / 1e6;
      void this.returnResults(delegation);
    } else if (event.type === "response.failed") {
      this.pending.delete(delegation);
      console.error("Backend response failed:", event.response.error?.message);
    }
  }

  private async returnResults(delegation: string): Promise<void> {
    const running = this.pending.get(delegation);
    if (!running) return;
    this.pending.delete(delegation);
    for (const { callId, output } of await Promise.all(running)) {
      this.send({ type: "response.item.create", item: { type: "function_call_output", call_id: callId, output } });
    }
    this.send({ type: "response.create" });
  }

  private async perform(call: ResponseFunctionToolCall): Promise<FunctionOutput> {
    try {
      return await this.run(call.name, JSON.parse(call.arguments || "{}"));
    } catch (error) {
      return `Failed: ${error instanceof Error ? error.message : error}`;
    }
  }

  private async run(name: string, args: Record<string, any>): Promise<FunctionOutput> {
    const { tasks, tell } = this.context;
    switch (name) {
      case "read_screen":
        return [
          { type: "input_text", text: "Full-resolution capture of their screen, taken just now." },
          { type: "input_image", image_url: await this.look(), detail: "high" },
        ];
      case "start_background_job": {
        const screen = args.look_at_screen ? await this.look() : undefined;
        const task = tasks.start({ title: args.title, brief: args.brief, screen });
        // Left to itself, the backend often guesses the answer here, and the finished job then contradicts it.
        return `Started, id ${task.id}. Tell them it's started and nothing more. The job will give the answer; one worked out now could contradict it.`;
      }
      case "check_jobs": {
        const list = tasks.list();
        return list.length ? list.map(describe).join("\n\n") : "No jobs or reminders yet.";
      }
      case "open_note": {
        const task = tasks.get(args.id);
        if (!task) return `There's no job with id ${args.id}.`;
        if (task.status !== "done") return `“${task.title}” isn't finished (${task.status}).`;
        tell({ type: "show_task", id: task.id });
        return `“${task.title}” is open on their screen.`;
      }
      case "cancel_job": {
        const task = tasks.get(args.id);
        return task && tasks.cancel(task.id) ? `Cancelled “${task.title}”.` : `Nothing running with id ${args.id}.`;
      }
      case "set_reminder": {
        const task = tasks.remind(args.about, args.in_seconds);
        return `Reminder set for ${new Date(task.dueAt!).toLocaleTimeString("en-US", { timeStyle: "medium" })}, id ${task.id}.`;
      }
      case "hang_up":
        await this.finishTalking();
        this.hangUp("mika");
        return "The call is ending.";
      default:
        return `Unknown tool: ${name}`;
    }
  }

  private async look(): Promise<string> {
    if (!this.sharing) throw new Error("They aren't sharing their screen. Ask them to share it.");
    this.context.tell({ type: "looking", on: true });
    try {
      return await this.context.captureScreen();
    } finally {
      this.context.tell({ type: "looking", on: false });
    }
  }

  /** Waits for her goodbye to finish playing before the line goes dead. */
  private async finishTalking(): Promise<void> {
    const started = Date.now();
    while (Date.now() - started < 9_000) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      if (Date.now() - started > 2_000 && Date.now() - this.lastSpokeAt > 1_800) return;
    }
  }

  /** Lets her answer "how's it going?" without interrupting anyone. */
  private shareProgress(task: Task): void {
    if (task.kind !== "work") return;
    if (task.status !== "working") {
      this.toldProgress.delete(task.id);
      return;
    }
    const prev = this.toldProgress.get(task.id);
    const stageChanged = task.plan !== undefined && task.stage !== prev?.stage;
    if (!stageChanged) {
      if (!task.step) return;
      if (Date.now() - (prev?.at ?? task.startedAt) < PROGRESS_EVERY_MS) return;
    }
    this.toldProgress.set(task.id, { at: Date.now(), stage: task.stage });
    const title = clip(task.title, 60);
    const detail = task.step ? clip(task.step, 120) : undefined;
    if (task.plan && task.stage !== undefined) {
      const current = task.plan[task.stage];
      const stepPart = `step ${task.stage + 1} of ${task.plan.length}${current ? `, ${current}` : ""}`;
      const detailPart = detail ? ` ${detail}.` : "";
      this.inform(`Progress on “${title}”: ${stepPart}.${detailPart} Not finished yet; no need to mention it.`);
    } else if (detail) {
      this.inform(`Progress on “${title}”: ${detail}. Not finished yet; no need to mention it.`);
    }
  }

  private announce(task: Task): void {
    this.context.tasks.markTold(task.id);
    this.send({
      type: "session.commentary.append",
      delegation_id: null,
      content: `${outcome(task)} Bring it up now, in your own words, once you're not talking over anyone.`,
    });
  }

  /** Nobody should pay for a call they walked away from. */
  private checkOnThem(): void {
    const quietFor = Date.now() - Math.max(this.lastHeardAt, this.sharingSince);
    const patience = this.sharing ? QUIET.watchingScreen : QUIET.alone;
    if (quietFor < patience) return;
    if (!this.checkedIn) {
      this.checkedIn = true;
      this.send({
        type: "session.commentary.append",
        delegation_id: null,
        content: "You haven't heard from your friend in a few minutes. Ask if they're still there, and say you'll hang up in a minute if not.",
      });
    } else if (quietFor > patience + QUIET.afterCheckIn) {
      this.hangUp("silence");
    }
  }

  private cost(): CallCost {
    // OpenAI reports usage every half minute or so. In between, go by the clock.
    const running = this.ended || !this.startedAt ? 0 : (Date.now() - this.startedAt) / 1000;
    const seconds = Math.max(this.voiceSeconds, running);
    const shared = this.sharedSeconds + (this.sharing ? (Date.now() - this.sharingSince) / 1000 : 0);
    const minutes = { voice: seconds / 60, video: Math.min(shared, seconds) / 60 };
    const dollars =
      minutes.voice * PER_MINUTE.voice +
      minutes.video * (PER_MINUTE.video - PER_MINUTE.voice) +
      this.extraDollars +
      this.acting.dollars +
      (this.context.tasks.dollars - this.taskDollarsBefore);
    return { seconds, dollars };
  }

  /** Changes what she does next. */
  private instruct(content: string): void {
    this.send({ type: "session.instructions.append", delegation_id: null, content });
  }

  /** Something she should know, but not necessarily say. */
  private inform(content: string): void {
    this.send({ type: "session.thinking.append", delegation_id: null, content });
  }

  private send(event: ConnectClientEvent): void {
    if (!this.ended && !this.endingAs) this.side?.send({ event_id: randomUUID(), ...event });
  }

  private finish(reason: EndReason): void {
    if (this.ended) return;
    this.ended = true;
    for (const cleanup of this.cleanups) cleanup();
    this.side?.close();
    this.context.tell({ type: "ended", reason: this.endingAs ?? reason, cost: this.cost() });
    this.context.onEnded(this.endingAs ?? reason, this.turns.all);
  }
}

/** The most recent turns that fit, oldest first. */
function latest(turns: Turn[], bytes: number): Turn[] {
  const tooOld = turns.findLastIndex(({ text }) => (bytes -= Buffer.byteLength(text)) < 0);
  return turns.slice(tooOld + 1);
}

/** Cuts text into pieces that fit, between words where it can. */
function cut(text: string, bytes: number): string[] {
  const pieces = [""];
  for (const word of text.split(/(?<=\s)/)) {
    // A word too long for one piece, or a language without spaces, is cut between characters.
    for (const bit of Buffer.byteLength(word) > bytes ? word : [word]) {
      if (Buffer.byteLength(pieces.at(-1)! + bit) > bytes) pieces.push("");
      pieces[pieces.length - 1] += bit;
    }
  }
  return pieces;
}

/** One sentence on how a task turned out, for Mika. OpenAI limits these too, so anything unusually long is cut short. */
function outcome(task: Task): string {
  if (task.kind === "reminder") return `Reminder that just came due: ${clip(task.title, 300)}.`;
  const title = clip(task.title, 60);
  const gist = clip(task.spoken ?? "", 300);
  if (task.status === "failed") return `The background job “${title}” didn't work out: ${gist}`;
  return `The background job “${title}” is finished. The gist: ${gist} The full note is on their screen.`;
}

/** Everything about a task, for the backend model. */
function describe(task: Task): string {
  const head = `[${task.id}] ${task.kind === "reminder" ? "Reminder" : "Job"} “${task.title}”: ${task.status}`;
  if (task.kind === "reminder") return `${head}, due ${new Date(task.dueAt!).toLocaleTimeString("en-US")}`;
  if (task.status === "working") {
    const elapsed = `${Math.round((Date.now() - task.startedAt) / 1000)} s so far`;
    if (task.plan && task.stage !== undefined) {
      const done = task.plan.slice(0, task.stage);
      const current = task.plan[task.stage];
      const next = task.plan.slice(task.stage + 1);
      return [
        `${head}, step ${task.stage + 1} of ${task.plan.length}, ${elapsed}.`,
        done.length ? `Done: ${done.join("; ")}.` : "",
        `Now: ${current}${task.step ? ` (${task.step})` : ""}.`,
        next.length ? `Next: ${next.join("; ")}.` : "",
      ]
        .filter(Boolean)
        .join("\n");
    }
    return `${head}, ${elapsed}. Now: ${task.step}`;
  }
  return [head, task.spoken, task.report].filter(Boolean).join("\n");
}
