import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import OpenAI from "openai";
import { explain, findKey, saveKey } from "../server/key.ts";

let folder: string;
let file: string;
beforeEach(() => {
  folder = mkdtempSync(path.join(tmpdir(), "mika-key-"));
  file = path.join(folder, ".env");
});
afterEach(() => rmSync(folder, { recursive: true }));

test("the key saved for this app wins over one set for the whole computer", () => {
  assert.equal(findKey(file, {}), undefined);
  assert.deepEqual(findKey(file, { OPENAI_API_KEY: "sk-shared" }), { value: "sk-shared", source: "OPENAI_API_KEY" });
  writeFileSync(file, "OPENAI_API_KEY=\n"); // An unfilled copy of .env.example
  assert.deepEqual(findKey(file, { OPENAI_API_KEY: "sk-shared" }), { value: "sk-shared", source: "OPENAI_API_KEY" });
  writeFileSync(file, 'OPENAI_API_KEY="sk-own"\n');
  assert.deepEqual(findKey(file, { OPENAI_API_KEY: "sk-shared" }), { value: "sk-own", source: ".env" });
});

test("saving a key replaces the old one and leaves the rest of the file alone", () => {
  writeFileSync(file, "# Mine\r\nexport OPENAI_API_KEY = sk-old\r\nOTHER=1\r\nOPENAI_API_KEY=sk-older");
  saveKey("sk-new", file);
  assert.equal(readFileSync(file, "utf8"), "# Mine\r\nOTHER=1\r\nOPENAI_API_KEY=sk-new\n");
  saveKey("sk-newer", file);
  assert.equal(readFileSync(file, "utf8"), "# Mine\r\nOTHER=1\r\nOPENAI_API_KEY=sk-newer\n");
  assert.equal(findKey(file, {})?.value, "sk-newer");
});

test("OpenAI's own wording, which can quote part of your key, stays out of what the page shows", () => {
  const message = "Incorrect API key provided: sk-proj-****abcd";
  for (const status of [400, 401, 403, 404, 429, 500]) {
    const problem = explain(OpenAI.APIError.generate(status, { message, code: "some_code" }, message, new Headers()));
    assert.doesNotMatch(problem, /abcd/, `for status ${status}`);
  }
  assert.match(explain(new OpenAI.APIConnectionError({ message })), /internet connection/);
});
