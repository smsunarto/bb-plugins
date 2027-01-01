import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { start } from "./fake-bb.ts";

const warning =
  "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.";

describe("when the provider returns a quota notice instead of a review", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  });
  afterEach(() => void vi.useRealTimers());

  test.each([
    { text: `I checked the diff.\n${warning} Resets in 52s.` },
    { error: `${warning} Resets in 52s.` },
  ])("fails a partial answer or provider error and keeps the reset (%j)", async (end) => {
    const bb = await start();
    const caller = bb.add({ parentThreadId: "thr_parent" });
    const call = bb.consult(caller.id);
    await vi.advanceTimersByTimeAsync(0);
    await bb.finish(bb.advisorsOf(caller.id)[0]!.id, end);
    expect(await call).toContain("Continue without it");
    expect((await bb.view(caller.id))?.status).toMatchObject({
      state: "failed",
      retryAt: Date.now() + 52_000,
    });
    expect(bb.calls("plugins.callRpc")).toEqual([]);
  });
});
