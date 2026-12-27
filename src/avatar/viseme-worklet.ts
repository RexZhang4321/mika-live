/**
 * Runs on the audio thread: listens to Mika's voice and, every 10 ms, reports
 * which mouth shape the sound calls for.
 *
 * Message layout: [context time, loudness in dB, probability of each class].
 */
import { BANDS, HOP_SECONDS, VisemeFeatures } from "./viseme-features.ts";
import model from "./viseme-model.json";

declare const sampleRate: number;
declare const currentTime: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: new () => AudioWorkletProcessor): void;

const CLASSES = model.classes.length;
const HIDDEN = model.hidden;

class VisemeProcessor extends AudioWorkletProcessor {
  private readonly analysis = new VisemeFeatures(sampleRate);
  private readonly ring = new Float32Array(this.analysis.windowSize);
  private readonly hop = Math.round(sampleRate * HOP_SECONDS);
  private readonly hidden = new Float32Array(HIDDEN);
  private at = 0;
  private untilHop = this.hop;

  process(inputs: Float32Array[][]): boolean {
    const samples = inputs[0]?.[0];
    if (!samples) return true;
    for (const sample of samples) {
      this.ring[this.at] = sample;
      this.at = (this.at + 1) % this.ring.length;
      if (--this.untilHop === 0) {
        this.untilHop = this.hop;
        this.report();
      }
    }
    return true;
  }

  private report() {
    const { ring, hidden } = this;
    const x = this.analysis.compute((i) => ring[(this.at + i) % ring.length]!);

    for (let j = 0; j < HIDDEN; j++) {
      let sum = model.b1[j]!;
      for (let i = 0; i < BANDS; i++) sum += model.w1[j * BANDS + i]! * x[i]!;
      hidden[j] = Math.tanh(sum);
    }
    const message = new Float32Array(2 + CLASSES);
    let total = 0;
    for (let c = 0; c < CLASSES; c++) {
      let sum = model.b2[c]!;
      for (let j = 0; j < HIDDEN; j++) sum += model.w2[c * HIDDEN + j]! * hidden[j]!;
      total += message[2 + c] = Math.exp(sum);
    }
    for (let c = 0; c < CLASSES; c++) message[2 + c]! /= total;
    message[0] = currentTime;
    message[1] = this.analysis.db;
    this.port.postMessage(message, [message.buffer]);
  }
}

registerProcessor("visemes", VisemeProcessor);
