import type { ServerEvent } from "openai/resources/live/live";
import type { ResponseStreamEvent } from "openai/resources/responses/responses";
import type { CallCost, Cue, EndReason, KeySource, Task, ToBrowser, ToServer } from "../shared/protocol.ts";
import { Turns, type Turn } from "../shared/turns.ts";
import { Mouth } from "./avatar/mouth.ts";
import type { Emotion, Gesture, Performer } from "./avatar/performer.ts";
import { microphones, openMicrophone, type Microphone } from "./microphone.ts";
import { preferSharpText, SharedScreen } from "./screen.ts";
import { Voices } from "./voices.ts";

export interface PhoneState {
  /** Our own server, not OpenAI. */
  server: "connecting" | "ready" | "lost";
  /** Where your OpenAI key came from, once there's one that works. */
  key?: KeySource;
  /** The box for pasting a key, while it's open. */
  keyBox?: { checking?: boolean; problem?: string };
  phase: "idle" | "calling" | "live" | "ending";
  problem?: string;
  startedAt?: number;
  muted: boolean;
  /** The microphones you can choose from, and the id of the one she's hearing. */
  mics: Microphone[];
  mic?: string;
  /** That microphone is sending nothing at all. */
  silent: boolean;
  /** The preview of what you're sharing. */
  screen?: MediaStream;
  /** She's taking a close look at your screen. */
  reading: boolean;
  /** She's waiting for something to come back. */
  thinking: boolean;
  /** The latest thing each of you said. */
  mika?: Turn;
  you?: Turn;
  cost: CallCost;
  lastCall?: { reason: EndReason; cost: CallCost };
  tasks: Task[];
  openTask?: string;
}

/** Where this browser remembers the microphone you picked. */
const PICKED_MIC = "mika.microphone";
const NO_COST: CallCost = { seconds: 0, dollars: 0 };
const LISTENING_SOUND = /^(mm|mhm|uh-?huh|yeah|yep|right|oh|ooh|ah|okay|ok|wow|no way|sure|totally|aw)\b/i;

/**
 * A call that connects says so within a second. Now and then one opens but never
 * starts, on OpenAI's side, and nothing more will ever come out of it.
 */
const RING_MS = 8_000;
const RINGS = 2;

/** How sure a gesture has to be before she makes it. */
const GESTURE_AT: Record<Exclude<Gesture, "wave">, number> = { nod: 0.45, shake: 0.4, tilt: 0.38, lean_in: 0.4, laugh: 0.42 };

/** Everything between the interface and the call. */
export class Phone {
  state: PhoneState = { server: "connecting", phase: "idle", muted: false, mics: [], silent: false, reading: false, thinking: false, cost: NO_COST, tasks: [] };
  readonly mouth = new Mouth();
  readonly voices = new Voices(this.mouth, (silent) => this.set({ silent }));
  /** Set once the avatar has loaded. */
  performer?: Performer;

  private readonly listeners = new Set<() => void>();
  private socket?: WebSocket;
  private pc?: RTCPeerConnection;
  private audio?: RTCRtpSender;
  private video?: RTCRtpSender;
  private mic?: MediaStream;
  private shared?: SharedScreen;
  private readonly speaker = new Audio();
  private turns = new Turns();
  private rings = 0;
  private ringing?: ReturnType<typeof setTimeout>;
  private toolsUsed = 0;
  private thinkingTimer?: ReturnType<typeof setTimeout>;

  constructor() {
    this.connect();
    addEventListener("pagehide", () => this.send({ type: "hangup" }));
    navigator.mediaDevices.addEventListener("devicechange", () => void this.listMics());
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  snapshot = () => this.state;

  private set(change: Partial<PhoneState>): void {
    this.state = { ...this.state, ...change };
    for (const listener of this.listeners) listener();
  }

  async call(): Promise<void> {
    if (this.state.phase !== "idle") return;
    this.voices.wake();
    this.turns = new Turns();
    this.set({ phase: "calling", problem: undefined, lastCall: undefined, mika: undefined, you: undefined, cost: NO_COST, muted: false });
    try {
      this.mic = await openMicrophone(localStorage.getItem(PICKED_MIC) ?? undefined);
      this.voices.hearYou(this.mic);
      void this.listMics();
      this.rings = 0;
      await this.dial(this.mic);
    } catch (error) {
      this.end(explain(error));
    }
  }

  private async dial(mic: MediaStream): Promise<void> {
    this.rings++;
    this.pc?.close();
    const pc = (this.pc = new RTCPeerConnection());
    this.audio = pc.addTrack(mic.getAudioTracks()[0]!, mic);
    // Reserved now so sharing your screen later doesn't need a new connection.
    this.video = pc.addTransceiver("video", { direction: "sendonly" }).sender;
    pc.ontrack = ({ track }) => {
      const stream = new MediaStream([track]);
      this.speaker.srcObject = stream;
      void this.speaker.play();
      void this.voices.hearMika(stream);
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed") this.end("The connection to OpenAI dropped. Check your internet, then call again.");
    };
    const events = pc.createDataChannel("oai-events");
    events.onmessage = ({ data }) => this.hear(JSON.parse(data) as ServerEvent);

    await pc.setLocalDescription(await pc.createOffer());
    await gathered(pc);
    if (this.pc === pc) this.send({ type: "call", sdp: pc.localDescription!.sdp });
  }

  /** Waits for her to pick up, and dials once more before giving up. */
  private ring(): void {
    clearTimeout(this.ringing);
    this.ringing = setTimeout(() => {
      if (this.state.phase !== "calling" || !this.mic) return;
      if (this.rings < RINGS) this.dial(this.mic).catch((error) => this.end(explain(error)));
      else this.end("Mika didn't pick up. Check your internet connection, then call again.");
    }, RING_MS);
  }

  hangUp(): void {
    if (this.state.phase === "idle" || this.state.phase === "ending") return;
    const wasLive = this.state.phase === "live";
    this.send({ type: "hangup" });
    this.disconnect();
    this.set({ phase: wasLive ? "ending" : "idle" });
  }

  toggleMute(): void {
    const muted = !this.state.muted;
    for (const track of this.mic?.getAudioTracks() ?? []) track.enabled = !muted;
    this.send({ type: "muted", on: muted });
    this.set({ muted });
  }

  /** Changes microphone without interrupting the call, and remembers it for next time. */
  async switchMic(id: string): Promise<void> {
    const sender = this.audio;
    if (!sender) return;
    const mic = await openMicrophone(id).catch((error) => void this.set({ problem: explain(error) }));
    if (!mic) return;
    const track = mic.getAudioTracks()[0]!;
    track.enabled = !this.state.muted;
    if (this.audio === sender) await sender.replaceTrack(track).catch(() => {});
    // You may have hung up while it was opening.
    if (this.audio !== sender) return track.stop();
    for (const old of this.mic?.getTracks() ?? []) old.stop();
    this.mic = mic;
    this.voices.hearYou(mic);
    localStorage.setItem(PICKED_MIC, id);
    await this.listMics();
  }

  private async listMics(): Promise<void> {
    const mics = await microphones();
    this.set({ mics, mic: this.mic?.getAudioTracks()[0]?.getSettings().deviceId });
  }

  async share(): Promise<void> {
    if (this.state.phase !== "live" || this.shared) return;
    try {
      const shared = await SharedScreen.choose();
      if (!shared) return;
      if (this.state.phase !== "live" || !this.video) return shared.stop();
      this.shared = shared;
      // The browser's own "Stop sharing" bar ends the track without telling us otherwise.
      shared.track.addEventListener("ended", () => this.stopSharing());
      await this.video.replaceTrack(shared.track);
      await preferSharpText(this.video);
      this.set({ screen: shared.stream, problem: undefined });
      this.performer?.look("screen", 2.4);
      // Give the first frames a moment to reach her before asking what she sees.
      setTimeout(() => this.shared === shared && this.send({ type: "screen", on: true }), 700);
    } catch (error) {
      this.set({ problem: `Couldn't share your screen: ${error instanceof Error ? error.message : error}` });
    }
  }

  stopSharing(): void {
    if (!this.shared) return;
    this.shared.stop();
    this.shared = undefined;
    void this.video?.replaceTrack(null);
    this.send({ type: "screen", on: false });
    this.set({ screen: undefined, reading: false });
  }

  type(text: string): void {
    const message = text.trim();
    if (!message || this.state.phase !== "live") return;
    this.send({ type: "typed", text: message });
    this.set({ you: this.turns.type(message, Date.now() - this.state.startedAt!) });
  }

  /** Opens or closes the box for pasting a key. */
  changeKey(open: boolean): void {
    this.set({ keyBox: open ? {} : undefined });
  }

  saveKey(value: string): void {
    this.send({ type: "key", value });
    this.set({ keyBox: { checking: true } });
  }

  openTask(id: string | undefined): void {
    this.set({ openTask: id });
  }

  cancelTask(id: string): void {
    this.send({ type: "cancel_task", id });
  }

  forgetTask(id: string): void {
    this.send({ type: "forget_task", id });
  }

  dismissProblem(): void {
    this.set({ problem: undefined });
  }

  /** Tidies up this end of the call. Safe to call twice. */
  private disconnect(): void {
    if (this.state.phase === "live") this.performer?.sayGoodbye();
    this.shared?.stop();
    this.shared = undefined;
    for (const track of this.mic?.getTracks() ?? []) track.stop();
    this.mic = undefined;
    if (this.pc) this.pc.onconnectionstatechange = null;
    this.pc?.close();
    this.pc = this.audio = this.video = undefined;
    this.speaker.srcObject = null;
    this.voices.stop();
    clearTimeout(this.ringing);
    clearTimeout(this.thinkingTimer);
    this.set({ screen: undefined, reading: false, thinking: false, startedAt: undefined });
  }

  private end(problem?: string): void {
    this.send({ type: "hangup" });
    this.disconnect();
    this.set({ phase: "idle", problem });
  }

  /** Events straight from the voice model, over the call's data channel. */
  private hear(event: ServerEvent): void {
    switch (event.type) {
      case "session.started":
        clearTimeout(this.ringing);
        this.set({ phase: "live", startedAt: Date.now() });
        break;
      case "session.input_transcript.delta": {
        const turn = this.turns.add("you", event.delta, event.start_ms, event.end_ms);
        if (turn) this.set({ you: { ...turn } });
        break;
      }
      case "session.output_transcript.delta": {
        const before = this.state.mika;
        const turn = this.turns.add("mika", event.delta, event.start_ms, event.end_ms);
        if (!turn) break;
        this.set({ mika: { ...turn } });
        if (!before) this.performer?.act("wave");
        else if (turn.laughs > (turn.id === before.id ? before.laughs : 0)) this.performer?.act("laugh");
        else if (this.voices.youSpeaking && LISTENING_SOUND.test(turn.text)) this.performer?.act("nod", 0.55);
        break;
      }
      case "session.delegation.created":
        this.toolsUsed = 0;
        this.wait(true);
        break;
      case "response.event": {
        const nested = event.event as unknown as ResponseStreamEvent;
        if (nested.type === "response.created") this.toolsUsed = 0;
        if (nested.type === "response.output_item.done" && nested.item.type === "function_call") this.toolsUsed++;
        // A response that called functions gets a follow-up with their results.
        if (nested.type === "response.failed" || (nested.type === "response.completed" && !this.toolsUsed)) this.wait(false);
        break;
      }
    }
  }

  private wait(thinking: boolean): void {
    clearTimeout(this.thinkingTimer);
    if (thinking) this.thinkingTimer = setTimeout(() => this.set({ thinking: false }), 25_000);
    if (thinking !== this.state.thinking) this.set({ thinking });
  }

  /** Turns the running read on the conversation into a face and a gesture. */
  private react({ emotion, gesture }: Cue): void {
    this.performer?.feel(emotion as Partial<Record<Emotion, number>>);
    const likely = Object.entries(GESTURE_AT).find(([name, threshold]) => (gesture[name] ?? 0) >= threshold);
    if (likely) this.performer?.act(likely[0] as Gesture, 0.6 + 0.5 * (gesture[likely[0]]! - likely[1]));
  }

  private connect(): void {
    const socket = (this.socket = new WebSocket(`ws://${location.host}/ws`));
    socket.onmessage = ({ data }) => void this.receive(JSON.parse(data) as ToBrowser);
    socket.onclose = () => {
      if (this.state.phase !== "idle") {
        this.disconnect();
        this.set({ phase: "idle" });
      }
      this.set({ server: "lost" });
      setTimeout(() => this.connect(), 1500);
    };
  }

  private send(message: ToServer): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }

  private async receive(message: ToBrowser): Promise<void> {
    switch (message.type) {
      case "hello":
        this.set({ server: "ready", key: message.key, keyBox: message.key ? undefined : {}, tasks: message.tasks });
        break;
      case "key":
        this.set({ key: message.source, keyBox: undefined });
        break;
      case "key_problem":
        if (this.state.phase !== "idle") {
          // The key in use was turned down, so the call can't start. After a bad paste, the old key still works.
          this.end();
          this.set({ key: undefined });
        }
        this.set({ keyBox: { problem: message.message } });
        break;
      case "answer":
        this.ring();
        await this.pc?.setRemoteDescription({ type: "answer", sdp: message.sdp }).catch((error) => this.end(explain(error)));
        break;
      case "call_failed":
        this.disconnect();
        this.set({ phase: "idle", problem: message.message });
        break;
      case "need_frame":
        try {
          if (!this.shared) throw new Error("Nothing is being shared.");
          this.send({ type: "frame", id: message.id, image: await this.shared.still() });
        } catch (error) {
          this.send({ type: "frame", id: message.id, error: error instanceof Error ? error.message : String(error) });
        }
        break;
      case "looking":
        this.set({ reading: message.on });
        break;
      case "task": {
        const isNew = !this.state.tasks.some(({ id }) => id === message.task.id);
        this.set({
          tasks: isNew ? [...this.state.tasks, message.task] : this.state.tasks.map((task) => (task.id === message.task.id ? message.task : task)),
        });
        if (isNew || message.task.status === "done") this.performer?.look("notes", 1.5);
        break;
      }
      case "task_forgotten":
        this.set({
          tasks: this.state.tasks.filter(({ id }) => id !== message.id),
          openTask: this.state.openTask === message.id ? undefined : this.state.openTask,
        });
        break;
      case "show_task":
        this.set({ openTask: message.id });
        break;
      case "cue":
        this.react(message.cue);
        break;
      case "cost":
        this.set({ cost: message.cost });
        break;
      case "ended":
        // That was the call that never started. ring() is already dialling another.
        if (this.state.phase === "calling") break;
        this.disconnect();
        this.set({ phase: "idle", cost: message.cost, lastCall: message.cost.seconds ? { reason: message.reason, cost: message.cost } : undefined });
        break;
    }
  }
}

/** Waits for the network paths to be listed, but not for slow ones. */
function gathered(pc: RTCPeerConnection): Promise<void> {
  return new Promise((resolve) => {
    if (pc.iceGatheringState === "complete") return resolve();
    const timer = setTimeout(resolve, 1500);
    pc.addEventListener("icegatheringstatechange", () => {
      if (pc.iceGatheringState !== "complete") return;
      clearTimeout(timer);
      resolve();
    });
  });
}

function explain(error: unknown): string {
  const name = error instanceof DOMException ? error.name : "";
  if (name === "NotAllowedError") return "Mika can't hear you yet. Allow the microphone from the icon in the address bar, then call again.";
  if (name === "NotFoundError") return "No microphone found. Plug one in, then call again.";
  if (name === "NotReadableError") return "Another app is holding the microphone. Close it, then call again.";
  return `The call didn't go through: ${error instanceof Error ? error.message : error}`;
}
