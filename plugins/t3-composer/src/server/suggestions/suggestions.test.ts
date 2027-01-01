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
