/**
 * Stack-wide summary computation for the Stack Rail and Stack Overview:
 * returns cached per-branch category counts and live viewed/finding/draft/guide
 * progress synchronously, while filling missing revisions in the background
 * with bounded concurrency.
 */
import { Effect } from "effect";
import { forgeState, unansweredBy } from "../core/status.ts";
import { findBranch, type Problem } from "../core/change.ts";
import type { GuidePhase } from "../core/guide.ts";
import { stackSummaryTag, type ChangeKey } from "../core/ids.ts";
import type { ReviewRevision } from "../core/review.ts";
import {
  computeViewedCounts,
  type StackBranchSummary,
  type StackSummary,
} from "../core/stack-summary.ts";
import type { PathState } from "./path-changes.ts";
import { branchHostRevision, localMatch, type LocalMatch } from "./review-change.ts";
import type { GuideRow, Store } from "./store.ts";

type HostRevision = ReviewRevision & { source: { kind: "host" } };

/** Bounded concurrent host `rangeFiles` fills for uncached branches in one stack. */
const STACK_FILL_CONCURRENCY = 2;
/** Cooldown before retrying a failed background revision summary read. */
const FAILED_RETRY_MS = 30_000;

const revKey = (rev: HostRevision) => `${rev.base}\u0000${rev.head}`;

function guidePhaseOf(row: GuideRow | null): GuidePhase {
  if (!row) return "none";
  if (row.state === "running") return row.threadId ? "writing" : "waiting";
  return row.state;
}

function openFindingsOf(store: Store, key: ChangeKey): number {
  const dismissed = store.dismissed(key);
  let count = 0;
  for (const item of store.findings(key)) {
    if (item.state === "open" && !dismissed.has(item.id)) count += 1;
  }
  const threads = store.threads(key).read?.value ?? [];
  for (const thread of threads) {
    if (!thread.isResolved) count += 1;
  }
  return count;
}

export function stackSummaryTagsFor(
  store: Store,
  key: ChangeKey,
  match: LocalMatch | null = localMatch(store, key),
): string[] {
  if (!match || match.stack.length < 2) return [];
  return match.stack.map((row) => stackSummaryTag(row.key));
}

/** Appends stack-summary tags for any stacked Change whose guide or review tags changed. */
export function withStackSummaryTags(store: Store, tags: readonly string[]): readonly string[] {
  const extra: string[] = [];
  for (const tag of tags) {
    if (!tag.startsWith("change:")) continue;
    const suffix = tag.endsWith(":guide") ? ":guide" : tag.endsWith(":review") ? ":review" : null;
    if (!suffix) continue;
    const key = tag.slice("change:".length, -suffix.length) as ChangeKey;
    extra.push(...stackSummaryTagsFor(store, key));
  }
  return extra.length > 0 ? [...new Set([...tags, ...extra])] : tags;
}

export function createStackSummary(deps: {
  store: Store;
  paths: { state: (key: ChangeKey) => PathState | null };
  warmHostSummary: (key: ChangeKey, revision: HostRevision) => Effect.Effect<void, Problem>;
  invalidate: (tags: readonly string[]) => void;
  fork: (work: Effect.Effect<void>) => void;
  now: () => number;
}) {
  const { store } = deps;
  const inFlight = new Set<string>();
  /** Each branch's last read that failed: for which revision, and when. */
  const failures = new Map<ChangeKey, { id: string; at: number }>();

  function resolveMatch(key: ChangeKey): LocalMatch | null {
    const listed = localMatch(store, key);
    if (listed) return listed;
    const pathState = deps.paths.state(key);
    return pathState && "match" in pathState ? pathState.match : null;
  }

  function invalidateForKey(key: ChangeKey): void {
    const tags = stackSummaryTagsFor(store, key, resolveMatch(key));
    if (tags.length > 0) deps.invalidate(tags);
  }

  /** A person's Retry: the stack's next read, asked for now if any branch failed, tries those at once. */
  function retry(key: ChangeKey): void {
    let cleared = false;
    for (const row of resolveMatch(key)?.stack ?? []) cleared = failures.delete(row.key) || cleared;
    if (cleared) invalidateForKey(key);
  }

  function summary(key: ChangeKey): StackSummary | null {
    const match = resolveMatch(key);
    if (!match || match.stack.length < 2) return null;
    const now = deps.now();
    const stackId = match.row.stack?.id ?? match.stack[0]!.key;
    const stackTags = match.stack.map((row) => stackSummaryTag(row.key));
    const toWarm: { key: ChangeKey; rev: HostRevision; id: string }[] = [];
    let anyLoading = false;

    const branches: StackBranchSummary[] = match.stack.map((row) => {
      const branch = findBranch(match.workspace, row.branch);
      const commits = branch ? branch.commits.length + branch.moreCommits : 0;
      const forge = store.forge(row.key);
      const pr = forge.read?.value ?? null;
      const rev = branchHostRevision(match.workspace, match.placement, row.branch, pr);
      const cached = rev ? store.revisionSummary(rev.base, rev.head) : null;
      if (!cached && rev && commits > 0) {
        const id = revKey(rev);
        const failure = failures.get(row.key);
        const cooling = failure?.id === id && now - failure.at < FAILED_RETRY_MS;
        if (inFlight.has(id)) {
          anyLoading = true;
        } else if (!cooling) {
          failures.delete(row.key);
          anyLoading = true;
          toWarm.push({ key: row.key, rev, id });
        }
      }
      const counts = cached
        ? computeViewedCounts(cached, store.viewed(row.key))
        : { viewedCode: 0, totalCode: 0, viewedReviewable: 0, totalReviewable: 0, viewedTotal: 0 };
      return {
        key: row.key,
        branch: row.branch,
        title: row.title,
        number: row.number,
        state: row.state,
        unanswered: unansweredBy(forgeState(row.key, forge)),
        commits,
        current: row.key === key,
        files: cached?.files ?? (commits === 0 ? 0 : null),
        additions: cached?.additions ?? (commits === 0 ? 0 : null),
        deletions: cached?.deletions ?? (commits === 0 ? 0 : null),
        categories: cached?.categories ?? null,
        viewedCode: counts.viewedCode,
        totalCode: counts.totalCode,
        viewedReviewable: counts.viewedReviewable,
        totalReviewable: counts.totalReviewable,
        viewedTotal: counts.viewedTotal,
        openFindings: openFindingsOf(store, row.key),
        unsentDrafts: store.drafts(row.key).length,
        guidePhase: guidePhaseOf(store.guide(row.key)),
      };
    });

    if (toWarm.length > 0) {
      for (const item of toWarm) inFlight.add(item.id);
      deps.fork(
        Effect.forEach(
          toWarm,
          (item) =>
            deps.warmHostSummary(item.key, item.rev).pipe(
              Effect.tapError(() =>
                Effect.sync(() => {
                  failures.set(item.key, { id: item.id, at: deps.now() });
                }),
              ),
              Effect.ensuring(
                Effect.sync(() => {
                  inFlight.delete(item.id);
                  deps.invalidate(stackTags);
                }),
              ),
              Effect.ignore,
            ),
          { concurrency: STACK_FILL_CONCURRENCY, discard: true },
        ),
      );
    }

    return { stackId, branches, loading: anyLoading };
  }

  return { summary, retry, invalidateForKey };
}
