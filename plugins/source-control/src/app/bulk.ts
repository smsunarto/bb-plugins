/**
 * Bulk actions on several Changes at once, from the Changes list or a stack:
 * what the selection holds, which of its pull requests each action applies
 * to, and the runs that apply it. Every write goes through the same pinned
 * `changeForgeAction` a single Change's controls use, at the head the reader
 * saw when they chose the action. Mark ready, Convert to draft and Close are
 * independent: they run a few at a time and carry on past a refusal. Merge
 * stays a single Change's action.
 */
import { describeProblem, type ForgeResult, type Problem } from "../core/change.ts";
import type { ChangeKey } from "../core/ids.ts";
import type { ChangeDetail } from "../core/review.ts";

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

// ── Targets ────────────────────────────────────────────────────────────

/** One pull request an action applies to, at the head the reader saw. */
export type BulkTarget = {
  key: ChangeKey;
  repo: string;
  number: number;
  head: string;
  title: string;
  url: string | null;
};

/** "acme/api#7 (1a2b3c4)": which pull request, at which head, so two repositories' #7 differ. */
export function targetLabel(target: { repo: string; number: number; head: string }): string {
  return `${target.repo}#${target.number} (${target.head.slice(0, 7)})`;
}

const labels = (targets: readonly { repo: string; number: number; head: string }[]) =>
  targets.map(targetLabel).join(", ");

/** A Change's name in a message: repo#N when it has a pull request, else its branch. */
function changeName(detail: Ready): string {
  const { row } = detail;
  return row.number !== null ? `${row.repo}#${row.number}` : row.branch;
}

function bulkTarget(detail: Ready): BulkTarget | null {
  const { row, head } = detail;
  if (row.number === null || head === null) return null;
  return { key: row.key, repo: row.repo, number: row.number, head, title: row.title, url: row.url };
}

// ── Plan ───────────────────────────────────────────────────────────────

/** A review to start: any read Change, pull request or not. */
export type ReviewTarget = { key: ChangeKey; name: string };

export type BulkPlan = {
  /** Selected keys bb has read; the rest are still loading or missing. */
  read: number;
  reading: boolean;
  ready: BulkTarget[];
  draft: BulkTarget[];
  close: BulkTarget[];
  /** Selected pull requests Close leaves alone: not open, or not the reader's. */
  closeLeftOut: string[];
  review: ReviewTarget[];
  links: { name: string; url: string }[];
};

export type BulkKind = "ready" | "draft" | "close";

/** The most reviews one action starts: each is an agent thread. */
export const MAX_REVIEWS = 5;

/** Puts one read Change under each action that applies to it. */
function addTargets(plan: BulkPlan, detail: Ready) {
  const { row } = detail;
  plan.review.push({ key: row.key, name: changeName(detail) });
  if (row.number !== null && row.url) plan.links.push({ name: changeName(detail), url: row.url });
  const target = bulkTarget(detail);
  if (!target) return;
  const live = row.state === "draft" || row.state === "open";
  if (row.state === "draft" && detail.canMarkReady) plan.ready.push(target);
  if (row.state === "open" && row.mine) plan.draft.push(target);
  if (live && row.mine) plan.close.push(target);
  else plan.closeLeftOut.push(`${changeName(detail)} (${live ? "not yours" : row.state})`);
}

/**
 * Which selected pull requests each action applies to, by the same rules a
 * single Change's controls use: Mark ready where GitHub lets this account,
 * Convert to draft and Close on the reader's own.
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
    closeLeftOut: [],
    review: [],
    links: [],
  };
  for (const key of keys) {
    const detail = details?.[key];
    if (!detail || detail.state === "pending") plan.reading = true;
    else if (detail.state === "change") {
      plan.read += 1;
      addTargets(plan, detail);
    }
  }
  return plan;
}

// ── Runs ───────────────────────────────────────────────────────────────

const problemText = (problem: Problem): string =>
  "detail" in problem ? problem.detail : describeProblem(problem);

/** Why a write did not apply, or null when it did (or already had). */
export function refusalText(result: ForgeResult): string | null {
  if (result.status === "done" || result.status === "upToDate") return null;
  if (result.status === "conflict") return result.detail;
  return problemText(result.problem);
}

const thrownText = (error: unknown) =>
  error instanceof Error && error.message ? error.message : "The request failed.";

export type EachOutcome<T> = {
  done: T[];
  failed: { target: T; reason: string }[];
};

/** How many independent writes run at once. */
export const BULK_CONCURRENCY = 3;

/**
 * Applies `write` to every target, a few at a time, carrying on past each
 * refusal. `write` answers why it did not apply, or null when it did.
 */
export async function runEach<T extends { key: ChangeKey }>(
  targets: readonly T[],
  write: (target: T) => Promise<string | null>,
  onSettled?: (settled: number) => void,
): Promise<EachOutcome<T>> {
  const outcome: EachOutcome<T> = { done: [], failed: [] };
  let next = 0;
  let settled = 0;
  const worker = async () => {
    while (next < targets.length) {
      const target = targets[next]!;
      next += 1;
      let reason: string | null;
      try {
        reason = await write(target);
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
  const at = (target: T) => order.get(target.key) ?? 0;
  outcome.done.sort((a, b) => at(a) - at(b));
  outcome.failed.sort((a, b) => at(a.target) - at(b.target));
  return outcome;
}

// ── Text ───────────────────────────────────────────────────────────────

const DONE_VERB: Record<BulkKind, string> = {
  ready: "Marked ready",
  draft: "Converted to draft",
  close: "Closed",
};

/** "Marked ready acme/api#1 (1a2b3c4). acme/api#3 (…): reason." */
export function eachText(kind: BulkKind, outcome: EachOutcome<BulkTarget>): string {
  const parts: string[] = [];
  if (outcome.done.length > 0) parts.push(`${DONE_VERB[kind]} ${labels(outcome.done)}.`);
  for (const { target, reason } of outcome.failed) parts.push(`${targetLabel(target)}: ${reason}`);
  return parts.join(" ");
}

/** "Started reviews of acme/api#1, fix-login. acme/api#3: reason." */
export function reviewText(outcome: EachOutcome<ReviewTarget>): string {
  const parts: string[] = [];
  if (outcome.done.length > 0)
    parts.push(`Started reviews of ${outcome.done.map((each) => each.name).join(", ")}.`);
  for (const { target, reason } of outcome.failed) parts.push(`${target.name}: ${reason}`);
  return parts.join(" ");
}
