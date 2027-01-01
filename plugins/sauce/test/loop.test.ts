// The look, act, wait loop: frame ids, condition waits, changed-only looks, and batches.
import { expect, test } from "vite-plus/test";

import { fakeDevice } from "./fakes.ts";

const A = { threadId: "thr_a" };

async function started() {
  const fake = fakeDevice();
  await fake.core.start(A, { device: "Samsung Galaxy S23" });
  return fake;
}

test("a tap that changes nothing reports the timed-out wait beside the landed gesture", async () => {
  const { core, world } = await started();
  await core.look(A);
  const tapped = await core.tap(A, { x: 0.5, y: 0.5 }, { wait: "changed", timeoutMs: 1_000 });
  expect(tapped).toMatchObject({
    gesture: "tap",
    wait: { met: false, timed_out: true, note: "The screen did not change." },
  });
  expect(world.sent).toEqual(["tap 0.5 0.5"]);
});

test("a batch runs its steps in order and stops at the first failure", async () => {
  const { core, world } = await started();
  await core.look(A);
  world.onGesture = () => void (world.gray = 200);
  const ran = await core.batch(A, [
    { do: "tap", x: 0.5, y: 0.9 },
    { do: "wait", until: "changed" },
    { do: "look", label: "lobby" },
    { do: "device", action: "rotate" },
    // The rotation cleared the frame, so this tap must not reach the device.
    { do: "tap", x: 0.1, y: 0.1 },
    { do: "look" },
  ]);
  expect(ran).toMatchObject({
    ok: false,
    completed: 4,
    total: 6,
    failed: { step: 5, code: "no_frame" },
  });
  expect(world.sent).toEqual(["tap 0.5 0.9", "menu Rotate Device"]);
  expect((ran.steps[1] as { met: boolean }).met).toBe(true);
  expect(ran.steps[2]).toMatchObject({ frame: 2 });
  // The run is saved for a caller that was killed before the command printed anything.
  expect(ran.record?.endsWith("-batch.json")).toBe(true);
  expect(world.saved.at(-1)?.endsWith("-batch.json")).toBe(true);
});
