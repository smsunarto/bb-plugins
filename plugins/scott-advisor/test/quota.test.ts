import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from "vite-plus/test";
import plugin from "../src/server/server.ts";
import { start } from "./fake-bb.ts";

const warning =
  "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.";
const notice = `\n${warning} Resets in 1h2m3s.\n`;
const reset = 3_723_000;

describe("when the provider returns a quota notice instead of a review", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  });
  afterEach(() => void vi.useRealTimers());

  test("shows a failed review, skips summarization and lets bb wake the caller once", async () => {
    const bb = await start();
    const caller = bb.add();
    await bb.consult(caller.id);
    const [advisor] = bb.advisorsOf(caller.id);
    await bb.finish(advisor!.id, { text: notice });

    expect((await bb.view(caller.id))?.status).toMatchObject({
      state: "failed",
      reason: expect.stringContaining("quota"),
    });
    expect(bb.calls("plugins.callRpc")).toEqual([]);
    expect(bb.calls("threads.send")).toEqual([]);

    await vi.advanceTimersByTimeAsync(reset - 1);
    const refused = await bb.consult(caller.id);
    expect(refused).toContain("01:02:03");
    expect(refused).toContain("Continue without it");
    expect(bb.calls("threads.spawn")).toHaveLength(1);
    expect(bb.calls("threads.send")).toEqual([]);
    expect((await bb.view(caller.id))?.status.state).toBe("failed");

    await vi.advanceTimersByTimeAsync(1);
    expect(await bb.consult(caller.id)).toContain("End your turn");
    expect(bb.calls("threads.send")).toHaveLength(1);
    await bb.finish(advisor!.id, { text: "Approved" });
    expect((await bb.view(caller.id))?.status.state).toBe("approved");
  });

  test("a waiting caller gets the failure even between polls, then skips fresh requests", async () => {
    const bb = await start();
    const caller = bb.add({ parentThreadId: "thr_parent" });
    const first = bb.consult(caller.id);
    await vi.advanceTimersByTimeAsync(240_000);
    expect(await first).toContain("still reviewing");
    await bb.finish(bb.advisorsOf(caller.id)[0]!.id, { text: notice });
    expect(await bb.consult(caller.id)).toContain("Continue without it");
    const next = bb.consult(caller.id);
    await vi.advanceTimersByTimeAsync(240_000);
    expect(await next).toContain("Continue without it");
    expect(bb.calls("threads.send")).toEqual([]);
  });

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

  test("a checkout move on the same machine retains the limit, a different machine can review", async () => {
    const bb = await start();
    const caller = bb.add();
    await bb.consult(caller.id);
    await bb.finish(bb.advisorsOf(caller.id)[0]!.id, { text: notice });
    caller.environmentId = bb.addCheckout("nearby");
    expect(await bb.consult(caller.id)).toContain("Continue without it");
    caller.environmentId = bb.addCheckout("remote", { hostId: "host_2" });
    expect(await bb.consult(caller.id)).toContain("End your turn");
    expect(bb.advisorsOf(caller.id)).toHaveLength(2);
  });

  test("another caller and a newly selected model can review immediately", async () => {
    const bb = await start();
    const caller = bb.add();
    await bb.consult(caller.id);
    const [advisor] = bb.advisorsOf(caller.id);
    await bb.harness.callRpc("setModel", {
      providerId: "codex",
      model: { providerId: "acp-antigravity", model: "different", reasoningLevel: "low" },
    });
    await bb.finish(advisor!.id, { text: notice });
    expect(await bb.consult(caller.id)).toContain("End your turn");
    expect(bb.calls("threads.send")).toHaveLength(1);
    await bb.finish(advisor!.id, { text: notice });
    expect(await bb.consult(caller.id)).toContain("Continue without it");
    expect(await bb.consult(bb.add().id)).toContain("End your turn");
    expect(bb.calls("threads.spawn")).toHaveLength(2);
  });

  test.each([true, false])(
    "respects the original reset after reload (missed event: %s)",
    async (missed) => {
      const bb = await start();
      const caller = bb.add();
      await bb.consult(caller.id);
      const [advisor] = bb.advisorsOf(caller.id);
      if (missed) bb.record(advisor!.id, { text: notice });
      else await bb.finish(advisor!.id, { text: notice });
      await vi.advanceTimersByTimeAsync(reset - 1000);
      const { harness } = await bb.harness.lifecycle.reload(plugin);
      onTestFinished(() => harness.lifecycle.dispose());
      const consult = () => harness.callAgentTool("advisor", {}, { threadId: caller.id });
      expect(await consult()).toContain("Continue without it");
      expect(harness.sdk.callsTo("threads.send")).toHaveLength(0);
      expect(await harness.callRpc("advisors", { keys: [caller.id] })).toMatchObject({
        [caller.id]: { status: { state: "failed" } },
      });
      await vi.advanceTimersByTimeAsync(1000);
      expect(await consult()).toContain("End your turn");
    },
  );

  test("recovers an expired notice for the banner without starting a new countdown", async () => {
    const bb = await start();
    const caller = bb.add();
    await bb.consult(caller.id);
    const [advisor] = bb.advisorsOf(caller.id);
    bb.record(advisor!.id, { text: notice });
    await vi.advanceTimersByTimeAsync(reset + 1);
    const { harness } = await bb.harness.lifecycle.reload(plugin);
    onTestFinished(() => harness.lifecycle.dispose());
    expect(await harness.callRpc("advisors", { keys: [caller.id] })).toMatchObject({
      [caller.id]: { status: { state: "failed" } },
    });
    expect(await harness.callAgentTool("advisor", {}, { threadId: caller.id })).toContain(
      "End your turn",
    );
  });

  test.each(["", " Resets in 0s.", " Resets in unknown.", " Resets in 999999999999d."])(
    "without a usable reset, reports failure and permits another attempt (%s)",
    async (suffix) => {
      const bb = await start();
      const caller = bb.add();
      await bb.consult(caller.id);
      await bb.finish(bb.advisorsOf(caller.id)[0]!.id, { text: warning + suffix });
      expect((await bb.view(caller.id))?.status.state).toBe("failed");
      expect(await bb.consult(caller.id)).toContain("End your turn");
    },
  );

  test("does not suppress genuine advice about quota messages", async () => {
    const bb = await start();
    const caller = bb.add({ parentThreadId: "thr_parent" });
    const call = bb.consult(caller.id);
    await vi.advanceTimersByTimeAsync(0);
    const text = `Handle the provider error:\n${notice}\nCheck recovery at the reset boundary.`;
    await bb.finish(bb.advisorsOf(caller.id)[0]!.id, { text });
    expect(await call).toBe(text);
    expect((await bb.view(caller.id))?.status.state).toBe("advised");
  });
});
