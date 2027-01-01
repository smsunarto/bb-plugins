import { Effect } from "effect";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  buildPromptSuggestionTranscript,
  fetchPromptSuggestionTurn,
  type ListThreadEvents,
  inspectPromptSuggestionTurn,
  type PromptSuggestionThreadEventRow,
} from "./transcript";

/** The turn found by paging through a promise-based event list, as bb's SDK is. */
const fetchTurn = (
  list: (args: Parameters<ListThreadEvents<never>>[0]) => Promise<PromptSuggestionThreadEventRow[]>,
  threadId: string,
  options?: { pageSize?: number },
) =>
  Effect.runPromise(
    fetchPromptSuggestionTurn((args) => Effect.promise(() => list(args)), threadId, options),
  );

function turnCompleted(seq: number, status: "completed" | "failed" | "interrupted" = "completed") {
  return {
    id: `evt-${seq}`,
    seq,
    threadId: "thr-1",
    createdAt: seq * 1000,
    type: "turn/completed",
    data: {
      type: "turn/completed",
      threadId: "thr-1",
      providerThreadId: "prov-1",
      status,
    },
  } as unknown as PromptSuggestionThreadEventRow;
}

function turnRequested(
  seq: number,
  text: string,
  extra: {
    requestId?: string;
    retryOfRequestId?: string;
    initiator?: "user" | "agent" | "system";
    originPluginId?: string;
    senderThreadId?: string | null;
    systemMessageKind?: string;
    input?: readonly Record<string, unknown>[];
  } = {},
) {
  return {
    id: `evt-${seq}`,
    seq,
    threadId: "thr-1",
    createdAt: seq * 1000,
    type: "client/turn/requested",
    data: {
      type: "client/turn/requested",
      threadId: "thr-1",
      requestId: extra.requestId ?? `req-${seq}`,
      ...(extra.retryOfRequestId !== undefined ? { retryOfRequestId: extra.retryOfRequestId } : {}),
      input:
        extra.input ??
        (text.length > 0 ? [{ type: "text", text }] : [{ type: "image", url: "https://x/a.png" }]),
      initiator: extra.initiator ?? "user",
      senderThreadId: extra.senderThreadId ?? null,
      systemMessageKind: extra.systemMessageKind ?? "unlabeled",
      ...(extra.originPluginId !== undefined ? { originPluginId: extra.originPluginId } : {}),
    },
  } as unknown as PromptSuggestionThreadEventRow;
}

function interruptedEvent(seq: number) {
  return {
    id: `evt-${seq}`,
    seq,
    threadId: "thr-1",
    createdAt: seq * 1000,
    type: "system/thread/interrupted",
    data: {},
  } as unknown as PromptSuggestionThreadEventRow;
}

function errorEvent(seq: number) {
  return {
    id: `evt-${seq}`,
    seq,
    threadId: "thr-1",
    createdAt: seq * 1000,
    type: "system/error",
    data: { message: "boom" },
  } as unknown as PromptSuggestionThreadEventRow;
}

function rejectedEvent(seq: number, requestId = `req-${seq - 1}`) {
  return {
    id: `evt-${seq}`,
    seq,
    threadId: "thr-1",
    createdAt: seq * 1000,
    type: "client/turn/rejected",
    data: { requestId },
  } as unknown as PromptSuggestionThreadEventRow;
}

function contextCleared(seq: number) {
  return {
    id: `evt-${seq}`,
    seq,
    threadId: "thr-1",
    createdAt: seq * 1000,
    type: "thread/context/cleared",
    data: {},
  } as unknown as PromptSuggestionThreadEventRow;
}

function operationEvent(seq: number, operation = "compaction", status = "completed") {
  return {
    id: `evt-${seq}`,
    seq,
    threadId: "thr-1",
    createdAt: seq * 1000,
    type: "system/operation",
    data: { operation, status },
  } as unknown as PromptSuggestionThreadEventRow;
}

function desc(...eventsAsc: PromptSuggestionThreadEventRow[]): PromptSuggestionThreadEventRow[] {
  return [...eventsAsc].sort((a, b) => b.seq - a.seq);
}

function extractForTest(
  eventsDesc: readonly PromptSuggestionThreadEventRow[],
  options: {
    fallbackAssistantText?: string | null;
    maxUserChars?: number;
    maxAssistantChars?: number;
  } = {},
) {
  const inspection = inspectPromptSuggestionTurn(eventsDesc, {
    maxUserChars: options.maxUserChars,
  });
  if (inspection.status !== "ready") return null;
  return buildPromptSuggestionTranscript(inspection.turn, options.fallbackAssistantText, {
    maxAssistantChars: options.maxAssistantChars,
  });
}

describe("inspectPromptSuggestionTurn and buildPromptSuggestionTranscript", () => {
  it("skips latest turns sent by a plugin, another thread, or system message", () => {
    const pluginTurn = desc(
      turnRequested(1, "first question"),
      turnCompleted(2),
      turnRequested(3, "scheduled plugin prompt", { originPluginId: "automations" }),
      turnCompleted(4),
    );
    expect(inspectPromptSuggestionTurn(pluginTurn)).toEqual({ status: "ineligible" });

    const agentTurn = desc(
      turnRequested(1, "first question"),
      turnCompleted(2),
      turnRequested(3, "message from peer thread", { senderThreadId: "thr-captain" }),
      turnCompleted(4),
    );
    expect(inspectPromptSuggestionTurn(agentTurn)).toEqual({ status: "ineligible" });

    const systemTurn = desc(
      turnRequested(1, "first question"),
      turnCompleted(2),
      turnRequested(3, "child completed notice", { systemMessageKind: "child-completed" }),
      turnCompleted(4),
    );
    expect(inspectPromptSuggestionTurn(systemTurn)).toEqual({ status: "ineligible" });

    const unlabeledSystemTurn = desc(
      turnRequested(1, "first question"),
      turnCompleted(2),
      turnRequested(3, "unlabeled system prompt", {
        initiator: "system",
        systemMessageKind: "unlabeled",
      }),
      turnCompleted(4),
    );
    expect(inspectPromptSuggestionTurn(unlabeledSystemTurn)).toEqual({ status: "ineligible" });
  });

  it("resolves auto-retried turns through retryOfRequestId (allows user retries, excludes agent retries)", () => {
    const retriedUserTurn = desc(
      turnRequested(1, "turn 1"),
      turnCompleted(2),
      turnRequested(3, "fix the flaky retry test", { requestId: "req-user-1", initiator: "user" }),
      turnCompleted(4, "failed"),
      turnRequested(5, "fix the flaky retry test", {
        requestId: "req-retry-1",
        retryOfRequestId: "req-user-1",
        initiator: "system",
        senderThreadId: null,
      }),
      turnCompleted(6),
    );
    expect(inspectPromptSuggestionTurn(retriedUserTurn)).toEqual({
      status: "ready",
      turn: { turnKey: "6", lastUserMessage: "fix the flaky retry test" },
    });

    const retriedAgentTurn = desc(
      turnRequested(1, "turn 1"),
      turnCompleted(2),
      turnRequested(3, "agent tell", {
        requestId: "req-agent-1",
        initiator: "agent",
        senderThreadId: "thr-captain",
      }),
      turnCompleted(4, "failed"),
      turnRequested(5, "agent tell", {
        requestId: "req-retry-2",
        retryOfRequestId: "req-agent-1",
        initiator: "system",
        senderThreadId: null,
      }),
      turnCompleted(6),
    );
    expect(inspectPromptSuggestionTurn(retriedAgentTurn)).toEqual({ status: "ineligible" });

    // Retry row with only agent-only blocks (as BB sends on auto-retry) falls back to the
    // originating user request's visible text.
    const retriedAgentOnlyBlocks = desc(
      turnRequested(1, "turn 1"),
      turnCompleted(2),
      turnRequested(3, "original visible user prompt", {
        requestId: "req-user-ao",
        initiator: "user",
      }),
      turnCompleted(4, "failed"),
      turnRequested(5, "", {
        requestId: "req-retry-ao",
        retryOfRequestId: "req-user-ao",
        initiator: "system",
        senderThreadId: null,
        input: [{ type: "text", text: "Please continue.", visibility: "agent-only" }],
      }),
      turnCompleted(6),
    );
    expect(inspectPromptSuggestionTurn(retriedAgentOnlyBlocks)).toEqual({
      status: "ready",
      turn: { turnKey: "6", lastUserMessage: "original visible user prompt" },
    });

    // Non-BB retry rows (foreign plugin, senderThreadId, labeled systemMessageKind, or non-system
    // initiator) must not inherit the original user request's authorship.
    const invalidRetryCases = [
      { originPluginId: "automations" },
      { senderThreadId: "thr-peer" },
      { systemMessageKind: "child-completed" },
      { initiator: "agent" as const, senderThreadId: null },
    ];
    for (const extra of invalidRetryCases) {
      const invalidRetry = desc(
        turnRequested(1, "turn 1"),
        turnCompleted(2),
        turnRequested(3, "user turn", { requestId: "req-user-f", initiator: "user" }),
        turnCompleted(4, "failed"),
        turnRequested(5, "forged retry", {
          requestId: "req-retry-f",
          retryOfRequestId: "req-user-f",
          initiator: "system",
          ...extra,
        }),
        turnCompleted(6),
      );
      expect(inspectPromptSuggestionTurn(invalidRetry)).toEqual({ status: "ineligible" });
    }
  });

  it("falls back to an earlier user request in the same turn after an image-only user steer, while rejecting steered agent tells, non-user predecessors, and prior failed/rejected boundaries", async () => {
    const imageSteerSamePage = desc(
      turnRequested(1, "turn 1"),
      turnCompleted(2),
      turnRequested(3, "inspect the failing modal"),
      turnRequested(4, ""),
      turnCompleted(5),
    );
    expect(inspectPromptSuggestionTurn(imageSteerSamePage)).toEqual({
      status: "ready",
      turn: { turnKey: "5", lastUserMessage: "inspect the failing modal" },
    });

    // Multi-page image-only steer: page 1 has only the steer and turn/completed; page 2 has the text.
    const listEvents = vi.fn(
      async ({ beforeSeq, limit }: { beforeSeq?: string; limit: string }) => {
        const filtered = beforeSeq
          ? imageSteerSamePage.filter((row) => row.seq < Number(beforeSeq))
          : imageSteerSamePage;
        return filtered.slice(0, Number(limit));
      },
    );
    expect(await fetchTurn(listEvents, "thr-1", { pageSize: 2 })).toEqual({
      turnKey: "5",
      lastUserMessage: "inspect the failing modal",
    });
    expect(listEvents.mock.calls.length).toBeGreaterThanOrEqual(2);

    // An agent tell steered into a user turn still disqualifies the turn.
    const agentSteer = desc(
      turnRequested(1, "turn 1"),
      turnCompleted(2),
      turnRequested(3, "fix it"),
      turnRequested(4, "child done", { initiator: "agent", senderThreadId: "thr-child" }),
      turnCompleted(5),
    );
    expect(inspectPromptSuggestionTurn(agentSteer)).toEqual({ status: "ineligible" });

    // An image-only user steer after an agent turn request must NOT borrow the agent's text.
    const agentThenUserImageSteer = desc(
      turnRequested(1, "turn 1"),
      turnCompleted(2),
      turnRequested(3, "child finished: deploy prod", {
        initiator: "agent",
        senderThreadId: "thr-child",
      }),
      turnRequested(4, ""),
      turnCompleted(5),
    );
    expect(inspectPromptSuggestionTurn(agentThenUserImageSteer)).toEqual({ status: "ineligible" });

    // Image-only turn must NOT cross client/turn/rejected, system/error, or system/thread/interrupted
    // into an earlier uncompleted request's text.
    for (const boundary of [rejectedEvent(4, "req-3"), errorEvent(4), interruptedEvent(4)]) {
      const crossedBoundary = desc(
        turnRequested(1, "turn 1"),
        turnCompleted(2),
        turnRequested(3, "stale rejected prompt"),
        boundary,
        turnRequested(5, ""),
        turnCompleted(6),
      );
      expect(inspectPromptSuggestionTurn(crossedBoundary)).toEqual({ status: "ineligible" });
    }
  });

  it("returns null when a newer turn has already been requested", () => {
    const events = desc(
      turnRequested(1, "t1"),
      turnCompleted(2),
      turnRequested(3, "t2"),
      turnCompleted(4),
      turnRequested(5, "t3 in flight"),
    );
    expect(extractForTest(events, { fallbackAssistantText: "a2" })).toBeNull();
  });

  it("resets the turn count after a context clear", () => {
    const events = desc(
      turnRequested(1, "old 1"),
      turnCompleted(2),
      contextCleared(3),
      turnRequested(4, "fresh turn 1"),
      turnCompleted(5),
    );
    expect(extractForTest(events, { fallbackAssistantText: "a" })).toBeNull();
  });

  it("truncates oversized user and assistant text to stay bounded", () => {
    const longUser = "u".repeat(3000);
    const longAssistant = `${"A".repeat(1000)}${"B".repeat(2500)}NEXT_STEP`;
    const events = desc(
      turnRequested(1, "t1"),
      turnCompleted(2),
      turnRequested(3, longUser),
      turnCompleted(4),
    );
    const result = extractForTest(events, {
      fallbackAssistantText: longAssistant,
      maxUserChars: 200,
      maxAssistantChars: 300,
    });
    expect(result).not.toBeNull();
    expect(result!.lastUserMessage.length).toBeLessThanOrEqual(200);
    expect(result!.lastAssistantReply.length).toBeLessThanOrEqual(300);
    expect(result!.lastAssistantReply.endsWith("NEXT_STEP")).toBe(true);
  });
});

describe("fetchPromptSuggestionTurn", () => {
  it("pages backward via beforeSeq when intermediate system/operation rows fill the first page", async () => {
    const rows: PromptSuggestionThreadEventRow[] = [
      turnRequested(1, "turn 1"),
      turnCompleted(2),
      turnRequested(3, "ship the fix"),
    ];
    for (let seq = 4; seq <= 28; seq += 1) {
      rows.push(operationEvent(seq));
    }
    rows.push(turnCompleted(29));
    const descending = desc(...rows);

    const listEvents = vi.fn(
      async ({ beforeSeq, limit }: { beforeSeq?: string; limit: string }) => {
        const filtered = beforeSeq
          ? descending.filter((row) => row.seq < Number(beforeSeq))
          : descending;
        return filtered.slice(0, Number(limit));
      },
    );

    const turn = await fetchTurn(listEvents, "thr-1", { pageSize: 10 });
    expect(turn).toEqual({
      turnKey: "29",
      lastUserMessage: "ship the fix",
    });
    expect(listEvents.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(listEvents.mock.calls[1]?.[0].beforeSeq).toBeDefined();
  });
});
