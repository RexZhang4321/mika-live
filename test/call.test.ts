import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, mock, test } from "node:test";
import OpenAI from "openai";
import { WebSocketServer, type WebSocket } from "ws";
import { Call } from "../server/call.ts";
import { Tasks } from "../server/tasks.ts";
import type { EndReason, ToBrowser } from "../shared/protocol.ts";
import type { Turn } from "../shared/turns.ts";

type Words = { content: { text: string }[] };
type Sent = { type: string; content?: string; item?: Partial<Words> & { type: string; call_id?: string; output?: unknown } };

// One clock for the whole file, moved by hand. Network traffic still runs in real time.
mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.now() });

let hangUp: (() => Promise<void>) | undefined;
afterEach(() => hangUp?.());

/** A live call against a stand-in for OpenAI on this machine. */
async function startCall(memory: Turn[] = []) {
  const sent: Sent[] = [];
  let opening: Words[] = [];
  let line: WebSocket | undefined;
  const http = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    opening = JSON.parse(body).session?.input ?? opening;
    response.setHeader("Content-Type", "application/json");
    response.end(
      JSON.stringify(
        request.url!.endsWith("/decisions")
          ? { answers: [], usage: { input_tokens: 0 } }
          : { session: { id: "live_test" }, transport: { type: "webrtc", sdp: "their answer" } },
      ),
    );
  });
  const sockets = new WebSocketServer({ server: http });
  sockets.on("connection", (socket) => {
    line = socket;
    socket.on("message", (data) => {
      const event: Sent = JSON.parse(data.toString());
      sent.push(event);
      if (event.type === "session.close") socket.send(JSON.stringify({ type: "session.closed" }));
    });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  hangUp = async () => {
    call.hangUp("you");
    await settle();
    for (const socket of sockets.clients) socket.terminate();
    http.closeAllConnections();
    http.close();
  };

  const openai = new OpenAI({ apiKey: "sk-test", baseURL: `http://127.0.0.1:${(http.address() as AddressInfo).port}/v1` });
  const tasks = new Tasks(openai);
  const told: ToBrowser[] = [];
  let ended: EndReason | undefined;
  const call = new Call({
    openai,
    tasks,
    memory,
    tell: (message) => told.push(message),
    captureScreen: async () => "data:image/png;base64,AAAA",
    onEnded: (reason) => (ended = reason),
  });
  const connected = new Promise((resolve) => sockets.once("connection", resolve));
  assert.equal(await call.start("our offer"), "their answer");
  await connected;

  /** Resolves once everything sent so far, in both directions, has been dealt with. */
  const settle = async () => {
    for (let trip = 0; trip < 2 && line!.readyState === line!.OPEN; trip++) {
      await new Promise<unknown>((resolve) => {
        line!.once("pong", resolve).once("close", resolve);
        line!.ping();
      });
      line!.removeAllListeners("close");
    }
  };
  /** Moves the clock a second at a time, letting the consequences play out. */
  const pass = async (seconds: number) => {
    for (let i = 0; i < seconds; i++) {
      mock.timers.tick(1000);
      await settle();
    }
  };
  let events = 0;
  const receive = (event: object) => line!.send(JSON.stringify({ event_id: `event_${++events}`, ...event }));
  const backend = (event: object) => receive({ type: "response.event", delegation_id: "d1", event });
  receive({ type: "session.started" });
  await settle();
  return { call, tasks, told, sent, opening, receive, backend, settle, pass, ended: () => ended, of: (type: string) => sent.filter((event) => event.type === type) };
}

const useTool = (name: string, call_id: string, args = {}) => ({
  type: "response.output_item.done",
  item: { type: "function_call", name, call_id, arguments: JSON.stringify(args) },
});

test("nobody pays for an empty room: she asks if you're there, then hangs up", async () => {
  const { pass, ended, of } = await startCall();
  await pass(235);
  assert.equal(of("session.commentary.append").length, 0);
  await pass(10);
  assert.match(of("session.commentary.append")[0]!.content!, /still there/);
  await pass(50);
  assert.equal(of("session.close").length, 0);
  await pass(15);
  assert.equal(of("session.close").length, 1);
  assert.equal(ended(), "silence");
});

test("saying anything keeps the call going", async () => {
  const { receive, pass, settle, of } = await startCall();
  await pass(245);
  assert.equal(of("session.commentary.append").length, 1);
  receive({ type: "session.input_transcript.delta", delta: "Yeah, still here.", start_ms: 0, end_ms: 900 });
  await settle();
  await pass(180);
  assert.equal(of("session.close").length, 0);
});

test("tools asked for together all report back before she carries on, once", async () => {
  const { sent, backend, settle, tasks } = await startCall();
  backend(useTool("set_reminder", "a", { about: "Tea", in_seconds: 90 }));
  backend(useTool("check_jobs", "b"));
  backend({ type: "response.completed", response: { usage: { input_tokens: 10, output_tokens: 10 } } });
  await settle();
  assert.deepEqual(
    sent.map(({ type, item }) => [type, item?.call_id]),
    [["response.item.create", "a"], ["response.item.create", "b"], ["response.create", undefined]],
  );
  assert.deepEqual(tasks.list().map(({ title }) => title), ["Tea"]);
});

test("events replayed after a reconnect don't run twice", async () => {
  const { receive, backend, settle, of, tasks } = await startCall();
  const reminder = { type: "response.event", delegation_id: "d1", event_id: "same", event: useTool("set_reminder", "a", { about: "Tea", in_seconds: 90 }) };
  receive(reminder);
  receive(reminder);
  backend({ type: "response.completed", response: { usage: {} } });
  await settle();
  assert.equal(tasks.list().length, 1);
  assert.equal(of("response.item.create").length, 1);
});

test("a long typed message reaches her whole, in pieces OpenAI accepts, and she answers once", async () => {
  const { call, settle, of } = await startCall();
  for (const text of ["今天发生了一件很有意思的事，".repeat(120).slice(0, 1500), "It was a dark and stormy night. ".repeat(50).slice(0, 1500)]) {
    const before = of("session.thinking.append").length;
    call.type(text);
    await settle();
    const pieces = of("session.thinking.append").slice(before).map(({ content }) => content!);
    assert.ok(pieces.every((piece) => Buffer.byteLength(piece) <= 500));
    assert.equal(pieces.map((piece) => /^They typed a long message\. Part \d+ of \d+: "(.*)"\./.exec(piece)![1]).join(""), text);
    assert.deepEqual(pieces.map((piece) => piece.endsWith("Reply aloud now.")), pieces.map((_, i) => i === pieces.length - 1));
    // The backend has no such limit, and needs the exact text in one piece.
    assert.equal(of("response.item.create").at(-1)!.item!.content![0]!.text, `Typed in chat: ${text}`);
  }
});

test("a short typed message goes to her as it is", async () => {
  const { call, settle, of } = await startCall();
  call.type("brb, tea");
  await settle();
  assert.deepEqual(of("session.thinking.append").map(({ content }) => content), ['They typed "brb, tea". Reply aloud now.']);
});

test("after a very long chat, the newest part of it comes along to the next call", async () => {
  const memory = Array.from({ length: 60 }, (_, i): Turn => ({ id: i, who: i % 2 ? "mika" : "you", text: `${i} ${"and then ".repeat(80)}`, laughs: 0, start: 0, end: 0 }));
  const { opening } = await startCall(memory);
  const texts = opening.map(({ content }) => content[0]!.text);
  assert.ok(texts.length > 5 && Buffer.byteLength(texts.join("")) < 8192, `${texts.length} messages`);
  assert.deepEqual(texts.slice(0, -1), memory.slice(1 - texts.length).map(({ text }) => text));
  assert.match(texts.at(-1)!, /called you back/);
});

test("she can only look at a screen that's being shared", async () => {
  const { call, backend, settle, sent, told } = await startCall();
  const look = async (id: string) => {
    backend(useTool("read_screen", id));
    backend({ type: "response.completed", response: { usage: {} } });
    await settle();
    return JSON.stringify(sent.find(({ item }) => item?.call_id === id)!.item!.output);
  };
  assert.match(await look("before"), /aren't sharing/);
  call.setSharing(true);
  assert.match(await look("during"), /data:image\/png;base64,AAAA/);
  assert.deepEqual(told.filter(({ type }) => type === "looking"), [{ type: "looking", on: true }, { type: "looking", on: false }]);
  call.setSharing(false);
  assert.match(await look("after"), /aren't sharing/);
});

test("a reminder that comes due is handed to her to bring up, once", async () => {
  const { tasks, pass, of } = await startCall();
  tasks.remind("Take the tea out", 30);
  await pass(30);
  assert.match(of("session.commentary.append")[0]!.content!, /Take the tea out/);
  assert.deepEqual(tasks.takeUntold(), []);
});

test("news of a finished job is cut down to something she can be told in one go", async () => {
  const { tasks, settle, of } = await startCall();
  tasks.emit("finished", { id: "j1", kind: "work", title: "Ramen ".repeat(50), status: "done", startedAt: Date.now(), spoken: "So many places. ".repeat(200) });
  await settle();
  const { content } = of("session.commentary.append")[0]!;
  assert.match(content!, /The full note is on their screen\. Bring it up now/);
  assert.ok(content!.length < 600);
});

test("she is told at each stage change and not in between, then after 12 s", async () => {
  const { tasks, settle, pass, of } = await startCall();
  const task = {
    id: "j1",
    kind: "work" as const,
    title: "Late night ramen",
    status: "working" as const,
    startedAt: Date.now(),
    step: "Getting started",
  };
  tasks.emit("changed", task);
  await settle();
  assert.equal(of("session.thinking.append").length, 0);

  // Plan arrives -> told immediately.
  Object.assign(task, { plan: ["Find late night ramen", "Compare menus and pick", "Write it up"], stage: 0, step: undefined });
  tasks.emit("changed", task);
  await settle();
  assert.equal(of("session.thinking.append").length, 1);
  assert.equal(
    of("session.thinking.append")[0]!.content,
    "Progress on “Late night ramen”: step 1 of 3, Find late night ramen. Not finished yet; no need to mention it.",
  );

  // Detail within same stage before 12 s -> not told.
  await pass(4);
  Object.assign(task, { step: "Searching the web" });
  tasks.emit("changed", task);
  await settle();
  assert.equal(of("session.thinking.append").length, 1);

  // Stage changes -> told immediately.
  Object.assign(task, { stage: 1, step: undefined });
  tasks.emit("changed", task);
  await settle();
  assert.equal(of("session.thinking.append").length, 2);
  assert.equal(
    of("session.thinking.append")[1]!.content,
    "Progress on “Late night ramen”: step 2 of 3, Compare menus and pick. Not finished yet; no need to mention it.",
  );

  // 12 s later on the same stage with a detail -> told with the detail.
  await pass(12);
  Object.assign(task, { step: "Looked up “cospa ramen menu”" });
  tasks.emit("changed", task);
  await settle();
  assert.equal(of("session.thinking.append").length, 3);
  assert.equal(
    of("session.thinking.append")[2]!.content,
    "Progress on “Late night ramen”: step 2 of 3, Compare menus and pick. Looked up “cospa ramen menu”. Not finished yet; no need to mention it.",
  );
});

test("check_jobs lists what's done, what's happening now and what's next", async () => {
  const { tasks, backend, settle, sent } = await startCall();
  // Register a running job via Tasks internals by starting and mutating before check_jobs.
  const task = tasks.remind("placeholder", 60);
  Object.assign(task, {
    kind: "work",
    title: "Late night ramen",
    dueAt: undefined,
    plan: ["Find late night ramen", "Compare menus and pick", "Write it up"],
    stage: 1,
    step: "Looked up “cospa ramen menu”",
  });
  backend(useTool("check_jobs", "cj1"));
  backend({ type: "response.completed", response: { usage: {} } });
  await settle();
  const output = sent.find(({ item }) => item?.call_id === "cj1")!.item!.output as string;
  assert.match(output, /step 2 of 3/);
  assert.match(output, /Done: Find late night ramen\./);
  assert.match(output, /Now: Compare menus and pick \(Looked up “cospa ramen menu”\)\./);
  assert.match(output, /Next: Write it up\./);
});
