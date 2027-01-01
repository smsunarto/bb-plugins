import { describe, expect, it } from "vite-plus/test";
import { affectsConversation, ReplyIndex, type OutlineItem } from "./supersession";

// Ids as BB's conversation outline and timeline rows write them.
const ASK = "thr_a:assistant:kind:assistant|turn:t12|parent:root|item:i20";
const LATEST = "thr_a:assistant:kind:assistant|turn:t20|parent:root|item:i38";
const OUTLINE: readonly OutlineItem[] = [
  { id: "thr_a:user-seed:1", role: "user" },
  { id: ASK, role: "assistant" },
  { id: "thr_a:user-seed:40", role: "user" },
  { id: LATEST, role: "assistant" },
];

describe("ReplyIndex", () => {
  const index = new ReplyIndex(OUTLINE);

  it("keeps the first position of each id, including position zero", () => {
    const repeated = new ReplyIndex([...OUTLINE, ...OUTLINE]);
    expect(repeated.position(OUTLINE[0].id)).toBe(0);
    expect(repeated.position(ASK)).toBe(1);
    expect(repeated.position("absent")).toBeNull();
  });

  it("is true for a reply the user has answered since", () => {
    expect(index.hasLaterUserMessage(ASK)).toBe(true);
  });

  it("is false while the reply is the latest exchange", () => {
    expect(index.hasLaterUserMessage(LATEST)).toBe(false);
  });

  it("ignores later assistant messages of the same turn", () => {
    const outline: OutlineItem[] = [
      { id: "u1", role: "user" },
      { id: "a1", role: "assistant" },
      { id: "a2", role: "assistant" },
    ];
    expect(new ReplyIndex(outline).hasLaterUserMessage("a1")).toBe(false);
  });

  it("does not count user messages before the reply", () => {
    expect(
      new ReplyIndex([
        { id: "u1", role: "user" },
        { id: "a1", role: "assistant" },
      ]).hasLaterUserMessage("a1"),
    ).toBe(false);
  });

  it("ignores a user row listed out of sequence, like BB's rejected steer at the end", () => {
    const stale: OutlineItem = { id: "thr_a:user-seed:30", role: "user" };
    expect(new ReplyIndex([...OUTLINE, stale]).hasLaterUserMessage(LATEST)).toBe(false);
    expect(
      new ReplyIndex([
        ...OUTLINE,
        stale,
        { id: "thr_a:user-seed:50", role: "user" },
      ]).hasLaterUserMessage(LATEST),
    ).toBe(true);
  });

  it("is unknown when the outline lacks the reply", () => {
    expect(index.hasLaterUserMessage("thr_a:assistant:nested")).toBeNull();
  });
});

describe("affectsConversation", () => {
  const appended = (...eventTypes: string[]) => ({
    changes: ["events-appended"],
    metadata: { eventTypes },
  });

  it("re-reads when a user message is requested or accepted", () => {
    expect(affectsConversation(appended("client/turn/requested"))).toBe(true);
    expect(affectsConversation(appended("item/agentMessage/delta", "turn/input/accepted"))).toBe(
      true,
    );
  });

  it("skips streaming and tool progress", () => {
    expect(affectsConversation(appended("item/agentMessage/delta"))).toBe(false);
    expect(
      affectsConversation(appended("item/started", "item/completed", "thread/tokenUsage/updated")),
    ).toBe(false);
  });

  it("re-reads appends of unknown events and rewritten history", () => {
    expect(affectsConversation({ changes: ["events-appended"] })).toBe(true);
    expect(affectsConversation({ changes: ["history-rewritten"] })).toBe(true);
  });

  it("skips changes that leave the messages alone", () => {
    expect(
      affectsConversation({ changes: ["status-changed", "title-changed", "read-state-changed"] }),
    ).toBe(false);
  });
});
