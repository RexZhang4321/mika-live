import type { Mouth } from "./avatar/mouth.ts";
import workletUrl from "./avatar/viseme-worklet.ts?worker&url";

const QUIET_DB = -58;
const LOUD_DB = -18;
const SPEAKING = 0.28;
/** Even a quiet room makes a little noise. Nothing at all means a dead or muted microphone, or the wrong one. */
const NOTHING_DB = -90;
const NOTHING_FOR_S = 3;

/** Listens to both ends of the call: hers moves the mouth, yours moves your ribbon. */
export class Voices {
  /** How loud you are right now, 0 to 1. */
  yourLevel = 0;
  youSpeaking = false;

  private readonly context = new AudioContext({ latencyHint: "interactive" });
  private readonly ready: Promise<void>;
  private readonly mouth: Mouth;
  private readonly onSilence: (silent: boolean) => void;
  private readonly samples = new Float32Array(1024);
  private you?: MediaStreamAudioSourceNode;
  private mic?: AnalyserNode;
  private silent = false;
  private silentFor = 0;
  private nodes: AudioNode[] = [];
  private lastLoudAt = 0;

  /** `onSilence` hears when your microphone goes completely dead, and when it comes back. */
  constructor(mouth: Mouth, onSilence: (silent: boolean) => void) {
    this.mouth = mouth;
    this.onSilence = onSilence;
    this.ready = this.context.audioWorklet.addModule(workletUrl);
  }

  /** Browsers keep audio off until a click, so call this from one. */
  wake(): void {
    void this.context.resume();
  }

  /** `stream` must also be playing in an <audio> element, or Chrome sends silence. */
  async hearMika(stream: MediaStream): Promise<void> {
    await this.ready;
    const source = this.context.createMediaStreamSource(stream);
    const analysis = new AudioWorkletNode(this.context, "visemes", { numberOfOutputs: 0, channelCount: 1, channelCountMode: "explicit" });
    analysis.port.onmessage = ({ data }: MessageEvent<Float32Array>) => this.mouth.hear(data);
    source.connect(analysis);
    this.nodes.push(source, analysis);
  }

  /** Call again to switch to another microphone. */
  hearYou(stream: MediaStream): void {
    this.you?.disconnect();
    this.you = this.context.createMediaStreamSource(stream);
    this.mic = this.context.createAnalyser();
    this.mic.fftSize = this.samples.length;
    this.you.connect(this.mic);
    this.notice(0);
  }

  /** Call once a frame. */
  update(dt: number, muted: boolean): void {
    let target = 0;
    if (this.mic) {
      this.mic.getFloatTimeDomainData(this.samples);
      let energy = 0;
      for (const sample of this.samples) energy += sample * sample;
      const db = 10 * Math.log10(energy / this.samples.length + 1e-10);
      target = Math.min(1, Math.max(0, (db - QUIET_DB) / (LOUD_DB - QUIET_DB)));
      this.notice(muted || db > NOTHING_DB ? 0 : this.silentFor + dt);
    }
    this.yourLevel += (target - this.yourLevel) * (1 - Math.exp(-dt / (target > this.yourLevel ? 0.03 : 0.12)));
    const now = performance.now();
    if (target > SPEAKING) this.lastLoudAt = now;
    this.youSpeaking = now - this.lastLoudAt < 320;
  }

  stop(): void {
    for (const node of this.nodes) node.disconnect();
    this.nodes = [];
    this.you?.disconnect();
    this.you = this.mic = undefined;
    this.notice(0);
    this.mouth.rest();
  }

  private notice(silentFor: number): void {
    this.silentFor = silentFor;
    const silent = silentFor > NOTHING_FOR_S;
    if (silent !== this.silent) this.onSilence((this.silent = silent));
  }
}
