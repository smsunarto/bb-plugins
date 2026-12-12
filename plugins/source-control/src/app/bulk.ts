/**
 * Bulk actions on several Changes at once, from the Changes list or a stack:
 * what the selection holds, which of its pull requests each action applies
 * to, and the runs that apply it. Every write goes through the same pinned
 * `changeForgeAction` a single Change's controls use, at the head the reader
 * saw when they chose the action.
 *
 * Mark ready, Convert to draft and Close are independent: they run a few at a
 * time and carry on past a refusal. Merge is ordered: a stacked pull request
 * merges only after the one below it, and only once GitHub has moved it onto
 * the stack's trunk, so a run stops at the first that does not merge.
 */
import { describeProblem, type ForgeResult, type Problem } from "../core/change.ts";
import type { ChangeKey } from "../core/ids.ts";
import type { MergePolicy } from "../core/merge.ts";
import type { ChangeDetail } from "../core/review.ts";
import { mergeTarget, readyToMerge, type MergeTarget } from "./merge.tsx";

type Ready = Extract<ChangeDetail, { state: "change" }>;

// ── Selection ──────────────────────────────────────────────────────────

/** The keys from `anchor` to `target` in `order`, both ends included; just `target` without an anchor in `order`. */
export function rangeKeys(
  order: readonly ChangeKey[],
  anchor: ChangeKey | null,
  target: ChangeKey,
): ChangeKey[] {
  const to = order.indexOf(target);
  const from = anchor === null ? -1 : order.indexOf(anchor);
  if (to < 0) return [];
  if (from < 0) return [target];
  const [low, high] = from <= to ? [from, to] : [to, from];
  return order.slice(low, high + 1);
}

/**
 * The selection after a click on `target`: a plain click toggles it, and a
 * shift-click sets the range from the anchor to the anchor's own state.
 */
export function clickSelection(
  selected: ReadonlySet<ChangeKey>,
  order: readonly ChangeKey[],
  anchor: ChangeKey | null,
  target: ChangeKey,
  shift: boolean,
): Set<ChangeKey> {
  const next = new Set(selected);
  if (shift && anchor !== null && order.includes(anchor)) {
    const on = selected.has(anchor);
    for (const key of rangeKeys(order, anchor, target)) {
      if (on) next.add(key);
      else next.delete(key);
    }
    return next;
  }
  if (next.has(target)) next.delete(target);
  else next.add(target);
  return next;
}

/** `selected` without keys `present` no longer holds; the same set when nothing left. */
export function pruneSelection(
  selected: ReadonlySet<ChangeKey>,
  present: ReadonlySet<ChangeKey>,
): ReadonlySet<ChangeKey> {
  for (const key of selected) {
    if (!present.has(key)) return new Set([...selected].filter((each) => present.has(each)));
  }
  return selected;
}

/** The most a selection holds: one `changeDetail` read, and a bound on GitHub writes per action. */
export const MAX_SELECTED = 20;

// ── Plan ───────────────────────────────────────────────────────────────

/** One pull request an action applies to, at the head the reader saw. */
export type BulkTarget = {
  key: ChangeKey;
  repo: string;
  number: number;
  head: string;
  title: string;
  url: string | null;
};

/**
 * Pull requests that merge one after another: the first targets the trunk,
 * and each next one targets the branch of the one before it until GitHub
 * retargets it to the trunk.
 */
export type MergeChain = { trunk: string; targets: MergeTarget[] };

export type BulkPlan = {
  /** Selected keys bb has read; the rest are still loading or missing. */
  read: number;
  reading: boolean;
  ready: BulkTarget[];
  draft: BulkTarget[];
  close: BulkTarget[];
  merge: MergeChain[];
  /** Selected pull requests that cannot merge yet, each with why. */
  mergeBlocked: { number: number | null; reason: string }[];
  links: { number: number; url: string }[];
};

export type BulkKind = "ready" | "draft" | "close";

function bulkTarget(detail: Ready): BulkTarget | null {
  const { row, head } = detail;
  if (row.number === null || head === null) return null;
  return { key: row.key, repo: row.repo, number: row.number, head, title: row.title, url: row.url };
}

/** The branches of the stack around `detail` that have not landed or closed. */
function unmergedStackBranches(detail: Ready): Set<string> {
  return new Set(
    (detail.stack ?? [])
      .filter((entry) => entry.state !== "merged" && entry.state !== "closed")
      .map((entry) => entry.branch),
  );
}

/**
 * Orders mergeable targets into chains. A target whose base is another
 * unmerged branch of its stack merges only right after that branch's target
 * in the same chain; one whose base branch is not selected cannot merge yet.
 */
function mergeChains(
  candidates: readonly { target: MergeTarget; detail: Ready }[],
): Pick<BulkPlan, "merge" | "mergeBlocked"> {
  // Keyed by repository and branch: two repositories can share a branch name.
  const at = (repo: string, branch: string) => `${repo}\n${branch}`;
  const byBranch = new Map(
    candidates.map((each) => [at(each.target.repo, each.detail.row.branch), each]),
  );
  const below = (each: { target: MergeTarget }) =>
    byBranch.get(at(each.target.repo, each.target.base));
  const blocked: BulkPlan["mergeBlocked"] = [];
  const chains: MergeChain[] = [];
  const chained = new Set<ChangeKey>();
  // A root targets neither another selected pull request's branch nor an unmerged branch of its
  // stack, so it merges into its trunk; with no stack read, the selection alone decides.
  const roots = candidates.filter(
    (each) => !below(each) && !unmergedStackBranches(each.detail).has(each.target.base),
  );
  for (const root of roots) {
    const chain: MergeTarget[] = [root.target];
    chained.add(root.target.changeKey);
    let last = root;
    for (;;) {
      const next = candidates.find(
        (each) => !chained.has(each.target.changeKey) && below(each) === last,
      );
      if (!next) break;
      chain.push(next.target);
      chained.add(next.target.changeKey);
      last = next;
    }
    chains.push({ trunk: root.target.base, targets: chain });
  }
  for (const each of candidates) {
    if (chained.has(each.target.changeKey)) continue;
    const base = below(each);
    blocked.push({
      number: each.target.number,
      reason: base
        ? `#${each.target.number} merges after #${base.target.number}.`
        : `#${each.target.number} targets ${each.target.base}; select the pull request below it too.`,
    });
  }
  return { merge: chains, mergeBlocked: blocked };
}

/** Puts one read Change under each action that applies to it. */
function addTargets(
  plan: BulkPlan,
  detail: Ready,
  mergeable: { target: MergeTarget; detail: Ready }[],
) {
  const { row } = detail;
  if (row.number !== null && row.url) plan.links.push({ number: row.number, url: row.url });
  const target = bulkTarget(detail);
  if (!target) return;
  const live = row.state === "draft" || row.state === "open";
  if (row.state === "draft" && detail.canMarkReady) plan.ready.push(target);
  if (row.state === "open" && row.mine) plan.draft.push(target);
  if (live && row.mine) plan.close.push(target);
  const merge = readyToMerge(detail) ? mergeTarget(detail) : null;
  if (merge) mergeable.push({ target: merge, detail });
}

/**
 * Which selected pull requests each action applies to, by the same rules a
 * single Change's controls use: Mark ready where GitHub lets this account,
 * Convert to draft and Close on the reader's own, Merge where it is ready.
 */
export function planBulk(
  keys: readonly ChangeKey[],
  details: Readonly<Record<string, ChangeDetail>> | undefined,
): BulkPlan {
  const plan: BulkPlan = {
    read: 0,
    reading: false,
    ready: [],
    draft: [],
    close: [],
    merge: [],
    mergeBlocked: [],
    links: [],
  };
  const mergeable: { target: MergeTarget; detail: Ready }[] = [];
  for (const key of keys) {
    const detail = details?.[key];
    if (!detail || detail.state === "pending") plan.reading = true;
    else if (detail.state === "change") {
      plan.read += 1;
      addTargets(plan, detail, mergeable);
    }
  }
  const chains = mergeChains(mergeable);
  plan.merge = chains.merge;
  plan.mergeBlocked = chains.mergeBlocked;
  return plan;
}

export const mergeCount = (chains: readonly MergeChain[]): number =>
  chains.reduce((sum, chain) => sum + chain.targets.length, 0);

// ── Runs ───────────────────────────────────────────────────────────────

const problemText = (problem: Problem) =>
  "detail" in problem ? problem.detail : describeProblem(problem);

/** Why a write did not apply, or null when it did (or already had). */
export function refusalText(result: ForgeResult): string | null {
  if (result.status === "done" || result.status === "upToDate") return null;
  if (result.status === "conflict") return result.detail;
  return problemText(result.problem);
}

const thrownText = (error: unknown) =>
  error instanceof Error && error.message ? error.message : "The request failed.";

export type EachOutcome = {
  done: BulkTarget[];
  failed: { target: BulkTarget; reason: string }[];
};

/** How many independent writes run at once. */
export const BULK_CONCURRENCY = 3;

/** Applies `write` to every target, a few at a time, carrying on past each refusal. */
export async function runEach(
  targets: readonly BulkTarget[],
  write: (target: BulkTarget) => Promise<ForgeResult>,
  onSettled?: (settled: number) => void,
): Promise<EachOutcome> {
  const outcome: EachOutcome = { done: [], failed: [] };
  let next = 0;
  let settled = 0;
  const worker = async () => {
    while (next < targets.length) {
      const target = targets[next]!;
      next += 1;
      let reason: string | null;
      try {
        reason = refusalText(await write(target));
      } catch (error) {
        reason = thrownText(error);
      }
      if (reason === null) outcome.done.push(target);
      else outcome.failed.push({ target, reason });
      settled += 1;
      onSettled?.(settled);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(BULK_CONCURRENCY, targets.length) }, () => worker()),
  );
  const order = new Map(targets.map((target, index) => [target.key, index]));
  const at = (target: BulkTarget) => order.get(target.key) ?? 0;
  outcome.done.sort((a, b) => at(a) - at(b));
  outcome.failed.sort((a, b) => at(a.target) - at(b.target));
  return outcome;
}

export type MergeRunDeps = {
  merge: (target: MergeTarget) => Promise<ForgeResult>;
  /** GitHub's fresh view of a pull request, for its base after the one below it merged. */
  policy: (target: MergeTarget) => Promise<MergePolicy | null>;
  sleep: (ms: number) => Promise<void>;
  onStart?: (target: MergeTarget) => void;
};

export type ChainOutcome = {
  merged: MergeTarget[];
  stopped: { target: MergeTarget; reason: string } | null;
  skipped: MergeTarget[];
};

/** How long a stacked pull request may take to move onto the trunk after the one below it merged. */
export const RETARGET_POLLS = 6;
export const RETARGET_INTERVAL_MS = 2_000;

/** Waits until GitHub has moved `target` onto `trunk`; why not, when it has not. */
async function awaitRetarget(
  target: MergeTarget,
  trunk: string,
  deps: MergeRunDeps,
): Promise<string | null> {
  let base = target.base;
  for (let poll = 0; poll < RETARGET_POLLS; poll += 1) {
    if (poll > 0) await deps.sleep(RETARGET_INTERVAL_MS);
    const policy = await deps.policy(target).catch(() => null);
    if (!policy) continue;
    if (policy.state === "MERGED") return null;
    base = policy.baseRefName;
    if (base === trunk) return null;
  }
  return `#${target.number} still targets ${base}. Retarget it to ${trunk} on GitHub, then merge it.`;
}

/**
 * Merges one chain bottom first, squashed and pinned to the heads the reader
 * saw, and stops at the first that does not merge. A pull request above the
 * first merges into the trunk once GitHub has retargeted it there.
 */
export async function runChain(chain: MergeChain, deps: MergeRunDeps): Promise<ChainOutcome> {
  const merged: MergeTarget[] = [];
  for (const [index, target] of chain.targets.entries()) {
    deps.onStart?.(target);
    let reason: string | null = null;
    let pinned = target;
    if (index > 0) {
      reason = await awaitRetarget(target, chain.trunk, deps);
      pinned = { ...target, base: chain.trunk };
    }
    if (reason === null) {
      try {
        const result = await deps.merge(pinned);
        reason = refusalText(result);
        if (reason !== null && result.status === "failed")
          reason = `${reason} It may still have merged; refresh to check.`;
      } catch (error) {
        reason = `${thrownText(error)} It may still have merged; refresh to check.`;
      }
    }
    if (reason !== null)
      return { merged, stopped: { target, reason }, skipped: chain.targets.slice(index + 1) };
    merged.push(target);
  }
  return { merged, stopped: null, skipped: [] };
}

// ── Text ───────────────────────────────────────────────────────────────

const numbers = (targets: readonly { number: number }[]) =>
  targets.map((target) => `#${target.number}`).join(", ");

const DONE_VERB: Record<BulkKind, string> = {
  ready: "Marked ready",
  draft: "Converted to draft",
  close: "Closed",
};

/** "Marked ready #1, #2. #3: reason." */
export function eachText(kind: BulkKind, outcome: EachOutcome): string {
  const parts: string[] = [];
  if (outcome.done.length > 0) parts.push(`${DONE_VERB[kind]} ${numbers(outcome.done)}.`);
  for (const { target, reason } of outcome.failed) parts.push(`#${target.number}: ${reason}`);
  return parts.join(" ");
}

/** "Merged #1, #2. Stopped at #3: …. Not tried: #4." across every chain. */
export function chainsText(outcomes: readonly ChainOutcome[]): string {
  const merged = outcomes.flatMap((outcome) => outcome.merged);
  const parts = [merged.length > 0 ? `Merged ${numbers(merged)}.` : "Merged none."];
  for (const outcome of outcomes) {
    if (outcome.stopped)
      parts.push(`Stopped at #${outcome.stopped.target.number}: ${outcome.stopped.reason}`);
    if (outcome.skipped.length > 0) parts.push(`Not tried: ${numbers(outcome.skipped)}.`);
  }
  return parts.join(" ");
}
