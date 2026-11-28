import {
  createFakePluginHost,
  makeThreadResponse,
  type FakeSdkOverrides,
} from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  PROMPT_SUGGESTIONS_SETTING_KEY,
  PROMPT_SUGGESTIONS_TAG,
  promptSuggestionTag,
} from "./contract";
import type { PromptSuggestionContext, PromptSuggestionGenerator } from "./generator";
import { registerPromptSuggestions } from "./server";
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
      },
    },
  ] as unknown as PromptSuggestionThreadEventRow[];
}

function oneTurnEvents(threadId: string): PromptSuggestionThreadEventRow[] {
  return twoTurnEvents(threadId).slice(2);
}

async function flushMicrotasks() {
  for (let i = 0; i < 12; i += 1) {
    await Promise.resolve();
  }
}

async function setupServer(options: {
  threadsById?: Record<string, ThreadRecord>;
  eventsByThread?: Record<string, PromptSuggestionThreadEventRow[]>;
  outputByThread?: Record<string, string | null>;
  generator?: PromptSuggestionGenerator;
  maxCacheSize?: number;
}) {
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
      const rows = options.eventsByThread?.[threadId] ?? twoTurnEvents(threadId);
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
      : async () => ({ text: "Run the test suite", latencyMs: 12 }),
  );

  const { bb, harness } = createFakePluginHost({ pluginId: "t3-composer", sdk });
  onTestFinished(() => harness.lifecycle.dispose());
  await registerPromptSuggestions(bb, {
    generator: { generate },
    maxCacheSize: options.maxCacheSize,
  });
  return { harness, generate, getThread, getOutput, listEvents };
}

describe("registerPromptSuggestions", () => {
  it("defaults off and performs zero SDK reads or CLI runs when disabled", async () => {
    const { harness, generate, getThread, listEvents } = await setupServer({});
    const thread = makeThreadResponse({ id: "thr-1", status: "idle", parentThreadId: null });

    await harness.behavior.emitThreadEvent("thread.idle", {
      thread,
      lastAssistantText: "Done with the fix.",
    });
    await flushMicrotasks();

    expect(await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-1" })).toEqual({
      suggestion: null,
    });
    await flushMicrotasks();

    expect(getThread).not.toHaveBeenCalled();
    expect(listEvents).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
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

    // Unviewed threads going idle must NOT spawn any CLI runs.
    for (const id of ["thr-0", "thr-1", "thr-2", "thr-unviewed"]) {
      await harness.behavior.emitThreadEvent("thread.idle", {
        thread: makeThreadResponse({ id, status: "idle", parentThreadId: null }),
        lastAssistantText: "Done with the fix.",
      });
    }
    await flushMicrotasks();
    expect(generate).not.toHaveBeenCalled();

    // Only threads whose composer asks via RPC generate suggestions, across any provider.
    for (const id of ["thr-0", "thr-1", "thr-2"]) {
      const initial = await harness.behavior.callRpc("promptSuggestion", { threadId: id });
      expect(initial).toEqual({ suggestion: null });
      await flushMicrotasks();

      expect(await harness.behavior.callRpc("promptSuggestion", { threadId: id })).toEqual({
        suggestion: { threadId: id, turnKey: "6", text: "Run the test suite" },
      });
      expect(harness.inspection.experimental_rpcInvalidations).toContainEqual([
        promptSuggestionTag(id),
      ]);
    }

    expect(generate).toHaveBeenCalledTimes(3);
    // Assistant text came from thread.idle's lastAssistantText, so threads.output was not needed.
    expect(getOutput).not.toHaveBeenCalled();
  });

  it("falls back to threads.output when opening an already-idle thread", async () => {
    const { harness, generate, getOutput } = await setupServer({
      outputByThread: { "thr-old": "All checks passed." },
    });
    await harness.behavior.setSettings({ [PROMPT_SUGGESTIONS_SETTING_KEY]: true });

    expect(await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-old" })).toEqual({
      suggestion: null,
    });
    await flushMicrotasks();

    expect(getOutput).toHaveBeenCalledWith(expect.objectContaining({ threadId: "thr-old" }));
    expect(generate).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: "thr-old",
        lastAssistantReply: "All checks passed.",
      }),
      expect.anything(),
    );
    expect(await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-old" })).toEqual({
      suggestion: { threadId: "thr-old", turnKey: "6", text: "Run the test suite" },
    });
  });

  it("caps global concurrency at one CLI process at a time across the server", async () => {
    let activeCount = 0;
    let maxConcurrent = 0;
    const resolvers: Array<() => void> = [];

    const { harness, generate } = await setupServer({
      generator: {
        generate: async (ctx) => {
          activeCount += 1;
          maxConcurrent = Math.max(maxConcurrent, activeCount);
          await new Promise<void>((resolve) => {
            resolvers.push(resolve);
          });
          activeCount -= 1;
          return { text: `Next for ${ctx.threadId}`, latencyMs: 10 };
        },
      },
    });
    await harness.behavior.setSettings({ [PROMPT_SUGGESTIONS_SETTING_KEY]: true });

    await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-a" });
    await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-b" });
    await flushMicrotasks();

    expect(generate).toHaveBeenCalledTimes(1);
    expect(maxConcurrent).toBe(1);

    resolvers.shift()?.();
    await flushMicrotasks();

    expect(generate).toHaveBeenCalledTimes(2);
    expect(maxConcurrent).toBe(1);

    resolvers.shift()?.();
    await flushMicrotasks();

    expect(await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-a" })).toEqual({
      suggestion: { threadId: "thr-a", turnKey: "6", text: "Next for thr-a" },
    });
    expect(await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-b" })).toEqual({
      suggestion: { threadId: "thr-b", turnKey: "6", text: "Next for thr-b" },
    });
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

  it("preserves and restores the cached suggestion across a non-turn active→idle cycle (compaction) without re-spawning", async () => {
    const { harness, generate } = await setupServer({});
    await harness.behavior.setSettings({ [PROMPT_SUGGESTIONS_SETTING_KEY]: true });
    const idleThread = makeThreadResponse({ id: "thr-1", status: "idle", parentThreadId: null });

    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: idleThread,
      lastAssistantText: "Done with the fix.",
    });
    await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-1" });
    await flushMicrotasks();
    expect(generate).toHaveBeenCalledTimes(1);
    expect(await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-1" })).toEqual({
      suggestion: { threadId: "thr-1", turnKey: "6", text: "Run the test suite" },
    });

    // Compaction starts: thread becomes active, suggestion hides while active.
    await harness.behavior.emitThreadEvent("thread.active", {
      thread: makeThreadResponse({ id: "thr-1", status: "active", parentThreadId: null }),
    });
    expect(await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-1" })).toEqual({
      suggestion: null,
    });

    // Compaction finishes: thread returns to idle with the same turnKey (6).
    const invalidationsBefore = harness.inspection.experimental_rpcInvalidations.length;
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: idleThread,
      lastAssistantText: "Done with the fix.",
    });
    // Composer refetches due to invalidation; evaluation confirms turnKey is unchanged.
    await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-1" });
    await flushMicrotasks();

    expect(generate).toHaveBeenCalledTimes(1);
    expect(
      harness.inspection.experimental_rpcInvalidations.slice(invalidationsBefore),
    ).toContainEqual([promptSuggestionTag("thr-1")]);
    expect(await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-1" })).toEqual({
      suggestion: { threadId: "thr-1", turnKey: "6", text: "Run the test suite" },
    });
  });

  it("cancels in-flight generation and drops late results when a new turn starts", async () => {
    const deferred: {
      resolve: ((value: { text: string | null; latencyMs: number }) => void) | null;
      signal: AbortSignal | null;
    } = { resolve: null, signal: null };

    const { harness } = await setupServer({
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
    expect(deferred.signal).not.toBeNull();
    expect(deferred.signal!.aborted).toBe(false);

    await harness.behavior.emitThreadEvent("thread.active", {
      thread: makeThreadResponse({ id: "thr-1", status: "active", parentThreadId: null }),
    });
    expect(deferred.signal!.aborted).toBe(true);

    // Late resolution after abort must not populate the cache.
    deferred.resolve?.({ text: "Stale suggestion", latencyMs: 50 });
    await flushMicrotasks();

    expect(await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-1" })).toEqual({
      suggestion: null,
    });
  });

  it("invalidates all suggestion queries when the setting turns off and bounds the LRU cache", async () => {
    const { harness } = await setupServer({ maxCacheSize: 2 });
    await harness.behavior.setSettings({ [PROMPT_SUGGESTIONS_SETTING_KEY]: true });

    for (const id of ["thr-1", "thr-2", "thr-3"]) {
      await harness.behavior.emitThreadEvent("thread.idle", {
        thread: makeThreadResponse({ id, status: "idle", parentThreadId: null }),
        lastAssistantText: "Done",
      });
      await harness.behavior.callRpc("promptSuggestion", { threadId: id });
      await flushMicrotasks();
    }

    // LRU cap of 2 evicted thr-1 while keeping thr-2 and thr-3.
    expect(await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-1" })).toEqual({
      suggestion: null,
    });
    expect(await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-3" })).toEqual({
      suggestion: { threadId: "thr-3", turnKey: "6", text: "Run the test suite" },
    });

    const invalidationCountBeforeOff = harness.inspection.experimental_rpcInvalidations.length;
    await harness.behavior.setSettings({ [PROMPT_SUGGESTIONS_SETTING_KEY]: false });

    // Explicitly assert the cleared RPC tag invalidation fired on setting-off, not just the RPC guard.
    expect(
      harness.inspection.experimental_rpcInvalidations.slice(invalidationCountBeforeOff),
    ).toContainEqual([PROMPT_SUGGESTIONS_TAG]);
    expect(await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-3" })).toEqual({
      suggestion: null,
    });
  });
});
