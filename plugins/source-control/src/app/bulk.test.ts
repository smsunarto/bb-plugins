import { expect, test } from "vitest";
import { makeChangeDetail, makeChangeRow, makeKey } from "../../test/builders.ts";
import type { ChangeKey } from "../core/ids.ts";
import type { ChangeDetail, ChangeRow } from "../core/review.ts";
import {
  clickSelection,
  eachText,
  planBulk,
  pruneSelection,
  rangeKeys,
  refusalText,
  runEach,
  targetLabel,
  type BulkTarget,
} from "./bulk.ts";

// Same-repository branches: the head's owner is the repository's.
const key = (branch: string, repo = "acme/api") => makeKey(branch, repo, repo.split("/")[0]);
const [a, b, c, d] = ["a", "b", "c", "d"].map((name) => key(`scott/${name}`));
const order = [a!, b!, c!, d!];

test("a shift-click selects the range from the anchor, across groups, in list order", () => {
  expect(rangeKeys(order, b!, d!)).toEqual([b, c, d]);
  expect(rangeKeys(order, d!, b!)).toEqual([b, c, d]);
  expect(rangeKeys(order, null, c!)).toEqual([c]);
  const one = clickSelection(new Set(), order, null, a!, false);
  expect([...one]).toEqual([a]);
  const range = clickSelection(one, order, a!, c!, true);
  expect([...range].sort()).toEqual([a, b, c].sort());
});

test("a shift-click from an unchecked anchor clears the range", () => {
  const all = new Set(order);
  const cleared = clickSelection(all, order, a!, c!, true);
  expect([...all]).toHaveLength(4);
  // The anchor is checked, so the range stays checked; uncheck it first to clear.
  const unchecked = clickSelection(all, order, null, a!, false);
  expect([...clickSelection(unchecked, order, a!, c!, true)]).toEqual([d]);
  expect(cleared.size).toBe(4);
});

test("pruning keeps the same set when every key is still listed", () => {
  const selected = new Set([a!, b!]);
  expect(pruneSelection(selected, new Set(order))).toBe(selected);
  expect([...pruneSelection(selected, new Set([b!]))]).toEqual([b]);
});

type RowOverrides = Partial<ChangeRow> & { key: ChangeKey; number: number };

type Ready = Extract<ChangeDetail, { state: "change" }>;

function ready(row: RowOverrides, extra: Partial<Ready> = {}) {
  return makeChangeDetail({
    row: makeChangeRow({
      repo: "acme/api",
      branch: row.key.split(":").at(-1)!,
      url: `https://github.com/acme/api/pull/${row.number}`,
      ...row,
    }),
    head: `${row.number}`.repeat(40).slice(0, 40),
    ...extra,
  });
}

test("each action applies to the pull requests a single Change's controls allow", () => {
  const details: Record<string, ChangeDetail> = {
    [a!]: ready({ key: a!, number: 1, state: "draft" }, { canMarkReady: true }),
    [b!]: ready({ key: b!, number: 2, state: "open" }),
    [c!]: ready({ key: c!, number: 3, state: "open", mine: false }),
    [d!]: { state: "pending" },
  };
  const plan = planBulk(order, details);
  expect(plan.read).toBe(3);
  expect(plan.reading).toBe(true);
  expect(plan.ready.map((t) => t.number)).toEqual([1]);
  expect(plan.draft.map((t) => t.number)).toEqual([2]);
  expect(plan.close.map((t) => t.number)).toEqual([1, 2]);
  expect(plan.closeLeftOut).toEqual(["acme/api#3 (not yours)"]);
  expect(plan.review.map((t) => t.name)).toEqual(["acme/api#1", "acme/api#2", "acme/api#3"]);
  expect(plan.links.map((link) => link.name)).toEqual(["acme/api#1", "acme/api#2", "acme/api#3"]);
});

test("a confirm names each pull request by repository, number and short head", () => {
  const target = { repo: "acme/api", number: 7, head: "1a2b3c4d5e6f" };
  expect(targetLabel(target)).toBe("acme/api#7 (1a2b3c4)");
});

const bulkTarget = (number: number): BulkTarget => ({
  key: key(`scott/${number}`),
  repo: "acme/api",
  number,
  head: `${number}`.repeat(40),
  title: `PR ${number}`,
  url: null,
});

test("independent writes carry on past a refusal and report each in list order", async () => {
  const targets = [1, 2, 3, 4].map(bulkTarget);
  let running = 0;
  let most = 0;
  const outcome = await runEach(targets, async (target) => {
    running += 1;
    most = Math.max(most, running);
    await new Promise((resolve) => setTimeout(resolve, 5 - target.number));
    running -= 1;
    if (target.number === 2)
      return refusalText({ status: "conflict", detail: "It moved since you looked." });
    if (target.number === 3) throw new Error("bb could not reach its server.");
    return refusalText({ status: "done" });
  });
  expect(most).toBe(3);
  expect(eachText("ready", outcome)).toBe(
    "Marked ready acme/api#1 (1111111), acme/api#4 (4444444). acme/api#2 (2222222): It moved since you looked. acme/api#3 (3333333): bb could not reach its server.",
  );
});
