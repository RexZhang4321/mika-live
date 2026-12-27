import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Vector3 } from "three";
import { Spring, solveArm, type ArmPose } from "../src/avatar/motion.ts";
import { Mouth } from "../src/avatar/mouth.ts";

const CLASSES = ["A", "E", "I", "O", "U", "M", "N", "S", "F"];
/** One 10 ms frame of analysed voice, mostly sure of one sound. */
const frame = (db: number, sound: string) => new Float32Array([0, db, ...CLASSES.map((name) => (name === sound ? 0.92 : 0.01))]);

describe("mouth", () => {
  const say = (mouth: Mouth, sound: string, frames: number, db = -20) => {
    for (let i = 0; i < frames; i++) mouth.hear(frame(db, sound));
  };

  test("stays shut in silence", () => {
    const mouth = new Mouth();
    say(mouth, "A", 100, -80);
    assert.equal(mouth.open, 0);
    assert.equal(mouth.speaking, false);
  });

  test("each vowel gets its own shape", () => {
    for (const vowel of ["A", "I", "U", "E", "O"] as const) {
      const mouth = new Mouth();
      say(mouth, vowel, 20);
      const widest = Object.entries(mouth.shape).sort(([, a], [, b]) => b - a)[0]![0];
      assert.equal(widest, vowel);
      assert.equal(mouth.speaking, true);
    }
  });

  test("the lips meet for an M within 40 ms, though she's still making sound", () => {
    const mouth = new Mouth();
    say(mouth, "A", 20);
    assert.ok(mouth.open > 0.6, `open ${mouth.open}`);
    say(mouth, "M", 4);
    assert.ok(mouth.open < 0.1, `open ${mouth.open}`);
  });

  test("a quiet voice moves it as much as a loud one", () => {
    const [loud, quiet] = [new Mouth(), new Mouth()];
    say(loud, "A", 20, -14);
    say(quiet, "A", 20, -33);
    assert.ok(Math.abs(loud.open - quiet.open) < 0.1);
  });
});

describe("motion", () => {
  test("a spring reaches its target without overshooting, at any frame rate", () => {
    const settle = (fps: number) => {
      const spring = new Spring();
      let highest = 0;
      for (let i = 0; i < fps * 0.5; i++) highest = Math.max(highest, spring.update(1, 0.1, 1 / fps));
      return { value: spring.value, highest };
    };
    for (const { value, highest } of [settle(24), settle(144)]) {
      assert.ok(value > 0.98 && highest <= 1, `${value}, ${highest}`);
    }
    assert.ok(Math.abs(settle(24).value - settle(144).value) < 1e-6);
  });

  test("arms point where the pose says, mirrored on the right", () => {
    const pose: ArmPose = {
      upper: [[0.4, -0.9, 0.2], [-0.9, -0.3, 0.1]],
      lower: [[0.3, 0.9, 0.3], [0, 0, 1]],
      hand: [[0.2, 1, 0.1], [0, 0, 1]],
      curl: 0,
    };
    for (const side of [1, -1] as const) {
      const arm = solveArm(pose, side);
      // Bones hang off each other, so the hand's direction is all three rotations combined.
      const pointing = new Vector3(side, 0, 0).applyQuaternion(arm.upper.clone().multiply(arm.lower).multiply(arm.hand));
      const wanted = new Vector3(0.2 * side, 1, 0.1).normalize();
      assert.ok(pointing.distanceTo(wanted) < 1e-6, `${side}: ${pointing.toArray()}`);
    }
  });
});
