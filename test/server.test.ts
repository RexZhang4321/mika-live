import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, get } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, before, test } from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import type { ToBrowser, ToServer } from "../shared/protocol.ts";

/*
 * The real server, started from a copy so that the .env it writes is never
 * yours, against a stand-in for OpenAI on this machine.
 */
const root = path.join(import.meta.dirname, "..");
const pasted = (name: string) => `sk-proj-${name}_0123456789abcdefghij`;
const GOOD = pasted("good");
/** Keys the stand-in turns down, and how. */
const refusals: Record<string, [status: number, code: string]> = {
  [pasted("wrong")]: [401, "invalid_api_key"],
  [pasted("broke")]: [429, "insufficient_quota"],
  [pasted("limited")]: [404, "model_not_found"],
};

const asked: { what: string; key: string }[] = [];
const openai = createServer((request, response) => {
  request.resume();
  const key = request.headers.authorization!.replace("Bearer ", "");
  asked.push({ what: `${request.method} ${request.url}`, key });
  const [status, code] = refusals[key] ?? [200];
  response.writeHead(status, { "Content-Type": "application/json", "x-should-retry": "false" });
  response.end(
    JSON.stringify(
      code
        ? { error: { code, message: `Something about ${key}` } }
        : { id: "gpt-live-1.2", session: { id: "live_test" }, transport: { type: "webrtc", sdp: "their answer" } },
    ),
  );
});
new WebSocketServer({ server: openai }).on("connection", (_socket, request) => {
  asked.push({ what: "side channel", key: request.headers.authorization!.replace("Bearer ", "") });
});

let folder: string;
let app: ChildProcess | undefined;
let port = 0;
let log = "";

async function start(): Promise<void> {
  const spare = createServer().listen(0, "127.0.0.1");
  await once(spare, "listening");
  port = (spare.address() as AddressInfo).port;
  spare.close();
  const standIn = `http://127.0.0.1:${(openai.address() as AddressInfo).port}/v1`;
  app = spawn(process.execPath, ["server/index.ts"], { cwd: folder, env: { ...process.env, PORT: String(port), OPENAI_API_KEY: "", OPENAI_BASE_URL: standIn } });
  const ready = new Promise<void>((resolve, reject) => {
    const read = (data: Buffer) => {
      log += data;
      if (log.includes(`localhost:${port}`)) resolve();
    };
    app!.stdout!.on("data", read);
    app!.stderr!.on("data", read);
    app!.once("exit", () => reject(new Error(`The server stopped: ${log}`)));
  });
  await ready;
}

async function stop(): Promise<void> {
  if (!app || app.exitCode !== null) return;
  app.kill();
  await once(app, "exit");
}

const said: string[] = [];
/** Opens the page's connection. `send` gives back the next thing the server says. */
async function visit() {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin: `http://127.0.0.1:${port}` });
  const next = async () => {
    const [data] = await once(socket, "message");
    said.push(String(data));
    return JSON.parse(String(data)) as ToBrowser;
  };
  const hello = await next();
  const send = (message: ToServer) => {
    socket.send(JSON.stringify(message));
    return next();
  };
  return { hello, send, leave: () => socket.close() };
}

const fetched = (url: string) =>
  new Promise<string>((resolve, reject) => {
    get({ host: "127.0.0.1", port, path: url, headers: { Host: `localhost:${port}` } }, async (response) => {
      let body = "";
      for await (const chunk of response) body += chunk;
      resolve(body);
    }).on("error", reject);
  });

before(async () => {
  await mkdir(path.join(root, "test-results"), { recursive: true });
  folder = await mkdtemp(path.join(root, "test-results", "server-"));
  for (const part of ["server", "shared", "package.json", "vite.config.ts"]) await cp(path.join(root, part), path.join(folder, part), { recursive: true });
  await once(openai.listen(0, "127.0.0.1"), "listening");
  await start();
}, { timeout: 60_000 });

after(async () => {
  await stop();
  openai.closeAllConnections();
  openai.close();
  await rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test("without a key, the page is told to ask for one, and a call can't start", async () => {
  const { hello, send, leave } = await visit();
  assert.deepEqual(hello, { type: "hello", tasks: [] });
  assert.deepEqual(await send({ type: "call", sdp: "our offer" }), { type: "key_problem", message: "Add your OpenAI key first." });
  assert.deepEqual(asked, []);
  leave();
});

test("a key that can't make calls is explained in plain words, and not saved", async () => {
  const { send, leave } = await visit();
  const problem = async (value: string) => {
    const reply = await send({ type: "key", value });
    assert.equal(reply.type, "key_problem");
    return reply.type === "key_problem" && reply.message;
  };
  assert.match((await problem("hunter2")) as string, /doesn't look like an OpenAI key/);
  assert.deepEqual(asked, [], "something that isn't a key should never leave this computer");
  assert.match((await problem(pasted("wrong"))) as string, /rejected this key/);
  assert.match((await problem(pasted("broke"))) as string, /out of credit/);
  assert.match((await problem(pasted("limited"))) as string, /can't use gpt-live-1\.2/);
  assert.equal(existsSync(path.join(folder, ".env")), false);
  leave();
});

test("a key that works is saved, and the next call uses it", async () => {
  const { send, leave } = await visit();
  assert.deepEqual(await send({ type: "key", value: `  ${GOOD}\n` }), { type: "key", source: ".env" });
  assert.equal(await readFile(path.join(folder, ".env"), "utf8"), `OPENAI_API_KEY=${GOOD}\n`);
  asked.length = 0;
  assert.deepEqual(await send({ type: "call", sdp: "our offer" }), { type: "answer", sdp: "their answer" });
  while (asked.length < 2) await once(openai, "upgrade");
  assert.deepEqual(asked.map(({ key }) => key), [GOOD, GOOD]);
  assert.equal(asked[1]!.what, "side channel");
  leave();
});

test("the saved key can't be read back, however you spell the file's name", async () => {
  const here = `/@fs/${folder.replaceAll("\\", "/")}`;
  const names = [".env", ".ENV", "%2eenv", ".env.", ".env%20", ".env/.", ".env\\", ".env::$DATA", "ENV~1"];
  const places = ["/", "//", "/shared/../", "/shared/..%2f", `${here}/`, `${here}/shared/../`];
  const ways = ["", "?raw", "?import&raw", "?raw??", "?inline&import", "?.svg?.wasm?init"];
  const urls = places.flatMap((place) => names.flatMap((name) => ways.map((way) => place + name + way)));
  const encoded = Buffer.from(`OPENAI_API_KEY=${GOOD}`).toString("base64").slice(0, 40);
  for (const [i, body] of (await Promise.all(urls.map(fetched))).entries()) {
    assert.ok(!body.includes(GOOD) && !body.includes(encoded), `${urls[i]} gave the key away`);
  }
  assert.match(await fetched("/shared/turns.ts"), /class Turns/, "the server should still be serving the page's own files");
});

test("a saved key is found next time, and asked for again if OpenAI stops taking it", async () => {
  await stop();
  await start();
  const { hello, send, leave } = await visit();
  assert.deepEqual(hello, { type: "hello", key: ".env", tasks: [] });
  refusals[GOOD] = [401, "invalid_api_key"];
  const reply = await send({ type: "call", sdp: "our offer" });
  assert.match(reply.type === "key_problem" ? reply.message : "", /rejected this key/);
  leave();
  assert.equal("key" in (await visit()).hello, false);
});

test("no key ever showed up in the log, or in anything the page was told", () => {
  assert.ok(log && said.length);
  assert.ok(![log, ...said].join().includes("0123456789"));
});
