import assert from "node:assert/strict";
import { mock, test } from "node:test";
import type OpenAI from "openai";
import type { Task } from "../shared/protocol.ts";
import { clip, splitNote, Tasks } from "../server/tasks.ts";

const message = (text: string, annotations: object[] = [], extra: object = {}) => ({
  type: "message",
  content: [{ type: "output_text", text, annotations }],
  ...extra,
});

const call = (name: string, args: unknown, call_id = `${name}_1`) => ({
  type: "function_call",
  name,
  call_id,
  arguments: typeof args === "string" ? args : JSON.stringify(args),
});

/** Stands in for OpenAI: streams raw events from one or more responses in order. */
function streaming(
  rounds: Array<(body: Record<string, any>, options: { signal: AbortSignal }) => AsyncIterable<object>>,
  files: Record<string, string> = {},
): OpenAI {
  let turn = 0;
  return {
    responses: {
      create: async (body: Record<string, any>, options: { signal: AbortSignal }) => {
        const make = rounds[turn++];
        if (!make) throw new Error(`unexpected responses.create call #${turn}`);
        return make(body, options);
      },
    },
    containers: { files: { content: { retrieve: async (id: string) => new Response(files[id]) } } },
  } as unknown as OpenAI;
}

/** Stands in for OpenAI: streams `items` as one finished response. */
function answering(items: object[], files: Record<string, string> = {}): OpenAI {
  async function* stream() {
    for (const item of items) {
      yield { type: "response.output_item.added", item };
      yield { type: "response.output_item.done", item };
    }
    yield { type: "response.completed", response: { id: "resp_1", usage: { input_tokens: 1000, output_tokens: 100 } } };
  }
  return streaming([() => stream()], files);
}

const finished = (tasks: Tasks) => new Promise<Task>((resolve) => tasks.once("finished", resolve));

test("the spoken line is split from the note", () => {
  assert.deepEqual(splitNote("SPOKEN: It's the blue one.\n\n**Blue** wins.\n- cheaper"), { spoken: "It's the blue one.", report: "**Blue** wins.\n- cheaper" });
  assert.deepEqual(splitNote("**SPOKEN:** Done.\nDetails"), { spoken: "Done.", report: "Details" });
  // If the model forgets, she still has something to say.
  assert.deepEqual(splitNote("## Tea\nIt began in [China](https://x.y). Then it spread. Then more."), {
    spoken: "Tea\nIt began in China. Then it spread.",
    report: "## Tea\nIt began in [China](https://x.y). Then it spread. Then more.",
  });
});

test("long text is cut to fit, never through the middle of an emoji", () => {
  assert.equal(clip("short", 5), "short");
  assert.equal(clip("ramen near me", 8), "ramen n…");
  assert.equal(clip("ab🍜cd", 4), "ab…");
});

test("a job reports its steps, then its result", async () => {
  const tasks = new Tasks(answering([{ type: "web_search_call", action: { type: "search", queries: ["best ramen"] } }, message("SPOKEN: Go to Ippudo.\n\n1. Ippudo")]));
  const steps: (string | undefined)[] = [];
  tasks.on("changed", (task) => steps.push(task.step));
  tasks.start({ title: "Ramen", brief: "Find some" });
  const task = await finished(tasks);
  assert.deepEqual([task.status, task.spoken, task.report], ["done", "Go to Ippudo.", "1. Ippudo"]);
  assert.deepEqual(steps, ["Getting started", "Searching the web", "Looked up “best ramen”", "Writing it up", undefined]);
  assert.ok(tasks.dollars > 0.01);
});

test("files made in Python are kept, and links to them still work", async () => {
  const cite = (file_id: string, filename: string) => ({ type: "container_file_citation", file_id, filename, container_id: "c" });
  const note = message("SPOKEN: Here you go.\n\n![Chart](sandbox:/mnt/data/chart.png)\n[Data](sandbox:/mnt/data/data.csv)", [cite("f1", "chart.png"), cite("f2", "data.csv")]);
  const tasks = new Tasks(answering([note], { f1: "png bytes", f2: "a,b" }));
  tasks.start({ title: "Chart", brief: "Draw" });
  const { report } = await finished(tasks);
  const [, chart, data] = /^!\[Chart\]\(\/files\/(.+)\)\n\[Data\]\(\/files\/(.+)\)$/.exec(report!)!;
  assert.deepEqual([tasks.files.get(chart!)!.type, tasks.files.get(chart!)!.bytes.toString()], ["image/png", "png bytes"]);
  assert.deepEqual([tasks.files.get(data!)!.type, tasks.files.get(data!)!.bytes.toString()], ["text/csv", "a,b"]);
});

test("a chart that Python returns twice is shown once", async () => {
  const cite = (file_id: string, filename: string) => ({ type: "container_file_citation", file_id, filename, container_id: "c" });
  const chart = async (text: string) => {
    const tasks = new Tasks(answering([message(text, [cite("f1", "chart.png"), cite("f2", "cfile_f2.png")])], { f1: "saved", f2: "displayed" }));
    tasks.start({ title: "Chart", brief: "Draw" });
    return finished(tasks);
  };
  assert.equal((await chart("SPOKEN: Done.\n\n![Sales](sandbox:/mnt/data/chart.png)")).images!.length, 0);
  assert.equal((await chart("SPOKEN: Done.\n\n[See the chart](sandbox:/mnt/data/chart.png)")).images!.length, 1);
  assert.equal((await chart("SPOKEN: Done.\n\nSales went up.")).images!.length, 2);
});

test("a picture on its own still gets a mention", async () => {
  const tasks = new Tasks(answering([{ type: "image_generation_call", result: Buffer.from("fox").toString("base64") }]));
  tasks.start({ title: "Fox", brief: "Draw a fox" });
  const task = await finished(tasks);
  assert.equal(task.images?.length, 1);
  assert.match(task.spoken!, /picture/);
});

test("a job that breaks says so instead of vanishing", async () => {
  const tasks = new Tasks({ responses: { create: async () => Promise.reject(new Error("No credit left.")) } } as unknown as OpenAI);
  tasks.start({ title: "Tea", brief: "Research" });
  const task = await finished(tasks);
  assert.deepEqual([task.status, task.spoken], ["failed", "No credit left."]);
});

test("cancelling a job stops the request and never announces it", async () => {
  let signal: AbortSignal | undefined;
  const create = (_body: unknown, options: { signal: AbortSignal }) => {
    signal = options.signal;
    return new Promise((_, reject) => signal!.addEventListener("abort", () => reject(new Error("aborted"))));
  };
  const tasks = new Tasks({ responses: { create } } as unknown as OpenAI);
  tasks.on("finished", () => assert.fail("announced a cancelled job"));
  const task = tasks.start({ title: "Tea", brief: "Research" });
  assert.equal(tasks.cancel(task.id), true);
  await new Promise(setImmediate);
  assert.equal(signal!.aborted, true);
  assert.equal(tasks.get(task.id)!.status, "cancelled");
  assert.equal(tasks.cancel(task.id), false);
});

test("reminders go off on time, and wait for the next call if there isn't one", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  try {
    const tasks = new Tasks(answering([]));
    const tea = tasks.remind("Take the tea out", 180);
    const gone = tasks.remind("Something else", 60);
    tasks.cancel(gone.id);
    mock.timers.tick(179_000);
    assert.equal(tea.status, "working");
    mock.timers.tick(1_000);
    assert.equal(tea.status, "done");
    assert.deepEqual(tasks.takeUntold().map(({ title }) => title), ["Take the tea out"]);
    assert.deepEqual(tasks.takeUntold(), []);
  } finally {
    mock.timers.reset();
  }
});

test("a plan is set and advances through stages without losing specific details", async () => {
  const tasks = new Tasks(
    answering([
      call("set_plan", { steps: ["  Find ramen  ", "", "Compare menus"] }),
      call("start_step", { step: 1 }),
      { type: "web_search_call", action: { type: "search", queries: ["east village ramen"] } },
      call("start_step", { step: 2 }),
      { type: "web_search_call", action: { type: "open_page", url: "https://www.example.com/menu" } },
      { type: "web_search_call", action: { type: "search", queries: ["cospa ramen"] } },
      { type: "reasoning" },
      message("SPOKEN: Go to Cospa.\n\nCospa wins.", [], { id: "m1", phase: "final_answer" }),
    ]),
  );
  const seen: string[] = [];
  tasks.on("changed", ({ status, plan, stage, step }) => {
    seen.push(status !== "working" ? `(${status})` : plan ? `${stage! + 1}/${plan.length}:${plan[stage!]}|${step ?? ""}` : `|${step ?? ""}`);
  });
  tasks.start({ title: "Ramen", brief: "Find ramen" });
  const task = await finished(tasks);
  assert.deepEqual(seen, [
    "|Getting started",
    "1/3:Find ramen|",
    "1/3:Find ramen|Searching the web",
    "1/3:Find ramen|Looked up “east village ramen”",
    "2/3:Compare menus|",
    "2/3:Compare menus|Searching the web",
    "2/3:Compare menus|Read example.com",
    "2/3:Compare menus|Looked up “cospa ramen”",
    "3/3:Write it up|",
    "(done)",
  ]);
  assert.equal(task.plan, undefined);
  assert.equal(task.stage, undefined);
  assert.equal(task.step, undefined);
});

test("stages never move backwards, even if start_step or set_plan tries to", async () => {
  const tasks = new Tasks(
    answering([
      call("set_plan", { steps: ["First", "Second", "Third"] }),
      call("start_step", { step: 2 }),
      call("start_step", { step: 1 }),
      call("set_plan", { steps: ["One", "Two", "Three"] }),
      message("SPOKEN: Done.\n\nResult"),
    ]),
  );
  const snapshots: Array<{ plan?: string[]; stage?: number }> = [];
  tasks.on("changed", ({ status, plan, stage }) => {
    if (status === "working" && plan) snapshots.push({ plan: [...plan], stage });
  });
  tasks.start({ title: "Order", brief: "Go forward" });
  await finished(tasks);
  assert.deepEqual(snapshots, [
    { plan: ["First", "Second", "Third", "Write it up"], stage: 0 },
    { plan: ["First", "Second", "Third", "Write it up"], stage: 1 },
    { plan: ["One", "Two", "Three", "Write it up"], stage: 1 },
    { plan: ["One", "Two", "Three", "Write it up"], stage: 3 },
  ]);
});

test("bad or out-of-range checklist arguments are ignored and never fail the job", async () => {
  const longStep = "A".repeat(80);
  const tasks = new Tasks(
    answering([
      call("start_step", { step: 1 }),
      call("set_plan", "{not json"),
      call("set_plan", { steps: "not an array" }),
      call("set_plan", { steps: ["", "   ", 42] }),
      call("set_plan", { steps: [longStep, "Two", "Three", "Four", "Five", "Six"] }),
      call("start_step", "{broken"),
      call("start_step", { step: "2" }),
      call("start_step", { step: 1.5 }),
      call("start_step", { step: 0 }),
      call("start_step", { step: 99 }),
      message("SPOKEN: All good.\n\nFine."),
    ]),
  );
  const seen: Array<{ plan?: string[]; stage?: number }> = [];
  tasks.on("changed", ({ status, plan, stage }) => {
    if (status === "working" && plan) seen.push({ plan: [...plan], stage });
  });
  tasks.start({ title: "Robust", brief: "Ignore junk" });
  const task = await finished(tasks);
  assert.equal(task.status, "done");
  assert.equal(seen[0]!.plan!.length, 6);
  assert.equal(seen[0]!.plan![0]!.length, 60);
  assert.equal(seen[0]!.plan![5], "Write it up");
  // step: 99 is clamped to the last model step (index 4), never jumping to "Write it up" (index 5).
  assert.deepEqual(
    seen.map((s) => s.stage),
    [0, 4, 5],
  );
});

test("a job without a plan still shows live progress and ignores noise after specific work", async () => {
  const tasks = new Tasks(
    answering([
      { type: "reasoning" },
      { type: "web_search_call", action: { type: "search", queries: ["kyoto weather"] } },
      { type: "reasoning" },
      { type: "web_search_call", action: { type: "open_page", url: "https://jma.go.jp/forecast" } },
      { type: "code_interpreter_call" },
      { type: "image_generation_call" },
      message("SPOKEN: Sunny.\n\nSunny all week."),
    ]),
  );
  const steps: (string | undefined)[] = [];
  tasks.on("changed", (task) => steps.push(task.step));
  tasks.start({ title: "Weather", brief: "Check" });
  await finished(tasks);
  assert.deepEqual(steps, [
    "Getting started",
    "Thinking it through",
    "Searching the web",
    "Looked up “kyoto weather”",
    "Read jma.go.jp",
    "Working through the numbers",
    "Drawing",
    "Writing it up",
    undefined,
  ]);
});

test("writing stage counts words once a second, including Chinese", async () => {
  mock.timers.enable({ apis: ["Date"], now: 100_000 });
  try {
    const runWith = async (deltas: Array<{ afterMs: number; text: string }>, withPlan: boolean) => {
      async function* stream() {
        if (withPlan) {
          const plan = call("set_plan", { steps: ["Draft"] });
          yield { type: "response.output_item.added", item: plan };
          yield { type: "response.output_item.done", item: plan };
        }
        const msg = { type: "message", id: "m1", phase: "final_answer", content: [] };
        yield { type: "response.output_item.added", item: msg };
        let full = "";
        for (const { afterMs, text } of deltas) {
          mock.timers.tick(afterMs);
          full += text;
          yield { type: "response.output_text.delta", item_id: "m1", delta: text };
        }
        yield { type: "response.output_item.done", item: message(full, [], { id: "m1", phase: "final_answer" }) };
        yield { type: "response.completed", response: { id: "r1", usage: { input_tokens: 10, output_tokens: 10 } } };
      }
      const tasks = new Tasks(streaming([() => stream()]));
      const steps: (string | undefined)[] = [];
      tasks.on("changed", (task) => steps.push(task.step));
      tasks.start({ title: "Write", brief: "Write" });
      await finished(tasks);
      return steps;
    };

    const en = await runWith(
      [
        { afterMs: 400, text: "Hello" },
        { afterMs: 600, text: "" },
        { afterMs: 200, text: " world again" },
        { afterMs: 900, text: " friend" },
      ],
      true,
    );
    assert.deepEqual(en, ["Getting started", undefined, undefined, "1 word so far", "4 words so far", undefined]);

    const zh = await runWith(
      [
        { afterMs: 1100, text: "今天晚上去吃拉面" },
      ],
      true,
    );
    assert.ok(zh.some((s) => /^\d+ words so far$/.test(s ?? "")));

    const noPlan = await runWith([{ afterMs: 1500, text: "Hello world" }], false);
    assert.deepEqual(noPlan, ["Getting started", "Writing it up", undefined]);
  } finally {
    mock.timers.reset();
  }
});

test("a stalled response with checklist calls resumes once, counting both costs", async () => {
  const requests: Record<string, any>[] = [];
  const tasks = new Tasks(
    streaming([
      async function* (body) {
        requests.push(body);
        const plan = call("set_plan", { steps: ["Look up"] }, "call_plan");
        const step = call("start_step", { step: 1 }, "call_step");
        for (const item of [plan, step]) {
          yield { type: "response.output_item.added", item };
          yield { type: "response.output_item.done", item };
        }
        yield { type: "response.completed", response: { id: "resp_first", usage: { input_tokens: 500_000, output_tokens: 0 } } };
      },
      async function* (body) {
        requests.push(body);
        const msg = message("SPOKEN: Found it.\n\nHere it is.");
        yield { type: "response.output_item.added", item: msg };
        yield { type: "response.output_item.done", item: msg };
        yield { type: "response.completed", response: { id: "resp_second", usage: { input_tokens: 500_000, output_tokens: 0 } } };
      },
    ]),
  );
  tasks.start({ title: "Stall", brief: "Test" });
  const task = await finished(tasks);
  assert.deepEqual([task.status, task.spoken, task.report], ["done", "Found it.", "Here it is."]);
  assert.equal(requests.length, 2);
  assert.equal(requests[0]!.tools.length, 5);
  assert.match(requests[0]!.instructions, /set_plan/);
  assert.equal(requests[1]!.previous_response_id, "resp_first");
  assert.doesNotMatch(requests[1]!.instructions, /set_plan/);
  assert.equal(requests[1]!.tools.length, 3);
  assert.deepEqual(requests[1]!.input, [
    { type: "function_call_output", call_id: "call_plan", output: "ok" },
    { type: "function_call_output", call_id: "call_step", output: "ok" },
  ]);
  // 500k input tokens * $2/1M = $1.00 per response => $2.00 total.
  assert.equal(tasks.dollars, 2);
});

test("a stalled job only resumes once before failing as empty", async () => {
  let calls = 0;
  const tasks = new Tasks(
    streaming([
      async function* () {
        calls++;
        const plan = call("set_plan", { steps: ["Look up"] }, "c1");
        yield { type: "response.output_item.done", item: plan };
        yield { type: "response.completed", response: { id: "r1", usage: {} } };
      },
      async function* () {
        calls++;
        yield { type: "response.completed", response: { id: "r2", usage: {} } };
      },
    ]),
  );
  tasks.start({ title: "Empty", brief: "Test" });
  const task = await finished(tasks);
  assert.equal(calls, 2);
  assert.deepEqual([task.status, task.spoken], ["failed", "The job came back empty."]);
});

test("stopping mid-plan clears plan, stage and step", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let aborted = false;
  const tasks = new Tasks(
    streaming([
      async function* (_body, { signal }) {
        const plan = call("set_plan", { steps: ["One", "Two"] });
        yield { type: "response.output_item.done", item: plan };
        signal.addEventListener("abort", () => {
          aborted = true;
          release();
        });
        await gate;
        signal.throwIfAborted();
      },
    ]),
  );
  tasks.on("finished", () => assert.fail("announced a cancelled job"));
  const planned = new Promise<void>((resolve) => {
    tasks.on("changed", (t) => {
      if (t.plan) resolve();
    });
  });
  const task = tasks.start({ title: "Mid-plan", brief: "Stop me" });
  await planned;
  assert.equal(task.stage, 0);
  assert.equal(tasks.cancel(task.id), true);
  assert.equal(aborted, true);
  assert.deepEqual([task.status, task.plan, task.stage, task.step], ["cancelled", undefined, undefined, undefined]);
});

test("commentary messages are left out of the note and don't trigger Write it up", async () => {
  const tasks = new Tasks(
    answering([
      call("set_plan", { steps: ["Check"] }),
      message("Hold on, checking one more thing.", [], { id: "c1", phase: "commentary" }),
      message("SPOKEN: All set.\n\nThe real answer.", [], { id: "f1", phase: "final_answer" }),
    ]),
  );
  const stages: number[] = [];
  tasks.on("changed", ({ status, stage }) => {
    if (status === "working" && stage !== undefined) stages.push(stage);
  });
  tasks.start({ title: "Commentary", brief: "Skip chatter" });
  const task = await finished(tasks);
  assert.deepEqual(stages, [0, 1]);
  assert.deepEqual([task.spoken, task.report], ["All set.", "The real answer."]);
});
