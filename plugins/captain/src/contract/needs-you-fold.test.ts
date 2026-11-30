import { expect, test } from "vitest";
import { foldNeedsYou, NEEDS_YOU_CAP, type QueueItem } from "./queue.ts";

const ask = (id: string, askKind: "decision" | "ship" = "decision"): QueueItem => ({
  kind: "ask",
  key: `ask:${id}`,
  id,
  askKind,
  text: id,
  detail: "",
  options: [],
  task: null,
  since: 0,
  answer: null,
  snoozedUntil: null,
  skipOrder: null,
});
const keys = (items: readonly QueueItem[]) => items.map((item) => item.key);
const asks = (count: number) => Array.from({ length: count }, (_, i) => ask(`a${i + 1}`));

test("up to the cap, and one past it, nothing folds", () => {
  expect(NEEDS_YOU_CAP).toBe(5);
  expect(foldNeedsYou(asks(5), { expanded: false })).toMatchObject({ hidden: 0, folds: false });
  // One leftover row is shown rather than folded behind a toggle.
  expect(foldNeedsYou(asks(6), { expanded: false })).toMatchObject({ hidden: 0, folds: false });
});

test("two or more past the cap fold, and expanding shows them all", () => {
  const folded = foldNeedsYou(asks(8), { expanded: false });
  expect(keys(folded.shown)).toEqual(["ask:a1", "ask:a2", "ask:a3", "ask:a4", "ask:a5"]);
  expect(folded).toMatchObject({ hidden: 3, folds: true });
  expect(foldNeedsYou(asks(8), { expanded: true })).toMatchObject({ hidden: 0, folds: true });
});

test("ship rows never fold, and push calm rows out instead, in queue order", () => {
  const items = [...asks(6), ask("s1", "ship"), ask("s2", "ship")];
  const { shown, hidden } = foldNeedsYou(items, { expanded: false });
  expect(keys(shown)).toEqual(["ask:a1", "ask:a2", "ask:a3", "ask:s1", "ask:s2"]);
  expect(hidden).toBe(3);
});

test("the open ask stays shown even past the cap", () => {
  const { shown } = foldNeedsYou(asks(9), { expanded: false, keep: "ask:a8" });
  expect(keys(shown)).toContain("ask:a8");
});
