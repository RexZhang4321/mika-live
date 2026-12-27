import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import type OpenAI from "openai";
import type {
  Response,
  ResponseFunctionToolCall,
  ResponseFunctionWebSearch,
  ResponseOutputItem,
  ResponseOutputText,
  ResponseStreamEvent,
  Tool,
} from "openai/resources/responses/responses";
import { pictureIn, type Task } from "../shared/protocol.ts";
import { explain } from "./key.ts";
import { WORKER, WORKER_PROGRESS, WORKER_PROGRESS_TOOLS } from "./persona.ts";

const MODEL = "gpt-6.2-sol";
const TIME_LIMIT_MS = 8 * 60_000;
const MAX_REMINDER_SECONDS = 7 * 24 * 3600;
const WORD_REPORT_MS = 1000;
const WRITE_STAGE = "Write it up";
const WORDS = new Intl.Segmenter(undefined, { granularity: "word" });

const BASE_TOOLS: Tool[] = [
  { type: "web_search" },
  { type: "code_interpreter", container: { type: "auto" } },
  { type: "image_generation", model: "gpt-image-2.6-flare", quality: "medium" },
];

interface ProgressState {
  specific: boolean;
  writing?: { id?: string; text: string; nextAt: number };
}

interface StoredFile {
  name: string;
  type: string;
  bytes: Buffer;
}

interface TaskEvents {
  changed: [task: Task];
  /** Done, failed, or (for a reminder) due. Not sent for cancelled tasks. */
  finished: [task: Task];
  forgotten: [id: string];
}

/**
 * Work that carries on while the conversation does. Tasks belong to the server
 * rather than to a call, so hanging up doesn't stop them.
 */
export class Tasks extends EventEmitter<TaskEvents> {
  readonly files = new Map<string, StoredFile>();
  dollars = 0;

  private readonly openai: OpenAI;
  private readonly tasks = new Map<string, Task>();
  private readonly stop = new Map<string, () => void>();
  private readonly untold = new Set<string>();

  constructor(openai: OpenAI) {
    super();
    this.openai = openai;
  }

  list(): Task[] {
    return [...this.tasks.values()];
  }

  get(id: string): Task | undefined {
    return this.tasks.get(id);
  }

  /** Finished tasks she hasn't told you about yet. Taking them marks them as told. */
  takeUntold(): Task[] {
    const tasks = [...this.untold].flatMap((id) => this.tasks.get(id) ?? []);
    this.untold.clear();
    return tasks;
  }

  markTold(id: string): void {
    this.untold.delete(id);
  }

  start(job: { title: string; brief: string; screen?: string }): Task {
    const task = this.add({ kind: "work", title: job.title, step: "Getting started" });
    const abort = new AbortController();
    this.stop.set(task.id, () => abort.abort());
    void this.run(task, job, abort.signal);
    return task;
  }

  remind(about: string, seconds: number): Task {
    const delay = Math.min(Math.max(seconds, 1), MAX_REMINDER_SECONDS) * 1000;
    const task = this.add({ kind: "reminder", title: about, dueAt: Date.now() + delay });
    const timer = setTimeout(() => this.finish(task, { status: "done", spoken: about }), delay);
    this.stop.set(task.id, () => clearTimeout(timer));
    return task;
  }

  cancel(id: string): boolean {
    const task = this.tasks.get(id);
    if (task?.status !== "working") return false;
    this.stop.get(id)?.();
    this.stop.delete(id);
    this.change(task, { status: "cancelled", plan: undefined, stage: undefined, step: undefined, finishedAt: Date.now() });
    return true;
  }

  forget(id: string): void {
    this.cancel(id);
    this.untold.delete(id);
    if (this.tasks.delete(id)) this.emit("forgotten", id);
  }

  private add(fields: Pick<Task, "kind" | "title" | "step" | "dueAt">): Task {
    // Short ids, because the backend model has to copy them back.
    const task: Task = { id: randomUUID().slice(0, 4), status: "working", startedAt: Date.now(), ...fields };
    this.tasks.set(task.id, task);
    this.emit("changed", task);
    return task;
  }

  private change(task: Task, fields: Partial<Task>): void {
    Object.assign(task, fields);
    this.emit("changed", task);
  }

  private finish(task: Task, fields: Partial<Task>): void {
    if (task.status !== "working") return;
    this.stop.delete(task.id);
    this.untold.add(task.id);
    this.change(task, { ...fields, plan: undefined, stage: undefined, step: undefined, finishedAt: Date.now() });
    this.emit("finished", task);
  }

  private async run(task: Task, job: { brief: string; screen?: string }, cancelled: AbortSignal): Promise<void> {
    const signal = AbortSignal.any([cancelled, AbortSignal.timeout(TIME_LIMIT_MS)]);
    const today = new Date().toLocaleDateString("en-US", { dateStyle: "full" });
    const progress: ProgressState = { specific: false };
    try {
      const firstStream = await this.openai.responses.create(
        {
          model: MODEL,
          instructions: `${WORKER}\n\n${WORKER_PROGRESS}\n\nToday is ${today}.`,
          input: [
            {
              role: "user",
              content: [
                { type: "input_text", text: `${task.title}\n\n${job.brief}` },
                ...(job.screen
                  ? [
                      { type: "input_text" as const, text: "This is the screen they're sharing:" },
                      { type: "input_image" as const, image_url: job.screen, detail: "high" as const },
                    ]
                  : []),
              ],
            },
          ],
          reasoning: { effort: "low" },
          tools: [...WORKER_PROGRESS_TOOLS, ...BASE_TOOLS],
          stream: true,
        },
        { signal },
      );

      const first = await this.consume(task, firstStream, progress);
      this.dollars += price(first.response, first.items);
      let items = first.items;

      // Async checklist calls normally don't stop the response, but if a response ends with
      // them and nothing else, answer them once so the worker can finish.
      const checklistCalls = first.items.filter(isChecklistCall);
      if (checklistCalls.length && !hasOutput(first.items)) {
        const resumedStream = await this.openai.responses.create(
          {
            model: MODEL,
            previous_response_id: first.response.id,
            instructions: `${WORKER}\n\nToday is ${today}.`,
            input: checklistCalls.map((call) => ({ type: "function_call_output" as const, call_id: call.call_id, output: "ok" })),
            reasoning: { effort: "low" },
            tools: BASE_TOOLS,
            stream: true,
          },
          { signal },
        );
        const resumed = await this.consume(task, resumedStream, progress);
        this.dollars += price(resumed.response, resumed.items);
        items = [...first.items, ...resumed.items];
      }

      const note = await this.writeUp(items);
      if (!note.report && !note.images.length) throw new Error("The job came back empty.");
      this.finish(task, { status: "done", ...note });
    } catch (error) {
      if (cancelled.aborted) return;
      this.finish(task, { status: "failed", spoken: signal.aborted ? "It took longer than 8 minutes, so I stopped." : explain(error, MODEL) });
    }
  }

  private async consume(
    task: Task,
    stream: AsyncIterable<ResponseStreamEvent>,
    progress: ProgressState,
  ): Promise<{ response: Response; items: ResponseOutputItem[] }> {
    let response: Response | undefined;
    const items: ResponseOutputItem[] = [];
    for await (const event of stream) {
      if (event.type === "response.output_item.added") {
        this.onItemAdded(task, event.item, progress);
      } else if (event.type === "response.output_text.delta") {
        this.onTextDelta(task, event.item_id, event.delta, progress);
      } else if (event.type === "response.output_item.done") {
        items.push(event.item);
        this.onItemDone(task, event.item, progress);
      } else if (event.type === "response.completed" || event.type === "response.incomplete") {
        response = event.response;
      } else if (event.type === "response.failed") {
        throw new Error(event.response.error?.message ?? "The job failed.");
      } else if (event.type === "error") {
        throw new Error(event.message);
      }
    }
    if (!response) throw new Error("The connection dropped before the job finished.");
    return { response, items };
  }

  private setStep(task: Task, step: string): void {
    const clipped = clip(step, 160);
    if (clipped !== task.step && task.status === "working") this.change(task, { step: clipped });
  }

  private onItemAdded(task: Task, item: ResponseOutputItem, progress: ProgressState): void {
    if (task.status !== "working") return;
    switch (item.type) {
      case "web_search_call":
        if (!progress.specific) this.setStep(task, "Searching the web");
        break;
      case "code_interpreter_call":
        progress.specific = true;
        this.setStep(task, "Working through the numbers");
        break;
      case "image_generation_call":
        progress.specific = true;
        this.setStep(task, "Drawing");
        break;
      case "reasoning":
        if (!task.plan && !progress.specific) this.setStep(task, "Thinking it through");
        break;
      case "message":
        if (item.phase === "commentary") break;
        progress.writing = { id: item.id, text: "", nextAt: Date.now() + WORD_REPORT_MS };
        if (task.plan) {
          progress.specific = false;
          const last = task.plan.length - 1;
          if (task.stage !== last || task.step !== undefined) this.change(task, { stage: last, step: undefined });
        } else {
          progress.specific = true;
          this.setStep(task, "Writing it up");
        }
        break;
    }
  }

  private onTextDelta(task: Task, itemId: string | undefined, delta: string, progress: ProgressState): void {
    if (task.status !== "working" || !progress.writing) return;
    if (progress.writing.id && itemId && itemId !== progress.writing.id) return;
    progress.writing.text += delta;
    if (!task.plan || Date.now() < progress.writing.nextAt) return;
    const count = countWords(progress.writing.text);
    if (!count) return;
    progress.writing.nextAt = Date.now() + WORD_REPORT_MS;
    this.setStep(task, count === 1 ? "1 word so far" : `${count} words so far`);
  }

  private onItemDone(task: Task, item: ResponseOutputItem, progress: ProgressState): void {
    if (task.status !== "working") return;
    switch (item.type) {
      case "function_call":
        if (item.name === "set_plan") this.applyPlan(task, item.arguments, progress);
        else if (item.name === "start_step") this.advanceStage(task, item.arguments, progress);
        break;
      case "web_search_call": {
        const detail = describeSearchDone(item);
        if (detail) {
          progress.specific = true;
          this.setStep(task, detail);
        }
        break;
      }
      case "message":
        if (progress.writing && (!progress.writing.id || !item.id || item.id === progress.writing.id)) {
          progress.writing = undefined;
        }
        break;
    }
  }

  private applyPlan(task: Task, raw: string, progress: ProgressState): void {
    const args = parseArgs(raw);
    if (!args || !Array.isArray(args.steps)) return;
    const steps = args.steps
      .filter((step): step is string => typeof step === "string")
      .map((step) => step.trim())
      .filter(Boolean)
      .slice(0, 5)
      .map((step) => clip(step, 60));
    if (!steps.length) return;
    const plan = [...steps, WRITE_STAGE];
    const alreadyWriting = task.plan !== undefined && task.stage === task.plan.length - 1;
    const stage = !task.plan ? 0 : alreadyWriting ? plan.length - 1 : Math.min(task.stage ?? 0, steps.length - 1);
    progress.specific = false;
    this.change(task, { plan, stage, step: undefined });
  }

  private advanceStage(task: Task, raw: string, progress: ProgressState): void {
    if (!task.plan) return;
    const args = parseArgs(raw);
    if (!args || typeof args.step !== "number" || !Number.isInteger(args.step)) return;
    const current = task.stage ?? 0;
    const maxModelStage = task.plan.length - 2;
    const target = Math.min(Math.max(args.step - 1, 0), maxModelStage);
    const next = Math.max(current, target);
    if (next === current) return;
    progress.specific = false;
    this.change(task, { stage: next, step: undefined });
  }

  /** Turns the model's output into a note: what to say, what to read, and any pictures. */
  private async writeUp(items: ResponseOutputItem[]): Promise<{ spoken: string; report: string; images: string[] }> {
    const images: string[] = [];
    for (const item of items) {
      if (item.type === "image_generation_call" && item.result) {
        images.push(this.store({ name: "picture.png", type: "image/png", bytes: Buffer.from(item.result, "base64") }));
      }
    }

    const messages = items.filter((item) => item.type === "message");
    const final = messages.filter((item) => item.phase !== "commentary");
    const parts = (final.length ? final : messages).flatMap((item) =>
      item.content.filter((part): part is ResponseOutputText => part.type === "output_text"),
    );
    let text = parts.map((part) => part.text).join("\n\n").trim();

    // Files made by Python live in a container that expires, so bring them here.
    const made = parts.flatMap((part) => part.annotations.filter((a) => a.type === "container_file_citation"));
    const charts: string[] = [];
    for (const file of new Map(made.map((a) => [a.file_id, a])).values()) {
      const content = await this.openai.containers.files.content.retrieve(file.file_id, { container_id: file.container_id });
      const type = TYPES[file.filename.split(".").pop()?.toLowerCase() ?? ""] ?? "application/octet-stream";
      const url = this.store({ name: file.filename, type, bytes: Buffer.from(await content.arrayBuffer()) });
      text = text.replaceAll(new RegExp(`sandbox:[^)\\s]*${escapeRegExp(file.filename)}`, "g"), url);
      if (type.startsWith("image/")) {
        charts.push(url);
      } else if (!text.includes(url)) {
        text += `\n\n[Download ${file.filename}](${url})`;
      }
    }

    // Python can hand over the same chart twice, as the file it saved and the plot it
    // displayed. If the note mentions one of them, that's the one that was meant.
    const mentioned = charts.filter((url) => text.includes(url));
    if (!pictureIn(text)) images.push(...(mentioned.length ? mentioned : charts));

    const note = splitNote(text);
    return { ...note, spoken: note.spoken || (images.length ? "The picture came out, take a look." : ""), images };
  }

  private store(file: StoredFile): string {
    const id = randomUUID();
    this.files.set(id, file);
    return `/files/${id}`;
  }
}

const TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  csv: "text/csv",
  txt: "text/plain",
  md: "text/plain",
  json: "application/json",
  pdf: "application/pdf",
};

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Splits "SPOKEN: …" off the top of a note. */
export function splitNote(text: string): { spoken: string; report: string } {
  const match = /^\s*(?:\*\*)?SPOKEN:(?:\*\*)?[ \t]*(.+?)[ \t]*(?:\r?\n|$)([\s\S]*)$/i.exec(text);
  if (match) return { spoken: match[1]!, report: match[2]!.trim() };
  const plain = text.replace(/[#*_`>]/g, "").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").trim();
  return { spoken: plain.split(/(?<=[.!?])\s+/).slice(0, 2).join(" ").slice(0, 300), report: text.trim() };
}

/** What a finished web search just looked up, in past tense. */
function describeSearchDone(item: ResponseFunctionWebSearch): string | undefined {
  const { action } = item;
  if (!action) return undefined;
  if (action.type === "search") {
    const query = (action.queries?.[0] ?? action.query)?.trim();
    return query ? `Looked up “${clip(query, 148)}”` : undefined;
  }
  const host = action.url && URL.canParse(action.url) ? new URL(action.url).hostname.replace(/^www\./, "") : null;
  return host ? `Read ${clip(host, 155)}` : "Read a page";
}

function isChecklistCall(item: ResponseOutputItem): item is ResponseFunctionToolCall {
  return item.type === "function_call" && (item.name === "set_plan" || item.name === "start_step");
}

function hasOutput(items: ResponseOutputItem[]): boolean {
  return items.some(
    (item) =>
      (item.type === "message" && item.phase !== "commentary" && item.content.some((part) => part.type === "output_text" && part.text.trim())) ||
      (item.type === "image_generation_call" && Boolean(item.result)),
  );
}

function parseArgs(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function countWords(text: string): number {
  let count = 0;
  for (const { isWordLike } of WORDS.segment(text)) {
    if (isWordLike) count++;
  }
  return count;
}

/** Shortens text to `max` characters, without leaving half an emoji at the end. */
export const clip = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "").trimEnd()}…`;

/** A close estimate; the exact figure is on your OpenAI usage page. */
function price(response: Response, items: ResponseOutputItem[]): number {
  const count = (type: ResponseOutputItem["type"]) => items.filter((item) => item.type === type).length;
  const usage = response.usage;
  const cached = usage?.input_tokens_details?.cached_tokens ?? 0;
  return (
    (((usage?.input_tokens ?? 0) - cached) * 2 + cached * 0.1 + (usage?.output_tokens ?? 0) * 10) / 1e6 +
    count("web_search_call") * 0.01 +
    (count("code_interpreter_call") ? 0.03 : 0) +
    count("image_generation_call") * 0.05
  );
}
