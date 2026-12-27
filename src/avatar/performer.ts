import {
  VRMExpression,
  VRMExpressionMorphTargetBind,
  type VRM,
  type VRMHumanBoneName,
} from "@pixiv/three-vrm";
import { Euler, MathUtils, Object3D, Quaternion, Vector3, type Mesh } from "three";
import type { GLTF } from "three/addons/loaders/GLTFLoader.js";
import { between, drift, smooth, solveArm, Spring, type ArmPose, type ArmRotations } from "./motion.ts";
import type { Mouth, Vowel } from "./mouth.ts";

export type Emotion = "neutral" | "happy" | "amused" | "surprised" | "concerned" | "sad" | "thinking";
export type Gesture = "nod" | "shake" | "tilt" | "lean_in" | "laugh" | "wave";
type LookTarget = "you" | "away" | "screen" | "notes";

/** What's going on in the call, sampled every frame. */
export interface Cues {
  onCall: boolean;
  youSpeaking: boolean;
  /** You're sharing your screen. */
  sharing: boolean;
  /** She's reading something on your screen closely. */
  reading: boolean;
  /** She's waiting on an answer from the backend. */
  thinking: boolean;
}

/** Facial morphs in the model, without their "Fcl_" prefix. */
type Face = Record<string, number>;
interface Mood {
  face: Face;
  /** Head pitch (+ is down), head roll, and lean toward the camera, in radians. */
  pitch: number;
  roll: number;
  lean: number;
}

const MOODS: Record<Emotion, Mood> = {
  neutral: { face: { MTH_Fun: 0.42, BRW_Fun: 0.2 }, pitch: 0, roll: 0, lean: 0 },
  happy: { face: { MTH_Fun: 0.95, Eye_Fun: 0.5, BRW_Joy: 0.7 }, pitch: -0.03, roll: 0.03, lean: 0.02 },
  amused: { face: { MTH_Fun: 0.8, MTH_Joy: 0.3, EYE_Joy: 0.95, BRW_Joy: 0.9 }, pitch: -0.02, roll: 0.05, lean: 0 },
  surprised: { face: { EYE_Spread: 0.75, BRW_Surprised: 1, MTH_Surprised: 0.4 }, pitch: -0.06, roll: 0, lean: -0.03 },
  concerned: { face: { BRW_Sorrow: 1, EYE_Sorrow: 0.3, MTH_Angry: 0.25 }, pitch: 0.03, roll: 0.07, lean: 0.05 },
  sad: { face: { BRW_Sorrow: 1, EYE_Sorrow: 0.7, MTH_Sorrow: 0.5 }, pitch: 0.1, roll: 0.05, lean: 0.01 },
  thinking: { face: { BRW_Angry: 0.25, MTH_Up: 0.5, MTH_Fun: 0.25 }, pitch: -0.03, roll: -0.06, lean: 0 },
};
const EMOTIONS = Object.keys(MOODS) as Emotion[];
const VOWELS: Vowel[] = ["A", "I", "U", "E", "O"];
/** Every morph we drive. All of them are written every frame. */
const MORPHS = [
  ...new Set([...EMOTIONS.flatMap((emotion) => Object.keys(MOODS[emotion].face)), "EYE_Close", ...VOWELS.map((v) => `MTH_${v}`)]),
];

/** A feeling fades back to neutral this long after the words that caused it. */
const FEELING_LASTS_S = 2.4;

const POSES = {
  /** Forearms resting on the desk. */
  desk: {
    upper: [[0.32, -0.9, 0.28], [-0.9, -0.3, 0.1]],
    lower: [[-0.5, -0.3, 0.82], [-0.35, -0.9, -0.2]],
    hand: [[-0.7, -0.12, 0.7], [-0.1, -1, 0]],
    curl: 0.25,
  },
  wave: {
    upper: [[0.42, -0.72, 0.42], [-0.3, 0, 0.9]],
    lower: [[0.34, 0.92, 0.24], [0, 0, 1]],
    hand: [[0.2, 0.97, 0.12], [0, -0.1, 1]],
    curl: 0.06,
  },
  /** An open hand held out while making a point. */
  offer: {
    upper: [[0.34, -0.84, 0.36], [-0.7, 0.2, 0.5]],
    lower: [[0.18, 0.42, 0.88], [-0.55, 0.78, 0.2]],
    hand: [[0.28, 0.5, 0.82], [-0.45, 0.8, 0.35]],
    curl: 0.2,
  },
} satisfies Record<string, ArmPose>;

type ArmPoseName = keyof typeof POSES;

const FINGERS = ["Index", "Middle", "Ring", "Little"] as const;
const JOINTS = ["Proximal", "Intermediate", "Distal"] as const;

/**
 * Plays Mika. Speech drives the mouth; everything else that makes someone look
 * alive on a call comes from here: where she looks, when she blinks, how she
 * holds herself, and how her face answers what's being said.
 */
export class Performer {
  readonly mouth: Mouth;
  private readonly vrm: VRM;
  private readonly flip: 1 | -1;
  private readonly gazeTarget = new Object3D();
  private readonly arms: Record<ArmPoseName, { left: ArmRotations; right: ArmRotations }>;
  private readonly q = new Quaternion();
  private readonly e = new Euler();
  private readonly v = new Vector3();

  private time = 0;
  private readonly feelings = Object.fromEntries(EMOTIONS.map((emotion) => [emotion, new Spring()])) as Record<Emotion, Spring>;
  private wanted: Partial<Record<Emotion, number>> = {};
  private feltAt = -99;

  private gesture?: { name: Gesture; at: number; size: number };
  private readonly lastGesture: Partial<Record<Gesture, number>> = {};

  private lookingAt: LookTarget = "you";
  private lookUntil = 0;
  private readonly away = new Vector3();
  private readonly jitter = new Vector3();
  private jitterUntil = 0;
  private readonly gaze = new Vector3(0, 0, 1);
  private blinkAt = 1.5;
  private blinkStarted = -1;

  private readonly head = { x: new Spring(), y: new Spring(), z: new Spring() };
  private readonly lean = new Spring();
  private readonly turn = new Spring();
  private readonly shoulders = new Spring();
  private readonly talking = new Spring();
  private readonly beat = new Spring();
  private slowLevel = 0;
  private phrase = { x: 0, y: 0, z: 0 };
  private wasSpeaking = false;
  private wasOnCall = false;

  private readonly hands = {
    left: { pose: "desk" as ArmPoseName, blend: new Spring(), until: 0 },
    right: { pose: "desk" as ArmPoseName, blend: new Spring(), until: 0 },
  };
  private nextHandAt = 4;

  /** Filled in by the stage: where the camera and the page's landmarks are. */
  readonly eyeline: Record<Exclude<LookTarget, "away">, Vector3> = {
    you: new Vector3(0, 1.4, 2),
    screen: new Vector3(-0.8, 0.9, 1.6),
    notes: new Vector3(0.9, 1.2, 1.6),
  };

  constructor(gltf: GLTF, mouth: Mouth) {
    this.vrm = gltf.userData.vrm as VRM;
    this.mouth = mouth;
    // VRM 0 models face the other way, which mirrors x and z rotations.
    this.flip = this.vrm.meta.metaVersion === "0" ? -1 : 1;
    this.arms = Object.fromEntries(
      Object.entries(POSES).map(([name, pose]) => [name, { left: solveArm(pose as ArmPose, 1), right: solveArm(pose as ArmPose, -1) }]),
    ) as typeof this.arms;
    exposeMorphs(gltf, this.vrm);
    if (this.vrm.lookAt) this.vrm.lookAt.target = this.gazeTarget;
  }

  /** How she feels about the latest words, as probabilities. */
  feel(probabilities: Partial<Record<Emotion, number>>): void {
    this.wanted = {};
    for (const emotion of EMOTIONS) {
      if (emotion !== "neutral") this.wanted[emotion] = smooth(((probabilities[emotion] ?? 0) - 0.14) / 0.46);
    }
    this.feltAt = this.time;
  }

  act(name: Gesture, size = 1): void {
    const cooldown = name === "nod" ? 1.4 : name === "wave" ? 3 : 3.5;
    if (this.time - (this.lastGesture[name] ?? -99) < cooldown) return;
    if (this.gesture && this.time - this.gesture.at < 0.6 && name !== "wave") return;
    this.gesture = { name, at: this.time, size };
    this.lastGesture[name] = this.time;
    if (name === "wave") this.raise("left", "wave", 2.1);
  }

  /** Whatever you were talking about, she waves you off with a smile. */
  sayGoodbye(): void {
    this.feel({ happy: 1 });
    this.look("you", 3);
    this.gesture = undefined;
    this.act("wave");
  }

  look(target: LookTarget, seconds: number): void {
    if (target === "away") this.away.set(between(0.25, 0.6) * (Math.random() < 0.6 ? -1 : 1), between(-0.12, 0.34), 0);
    if (target !== this.lookingAt && Math.random() < 0.55) this.blinkAt = Math.min(this.blinkAt, this.time + 0.03);
    this.lookingAt = target;
    this.lookUntil = this.time + seconds;
  }

  update(dt: number, cues: Cues): void {
    this.time += dt;
    const t = this.time;
    const { mouth } = this;
    const talking = this.talking.update(mouth.speaking ? 1 : 0, mouth.speaking ? 0.06 : 0.14, dt);

    if (cues.onCall !== this.wasOnCall) {
      this.wasOnCall = cues.onCall;
      this.look("you", 2.5);
    }
    if (mouth.speaking && !this.wasSpeaking) this.startPhrase(cues);
    this.wasSpeaking = mouth.speaking;

    this.updateGaze(dt, cues);
    const g = this.gestureOffsets(t);
    const mood = this.updateMood(dt, cues);

    // Stressed syllables pull the head down a touch, the way people nod along to their own speech.
    this.slowLevel += (mouth.level - this.slowLevel) * (1 - Math.exp(-dt / 0.35));
    const beat = this.beat.update(Math.max(0, mouth.level - this.slowLevel) * talking, 0.05, dt);

    // The head goes part of the way to whatever the eyes are on.
    const toGaze = this.gazeAngles();
    const follow = this.lookingAt === "you" ? 1 : 0.5;
    const attentive = cues.youSpeaking && !mouth.speaking ? 1 : 0;
    const pitch = this.head.x.update(
      toGaze.pitch * follow + mood.pitch + this.phrase.x * talking + drift(t * 0.7, 1) * 0.022 + attentive * 0.015, 0.16, dt);
    const yaw = this.head.y.update(toGaze.yaw * follow + this.phrase.y * talking + drift(t * 0.6, 2) * 0.035, 0.16, dt);
    const roll = this.head.z.update(mood.roll + this.phrase.z * talking + drift(t * 0.5, 3) * 0.03 + attentive * 0.035, 0.2, dt);

    const breath = Math.sin(t * 1.45);
    const lean = this.lean.update(mood.lean + g.lean + attentive * 0.025 + (cues.reading ? 0.09 : 0) + drift(t * 0.3, 4) * 0.012, 0.3, dt);
    const turn = this.turn.update(-0.19 + drift(t * 0.22, 5) * 0.05 + toGaze.yaw * 0.12, 0.45, dt);
    const lift = this.shoulders.update(0.02 + breath * 0.012 + g.shoulders + (mood.pitch < -0.05 ? 0.03 : 0), 0.08, dt);
    const sway = drift(t * 0.35, 6) * 0.014;

    this.bone("spine", lean * 0.6 + 0.02, turn * 0.5, sway);
    this.bone("chest", lean * 0.4 + breath * 0.006, turn * 0.3, -sway * 0.4);
    this.bone("upperChest", breath * 0.007, turn * 0.2, 0);
    // Undo the body's turn so she still faces you, then add the head's own motion.
    this.bone("neck", (pitch + g.pitch + beat * 0.1) * 0.4 - lean * 0.45, (yaw + g.yaw) * 0.45 - turn * 0.5, (roll + g.roll) * 0.45);
    this.bone("head", (pitch + g.pitch + beat * 0.12) * 0.6 - lean * 0.45, (yaw + g.yaw) * 0.55 - turn * 0.5, (roll + g.roll) * 0.55);
    this.bone("leftShoulder", 0, 0, lift);
    this.bone("rightShoulder", 0, 0, -lift);

    this.updateHands(dt, talking, cues);
    this.writeFace(mood.face, talking, g.eyes);
    this.vrm.update(dt);
  }

  /** Each stretch of speech gets its own slight pose, so she doesn't bob in place. */
  private startPhrase(cues: Cues): void {
    this.phrase = { x: between(-0.05, 0.035), y: between(-0.09, 0.09), z: between(-0.07, 0.07) };
    if (this.lookingAt === "you" && !cues.reading && Math.random() < 0.3) this.look("away", between(0.4, 0.9));
  }

  private updateGaze(dt: number, cues: Cues): void {
    const t = this.time;
    if (cues.reading && this.lookingAt !== "screen") this.look("screen", 1);
    if (t > this.lookUntil) {
      const roll = Math.random();
      if (cues.reading) this.look("screen", 0.6);
      else if (cues.sharing && this.lookingAt !== "screen" && roll < 0.5) this.look("screen", between(0.9, 2.4));
      else if (this.lookingAt !== "you") this.look("you", between(1.4, 3.6));
      else if (cues.thinking && roll < 0.75) this.look("away", between(0.8, 1.6));
      else if (cues.youSpeaking) this.look(roll < 0.12 ? "away" : "you", between(0.6, 2));
      else if (this.mouth.speaking) this.look(roll < 0.3 ? "away" : "you", between(0.5, 1.6));
      else this.look(roll < 0.3 ? "away" : "you", between(0.9, 2.6));
    }
    // Eyes never hold perfectly still.
    if (t > this.jitterUntil) {
      const range = this.lookingAt === "screen" ? 0.14 : 0.028;
      this.jitter.set(between(-range, range), between(-range, range) * 0.6, 0);
      this.jitterUntil = t + between(0.25, 0.95);
    }
    const goal = this.v.copy(this.lookingAt === "away" ? this.eyeline.you : this.eyeline[this.lookingAt]).add(this.jitter);
    if (this.lookingAt === "away") goal.add(this.away);
    this.gaze.lerp(goal, 1 - Math.exp(-dt / 0.022));
    this.gazeTarget.position.copy(this.gaze);
    this.gazeTarget.updateMatrixWorld();
  }

  private gazeAngles(): { yaw: number; pitch: number } {
    const goal = this.v.copy(this.lookingAt === "away" ? this.eyeline.you : this.eyeline[this.lookingAt]);
    if (this.lookingAt === "away") goal.addScaledVector(this.away, 0.8);
    const from = this.vrm.humanoid.getNormalizedBoneNode("head")!.getWorldPosition(new Vector3());
    goal.sub(from).sub(new Vector3(0, 0.07, 0));
    return { yaw: Math.atan2(goal.x, goal.z), pitch: -Math.atan2(goal.y, Math.hypot(goal.x, goal.z)) };
  }

  private updateMood(dt: number, cues: Cues): Mood {
    const fresh = MathUtils.clamp(1 - (this.time - this.feltAt - FEELING_LASTS_S) / 1.2, 0, 1);
    const wanted: Partial<Record<Emotion, number>> = { ...this.wanted };
    if (cues.thinking || cues.reading) wanted.thinking = Math.max(wanted.thinking ?? 0, 0.7 / Math.max(fresh, 0.7));

    const mood: Mood = { face: {}, pitch: 0, roll: 0, lean: 0 };
    let rest = 1;
    for (const emotion of EMOTIONS) {
      if (emotion === "neutral") continue;
      const target = (wanted[emotion] ?? 0) * fresh;
      const spring = this.feelings[emotion];
      const weight = spring.update(target, target > spring.value ? 0.11 : 0.3, dt);
      rest -= weight;
      add(mood, MOODS[emotion], weight);
    }
    add(mood, MOODS.neutral, Math.max(0, rest));
    return mood;
  }

  private gestureOffsets(t: number) {
    const offsets = { pitch: 0, yaw: 0, roll: 0, lean: 0, shoulders: 0, eyes: 0 };
    if (!this.gesture) return offsets;
    const age = t - this.gesture.at;
    const size = this.gesture.size;
    const hold = (rise: number, stay: number, fall: number) => smooth(age / rise) * (1 - smooth((age - rise - stay) / fall));
    switch (this.gesture.name) {
      case "nod":
        offsets.pitch = 0.2 * size * Math.sin(age * 10.5) * Math.exp(-age * 2.6);
        break;
      case "shake":
        offsets.yaw = 0.2 * size * Math.sin(age * 10) * Math.exp(-age * 1.9);
        break;
      case "tilt":
        offsets.roll = 0.17 * size * hold(0.35, 1.1, 0.6);
        offsets.pitch = -0.02 * hold(0.35, 1.1, 0.6);
        break;
      case "lean_in":
        offsets.lean = 0.11 * size * hold(0.4, 1.6, 0.8);
        break;
      case "laugh": {
        const amount = hold(0.12, 0.9, 0.5) * size;
        offsets.shoulders = amount * (0.045 + 0.04 * Math.sin(age * 30));
        offsets.pitch = amount * (0.05 + 0.035 * Math.sin(age * 30 + 1));
        offsets.roll = 0.04 * amount;
        offsets.eyes = amount;
        break;
      }
      case "wave":
        offsets.roll = -0.09 * hold(0.3, 1.5, 0.5);
        break;
    }
    if (age > 3.5) this.gesture = undefined;
    return offsets;
  }

  private raise(side: "left" | "right", pose: ArmPoseName, seconds: number): void {
    const hand = this.hands[side];
    if (hand.blend.value > 0.35 && hand.pose !== pose) return;
    hand.pose = pose;
    hand.until = this.time + seconds;
  }

  private updateHands(dt: number, talking: number, cues: Cues): void {
    const t = this.time;
    // Now and then she talks with her hands.
    if (talking > 0.8 && t > this.nextHandAt && cues.onCall) {
      this.raise(Math.random() < 0.5 ? "left" : "right", "offer", between(0.9, 1.9));
      this.nextHandAt = t + between(4, 9);
    }
    for (const side of ["left", "right"] as const) {
      const hand = this.hands[side];
      const up = t < hand.until;
      const blend = smooth(hand.blend.update(up ? 1 : 0, up ? 0.13 : 0.2, dt));
      const from = this.arms.desk[side];
      const to = this.arms[hand.pose][side];
      const s = side === "left" ? 1 : -1;
      const wag = hand.pose === "wave" ? Math.sin(t * 13) * 0.24 * blend : 0;
      const stir = hand.pose === "offer" ? (drift(t * 3, s) * 0.1 + this.mouth.level * 0.08) * blend : 0;
      this.arm(`${side}UpperArm`, from.upper, to.upper, blend, drift(t * 0.4, 7 + s) * 0.012);
      this.arm(`${side}LowerArm`, from.lower, to.lower, blend, wag * 0.6 + stir);
      this.arm(`${side}Hand`, from.hand, to.hand, blend, wag);

      const curl = MathUtils.lerp(from.curl, to.curl, blend) + drift(t * 0.5, 9 + s) * 0.03;
      FINGERS.forEach((finger, i) => {
        for (const joint of JOINTS) this.bone(`${side}${finger}${joint}`, 0, 0, -s * (curl * (0.75 + i * 0.12)));
      });
      this.bone(`${side}ThumbProximal`, 0, -s * 0.25, 0);
    }
  }

  private arm(bone: VRMHumanBoneName, from: Quaternion, to: Quaternion, blend: number, extraZ: number): void {
    this.q.slerpQuaternions(from, to, blend);
    if (extraZ) this.q.multiply(new Quaternion().setFromAxisAngle(Z, extraZ));
    this.rotate(bone, this.q);
  }

  private bone(name: VRMHumanBoneName, x: number, y: number, z: number): void {
    this.rotate(name, this.q.setFromEuler(this.e.set(x, y, z, "YXZ")));
  }

  private rotate(name: VRMHumanBoneName, q: Quaternion): void {
    this.vrm.humanoid.getNormalizedBoneNode(name)?.quaternion.set(q.x * this.flip, q.y, q.z * this.flip, q.w);
  }

  private writeFace(face: Face, talking: number, laughing: number): void {
    const { mouth } = this;
    const out: Face = {};
    for (const [morph, weight] of Object.entries(face)) {
      // While she talks, speech owns the mouth. A smile stays, just softer.
      const share = morph === "MTH_Fun" ? 1 - 0.45 * talking : morph.startsWith("MTH_") ? 1 - 0.85 * talking : 1;
      out[morph] = weight * share;
    }
    out.EYE_Joy = Math.max(out.EYE_Joy ?? 0, laughing);

    // Eye shapes fight each other if they add up to more than one.
    const eyes = ["EYE_Joy", "Eye_Fun", "EYE_Sorrow", "EYE_Spread"];
    const total = eyes.reduce((sum, morph) => sum + (out[morph] ?? 0), 0);
    if (total > 1) for (const morph of eyes) out[morph] = (out[morph] ?? 0) / total;
    out.EYE_Close = this.blink() * (1 - (out.EYE_Joy ?? 0));

    const joy = out.MTH_Joy ?? 0;
    for (const vowel of VOWELS) out[`MTH_${vowel}`] = mouth.shape[vowel] * (1 - 0.5 * joy);

    for (const morph of MORPHS) this.vrm.expressionManager!.setValue(morph, MathUtils.clamp(out[morph] ?? 0, 0, 1));
  }

  private blink(): number {
    const t = this.time;
    if (this.blinkStarted < 0 && t > this.blinkAt) this.blinkStarted = t;
    if (this.blinkStarted < 0) return 0;
    const age = t - this.blinkStarted;
    if (age > 0.23) {
      this.blinkStarted = -1;
      this.blinkAt = t + (Math.random() < 0.12 ? 0.12 : between(1.4, 5.2));
      return 0;
    }
    return age < 0.075 ? smooth(age / 0.075) : age < 0.1 ? 1 : 1 - smooth((age - 0.1) / 0.13);
  }
}

const Z = new Vector3(0, 0, 1);

function add(mood: Mood, part: Mood, weight: number): void {
  if (weight <= 0.001) return;
  mood.pitch += part.pitch * weight;
  mood.roll += part.roll * weight;
  mood.lean += part.lean * weight;
  for (const [morph, value] of Object.entries(part.face)) mood.face[morph] = (mood.face[morph] ?? 0) + value * weight;
}

/**
 * The model's stock expressions move the whole face at once. Its individual
 * brow, eye and mouth shapes are in the file too, just not registered, so
 * register the ones we use under their own names.
 */
function exposeMorphs(gltf: GLTF, vrm: VRM): void {
  const definitions = (gltf.parser.json.meshes as { primitives: { extras?: { targetNames?: string[] } }[] }[]).flatMap((mesh) => mesh.primitives);
  const names = definitions.map((primitive) => primitive.extras?.targetNames).find((list) => list?.some((name) => name.includes("Fcl_")));
  if (!names || !vrm.expressionManager) throw new Error("This model has no VRoid face shapes.");
  const primitives: Mesh[] = [];
  gltf.scene.traverse((node) => {
    if ((node as Mesh).morphTargetInfluences?.length === names.length) primitives.push(node as Mesh);
  });
  names.forEach((name, index) => {
    const morph = name.split("Fcl_")[1];
    if (!morph || !MORPHS.includes(morph)) return;
    const expression = new VRMExpression(morph);
    expression.addBind(new VRMExpressionMorphTargetBind({ primitives, index, weight: 1 }));
    vrm.expressionManager!.registerExpression(expression);
  });
}
