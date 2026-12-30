import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from "vite-plus/test";
import { start } from "./fake-bb.ts";

/** Lets work the plugin does not wait for, such as a summary, finish. */
const settled = () => vi.waitFor(() => new Promise((resolve) => setImmediate(resolve)));

describe("a thread the user drives", () => {
  test("ends its turn, and bb wakes it with the advice", async () => {
    const bb = await start();
    const caller = bb.add();
    const told = await bb.consult(caller.id);
    const [advisor] = bb.advisorsOf(caller.id);
    expect(told).toContain(`@thread:${advisor!.id}`);
    expect(told).toContain("End your turn now");
    expect(bb.calls("threads.spawn")).toEqual([
      expect.objectContaining({
        providerId: "acp-antigravity",
        model: "gemini-4-neon",
        parentThreadId: caller.id,
        lifecycleOwnerThreadId: caller.id,
        environment: { type: "reuse", environmentId: "env_1" },
        visibility: "hidden",
        parentNotifications: "auto",
      }),
    ]);
    expect(bb.calls("threads.spawn")[0]!.prompt).toContain(`@thread:${caller.id}`);
    expect((await bb.view(caller.id))?.status).toEqual({ state: "reviewing" });

    await bb.finish(advisor!.id, { text: "## Advice\n\n**Cover** the retry path." });
    // bb's own notification carries the advice, so the plugin sends nothing itself.
    expect(bb.calls("threads.send")).toEqual([]);
    expect((await bb.view(caller.id))?.status).toMatchObject({ state: "advised" });
  });

  test("is not announced as done when it pauses, but is when it answers the user meanwhile", async () => {
    const bb = await start();
    const caller = bb.add();
    await bb.consult(caller.id);
    await bb.finish(caller.id, { text: "Waiting for the advisor." });
    expect(bb.calls("threads.markRead")).toEqual([{ threadId: caller.id }]);
    await bb.finish(caller.id, { text: "Here is what I know so far." });
    expect(bb.calls("threads.markRead")).toHaveLength(1);
  });

  test("asks the same advisor again, on the model picked by then", async () => {
    const bb = await start();
    const caller = bb.add();
    await bb.consult(caller.id);
    const [advisor] = bb.advisorsOf(caller.id);
    await bb.finish(advisor!.id, { text: "Approved" });
    await bb.harness.callRpc("setModel", {
      providerId: "codex",
      model: { providerId: "acp-antigravity", model: "gemini-4-flash", reasoningLevel: "low" },
    });
    await bb.consult(caller.id);
    expect(bb.advisorsOf(caller.id)).toHaveLength(1);
    expect(bb.calls("threads.send")).toEqual([
      expect.objectContaining({
        threadId: advisor!.id,
        model: "gemini-4-flash",
        reasoningLevel: "low",
      }),
    ]);
    expect((await bb.view(caller.id))?.status).toEqual({ state: "reviewing" });
  });

  test("gets a new advisor thread when another agent is to advise it", async () => {
    const bb = await start();
    const caller = bb.add();
    await bb.consult(caller.id);
    await bb.finish(bb.advisorsOf(caller.id)[0]!.id, { text: "Approved" });
    await bb.harness.callRpc("setModel", {
      providerId: "codex",
      model: { providerId: "claude-code", model: "claude-fable-5-2", reasoningLevel: "high" },
    });
    await bb.consult(caller.id);
    const [, second] = bb.advisorsOf(caller.id);
    expect(second).toMatchObject({ providerId: "claude-code" });
    expect(await bb.view(caller.id)).toEqual({
      threadId: second!.id,
      status: { state: "reviewing" },
    });
  });

  test("keeps its advisor when it moves, which is told the new checkout", async () => {
    const bb = await start();
    const caller = bb.add();
    await bb.consult(caller.id);
    const [advisor] = bb.advisorsOf(caller.id);
    await bb.finish(advisor!.id, { text: "Approved" });
    await bb.consult(caller.id);
    await bb.finish(advisor!.id, { text: "Approved" });
    bb.get(caller.id).environmentId = bb.addCheckout("env_2", { path: "/work/worktree" });
    await bb.consult(caller.id);
    expect(bb.advisorsOf(caller.id)).toHaveLength(1);
    const [stayed, moved] = bb.calls("threads.send").map(({ input }) => JSON.stringify(input));
    expect(stayed).not.toContain("/work/");
    expect(moved).toContain("/work/worktree");
  });

  test.each([
    ["moved to another machine", {}, { hostId: "host_2" }],
    ["moved and left a checkout bb removed", { status: "destroyed" }, {}],
    ["moved and left a deleted checkout", { files: [] }, {}],
  ] as const)("gets a new advisor when it %s", async (_, from, to) => {
    const bb = await start();
    const caller = bb.add({ environmentId: bb.addCheckout("env_old") });
    await bb.consult(caller.id);
    await bb.finish(bb.advisorsOf(caller.id)[0]!.id, { text: "Approved" });
    bb.addCheckout("env_old", from);
    bb.get(caller.id).environmentId = bb.addCheckout("env_new", to);
    await bb.consult(caller.id);
    expect(bb.calls("threads.send")).toEqual([]);
    expect(bb.advisorsOf(caller.id)).toEqual([
      expect.objectContaining({ environmentId: "env_old" }),
      expect.objectContaining({ environmentId: "env_new" }),
    ]);
  });

  test("is woken by the plugin when the user stops the advisor", async () => {
    const bb = await start();
    const caller = bb.add();
    await bb.consult(caller.id);
    const [advisor] = bb.advisorsOf(caller.id);
    await bb.finish(advisor!.id, "stopped");
    expect(bb.calls("threads.send")).toEqual([
      expect.objectContaining({ threadId: caller.id, senderThreadId: advisor!.id }),
    ]);
    expect(JSON.stringify(bb.calls("threads.send"))).toContain("it was stopped");
    expect((await bb.view(caller.id))?.status).toMatchObject({
      state: "failed",
      reason: "it was stopped",
    });
  });

  test("is woken by bb when bb interrupts the advisor or its turn fails", async () => {
    for (const [end, reason] of [
      ["interrupted", "it was interrupted"],
      [{ error: "overloaded" }, "overloaded"],
    ] as const) {
      const bb = await start();
      const caller = bb.add();
      await bb.consult(caller.id);
      await bb.finish(bb.advisorsOf(caller.id)[0]!.id, end);
      expect(bb.calls("threads.send")).toEqual([]);
      expect((await bb.view(caller.id))?.status).toMatchObject({ state: "failed", reason });
    }
  });
});

describe("a thread something else waits for", () => {
  test.each([
    ["a subthread", { parentThreadId: "thr_parent" }],
    ["a plugin's own run", { originPluginId: "slopcop" }],
  ])("%s gets the advice as the tool's result", async (_, thread) => {
    const bb = await start();
    const caller = bb.add(thread);
    const reply = bb.consult(caller.id);
    await vi.waitFor(() => expect(bb.advisorsOf(caller.id)).toHaveLength(1));
    const [advisor] = bb.advisorsOf(caller.id);
    expect(advisor!.parentNotifications).toBe("off");
    await bb.finish(advisor!.id, { text: "Name the constraint." });
    expect(await reply).toBe("Name the constraint.");
    expect(bb.calls("threads.send")).toEqual([]);
  });

  test("a thread from T3 Composer is the user's, so it pauses", async () => {
    const bb = await start();
    const caller = bb.add({ originPluginId: "t3-composer" });
    expect(await bb.consult(caller.id)).toContain("End your turn now");
  });

  test.each([
    [{ error: "overloaded" }, "overloaded"],
    [{ text: "  " }, "it gave no answer"],
    ["stopped", "it was stopped"],
  ] as const)("goes on without the advisor after %j", async (end, reason) => {
    const bb = await start();
    const caller = bb.add({ parentThreadId: "thr_parent" });
    const reply = bb.consult(caller.id);
    await vi.waitFor(() => expect(bb.advisorsOf(caller.id)).toHaveLength(1));
    await bb.finish(bb.advisorsOf(caller.id)[0]!.id, end);
    expect(await reply).toBe(
      `The advisor could not review this thread: ${reason}. Continue without it.`,
    );
    expect(bb.calls("threads.send")).toEqual([]);
  });

  test("stops the advisor with its own turn", async () => {
    const bb = await start();
    const caller = bb.add({ parentThreadId: "thr_parent" });
    const call = new AbortController();
    const reply = bb.consult(caller.id, call.signal);
    await vi.waitFor(() => expect(bb.advisorsOf(caller.id)).toHaveLength(1));
    call.abort();
    await reply;
    await bb.finish(caller.id, "stopped");
    expect(bb.calls("threads.stop")).toEqual([{ threadId: bb.advisorsOf(caller.id)[0]!.id }]);
  });

  describe("with a review longer than one call", () => {
    beforeEach(() => void vi.useFakeTimers());
    afterEach(() => void vi.useRealTimers());

    test("calls again to wait on, without a second request", async () => {
      const bb = await start();
      const caller = bb.add({ parentThreadId: "thr_parent" });
      const first = bb.consult(caller.id);
      await vi.advanceTimersByTimeAsync(4 * 60_000);
      expect(await first).toContain("Call `advisor` again now");
      const second = bb.consult(caller.id);
      await vi.advanceTimersByTimeAsync(60_000);
      await bb.finish(bb.advisorsOf(caller.id)[0]!.id, { text: "Late advice." });
      expect(await second).toBe("Late advice.");
      expect(bb.calls("threads.spawn")).toHaveLength(1);
      expect(bb.calls("threads.send")).toEqual([]);
    });

    test("gets advice that came between two calls, once", async () => {
      const bb = await start();
      const caller = bb.add({ parentThreadId: "thr_parent" });
      const first = bb.consult(caller.id);
      await vi.advanceTimersByTimeAsync(4 * 60_000);
      await first;
      await bb.finish(bb.advisorsOf(caller.id)[0]!.id, { text: "Between calls." });
      expect((await bb.view(caller.id))?.status).toMatchObject({ state: "advised" });
      expect(await bb.consult(caller.id)).toBe("Between calls.");
      expect(bb.calls("threads.send")).toEqual([]);
      const next = bb.consult(caller.id);
      await vi.advanceTimersByTimeAsync(0);
      expect(bb.calls("threads.send")).toHaveLength(1);
      await bb.finish(bb.advisorsOf(caller.id)[0]!.id, { text: "New advice." });
      expect(await next).toBe("New advice.");
    });

    test("still gets that advice after the user chats with the advisor", async () => {
      const bb = await start();
      const caller = bb.add({ parentThreadId: "thr_parent" });
      const first = bb.consult(caller.id);
      await vi.advanceTimersByTimeAsync(4 * 60_000);
      await first;
      const [advisor] = bb.advisorsOf(caller.id);
      await bb.finish(advisor!.id, { text: "Between calls." });
      await bb.finish(advisor!.id, { text: "An answer to the user." });
      // Only the review's end frees the process; the chat may go on.
      expect(bb.calls("threads.stop")).toHaveLength(1);
      expect(await bb.consult(caller.id)).toBe("Between calls.");
    });

    test.each([
      ["some time has passed", () => vi.advanceTimersByTimeAsync(2 * 60_000)],
      ["it has ended that turn", (bb, caller) => bb.finish(caller, { text: "Done." })],
    ] as [string, (bb: Awaited<ReturnType<typeof start>>, caller: string) => Promise<unknown>][])(
      "gets a new review rather than advice from before, once %s",
      async (_, moveOn) => {
        const bb = await start();
        const caller = bb.add({ parentThreadId: "thr_parent" });
        const first = bb.consult(caller.id);
        await vi.advanceTimersByTimeAsync(4 * 60_000);
        await first;
        const [advisor] = bb.advisorsOf(caller.id);
        await bb.finish(advisor!.id, { text: "Approved" });
        await moveOn(bb, caller.id);
        const reply = bb.consult(caller.id);
        await vi.advanceTimersByTimeAsync(0);
        expect(bb.calls("threads.send")).toHaveLength(1);
        await bb.finish(advisor!.id, { text: "Now fix the new part." });
        expect(await reply).toBe("Now fix the new part.");
      },
    );

    test("goes on without the advisor when only the user can unblock it", async () => {
      const bb = await start();
      const caller = bb.add({ parentThreadId: "thr_parent" });
      const reply = bb.consult(caller.id);
      await vi.advanceTimersByTimeAsync(60_000);
      bb.advisorsOf(caller.id)[0]!.hasPendingInteraction = true;
      expect((await bb.view(caller.id))?.status).toEqual({ state: "needs-approval" });
      await vi.advanceTimersByTimeAsync(3 * 60_000);
      expect(await reply).toContain("Continue without it");
    });
  });
});

test("two calls at once make one review", async () => {
  const bb = await start();
  const caller = bb.add();
  const [first, second] = await Promise.all([bb.consult(caller.id), bb.consult(caller.id)]);
  expect(first).toBe(second);
  expect(bb.advisorsOf(caller.id)).toHaveLength(1);
});

test("a refused request says why and can be made again", async () => {
  const bb = await start();
  const caller = bb.add();
  bb.harness.sdk.stub("threads.spawn", (async () => {
    throw new Error("Subthreads can only nest 4 deep");
  }) as never);
  expect(await bb.consult(caller.id)).toBe(
    "The advisor could not review this thread: Subthreads can only nest 4 deep. Continue without it.",
  );
  expect(await bb.consult(caller.id)).toContain("nest 4 deep");
  expect(await bb.view(caller.id)).toBeNull();
});

test("a finished advisor's process is freed, unless the user has written to it", async () => {
  const bb = await start();
  const caller = bb.add();
  await bb.consult(caller.id);
  const [advisor] = bb.advisorsOf(caller.id);
  bb.get(advisor!.id).queuedMessageCount = 1;
  await bb.finish(advisor!.id, { text: "Approved" });
  expect(bb.calls("threads.stop")).toEqual([]);
  bb.get(advisor!.id).queuedMessageCount = 0;
  // The user's own chat is not a review, so its session stays warm for the next message.
  await bb.finish(advisor!.id, { text: "Because the test only covers one attempt." });
  expect(bb.calls("threads.stop")).toEqual([]);
  await bb.consult(caller.id);
  await bb.finish(advisor!.id, { text: "Approved" });
  expect(bb.calls("threads.stop")).toEqual([{ threadId: advisor!.id }]);
});

describe("after a reload in the middle of a review", () => {
  test("the running review is joined, not requested again", async () => {
    const bb = await start();
    const caller = bb.add({ parentThreadId: "thr_parent" });
    const advisor = bb.add({
      providerId: "acp-antigravity",
      parentThreadId: caller.id,
      originPluginId: "scott-advisor",
    });
    bb.metadata.set(advisor.id, { role: "advisor", outcome: null });
    const reply = bb.consult(caller.id);
    await settled();
    await bb.finish(advisor.id, { text: "Joined." });
    expect(await reply).toBe("Joined.");
    expect([...bb.calls("threads.spawn"), ...bb.calls("threads.send")]).toEqual([]);
  });

  test("a review whose end was missed is read from its thread", async () => {
    const bb = await start();
    const caller = bb.add();
    const advisor = bb.add({
      providerId: "acp-antigravity",
      parentThreadId: caller.id,
      originPluginId: "scott-advisor",
    });
    bb.metadata.set(advisor.id, { role: "advisor", outcome: null });
    bb.record(advisor.id, { text: "Approved" });
    expect((await bb.view(caller.id))?.status).toMatchObject({ state: "approved" });
    expect(bb.metadata.get(advisor.id)).toMatchObject({ outcome: { state: "approved" } });
  });
});

test("a thread that never consulted an advisor has none", async () => {
  const bb = await start();
  expect(await bb.view(bb.add().id)).toBeNull();
});

test.each([
  ["Approved", "approved"],
  ["⚠ Individual quota reached. Resets in 1m.", "failed"],
] as const)(
  "a summary that arrives late does not replace a newer %s outcome",
  async (text, state) => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    onTestFinished(() => clock.mockRestore());
    const { promise: route, resolve: answer } = Promise.withResolvers<unknown>();
    const bb = await start({ plugins: { callRpc: () => route } });
    const caller = bb.add();
    await bb.consult(caller.id);
    const [advisor] = bb.advisorsOf(caller.id);
    await bb.finish(advisor!.id, { text: "First advice." });
    expect((await bb.view(caller.id))?.status).toMatchObject({ state: "advised", summary: null });
    await bb.finish(advisor!.id, { text });
    answer({ kind: "unavailable" });
    await settled();
    expect((await bb.view(caller.id))?.status).toMatchObject({ state });
  },
);
