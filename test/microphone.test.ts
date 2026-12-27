import assert from "node:assert/strict";
import { test } from "node:test";
import { microphones, openMicrophone } from "../src/microphone.ts";

/** The kind of list a streamer's computer has, in the order Chrome prefers them. The first is virtual and silent. */
const inputs = [
  { deviceId: "a1", label: "Game Mix (Acme Virtual Audio)" },
  { deviceId: "b2", label: "Microphone (Acme USB Mic)" },
  { deviceId: "c3", label: "HDMI (Acme Capture Card) (1234:abcd)" },
  { deviceId: "default", label: "Default - Microphone (Acme USB Mic)" },
  { deviceId: "communications", label: "Communications - Microphone (Acme USB Mic)" },
];

/** Behaves as Chrome 159 does: only an exact request can overrule its own order. */
function plugIn(devices = inputs, blocked = false) {
  const mediaDevices = {
    enumerateDevices: async () => [{ kind: "audiooutput", deviceId: "x", label: "Speakers" }, ...devices.map((device) => ({ kind: "audioinput", ...device }))],
    getUserMedia: async ({ audio }: { audio: { deviceId?: { exact?: string } } }) => {
      if (blocked) throw Object.assign(new Error("Permission denied"), { name: "NotAllowedError" });
      const wanted = audio.deviceId?.exact;
      const found = wanted ? devices.find(({ deviceId }) => deviceId === wanted) : devices[0];
      if (!found) throw Object.assign(new Error("No match"), { name: "OverconstrainedError" });
      return found;
    },
  };
  Object.defineProperty(navigator, "mediaDevices", { value: mediaDevices, configurable: true });
}
const opened = async (id?: string) => ((await openMicrophone(id)) as unknown as { label: string }).label;

test("she listens to the system's microphone, not the first one Chrome happens to prefer", async () => {
  plugIn();
  assert.equal(await opened(), "Default - Microphone (Acme USB Mic)");
});

test("the microphone you picked wins, until it's unplugged", async () => {
  plugIn();
  assert.equal(await opened("c3"), "HDMI (Acme Capture Card) (1234:abcd)");
  assert.equal(await opened("gone"), "Default - Microphone (Acme USB Mic)");
});

test("a browser that names no default still gets you a microphone", async () => {
  plugIn(inputs.slice(1, 2));
  assert.equal(await opened(), "Microphone (Acme USB Mic)");
});

test("a blocked microphone is reported, so the page can say what to do", async () => {
  plugIn(inputs, true);
  await assert.rejects(openMicrophone(), { name: "NotAllowedError" });
});

test("the list starts with the default and leaves out duplicates and hardware codes", async () => {
  plugIn();
  assert.deepEqual(
    (await microphones()).map(({ name }) => name),
    ["Default - Microphone (Acme USB Mic)", "Game Mix (Acme Virtual Audio)", "Microphone (Acme USB Mic)", "HDMI (Acme Capture Card)"],
  );
});
