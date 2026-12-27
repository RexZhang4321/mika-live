import assert from "node:assert/strict";
import { test } from "node:test";
import { Turns } from "../shared/turns.ts";

test("both of you can talk at once without splitting each other's sentences", () => {
  const turns = new Turns();
  turns.add("you", "So I was", 0, 400);
  turns.add("mika", "Mm-hm.", 450, 800);
  turns.add("you", " walking home", 500, 1200);
  assert.deepEqual(
    turns.all.map(({ who, text }) => [who, text]),
    [["you", "So I was walking home"], ["mika", "Mm-hm."]],
  );
});

test("a long enough pause starts a new turn, a short one doesn't", () => {
  const turns = new Turns();
  turns.add("mika", "Wait.", 0, 300);
  turns.add("mika", " Really?", 1500, 1900);
  assert.equal(turns.all.length, 1);
  turns.add("mika", " Tell me more.", 3600, 4000);
  assert.deepEqual(turns.all.map(({ text }) => text), ["Wait. Really?", "Tell me more."]);
});

test("transcripts are tidied for reading, even when a tag arrives in pieces", () => {
  const turns = new Turns();
  turns.add("mika", "Oh , that is *so* good !Really", 0, 100);
  assert.equal(turns.all[0]!.text, "Oh, that is so good! Really");
  turns.add("mika", " [chuck", 200, 300);
  assert.equal(turns.all[0]!.text.trim(), "Oh, that is so good! Really");
  turns.add("mika", "les] amazing", 300, 400);
  assert.equal(turns.all[0]!.text, "Oh, that is so good! Really amazing");
});

test("sentences spoken apart are written apart", () => {
  const turns = new Turns();
  turns.add("mika", "What's up?", 0, 600);
  turns.add("mika", "Oh, tea.", 1800, 2200);
  assert.equal(turns.all[0]!.text, "What's up? Oh, tea.");
});

test("laughs are counted however they're written", () => {
  const turns = new Turns();
  turns.add("mika", "[laughs] haha, no way", 0, 100);
  assert.equal(turns.all[0]!.laughs, 2);
  turns.add("you", "I have a haystack", 0, 100);
  assert.equal(turns.all[1]!.laughs, 0);
});

test("a typed message stands alone between two spoken ones", () => {
  const turns = new Turns();
  turns.add("you", "Here's the code.", 0, 1000);
  turns.type("XK-42", 1200);
  turns.add("you", " Got it?", 1400, 1800);
  assert.deepEqual(turns.all.map(({ text }) => text), ["Here's the code.", "XK-42", "Got it?"]);
});
