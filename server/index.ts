import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import OpenAI from "openai";
import { createServer as createVite } from "vite";
import { WebSocketServer, type WebSocket } from "ws";
import type { KeySource, ToBrowser, ToServer } from "../shared/protocol.ts";
import type { Turn } from "../shared/turns.ts";
import { Call } from "./call.ts";
import { checkKey, explain, findKey, saveKey } from "./key.ts";
import { Tasks } from "./tasks.ts";

const PORT = Number(process.env.PORT) || 5178;
const HOST = "127.0.0.1";
const MAX_MESSAGE_BYTES = 24 * 1024 * 1024;
const REMEMBERED_TURNS = 60;

const found = findKey();
/** Where the key in use came from. Undefined while there isn't one that works. */
let key: KeySource | undefined = found?.source;
const openai = new OpenAI({ apiKey: found?.value ?? "none yet" });
const tasks = new Tasks(openai);
const memory: Turn[] = [];
let current: Call | undefined;

/**
 * This server can spend money, so only its own page may talk to it. Checking
 * Host as well as Origin also shuts out DNS rebinding.
 */
function isOwnPage(request: IncomingMessage): boolean {
  const local = [`localhost:${PORT}`, `127.0.0.1:${PORT}`];
  const { host, origin } = request.headers;
  return local.includes(host ?? "") && (origin === undefined || local.some((address) => origin === `http://${address}`));
}

const server = createServer((request, response) => {
  if (!isOwnPage(request)) return void response.writeHead(403).end();
  const file = request.url?.startsWith("/files/") ? tasks.files.get(request.url.slice("/files/".length)) : undefined;
  if (!file) return vite.middlewares(request, response);
  const inline = file.type.startsWith("image/");
  response.writeHead(200, {
    "Content-Type": file.type,
    "Content-Disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(file.name)}`,
    "Content-Security-Policy": "sandbox",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(file.bytes);
});

const vite = await createVite({ server: { middlewareMode: true, ws: { server } }, appType: "spa" });

const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });
server.on("upgrade", (request, socket, head) => {
  if (request.url !== "/ws") return; // Vite's own socket
  if (!isOwnPage(request) || !request.headers.origin) return void socket.destroy();
  sockets.handleUpgrade(request, socket, head, (ws) => connect(ws));
});

function connect(ws: WebSocket): void {
  const tell = (message: ToBrowser) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(message));
  const frames = new Map<string, (frame: { image?: string; error?: string }) => void>();
  let call: Call | undefined;

  const captureScreen = () =>
    new Promise<string>((resolve, reject) => {
      const id = randomUUID();
      const timer = setTimeout(() => settle({ error: "The screen capture timed out." }), 6_000);
      const settle = (frame: { image?: string; error?: string }) => {
        clearTimeout(timer);
        frames.delete(id);
        if (frame.image?.startsWith("data:image/")) resolve(frame.image);
        else reject(new Error(frame.error ?? "The screen couldn't be captured."));
      };
      frames.set(id, settle);
      tell({ type: "need_frame", id });
    });

  /** Tries the key you pasted, and keeps it if it works. */
  const takeKey = async (value: string) => {
    try {
      await checkKey(value);
      saveKey(value);
    } catch (error) {
      return tell({ type: "key_problem", message: explain(error) });
    }
    openai.apiKey = value;
    key = ".env";
    tell({ type: "key", source: key });
  };

  const startCall = async (sdp: string) => {
    if (!key) return tell({ type: "key_problem", message: "Add your OpenAI key first." });
    if (current && current !== call) return tell({ type: "call_failed", message: "You're already on a call with Mika in another tab." });
    // Dialling again from the same page replaces a call that never got going.
    call?.hangUp("dropped");
    const mine: Call = new Call({
      openai,
      tasks,
      memory: memory.slice(-REMEMBERED_TURNS),
      tell: (message) => call === mine && tell(message),
      captureScreen,
      onEnded: (_reason, said) => {
        memory.push(...said);
        memory.splice(0, Math.max(0, memory.length - REMEMBERED_TURNS));
        if (current === mine) current = undefined;
        if (call === mine) call = undefined;
      },
    });
    current = call = mine;
    try {
      const answer = await mine.start(sdp);
      if (call === mine) tell({ type: "answer", sdp: answer });
    } catch (error) {
      if (call !== mine) return;
      current = call = undefined;
      // OpenAI's authentication errors quote part of the key, so log only the status.
      const known = error instanceof OpenAI.APIError;
      console.error("Couldn't start the call:", known ? `${error.status} ${error.code}` : error);
      if (error instanceof OpenAI.AuthenticationError) {
        key = undefined;
        return tell({ type: "key_problem", message: explain(error) });
      }
      tell({ type: "call_failed", message: known ? explain(error) : "Something went wrong starting the call. The terminal running the app has the details." });
    }
  };

  const onChanged = (task: ReturnType<Tasks["list"]>[number]) => tell({ type: "task", task });
  const onForgotten = (id: string) => tell({ type: "task_forgotten", id });
  tasks.on("changed", onChanged).on("forgotten", onForgotten);

  ws.on("message", (data) => {
    let message: ToServer;
    try {
      message = JSON.parse(data.toString());
    } catch {
      return;
    }
    switch (message.type) {
      case "key":
        return void takeKey(message.value.trim());
      case "call":
        return void startCall(message.sdp);
      case "hangup":
        return call?.hangUp("you");
      case "screen":
        return call?.setSharing(message.on);
      case "muted":
        return call?.setMuted(message.on);
      case "typed":
        return call?.type(message.text.slice(0, 1500));
      case "frame":
        return frames.get(message.id)?.(message);
      case "cancel_task":
        return void tasks.cancel(message.id);
      case "forget_task":
        return tasks.forget(message.id);
    }
  });

  ws.on("close", () => {
    tasks.off("changed", onChanged).off("forgotten", onForgotten);
    call?.hangUp("dropped");
  });

  tell({ type: "hello", key, tasks: tasks.list() });
}

server.on("error", (error: NodeJS.ErrnoException) => {
  console.error(error.code === "EADDRINUSE" ? `Port ${PORT} is already in use. Close the other copy, or set PORT to another number.` : error);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(`\n  Mika is at http://localhost:${PORT}`);
  console.log(key ? `  Using the OpenAI key from ${key}\n` : "  Open it to add your OpenAI key\n");
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    current?.hangUp("dropped");
    setTimeout(() => process.exit(0), current ? 1_500 : 0);
  });
}
