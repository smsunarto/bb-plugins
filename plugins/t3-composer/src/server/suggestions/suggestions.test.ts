import {
  createFakePluginHost,
  makeThreadResponse,
  type FakeSdkOverrides,
} from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import {
  PROMPT_SUGGESTIONS_SETTING_KEY,
  PROMPT_SUGGESTIONS_TAG,
  promptSuggestionTag,
} from "../../contract/prompt-suggestion";
import type { PromptSuggestionContext, PromptSuggestionGenerator } from "./generator";
import { registerPromptSuggestions } from "./suggestions";
import type { PromptSuggestionThreadEventRow } from "./transcript";

type ThreadRecord = ReturnType<typeof makeThreadResponse>;

function twoTurnEvents(
  threadId: string,
  lastSeq = 6,
  lastStatus: "completed" | "failed" | "interrupted" = "completed",
): PromptSuggestionThreadEventRow[] {
  return [
    {
      id: `${threadId}-e${lastSeq}`,
      seq: lastSeq,
      threadId,
      createdAt: lastSeq * 1000,
      type: "turn/completed",
      data: { type: "turn/completed", threadId, providerThreadId: "p", status: lastStatus },
    },
    {
      id: `${threadId}-e${lastSeq - 1}`,
      seq: lastSeq - 1,
      threadId,
      createdAt: (lastSeq - 1) * 1000,
      type: "client/turn/requested",
      data: {
        type: "client/turn/requested",
        threadId,
        input: [{ type: "text", text: "Fix the bug" }],
        initiator: "user",
        senderThreadId: null,
      },
    },
    {
      id: `${threadId}-e2`,
      seq: 2,
      threadId,
      createdAt: 2000,
      type: "turn/completed",
      data: { type: "turn/completed", threadId, providerThreadId: "p", status: "completed" },
    },
    {
      id: `${threadId}-e1`,
      seq: 1,
      threadId,
      createdAt: 1000,
      type: "client/turn/requested",
      data: {
        type: "client/turn/requested",
        threadId,
        input: [{ type: "text", text: "Hi" }],
        initiator: "user",
        senderThreadId: null,
      },
    },
  ] as unknown as PromptSuggestionThreadEventRow[];
}

function oneTurnEvents(threadId: string): PromptSuggestionThreadEventRow[] {
  return twoTurnEvents(threadId).slice(2);
}

async function flushMicrotasks() {
  for (let i = 0; i < 14; i += 1) {
    await Promise.resolve();
  }
}

async function setupServer(options: {
  threadsById?: Record<string, ThreadRecord>;
  eventsByThread?: Record<string, PromptSuggestionThreadEventRow[]>;
  outputByThread?: Record<string, string | null>;
  generator?: PromptSuggestionGenerator;
  maxCacheSize?: number;
  requestFreshnessMs?: number;
  now?: () => number;
}) {
  const eventsByThread = { ...options.eventsByThread };
  const getThread = vi.fn(async ({ threadId }: { threadId: string }) => {
    return (
      options.threadsById?.[threadId] ??
      makeThreadResponse({ id: threadId, status: "idle", parentThreadId: null })
    );
  });
  const getOutput = vi.fn(async ({ threadId }: { threadId: string }) => {
    return {
      output:
        options.outputByThread && threadId in options.outputByThread
          ? options.outputByThread[threadId]!
          : "Done with the fix.",
    };
  });
  const listEvents = vi.fn(
    async ({
      threadId,
      beforeSeq,
      limit,
    }: {
      threadId: string;
      beforeSeq?: string;
      limit?: string;
    }) => {
      const rows = eventsByThread[threadId] ?? twoTurnEvents(threadId);
      const filtered = beforeSeq ? rows.filter((row) => row.seq < Number(beforeSeq)) : rows;
      return limit ? filtered.slice(0, Number(limit)) : filtered;
    },
  );
  const sdk: FakeSdkOverrides = {
    threads: {
      get: getThread as never,
      output: getOutput as never,
      events: {
        list: listEvents as never,
      },
    },
  };
  const generate = vi.fn<PromptSuggestionGenerator["generate"]>(
    options.generator
      ? (ctx, opts) => options.generator!.generate(ctx, opts)
      : async () => ({ text: "Run the test suite" }),
  );

  const { bb, harness } = createFakePluginHost({ pluginId: "t3-composer", sdk });
  onTestFinished(() => harness.lifecycle.dispose());
  await registerPromptSuggestions(bb, {
    generator: { generate },
    maxCacheSize: options.maxCacheSize,
    requestFreshnessMs: options.requestFreshnessMs,
    now: options.now,
  });
  return { harness, generate, getThread, getOutput, listEvents, eventsByThread };
}

describe("registerPromptSuggestions", () => {
  it("defaults off, performs zero SDK reads/runs, and does not retain assistant text while disabled", async () => {
    const { harness, generate, getThread, getOutput, listEvents } = await setupServer({
      outputByThread: { "thr-1": "Fresh output from SDK" },
    });
    const thread = makeThreadResponse({ id: "thr-1", status: "idle", parentThreadId: null });

    await harness.behavior.emitThreadEvent("thread.idle", {
      thread,
      lastAssistantText: "Secret text while setting was off",
    });
    await flushMicrotasks();

    expect(await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-1" })).toEqual({
      suggestion: null,
    });
    await flushMicrotasks();

    expect(getThread).not.toHaveBeenCalled();
    expect(listEvents).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();

    // Enabling later must fetch fresh output instead of using text captured while disabled.
    await harness.behavior.setSettings({ [PROMPT_SUGGESTIONS_SETTING_KEY]: true });
    await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-1" });
    await flushMicrotasks();

    expect(getOutput).toHaveBeenCalledTimes(1);
    expect(generate).toHaveBeenCalledWith(
      expect.objectContaining({ lastAssistantReply: "Fresh output from SDK" }),
      expect.anything(),
    );
  });

  it("never spawns on unviewed thread.idle, and generates on demand when a composer asks", async () => {
    const { harness, generate, getOutput } = await setupServer({
      threadsById: {
        "thr-0": makeThreadResponse({ id: "thr-0", status: "idle", providerId: "claude-code" }),
        "thr-1": makeThreadResponse({ id: "thr-1", status: "idle", providerId: "codex" }),
        "thr-2": makeThreadResponse({ id: "thr-2", status: "idle", providerId: "acp-verify-fake" }),
      },
    });
    await harness.behavior.setSettings({ [PROMPT_SUGGESTIONS_SETTING_KEY]: true });

    for (const id of ["thr-0", "thr-1", "thr-2", "thr-unviewed"]) {
      await harness.behavior.emitThreadEvent("thread.idle", {
        thread: makeThreadResponse({ id, status: "idle", parentThreadId: null }),
        lastAssistantText: "Done with the fix.",
      });
    }
    await flushMicrotasks();
    expect(generate).not.toHaveBeenCalled();

    for (const id of ["thr-0", "thr-1", "thr-2"]) {
      expect(await harness.behavior.callRpc("promptSuggestion", { threadId: id })).toEqual({
        suggestion: null,
      });
      await flushMicrotasks();

      expect(await harness.behavior.callRpc("promptSuggestion", { threadId: id })).toEqual({
        suggestion: { threadId: id, turnKey: "6", text: "Run the test suite" },
      });
      expect(harness.inspection.experimental_rpcInvalidations).toContainEqual([
        promptSuggestionTag(id),
      ]);
    }

    expect(generate).toHaveBeenCalledTimes(3);
    expect(getOutput).not.toHaveBeenCalled();
  });

  it("caps the pending queue at MAX_PENDING_QUEUE (2) and serves newest requests first", async () => {
    const spawnedOrder: string[] = [];
    const resolvers: Array<() => void> = [];

    const { harness } = await setupServer({
      now: () => 1_000,
      requestFreshnessMs: 10_000,
      generator: {
        generate: async (ctx) => {
          spawnedOrder.push(ctx.threadId);
          await new Promise<void>((resolve) => {
            resolvers.push(resolve);
          });
          return { text: `Next for ${ctx.threadId}` };
        },
      },
    });
    await harness.behavior.setSettings({ [PROMPT_SUGGESTIONS_SETTING_KEY]: true });

    // Constant clock: no entry goes stale, so only MAX_PENDING_QUEUE bounds how many run.
    for (let i = 0; i < 6; i += 1) {
      await harness.behavior.callRpc("promptSuggestion", { threadId: `thr-${i}` });
      if (i === 0) await flushMicrotasks();
    }

    while (resolvers.length > 0) {
      resolvers.shift()?.();
      await flushMicrotasks();
    }

    expect(spawnedOrder).toEqual(["thr-0", "thr-5", "thr-4"]);
  });

  it("skips queued threads not read within 10s and invalidates their tag", async () => {
    let clock = 1_000;
    const spawnedOrder: string[] = [];
    const resolvers: Array<() => void> = [];

    const { harness } = await setupServer({
      now: () => clock,
      requestFreshnessMs: 10_000,
      generator: {
        generate: async (ctx) => {
          spawnedOrder.push(ctx.threadId);
          await new Promise<void>((resolve) => {
            resolvers.push(resolve);
          });
          return { text: `Next for ${ctx.threadId}` };
        },
      },
    });
    await harness.behavior.setSettings({ [PROMPT_SUGGESTIONS_SETTING_KEY]: true });

    await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-0" });
    await flushMicrotasks();
    await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-stale" });

    clock += 12_000;
    const invalidationsBefore = harness.inspection.experimental_rpcInvalidations.length;
    resolvers.shift()?.();
    await flushMicrotasks();

    expect(spawnedOrder).toEqual(["thr-0"]);
    expect(
      harness.inspection.experimental_rpcInvalidations.slice(invalidationsBefore),
    ).toContainEqual([promptSuggestionTag("thr-stale")]);
  });

  it("holds the single-process slot until the aborted child closes, including across clearAll", async () => {
    const spawned: string[] = [];
    let releaseFirstClose: (() => void) | null = null;
    let releaseSecondClose: (() => void) | null = null;

    const { harness } = await setupServer({
      generator: {
        generate: async (ctx, { signal }) => {
          spawned.push(ctx.threadId);
          const closed = new Promise<void>((resolve) => {
            if (spawned.length === 1) releaseFirstClose = resolve;
            else releaseSecondClose = resolve;
          });
          await new Promise<void>((resolve) => {
            if (signal.aborted) resolve();
            else signal.addEventListener("abort", () => resolve(), { once: true });
          });
          return { text: null, closed };
        },
      },
    });
    await harness.behavior.setSettings({ [PROMPT_SUGGESTIONS_SETTING_KEY]: true });

    await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-a" });
    await flushMicrotasks();
    expect(spawned).toEqual(["thr-a"]);

    // Abort thr-a via thread.active and ask for thr-b: thr-b must wait until thr-a's child closes.
    await harness.behavior.emitThreadEvent("thread.active", {
      thread: makeThreadResponse({ id: "thr-a", status: "active" }),
    });
    await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-b" });
    await flushMicrotasks();
    expect(spawned).toEqual(["thr-a"]);

    // Now thr-a's child closes -> slot frees -> thr-b starts.
    releaseFirstClose!();
    await flushMicrotasks();
    expect(spawned).toEqual(["thr-a", "thr-b"]);

    // Disable & immediately re-enable while thr-b's child is still shutting down: thr-c must wait.
    await harness.behavior.setSettings({ [PROMPT_SUGGESTIONS_SETTING_KEY]: false });
    await harness.behavior.setSettings({ [PROMPT_SUGGESTIONS_SETTING_KEY]: true });
    await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-c" });
    await flushMicrotasks();
    expect(spawned).toEqual(["thr-a", "thr-b"]);

    releaseSecondClose!();
    await flushMicrotasks();
    expect(spawned).toEqual(["thr-a", "thr-b", "thr-c"]);
  });

  it("suggests in threads the composer starts for the user", async () => {
    const { harness, generate } = await setupServer({
      threadsById: {
        "thr-popup": makeThreadResponse({
          id: "thr-popup",
          status: "idle",
          originPluginId: "t3-composer",
        }),
      },
    });
    await harness.behavior.setSettings({ [PROMPT_SUGGESTIONS_SETTING_KEY]: true });

    await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-popup" });
    await flushMicrotasks();

    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("skips subthreads, plugin/automation threads, queued threads, first turns, and failed/stopped turns", async () => {
    const { harness, generate } = await setupServer({
      threadsById: {
        "thr-sub": makeThreadResponse({
          id: "thr-sub",
          status: "idle",
          parentThreadId: "thr-root",
        }),
        "thr-plugin": makeThreadResponse({
          id: "thr-plugin",
          status: "idle",
          originPluginId: "automations",
        }),
        "thr-queued": makeThreadResponse({
          id: "thr-queued",
          status: "idle",
          queuedMessageCount: 2,
        }),
      },
      eventsByThread: {
        "thr-first": oneTurnEvents("thr-first"),
        "thr-failed": twoTurnEvents("thr-failed", 6, "failed"),
        "thr-stopped": twoTurnEvents("thr-stopped", 6, "interrupted"),
      },
    });
    await harness.behavior.setSettings({ [PROMPT_SUGGESTIONS_SETTING_KEY]: true });

    for (const id of [
      "thr-sub",
      "thr-plugin",
      "thr-queued",
      "thr-first",
      "thr-failed",
      "thr-stopped",
    ]) {
      await harness.behavior.callRpc("promptSuggestion", { threadId: id });
    }
    await flushMicrotasks();

    expect(generate).not.toHaveBeenCalled();
  });

  it("clears cached suggestions and aborts in-flight runs when message.queued fires", async () => {
    const { harness } = await setupServer({});
    await harness.behavior.setSettings({ [PROMPT_SUGGESTIONS_SETTING_KEY]: true });

    await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-1" });
    await flushMicrotasks();
    expect(await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-1" })).toEqual({
      suggestion: { threadId: "thr-1", turnKey: "6", text: "Run the test suite" },
    });

    const invalidationsBefore = harness.inspection.experimental_rpcInvalidations.length;
    await harness.behavior.emitThreadEvent("message.queued", {
      entry: { id: "qm-1", threadId: "thr-1" } as never,
    });

    expect(
      harness.inspection.experimental_rpcInvalidations.slice(invalidationsBefore),
    ).toContainEqual([promptSuggestionTag("thr-1")]);
    expect(await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-1" })).toEqual({
      suggestion: null,
    });
  });

  it("drops late results from an aborted run even after the thread is idle again", async () => {
    const deferred: {
      resolve: ((value: { text: string | null }) => void) | null;
      signal: AbortSignal | null;
    } = { resolve: null, signal: null };

    const { harness, eventsByThread } = await setupServer({
      generator: {
        generate(_context: PromptSuggestionContext, { signal }) {
          deferred.signal = signal;
          return new Promise((resolve) => {
            deferred.resolve = resolve;
          });
        },
      },
    });
    await harness.behavior.setSettings({ [PROMPT_SUGGESTIONS_SETTING_KEY]: true });

    await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-1" });
    await flushMicrotasks();
    expect(deferred.signal?.aborted).toBe(false);

    await harness.behavior.emitThreadEvent("thread.active", {
      thread: makeThreadResponse({ id: "thr-1", status: "active", parentThreadId: null }),
    });
    expect(deferred.signal?.aborted).toBe(true);

    // Return the thread to idle (no longer in activeThreads) with ineligible history so the
    // assertion below tests the late-result drop guard rather than the activeThreads guard.
    eventsByThread["thr-1"] = twoTurnEvents("thr-1", 6, "failed");
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "thr-1", status: "idle", parentThreadId: null }),
      lastAssistantText: null,
    });
    await flushMicrotasks();

    deferred.resolve?.({ text: "Stale suggestion" });
    await flushMicrotasks();

    expect(await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-1" })).toEqual({
      suggestion: null,
    });
  });

  it("preserves cached suggestions across compaction and retries if compaction aborted mid-run", async () => {
    const state: {
      callCount: number;
      firstSignal: AbortSignal | null;
      resolveFirst: ((v: { text: string | null }) => void) | null;
    } = { callCount: 0, firstSignal: null, resolveFirst: null };

    const { harness, generate } = await setupServer({
      generator: {
        generate: async (_ctx, { signal }) => {
          state.callCount += 1;
          if (state.callCount === 1) {
            state.firstSignal = signal;
            return await new Promise((resolve) => {
              state.resolveFirst = resolve;
            });
          }
          return { text: "Run the test suite" };
        },
      },
    });
    await harness.behavior.setSettings({ [PROMPT_SUGGESTIONS_SETTING_KEY]: true });
    const idleThread = makeThreadResponse({ id: "thr-1", status: "idle", parentThreadId: null });

    // Start first run, then interrupt mid-run with compaction (active → idle, same turnKey).
    await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-1" });
    await flushMicrotasks();
    expect(generate).toHaveBeenCalledTimes(1);

    await harness.behavior.emitThreadEvent("thread.active", {
      thread: makeThreadResponse({ id: "thr-1", status: "active", parentThreadId: null }),
    });
    expect(state.firstSignal?.aborted).toBe(true);
    state.resolveFirst?.({ text: null });
    await flushMicrotasks();

    // Returning to idle with the same turnKey retries because the aborted run did not count.
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: idleThread,
      lastAssistantText: "Done with the fix.",
    });
    await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-1" });
    await flushMicrotasks();
    expect(generate).toHaveBeenCalledTimes(2);
    expect(await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-1" })).toEqual({
      suggestion: { threadId: "thr-1", turnKey: "6", text: "Run the test suite" },
    });

    // A second compaction after completion restores the cached suggestion with 0 extra spawns.
    await harness.behavior.emitThreadEvent("thread.active", {
      thread: makeThreadResponse({ id: "thr-1", status: "active", parentThreadId: null }),
    });
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: idleThread,
      lastAssistantText: "Done with the fix.",
    });
    await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-1" });
    await flushMicrotasks();

    expect(generate).toHaveBeenCalledTimes(2);
    expect(await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-1" })).toEqual({
      suggestion: { threadId: "thr-1", turnKey: "6", text: "Run the test suite" },
    });
  });

  it("caps aborted retries at one retry per turnKey and resets the retry budget on a new turnKey", async () => {
    const { harness, generate, eventsByThread } = await setupServer({
      generator: {
        generate: async (_ctx, { signal }) => {
          await new Promise<void>((resolve) => {
            if (signal.aborted) resolve();
            else signal.addEventListener("abort", () => resolve(), { once: true });
          });
          return { text: null };
        },
      },
    });
    await harness.behavior.setSettings({ [PROMPT_SUGGESTIONS_SETTING_KEY]: true });
    const idleThread = makeThreadResponse({ id: "thr-1", status: "idle", parentThreadId: null });
    const activeThread = makeThreadResponse({
      id: "thr-1",
      status: "active",
      parentThreadId: null,
    });

    const runAbortedCycle = async () => {
      await harness.behavior.emitThreadEvent("thread.idle", {
        thread: idleThread,
        lastAssistantText: "Done with the fix.",
      });
      await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-1" });
      await flushMicrotasks();
      await harness.behavior.emitThreadEvent("thread.active", { thread: activeThread });
      await flushMicrotasks();
    };

    for (let cycle = 0; cycle < 4; cycle += 1) {
      await runAbortedCycle();
    }
    // Initial attempt + 1 retry = 2 runs max on turnKey "6".
    expect(generate).toHaveBeenCalledTimes(2);

    // Advancing to a new turnKey resets the aborted-retry counter (allowing initial + 1 retry).
    eventsByThread["thr-1"] = twoTurnEvents("thr-1", 10);
    for (let cycle = 0; cycle < 4; cycle += 1) {
      await runAbortedCycle();
    }
    expect(generate).toHaveBeenCalledTimes(4);
  });

  it.each([3, 4])(
    "defers evicted-thread invalidation until the queue drains so %i mounted composers never enter a read loop",
    async (mountedCount) => {
      let releaseActive!: () => void;
      const { harness } = await setupServer({
        generator: {
          generate: async (ctx) => {
            if (ctx.threadId === "thr-active") {
              await new Promise<void>((resolve) => {
                releaseActive = resolve;
              });
            }
            return { text: `Next for ${ctx.threadId}` };
          },
        },
      });
      await harness.behavior.setSettings({ [PROMPT_SUGGESTIONS_SETTING_KEY]: true });
      await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-active" });
      await flushMicrotasks();

      const threads = Array.from({ length: mountedCount }, (_, i) => `thr-m-${i}`);
      const tagToThread = new Map(
        threads.map((t) => [JSON.stringify([promptSuggestionTag(t)]), t]),
      );
      let seenInvalidations = harness.inspection.experimental_rpcInvalidations.length;
      const collectInvalidated = () => {
        const inv = harness.inspection.experimental_rpcInvalidations;
        const hits: string[] = [];
        for (; seenInvalidations < inv.length; seenInvalidations += 1) {
          const hit = tagToThread.get(JSON.stringify(inv[seenInvalidations]));
          if (hit && !hits.includes(hit)) hits.push(hit);
        }
        return hits;
      };

      // While thr-active is in flight, each mounted composer reads once and eviction must NOT loop.
      const pending = [...threads];
      let readsWhileBusy = 0;
      while (pending.length > 0 && readsWhileBusy < 50) {
        const threadId = pending.shift()!;
        await harness.behavior.callRpc("promptSuggestion", { threadId });
        readsWhileBusy += 1;
        for (const hit of collectInvalidated()) {
          if (!pending.includes(hit)) pending.push(hit);
        }
      }
      expect(readsWhileBusy).toBe(mountedCount);

      // Once thr-active finishes, queued threads drain and evicted threads are invalidated once.
      releaseActive();
      await flushMicrotasks();

      let totalPostReads = 0;
      for (let wave = 0; wave < 4; wave += 1) {
        const toRead = collectInvalidated();
        if (toRead.length === 0) break;
        for (const threadId of toRead) {
          await harness.behavior.callRpc("promptSuggestion", { threadId });
          totalPostReads += 1;
        }
        await flushMicrotasks();
      }

      // Strictly bounded total reads and every mounted composer receives its suggestion.
      expect(readsWhileBusy + totalPostReads).toBeLessThanOrEqual(mountedCount * 3);
      for (const threadId of threads) {
        expect(await harness.behavior.callRpc("promptSuggestion", { threadId })).toEqual({
          suggestion: { threadId, turnKey: "6", text: `Next for ${threadId}` },
        });
      }
    },
  );

  it("invalidates all suggestion queries, clears stored assistant text on disable, and bounds LRU", async () => {
    const { harness, getOutput } = await setupServer({ maxCacheSize: 2 });
    await harness.behavior.setSettings({ [PROMPT_SUGGESTIONS_SETTING_KEY]: true });

    for (const id of ["thr-1", "thr-2", "thr-3"]) {
      await harness.behavior.emitThreadEvent("thread.idle", {
        thread: makeThreadResponse({ id, status: "idle", parentThreadId: null }),
        lastAssistantText: "Done",
      });
      await harness.behavior.callRpc("promptSuggestion", { threadId: id });
      await flushMicrotasks();
    }

    expect(await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-1" })).toEqual({
      suggestion: null,
    });
    expect(await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-3" })).toEqual({
      suggestion: { threadId: "thr-3", turnKey: "6", text: "Run the test suite" },
    });

    const invalidationCountBeforeOff = harness.inspection.experimental_rpcInvalidations.length;
    await harness.behavior.setSettings({ [PROMPT_SUGGESTIONS_SETTING_KEY]: false });

    expect(
      harness.inspection.experimental_rpcInvalidations.slice(invalidationCountBeforeOff),
    ).toContainEqual([PROMPT_SUGGESTIONS_TAG]);
    expect(await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-3" })).toEqual({
      suggestion: null,
    });

    // Re-enabling must call threads.output because stored assistant text was cleared on disable.
    await harness.behavior.setSettings({ [PROMPT_SUGGESTIONS_SETTING_KEY]: true });
    await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-3" });
    await flushMicrotasks();
    expect(getOutput).toHaveBeenCalledWith(expect.objectContaining({ threadId: "thr-3" }));
  });
});
