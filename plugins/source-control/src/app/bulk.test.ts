import { expect, test } from "vitest";
import { makeChangeDetail, makeChangeRow, makeKey } from "../../test/builders.ts";
import type { ForgeResult } from "../core/change.ts";
import type { ChangeKey } from "../core/ids.ts";
import type { MergePolicy } from "../core/merge.ts";
import type { ChangeDetail, ChangeRow } from "../core/review.ts";
import {
  chainsText,
  clickSelection,
  eachText,
  mergeCount,
  planBulk,
  pruneSelection,
  rangeKeys,
  runChain,
  runEach,
  type BulkTarget,
  type MergeRunDeps,
} from "./bulk.ts";
import type { MergeTarget } from "./merge.tsx";

const [a, b, c, d] = ["a", "b", "c", "d"].map((name) => makeKey(`scott/${name}`, "acme/api"));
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

function ready(row: RowOverrides, extra: Partial<Extract<ChangeDetail, { state: "change" }>> = {}) {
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
  // A draft does not merge; open pull requests that are ready do, whoever opened them.
  expect(plan.merge.flatMap((chain) => chain.targets.map((t) => t.number))).toEqual([2, 3]);
  expect(plan.links.map((link) => link.number)).toEqual([1, 2, 3]);
});

const stack = (states: Record<string, ChangeRow["state"]>) =>
  ["scott/a", "scott/b", "scott/c"].reverse().map((branch, index) => ({
    key: makeKey(branch, "acme/api"),
    branch,
    number: 3 - index,
    state: states[branch] ?? "open",
    commits: 1,
    current: false,
  }));

test("stacked pull requests merge as one chain, bottom first, only from the lowest unmerged", () => {
  const shared = { stack: stack({}) };
  const details: Record<string, ChangeDetail> = {
    [c!]: ready({ key: c!, number: 3, baseRef: "scott/b" }, shared),
    [a!]: ready({ key: a!, number: 1, baseRef: "main" }, shared),
    [b!]: ready({ key: b!, number: 2, baseRef: "scott/a" }, shared),
  };
  const plan = planBulk([c!, a!, b!], details);
  expect(plan.merge).toHaveLength(1);
  expect(plan.merge[0]!.trunk).toBe("main");
  expect(plan.merge[0]!.targets.map((t) => t.number)).toEqual([1, 2, 3]);
  expect(plan.mergeBlocked).toEqual([]);

  // Without the bottom, nothing above it can merge yet.
  const gap = planBulk([b!, c!], details);
  expect(mergeCount(gap.merge)).toBe(0);
  expect(gap.mergeBlocked.map((each) => each.reason)).toEqual([
    "#2 targets scott/a; select the pull request below it too.",
    "#3 merges after #2.",
  ]);

  // Once the bottom has merged, the next one is the chain's root.
  const landed = { stack: stack({ "scott/a": "merged" }) };
  const after = planBulk([b!], { [b!]: ready({ key: b!, number: 2, baseRef: "scott/a" }, landed) });
  expect(after.merge.map((chain) => chain.targets.map((t) => t.number))).toEqual([[2]]);
});

const bulkTarget = (number: number): BulkTarget => ({
  key: makeKey(`scott/${number}`, "acme/api"),
  repo: "acme/api",
  number,
  head: "h".repeat(40),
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
    if (target.number === 2) return { status: "conflict", detail: "#2 moved since you looked." };
    if (target.number === 3) throw new Error("bb could not reach its server.");
    return { status: "done" };
  });
  expect(most).toBe(3);
  expect(eachText("ready", outcome)).toBe(
    "Marked ready #1, #4. #2: #2 moved since you looked. #3: bb could not reach its server.",
  );
});

const mergeTarget = (number: number, base: string): MergeTarget => ({
  changeKey: makeKey(`scott/${number}`, "acme/api"),
  repo: "acme/api",
  number,
  title: `PR ${number}`,
  head: `${number}`.repeat(40).slice(0, 40),
  base,
});

function mergeDeps(
  bases: Record<number, string[]>,
  results: Record<number, ForgeResult> = {},
): MergeRunDeps & { merges: { number: number; base: string; head: string }[]; sleeps: number } {
  const merges: { number: number; base: string; head: string }[] = [];
  const reads: Record<number, number> = {};
  const deps = {
    merges,
    sleeps: 0,
    merge: async (target: MergeTarget) => {
      merges.push({ number: target.number, base: target.base, head: target.head });
      return results[target.number] ?? { status: "done" as const };
    },
    policy: async (target: MergeTarget): Promise<MergePolicy> => {
      const seen = bases[target.number] ?? ["main"];
      const at = reads[target.number] ?? 0;
      reads[target.number] = at + 1;
      return {
        state: "OPEN",
        isDraft: false,
        headRefOid: target.head,
        baseRefName: seen[Math.min(at, seen.length - 1)]!,
        mergeStateStatus: "CLEAN",
        canMerge: true,
        methods: ["squash"],
      };
    },
    sleep: async () => {
      deps.sleeps += 1;
    },
  };
  return deps;
}

test("a stack merges bottom first, each next one into the trunk once GitHub retargets it", async () => {
  const deps = mergeDeps({ 2: ["scott/1", "scott/1", "main"] });
  const chain = { trunk: "main", targets: [mergeTarget(1, "main"), mergeTarget(2, "scott/1")] };
  const outcome = await runChain(chain, deps);
  expect(deps.merges).toEqual([
    { number: 1, base: "main", head: mergeTarget(1, "main").head },
    { number: 2, base: "main", head: mergeTarget(2, "scott/1").head },
  ]);
  expect(deps.sleeps).toBe(2);
  expect(chainsText([outcome])).toBe("Merged #1, #2.");
});

test("a stack stops when the next one never moves onto the trunk, and says how to finish", async () => {
  const deps = mergeDeps({ 2: ["scott/1"] });
  const chain = {
    trunk: "main",
    targets: [mergeTarget(1, "main"), mergeTarget(2, "scott/1"), mergeTarget(3, "scott/2")],
  };
  const outcome = await runChain(chain, deps);
  expect(deps.merges.map((m) => m.number)).toEqual([1]);
  expect(chainsText([outcome])).toBe(
    "Merged #1. Stopped at #2: #2 still targets scott/1. Retarget it to main on GitHub, then merge it. Not tried: #3.",
  );
});

test("a refused merge stops its chain and says it may still have merged when unsure", async () => {
  const deps = mergeDeps(
    {},
    {
      1: {
        status: "failed",
        problem: { kind: "auth", site: "github.com", detail: "Token expired." },
      },
    },
  );
  const outcome = await runChain({ trunk: "main", targets: [mergeTarget(1, "main")] }, deps);
  expect(outcome.stopped?.reason).toBe(
    "Token expired. It may still have merged; refresh to check.",
  );
  expect(chainsText([outcome])).toContain("Merged none.");
});

test("without a stack read, the selection alone orders a chain, and repositories never mix", async () => {
  const other = makeKey("scott/b", "acme/web");
  const details: Record<string, ChangeDetail> = {
    [b!]: ready({ key: b!, number: 2, baseRef: "scott/a" }),
    [a!]: ready({ key: a!, number: 1, baseRef: "main" }),
    // Same branch name in another repository: never the base of acme/api's #3.
    [other]: ready({ key: other, number: 9, repo: "acme/web", branch: "scott/b", baseRef: "main" }),
    [c!]: ready({ key: c!, number: 3, baseRef: "scott/b" }),
  };
  const plan = planBulk([b!, a!, other, c!], details);
  expect(plan.merge.map((chain) => chain.targets.map((t) => t.number))).toEqual([[1, 2, 3], [9]]);
  expect(plan.mergeBlocked).toEqual([]);
});
