import { expect, test } from "vitest";
import { makeChangeRow, makeKey } from "../../test/builders.ts";
import { attention, needOf, unmergedBranches } from "./attention.ts";
import type { ChangeRow, NavRow } from "./review.ts";

const REPO = "smsunarto/bb-plugins";
const chip = (id: string) => ({ id, label: id, tone: "neutral" as const, icon: null });
const row = (branch: string, chips: string[] = [], over: Partial<ChangeRow> = {}): NavRow => ({
  ...makeChangeRow({
    key: makeKey(branch, REPO),
    branch,
    repo: REPO,
    baseRef: "main",
    state: "open",
    mine: true,
    asked: false,
    chips: chips.map(chip),
    ...over,
  }),
  hosts: [],
});
const need = (it: NavRow, others: NavRow[] = []) => needOf(it, unmergedBranches([[it, ...others]]));

test("each Change asks for the one thing its owner does next", () => {
  expect(need(row("a", ["ready", "passed"]))).toBe("merge");
  expect(need(row("a", ["changes", "passed"]))).toBe("changes");
  expect(need(row("a", ["failed"]))).toBe("checks");
  expect(need(row("a", ["conflicts", "failed", "changes"]))).toBe("conflicts");
  expect(need(row("a", ["conflicted", "local"], { state: "local", number: null }))).toBe(
    "conflicts",
  );
  // A draft is unfinished, but what broke in it is still its owner's to fix.
  expect(need(row("a", ["failed"], { state: "draft" }))).toBe("checks");
});

test("a Change waiting on someone, a machine or a next commit asks nothing", () => {
  for (const quiet of [
    row("review", ["passed"]),
    row("running", ["running"]),
    row("draft", ["passed"], { state: "draft" }),
    row("unpushed", ["local"], { state: "local", number: null }),
    // Someone else's failure is theirs.
    row("theirs", ["failed"], { mine: false }),
    row("early", ["asked"], { mine: false, asked: true, state: "draft" }),
  ])
    expect(need(quiet)).toBeNull();
});

test("a review asked of the reader comes before the pull request's own problems", () => {
  expect(need(row("a", ["conflicts", "asked"], { mine: false, asked: true }))).toBe("review");
});

test("a ready pull request waits for the one it is stacked on, until that one lands", () => {
  const top = row("top", ["ready"], { baseRef: "origin/bottom" });
  expect(need(top, [row("bottom", ["ready"])])).toBeNull();
  expect(need(top, [row("bottom", ["merged"], { state: "merged" })])).toBe("merge");
  expect(need(top, [row("bottom", ["ready"], { repo: "else/where" })])).toBe("merge");
});

test("groups run from people waiting to repairs, newest first, with the rest apart", () => {
  const at = (day: number) => ({ updatedAt: new Date(Date.UTC(2026, 2, day)).toISOString() });
  const rows = [
    row("red-old", ["failed"], at(1)),
    row("quiet", ["passed"], at(9)),
    row("red-new", ["failed"], at(3)),
    row("ready", ["ready"], at(2)),
    row("asked", ["asked"], { mine: false, asked: true, ...at(1) }),
  ];
  const { needs, rest } = attention(rows, unmergedBranches([rows]));
  expect(needs.map((group) => [group.need, group.rows.map((each) => each.branch)])).toEqual([
    ["review", ["asked"]],
    ["merge", ["ready"]],
    ["checks", ["red-new", "red-old"]],
  ]);
  expect(rest.map((each) => each.branch)).toEqual(["quiet"]);
});
