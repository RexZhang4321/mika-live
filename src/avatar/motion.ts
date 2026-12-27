import { Matrix4, Quaternion, Vector3 } from "three";

/** Eases toward a moving target without overshooting. `halfLife` is in seconds. */
export class Spring {
  value: number;
  private velocity = 0;

  constructor(value = 0) {
    this.value = value;
  }

  update(target: number, halfLife: number, dt: number): number {
    const y = (2 * Math.LN2) / halfLife;
    const gap = this.value - target;
    const slope = this.velocity + gap * y;
    const decay = Math.exp(-y * dt);
    this.value = target + (gap + slope * dt) * decay;
    this.velocity = (this.velocity - slope * y * dt) * decay;
    return this.value;
  }
}

/** Slow, smooth, never-repeating drift between about -1 and 1. */
export const drift = (t: number, seed: number) =>
  0.5 * Math.sin(t * 0.73 + seed * 12.9) + 0.32 * Math.sin(t * 1.31 + seed * 78.2) + 0.18 * Math.sin(t * 2.17 + seed * 37.7);

export const between = (low: number, high: number) => low + Math.random() * (high - low);

export const smooth = (x: number) => {
  const t = Math.min(1, Math.max(0, x));
  return t * t * (3 - 2 * t);
};

type Direction = [x: number, y: number, z: number];

/** Where an arm segment points, and which way the palm faces. */
type Aim = [along: Direction, palm: Direction];

export interface ArmPose {
  upper: Aim;
  lower: Aim;
  hand: Aim;
  /** 0 is a flat hand, 1 a fist. */
  curl: number;
}

export interface ArmRotations {
  upper: Quaternion;
  lower: Quaternion;
  hand: Quaternion;
  curl: number;
}

function frame([along, palm]: Aim): Matrix4 {
  const x = new Vector3(...along).normalize();
  const y = new Vector3(...palm);
  y.addScaledVector(x, -y.dot(x)).normalize();
  return new Matrix4().makeBasis(x, y, new Vector3().crossVectors(x, y));
}

/**
 * Bone rotations for an arm pose. Poses are written for her left arm, facing
 * +Z with her left toward +X; `side` -1 mirrors them for the right.
 */
export function solveArm(pose: ArmPose, side: 1 | -1): ArmRotations {
  const mirror = ([along, palm]: Aim): Aim => [
    [along[0] * side, along[1], along[2]],
    [palm[0] * side, palm[1], palm[2]],
  ];
  const fromTPose = frame(mirror([[1, 0, 0], [0, -1, 0]])).invert();
  const world = (aim: Aim) => new Quaternion().setFromRotationMatrix(frame(mirror(aim)).multiply(fromTPose));
  const upper = world(pose.upper);
  const lower = world(pose.lower);
  const hand = world(pose.hand);
  return {
    upper,
    lower: upper.clone().invert().multiply(lower),
    hand: lower.clone().invert().multiply(hand),
    curl: pose.curl,
  };
}
