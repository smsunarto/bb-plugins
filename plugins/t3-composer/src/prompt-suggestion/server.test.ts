import {
  createFakePluginHost,
  makeThreadResponse,
  type FakeSdkOverrides,
} from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { PROMPT_SUGGESTION_CHANNEL, PROMPT_SUGGESTIONS_SETTING_KEY } from "./contract";
import type { PromptSuggestionContext, PromptSuggestionGenerator } from "./generator";
import { registerPromptSuggestions } from "./server";
import type { PromptSuggestionThreadEventRow } from "./transcript";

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
      type: "item/completed",
      data: {
        type: "item/completed",
        threadId,
        providerThreadId: "p",
        item: { type: "agentMessage", id: "a2", text: "Done with the fix." },
      },
    },
    {
      id: `${threadId}-e${lastSeq - 2}`,
      seq: lastSeq - 2,
      threadId,
      createdAt: (lastSeq - 2) * 1000,
      type: "item/completed",
      data: {
        type: "item/completed",
        threadId,
        providerThreadId: "p",
        item: { type: "userMessage", id: "u2", content: [{ type: "text", text: "Fix the bug" }] },
      },
    },
    {
      id: `${threadId}-e3`,
      seq: 3,
      threadId,
      createdAt: 3000,
      type: "turn/completed",
      data: { type: "turn/completed", threadId, providerThreadId: "p", status: "completed" },
    },
    {
      id: `${threadId}-e2`,
      seq: 2,
      threadId,
      createdAt: 2000,
      type: "item/completed",
      data: {
        type: "item/completed",
        threadId,
        providerThreadId: "p",
        item: { type: "agentMessage", id: "a1", text: "Hello!" },
      },
    },
    {
      id: `${threadId}-e1`,
      seq: 1,
      threadId,
      createdAt: 1000,
      type: "item/completed",
      data: {
        type: "item/completed",
        threadId,
        providerThreadId: "p",
        item: { type: "userMessage", id: "u1", content: [{ type: "text", text: "Hi" }] },
      },
    },
  ] as unknown as PromptSuggestionThreadEventRow[];
}

function oneTurnEvents(threadId: string): PromptSuggestionThreadEventRow[] {
  return twoTurnEvents(threadId).slice(3);
}

async function flushMicrotasks() {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

async function setupServer(options: {
  eventsByThread?: Record<string, PromptSuggestionThreadEventRow[]>;
  generator?: PromptSuggestionGenerator;
  maxCacheSize?: number;
}) {
  const listEvents = vi.fn(async ({ threadId }: { threadId: string }) => {
    return options.eventsByThread?.[threadId] ?? twoTurnEvents(threadId);
  });
  const sdk: FakeSdkOverrides = {
    threads: {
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
  return { harness, generate, listEvents };
}

describe("registerPromptSuggestions", () => {
  it("defaults off and spawns nothing when disabled", async () => {
    const { harness, generate, listEvents } = await setupServer({});
    const thread = makeThreadResponse({ id: "thr-1", status: "idle", parentThreadId: null });

    await harness.behavior.emitThreadEvent("thread.idle", {
      thread,
      lastAssistantText: "Done with the fix.",
    });
    await flushMicrotasks();

    expect(listEvents).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
    expect(await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-1" })).toEqual({
      suggestion: null,
    });
  });

  it("generates, caches, and broadcasts a suggestion for Claude, Codex, and other providers", async () => {
    const { harness, generate } = await setupServer({});
    await harness.behavior.setSettings({ [PROMPT_SUGGESTIONS_SETTING_KEY]: true });

    for (const [index, providerId] of ["claude-code", "codex", "acp-verify-fake"].entries()) {
      const id = `thr-${index}`;
      const thread = makeThreadResponse({ id, status: "idle", providerId, parentThreadId: null });
      await harness.behavior.emitThreadEvent("thread.idle", {
        thread,
        lastAssistantText: "Done with the fix.",
      });
      await flushMicrotasks();

      expect(await harness.behavior.callRpc("promptSuggestion", { threadId: id })).toEqual({
        suggestion: { threadId: id, turnKey: "6", text: "Run the test suite" },
      });
    }

    expect(generate).toHaveBeenCalledTimes(3);
    expect(
      harness.inspection.realtimeSignals.filter((s) => s.channel === PROMPT_SUGGESTION_CHANNEL),
    ).toHaveLength(3);
  });

  it("skips subthreads, first turn, failed turns, and stopped turns", async () => {
    const { harness, generate } = await setupServer({
      eventsByThread: {
        "thr-first": oneTurnEvents("thr-first"),
        "thr-failed": twoTurnEvents("thr-failed", 6, "failed"),
        "thr-stopped": twoTurnEvents("thr-stopped", 6, "interrupted"),
      },
    });
    await harness.behavior.setSettings({ [PROMPT_SUGGESTIONS_SETTING_KEY]: true });

    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "thr-sub", status: "idle", parentThreadId: "thr-root" }),
      lastAssistantText: "subthread reply",
    });
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "thr-first", status: "idle", parentThreadId: null }),
      lastAssistantText: "first reply",
    });
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "thr-failed", status: "idle", parentThreadId: null }),
      lastAssistantText: "partial",
    });
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "thr-stopped", status: "idle", parentThreadId: null }),
      lastAssistantText: "partial",
    });
    await flushMicrotasks();

    expect(generate).not.toHaveBeenCalled();
  });

  it("runs at most once per completed turn even if thread.idle repeats", async () => {
    const { harness, generate } = await setupServer({});
    await harness.behavior.setSettings({ [PROMPT_SUGGESTIONS_SETTING_KEY]: true });
    const thread = makeThreadResponse({ id: "thr-1", status: "idle", parentThreadId: null });

    await harness.behavior.emitThreadEvent("thread.idle", { thread, lastAssistantText: "Done" });
    await harness.behavior.emitThreadEvent("thread.idle", { thread, lastAssistantText: "Done" });
    await flushMicrotasks();

    expect(generate).toHaveBeenCalledTimes(1);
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
    const thread = makeThreadResponse({ id: "thr-1", status: "idle", parentThreadId: null });

    await harness.behavior.emitThreadEvent("thread.idle", { thread, lastAssistantText: "Done" });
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

  it("clears cached suggestions when the setting turns off and bounds the LRU cache", async () => {
    const { harness } = await setupServer({ maxCacheSize: 2 });
    await harness.behavior.setSettings({ [PROMPT_SUGGESTIONS_SETTING_KEY]: true });

    for (const id of ["thr-1", "thr-2", "thr-3"]) {
      await harness.behavior.emitThreadEvent("thread.idle", {
        thread: makeThreadResponse({ id, status: "idle", parentThreadId: null }),
        lastAssistantText: "Done",
      });
      await flushMicrotasks();
    }

    // LRU cap of 2 evicted thr-1 while keeping thr-2 and thr-3.
    expect(await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-1" })).toEqual({
      suggestion: null,
    });
    expect(await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-3" })).toEqual({
      suggestion: { threadId: "thr-3", turnKey: "6", text: "Run the test suite" },
    });

    await harness.behavior.setSettings({ [PROMPT_SUGGESTIONS_SETTING_KEY]: false });
    expect(await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-3" })).toEqual({
      suggestion: null,
    });
  });
});
