import { describe, expect, test } from "vitest";
import {
  collapseNotes,
  needsUser,
  nextWake,
  NOTE_SEEN_TTL_MS,
  NOTE_TAB_LIMIT,
  NOTE_TTL_MS,
  noteExpiresAt,
  orderQueue,
  type AskItem,
  type AskKind,
  type NoteItem,
  type NoteKind,
  type QueueItem,
} from "./queue.ts";

const ask = (
  id: string,
  askKind: AskKind,
  since: number,
  extra: Partial<AskItem> = {},
): AskItem => ({
  kind: "ask",
  key: `ask:${id}`,
  id,
  askKind,
  text: id,
  detail: "",
  options: ["A", "B"],
  task: null,
  since,
  answer: null,
  snoozedUntil: null,
  skipOrder: null,
  ...extra,
});

const note = (
  id: string,
  noteKind: NoteKind,
  since: number,
  seenAt: number | null = null,
): NoteItem => ({
  kind: "note",
  key: `note:${id}`,
  id,
  noteKind,
  text: id,
  detail: "",
  task: null,
  since,
  messageSeq: null,
  captainProjectId: null,
  seenAt,
  expiresAt: noteExpiresAt(noteKind, since, seenAt),
  snoozedUntil: null,
  skipOrder: null,
});

const keys = (items: readonly QueueItem[]) => items.map((item) => item.key);

describe("notes in the queue", () => {
  test("answers and results sort below decision, ship and access asks, even skipped ones", () => {
    const items = [
      note("n1", "answer", 1),
      note("n2", "result", 2),
      ask("a1", "decision", 50),
      ask("a2", "ship", 60, { skipOrder: 70 }),
      ask("a3", "access", 80),
    ];
    expect(keys(orderQueue(items, 100))).toEqual([
      "ask:a3",
      "ask:a1",
      "ask:a2",
      "note:n1",
      "note:n2",
    ]);
  });

  test("among notes, a blocker comes first, then answers, then results, oldest first", () => {
    const items = [
      note("n1", "result", 1),
      note("n2", "answer", 3),
      note("n3", "blocker", 4),
      note("n4", "answer", 2),
    ];
    expect(keys(orderQueue(items, 10))).toEqual(["note:n3", "note:n4", "note:n2", "note:n1"]);
  });

  test("the first three notes are tabs; the rest collapse into a count until expanded", () => {
    expect(NOTE_TAB_LIMIT).toBe(3);
    const items = orderQueue(
      [ask("a1", "decision", 1), ...[2, 3, 4, 5, 6].map((at) => note(`n${at}`, "answer", at))],
      10,
    );
    const collapsed = collapseNotes(items, { expanded: false });
    expect(keys(collapsed.shown)).toEqual(["ask:a1", "note:n2", "note:n3", "note:n4"]);
    expect(collapsed.hidden).toBe(2);
    expect(collapsed.notes).toBe(5);
    expect(collapseNotes(items, { expanded: true })).toEqual({ shown: items, hidden: 0, notes: 5 });
    // A selected note past the limit stays on show.
    const selected = collapseNotes(items, { expanded: false, selected: "note:n6" });
    expect(keys(selected.shown)).toContain("note:n6");
    expect(selected.hidden).toBe(1);
    // Exactly the limit collapses nothing; asks never collapse.
    const three = orderQueue(
      [
        ...[1, 2, 3, 4, 5].map((at) => ask(`a${at}`, "decision", at)),
        ...[6, 7, 8].map((at) => note(`n${at}`, "result", at)),
      ],
      10,
    );
    expect(collapseNotes(three, { expanded: false })).toEqual({
      shown: three,
      hidden: 0,
      notes: 3,
    });
  });
});

describe("notes leave on their own", () => {
  test("an answer or result leaves 24 hours after posting when never seen", () => {
    for (const kind of ["answer", "result"] as const) {
      const item = note("n1", kind, 1_000);
      expect(item.expiresAt).toBe(1_000 + NOTE_TTL_MS);
      expect(keys(orderQueue([item], 1_000 + NOTE_TTL_MS - 1))).toEqual(["note:n1"]);
      expect(orderQueue([item], 1_000 + NOTE_TTL_MS)).toEqual([]);
    }
  });

  test("an answer or result leaves an hour after the user first saw it", () => {
    const seenAt = 5_000;
    const item = note("n1", "answer", 1_000, seenAt);
    expect(item.expiresAt).toBe(seenAt + NOTE_SEEN_TTL_MS);
    expect(orderQueue([item], seenAt + NOTE_SEEN_TTL_MS - 1)).toHaveLength(1);
    expect(orderQueue([item], seenAt + NOTE_SEEN_TTL_MS)).toEqual([]);
    // Seen near the end of its day, the day still bounds it.
    const late = note("n2", "result", 0, NOTE_TTL_MS - 60_000);
    expect(late.expiresAt).toBe(NOTE_TTL_MS);
  });

  test("the banner wakes when the next note expires", () => {
    const items = [note("n1", "answer", 0), note("n2", "result", 0, 10)];
    expect(nextWake(items, 100)).toBe(10 + NOTE_SEEN_TTL_MS);
  });

  test("a blocker never leaves on its own", () => {
    const item = note("n1", "blocker", 0, 0);
    expect(item.expiresAt).toBeNull();
    expect(orderQueue([item], 365 * NOTE_TTL_MS)).toHaveLength(1);
    expect(nextWake([item], 1)).toBeNull();
  });

  test("decision, ship and access asks never leave on their own", () => {
    const far = 365 * NOTE_TTL_MS;
    const asks = [ask("a1", "decision", 0), ask("a2", "ship", 0), ask("a3", "access", 0)];
    expect(keys(orderQueue(asks, far))).toEqual(["ask:a3", "ask:a2", "ask:a1"]);
    expect(nextWake(asks, far)).toBeNull();
  });
});

describe("what needs the user", () => {
  test("asks and blockers need the user; answers and results only inform", () => {
    expect(needsUser(ask("a1", "decision", 0))).toBe(true);
    expect(needsUser(note("n1", "blocker", 0))).toBe(true);
    expect(needsUser(note("n2", "answer", 0))).toBe(false);
    expect(needsUser(note("n3", "result", 0))).toBe(false);
  });
});
