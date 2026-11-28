import { describe, expect, it } from "vitest";
import {
  extractPromptSuggestionTranscript,
  truncateHead,
  truncateHeadTail,
  type PromptSuggestionThreadEventRow,
} from "./transcript";

function userItem(seq: number, text: string, parentToolCallId?: string) {
  return {
    id: `evt-${seq}`,
    seq,
    threadId: "thr-1",
    createdAt: seq * 1000,
    type: "item/completed",
    data: {
      type: "item/completed",
      threadId: "thr-1",
      providerThreadId: "prov-1",
      item: {
        type: "userMessage",
        id: `u-${seq}`,
        content: [{ type: "text", text }],
        ...(parentToolCallId ? { parentToolCallId } : {}),
      },
    },
  } as unknown as PromptSuggestionThreadEventRow;
}

function agentItem(seq: number, text: string, parentToolCallId?: string) {
  return {
    id: `evt-${seq}`,
    seq,
    threadId: "thr-1",
    createdAt: seq * 1000,
    type: "item/completed",
    data: {
      type: "item/completed",
      threadId: "thr-1",
      providerThreadId: "prov-1",
      item: {
        type: "agentMessage",
        id: `a-${seq}`,
        text,
        ...(parentToolCallId ? { parentToolCallId } : {}),
      },
    },
  } as unknown as PromptSuggestionThreadEventRow;
}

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

function turnRequested(seq: number, text: string) {
  return {
    id: `evt-${seq}`,
    seq,
    threadId: "thr-1",
    createdAt: seq * 1000,
    type: "client/turn/requested",
    data: {
      type: "client/turn/requested",
      threadId: "thr-1",
      input: [{ type: "text", text }],
      initiator: "user",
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

function desc(...eventsAsc: PromptSuggestionThreadEventRow[]): PromptSuggestionThreadEventRow[] {
  return [...eventsAsc].sort((a, b) => b.seq - a.seq);
}

describe("extractPromptSuggestionTranscript", () => {
  it("skips the first completed turn", () => {
    const events = desc(userItem(1, "hello"), agentItem(2, "hi there"), turnCompleted(3));
    expect(extractPromptSuggestionTranscript(events)).toBeNull();
  });

  it("extracts the last user message and assistant reply on the second+ completed turn", () => {
    const events = desc(
      userItem(1, "first question"),
      agentItem(2, "first answer"),
      turnCompleted(3),
      userItem(4, "fix the failing auth test"),
      agentItem(5, "I fixed the null check in auth.ts and the test passes."),
      turnCompleted(6),
    );
    expect(extractPromptSuggestionTranscript(events)).toEqual({
      turnKey: "6",
      lastUserMessage: "fix the failing auth test",
      lastAssistantReply: "I fixed the null check in auth.ts and the test passes.",
    });
  });

  it("falls back to client/turn/requested and fallbackAssistantText when items omit them", () => {
    const events = desc(
      turnRequested(1, "turn 1"),
      turnCompleted(2),
      turnRequested(3, "run lint on the plugin"),
      turnCompleted(4),
    );
    expect(
      extractPromptSuggestionTranscript(events, {
        fallbackAssistantText: "Lint passed with zero warnings.",
      }),
    ).toEqual({
      turnKey: "4",
      lastUserMessage: "run lint on the plugin",
      lastAssistantReply: "Lint passed with zero warnings.",
    });
  });

  it("ignores subagent items with parentToolCallId", () => {
    const events = desc(
      userItem(1, "turn 1"),
      agentItem(2, "reply 1"),
      turnCompleted(3),
      userItem(4, "check tests"),
      agentItem(5, "root reply"),
      agentItem(6, "subagent internal output", "tool-1"),
      turnCompleted(7),
    );
    expect(extractPromptSuggestionTranscript(events)?.lastAssistantReply).toBe("root reply");
  });

  it("returns null after a failed or stopped/interrupted turn", () => {
    const failed = desc(
      userItem(1, "t1"),
      agentItem(2, "a1"),
      turnCompleted(3),
      userItem(4, "t2"),
      agentItem(5, "partial"),
      turnCompleted(6, "failed"),
    );
    expect(extractPromptSuggestionTranscript(failed)).toBeNull();

    const stopped = desc(
      userItem(1, "t1"),
      agentItem(2, "a1"),
      turnCompleted(3),
      userItem(4, "t2"),
      agentItem(5, "partial"),
      turnCompleted(6, "interrupted"),
    );
    expect(extractPromptSuggestionTranscript(stopped)).toBeNull();

    const trailingInterrupt = desc(
      userItem(1, "t1"),
      agentItem(2, "a1"),
      turnCompleted(3),
      userItem(4, "t2"),
      agentItem(5, "done"),
      turnCompleted(6),
      interruptedEvent(7),
    );
    expect(extractPromptSuggestionTranscript(trailingInterrupt)).toBeNull();

    const trailingError = desc(
      userItem(1, "t1"),
      agentItem(2, "a1"),
      turnCompleted(3),
      userItem(4, "t2"),
      agentItem(5, "done"),
      turnCompleted(6),
      errorEvent(7),
    );
    expect(extractPromptSuggestionTranscript(trailingError)).toBeNull();
  });

  it("returns null when a newer turn has already been requested", () => {
    const events = desc(
      userItem(1, "t1"),
      agentItem(2, "a1"),
      turnCompleted(3),
      userItem(4, "t2"),
      agentItem(5, "a2"),
      turnCompleted(6),
      turnRequested(7, "t3 in flight"),
    );
    expect(extractPromptSuggestionTranscript(events)).toBeNull();
  });

  it("resets the turn count after a context clear", () => {
    const events = desc(
      userItem(1, "old 1"),
      agentItem(2, "old reply 1"),
      turnCompleted(3),
      contextCleared(4),
      userItem(5, "fresh turn 1"),
      agentItem(6, "fresh reply 1"),
      turnCompleted(7),
    );
    expect(extractPromptSuggestionTranscript(events)).toBeNull();
  });

  it("truncates oversized user and assistant text to stay bounded", () => {
    const longUser = "u".repeat(3000);
    const longAssistant = `${"A".repeat(1000)}${"B".repeat(2500)}NEXT_STEP`;
    const events = desc(
      userItem(1, "t1"),
      agentItem(2, "a1"),
      turnCompleted(3),
      userItem(4, longUser),
      agentItem(5, longAssistant),
      turnCompleted(6),
    );
    const result = extractPromptSuggestionTranscript(events, {
      maxUserChars: 200,
      maxAssistantChars: 300,
    });
    expect(result).not.toBeNull();
    expect(result!.lastUserMessage.length).toBeLessThanOrEqual(200);
    expect(result!.lastAssistantReply.length).toBeLessThanOrEqual(300);
    expect(result!.lastAssistantReply.endsWith("NEXT_STEP")).toBe(true);
  });
});

describe("truncation helpers", () => {
  it("preserves short strings unchanged", () => {
    expect(truncateHead("hello", 10)).toBe("hello");
    expect(truncateHeadTail("hello", 10)).toBe("hello");
  });
});
