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
import { Effect } from "effect";
import { composerPlugin } from "../server";
import type { PromptSuggestionGenerator } from "./generator";
import type { PromptSuggestionThreadEventRow, PromptSuggestionTranscript } from "./transcript";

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
        input: [{ type: "text", text: `Fix the bug in ${threadId}` }],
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

/** Lets everything that waits on no test-held answer finish. */
async function settle() {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

const threadOf = ({ lastUserMessage }: PromptSuggestionTranscript) =>
  lastUserMessage.replace("Fix the bug in ", "");

interface ClaudeCall {
  readonly threadId: string;
  readonly answer: (text: string | null) => void;
  /** Set once the call was stopped: its process is told to end, and ends when this is called. */
  exit: (() => void) | null;
}

/** Claude as a test holds it: a call stays open until answered, and a stopped one until it exits. */
function heldClaude() {
  const calls: ClaudeCall[] = [];
  const generate: PromptSuggestionGenerator["generate"] = (transcript) =>
    Effect.callback<string | null>((resume) => {
      const call: ClaudeCall = {
        threadId: threadOf(transcript),
        answer: (text) => resume(Effect.succeed(text)),
        exit: null,
      };
      calls.push(call);
      return Effect.callback<void>((gone) => {
        call.exit = () => gone(Effect.void);
      });
    });
  return { calls, generate, asked: () => calls.map((call) => call.threadId) };
}

async function setupServer(options: {
  threadsById?: Record<string, ThreadRecord>;
  eventsByThread?: Record<string, PromptSuggestionThreadEventRow[]>;
  outputByThread?: Record<string, string | null>;
  generate?: PromptSuggestionGenerator["generate"];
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
    options.generate ?? (() => Effect.succeed("Run the test suite")),
  );

  const { bb, harness } = createFakePluginHost({ pluginId: "t3-composer", sdk });
  onTestFinished(() => harness.lifecycle.dispose());
  await composerPlugin({
    suggestions: {
      generator: { generate },
      maxCacheSize: options.maxCacheSize,
      requestFreshnessMs: options.requestFreshnessMs,
      now: options.now,
    },
  })(bb);
  return { harness, generate, getThread, getOutput, listEvents, eventsByThread };
}

describe("prompt suggestions", () => {
  it("defaults off, performs zero SDK reads/runs, and does not retain assistant text while disabled", async () => {
    const { harness, generate, getThread, getOutput, listEvents } = await setupServer({
      outputByThread: { "thr-1": "Fresh output from SDK" },
    });
    const thread = makeThreadResponse({ id: "thr-1", status: "idle", parentThreadId: null });

    await harness.behavior.emitThreadEvent("thread.idle", {
      thread,
      lastAssistantText: "Secret text while setting was off",
    });
    await settle();

    expect(await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-1" })).toEqual({
      suggestion: null,
    });
    await settle();

    expect(getThread).not.toHaveBeenCalled();
    expect(listEvents).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();

    // Enabling later must fetch fresh output instead of using text captured while disabled.
    await harness.behavior.setSettings({ [PROMPT_SUGGESTIONS_SETTING_KEY]: true });
    await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-1" });
    await settle();

    expect(getOutput).toHaveBeenCalledTimes(1);
    expect(generate).toHaveBeenCalledWith(
      expect.objectContaining({ lastAssistantReply: "Fresh output from SDK" }),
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
    await settle();
    expect(generate).not.toHaveBeenCalled();

    for (const id of ["thr-0", "thr-1", "thr-2"]) {
      expect(await harness.behavior.callRpc("promptSuggestion", { threadId: id })).toEqual({
        suggestion: null,
      });
      await settle();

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

  it("keeps two threads waiting at most and serves the newest first", async () => {
    const claude = heldClaude();
    const { harness } = await setupServer({
      // Constant clock: no request goes stale, so only the length of the line bounds how many run.
      now: () => 1_000,
      requestFreshnessMs: 10_000,
      generate: claude.generate,
    });
    await harness.behavior.setSettings({ [PROMPT_SUGGESTIONS_SETTING_KEY]: true });

    for (let i = 0; i < 6; i += 1) {
      await harness.behavior.callRpc("promptSuggestion", { threadId: `thr-${i}` });
      if (i === 0) await settle();
    }
    for (let i = 0; i < claude.calls.length; i += 1) {
      claude.calls[i]!.answer("Next");
      await settle();
    }

    expect(claude.asked()).toEqual(["thr-0", "thr-5", "thr-4"]);
  });

  it("skips queued threads not read within 10s and invalidates their tag", async () => {
    let clock = 1_000;
    const claude = heldClaude();
    const { harness } = await setupServer({
      now: () => clock,
      requestFreshnessMs: 10_000,
      generate: claude.generate,
    });
    await harness.behavior.setSettings({ [PROMPT_SUGGESTIONS_SETTING_KEY]: true });

    await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-0" });
    await settle();
    await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-stale" });

    clock += 12_000;
    const invalidationsBefore = harness.inspection.experimental_rpcInvalidations.length;
    claude.calls[0]!.answer("Next");
    await settle();

    expect(claude.asked()).toEqual(["thr-0"]);
    expect(
      harness.inspection.experimental_rpcInvalidations.slice(invalidationsBefore),
    ).toContainEqual([promptSuggestionTag("thr-stale")]);
  });

  it("starts no second Claude until the stopped one has exited, turned off and on included", async () => {
    const claude = heldClaude();
    const { harness } = await setupServer({ generate: claude.generate });
    await harness.behavior.setSettings({ [PROMPT_SUGGESTIONS_SETTING_KEY]: true });

    await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-a" });
    await settle();
    expect(claude.asked()).toEqual(["thr-a"]);

    // Stop thr-a by starting its next turn, and ask for thr-b: it waits until thr-a's child exits.
    await harness.behavior.emitThreadEvent("thread.active", {
      thread: makeThreadResponse({ id: "thr-a", status: "active" }),
    });
    await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-b" });
    await settle();
    expect(claude.asked()).toEqual(["thr-a"]);

    claude.calls[0]!.exit!();
    await settle();
    expect(claude.asked()).toEqual(["thr-a", "thr-b"]);

    // Turn suggestions off and on while thr-b's child is still shutting down: thr-c waits too.
    await harness.behavior.setSettings({ [PROMPT_SUGGESTIONS_SETTING_KEY]: false });
    await harness.behavior.setSettings({ [PROMPT_SUGGESTIONS_SETTING_KEY]: true });
    await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-c" });
    await settle();
    expect(claude.asked()).toEqual(["thr-a", "thr-b"]);

    claude.calls[1]!.exit!();
    await settle();
    expect(claude.asked()).toEqual(["thr-a", "thr-b", "thr-c"]);
    claude.calls[2]!.answer(null);
  });

  it("waits for a running Claude to exit before the plugin finishes unloading", async () => {
    const claude = heldClaude();
    const { harness } = await setupServer({ generate: claude.generate });
    await harness.behavior.setSettings({ [PROMPT_SUGGESTIONS_SETTING_KEY]: true });
    await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-a" });
    await settle();

    let unloaded = false;
    const unload = Promise.resolve(harness.lifecycle.dispose()).then(() => (unloaded = true));
    await vi.waitFor(() => expect(claude.calls[0]!.exit).not.toBeNull());
    await settle();
    expect(unloaded).toBe(false);

    claude.calls[0]!.exit!();
    await unload;
    expect(claude.calls).toHaveLength(1);
  });

  it("goes on to the next thread after Claude or bb fails on one", async () => {
    const { harness, generate, getThread } = await setupServer({
      generate: (transcript) => {
        if (threadOf(transcript) === "thr-defect") return Effect.die(new Error("generator broke"));
        return Effect.succeed("Run the test suite");
      },
    });
    await harness.behavior.setSettings({ [PROMPT_SUGGESTIONS_SETTING_KEY]: true });

    await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-defect" });
    await settle();
    getThread.mockRejectedValueOnce(new Error("bb is restarting"));
    await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-unread" });
    await settle();
    await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-fine" });
    await settle();

    expect(generate).toHaveBeenCalledTimes(2);
    expect(await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-fine" })).toEqual({
      suggestion: { threadId: "thr-fine", turnKey: "6", text: "Run the test suite" },
    });
    // The turn that broke Claude is not asked about again.
    await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-defect" });
    await settle();
    expect(generate).toHaveBeenCalledTimes(2);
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
    await settle();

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
    await settle();

    expect(generate).not.toHaveBeenCalled();
  });

  it("clears cached suggestions and aborts in-flight runs when message.queued fires", async () => {
    const { harness } = await setupServer({});
    await harness.behavior.setSettings({ [PROMPT_SUGGESTIONS_SETTING_KEY]: true });

    await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-1" });
    await settle();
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

  it("drops what a stopped run still says, even after the thread is idle again", async () => {
    const claude = heldClaude();
    const { harness, eventsByThread } = await setupServer({ generate: claude.generate });
    await harness.behavior.setSettings({ [PROMPT_SUGGESTIONS_SETTING_KEY]: true });

    await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-1" });
    await settle();
    expect(claude.calls[0]!.exit).toBeNull();

    await harness.behavior.emitThreadEvent("thread.active", {
      thread: makeThreadResponse({ id: "thr-1", status: "active", parentThreadId: null }),
    });
    await settle();
    expect(claude.calls[0]!.exit).not.toBeNull();

    // Idle again with ineligible history, so the assertion below tests that the late answer is
    // dropped, rather than that a working thread shows nothing.
    eventsByThread["thr-1"] = twoTurnEvents("thr-1", 6, "failed");
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "thr-1", status: "idle", parentThreadId: null }),
      lastAssistantText: null,
    });
    claude.calls[0]!.answer("Stale suggestion");
    claude.calls[0]!.exit!();
    await settle();

    expect(await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-1" })).toEqual({
      suggestion: null,
    });
  });

  it("keeps a suggestion across compaction, and asks again when compaction stopped the run", async () => {
    const claude = heldClaude();
    const { harness, generate } = await setupServer({ generate: claude.generate });
    await harness.behavior.setSettings({ [PROMPT_SUGGESTIONS_SETTING_KEY]: true });
    const idleThread = makeThreadResponse({ id: "thr-1", status: "idle", parentThreadId: null });

    // Start first run, then interrupt mid-run with compaction (active → idle, same turnKey).
    await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-1" });
    await settle();
    expect(generate).toHaveBeenCalledTimes(1);

    await harness.behavior.emitThreadEvent("thread.active", {
      thread: makeThreadResponse({ id: "thr-1", status: "active", parentThreadId: null }),
    });
    await settle();
    claude.calls[0]!.exit!();
    await settle();

    // Returning to idle with the same turnKey retries because the aborted run did not count.
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: idleThread,
      lastAssistantText: "Done with the fix.",
    });
    await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-1" });
    await settle();
    expect(generate).toHaveBeenCalledTimes(2);
    claude.calls[1]!.answer("Run the test suite");
    await settle();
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
    await settle();

    expect(generate).toHaveBeenCalledTimes(2);
    expect(await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-1" })).toEqual({
      suggestion: { threadId: "thr-1", turnKey: "6", text: "Run the test suite" },
    });
  });

  it("caps aborted retries at one retry per turnKey and resets the retry budget on a new turnKey", async () => {
    const { harness, generate, eventsByThread } = await setupServer({
      generate: () => Effect.never,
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
      await settle();
      await harness.behavior.emitThreadEvent("thread.active", { thread: activeThread });
      await settle();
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
      const claude = heldClaude();
      const { harness } = await setupServer({
        generate: (transcript) =>
          threadOf(transcript) === "thr-active"
            ? claude.generate(transcript)
            : Effect.succeed(`Next for ${threadOf(transcript)}`),
      });
      await harness.behavior.setSettings({ [PROMPT_SUGGESTIONS_SETTING_KEY]: true });
      await harness.behavior.callRpc("promptSuggestion", { threadId: "thr-active" });
      await settle();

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
      claude.calls[0]!.answer("Next for thr-active");
      await settle();

      let totalPostReads = 0;
      for (let wave = 0; wave < 4; wave += 1) {
        const toRead = collectInvalidated();
        if (toRead.length === 0) break;
        for (const threadId of toRead) {
          await harness.behavior.callRpc("promptSuggestion", { threadId });
          totalPostReads += 1;
        }
        await settle();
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
      await settle();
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
    await settle();
    expect(getOutput).toHaveBeenCalledWith(expect.objectContaining({ threadId: "thr-3" }));
  });
});
