/**
 * Pull requests read before they are opened: the ones an account is asked to
 * review, and its own, whenever its inbox shows news on them. The inbox has
 * no check names or review threads, so without this a Change opens on what
 * was read the last time someone looked. It spends an hourly budget of calls
 * per account; files, patches and the conversation still load on open.
 */
import { Effect } from "effect";
import type { PullRequest } from "../core/change.ts";
import type { ChangeKey } from "../core/ids.ts";
import { inboxRow, type InboxEntry } from "../core/review.ts";
import { boundedCache } from "./bounded-cache.ts";
import { FACET_CACHE_MAX, type Store } from "./store.ts";

/** Calls an account may spend reading ahead: this many an hour… */
export const AHEAD_PER_HOUR = 60;
/** …of which at most this many at once. */
export const AHEAD_BURST = 12;
/** A pull request that left the inbox is read by number, then its branch is looked up again. */
const GONE_CALLS = 3;
/** One not known to be open is looked up by its branch, then read; an open one is read by number. */
const FIRST_CALLS = 2;

/** What the inbox and a full read must agree on. Counts that move while checks run are not news. */
const newsOf = (pr: PullRequest) =>
  JSON.stringify([
    pr.number,
    pr.headRefOid,
    pr.state,
    pr.isDraft,
    pr.reviewDecision,
    pr.approvals,
    pr.checks.failed,
    pr.checks.pending > 0 || pr.checks.passed,
  ]);

export function createReadAhead(deps: {
  store: Store;
  now: () => number;
  /** Whether the Change's pull request may be read again yet. */
  due: (key: ChangeKey) => boolean;
  readForge: (key: ChangeKey) => Effect.Effect<unknown, unknown>;
}) {
  const { store } = deps;
  const budgets = new Map<string, { calls: number; at: number }>();
  const spend = (login: string, calls: number): boolean => {
    const now = deps.now();
    const was = budgets.get(login) ?? { calls: AHEAD_BURST, at: now };
    const earned = (Math.max(0, now - was.at) * AHEAD_PER_HOUR) / 3_600_000;
    const left = Math.min(AHEAD_BURST, was.calls + earned);
    const allowed = left >= calls;
    budgets.set(login, { calls: allowed ? left - calls : left, at: now });
    return allowed;
  };
  /** The inbox news each Change was last read ahead for, so a read that still disagrees is not repeated. */
  const seen = boundedCache<ChangeKey, string>(FACET_CACHE_MAX);
  /** Changes that left each account's inbox and are not read yet. */
  const left = new Map<string, Set<ChangeKey>>();

  /** Whether the inbox shows something the Change's last full read does not have. */
  const behind = (key: ChangeKey, news: string, entry: InboxEntry): boolean => {
    if (seen.get(key) === news) return false;
    const { pullRequest, updatedAt } = entry;
    const { read } = store.forge(key);
    const same = read?.value && newsOf(read.value) === newsOf(pullRequest);
    // A comment moves only the update time.
    if (same && (!updatedAt || Date.parse(updatedAt) <= read.at)) return false;
    return deps.due(key);
  };
  /** Reads the Change; false when GitHub refused or did not answer, so nothing more is asked now. */
  const read = (key: ChangeKey) =>
    Effect.ignore(deps.readForge(key)).pipe(Effect.map(() => store.forge(key).problem === null));

  /**
   * After an account's inbox was read: `entries` are its pull requests now,
   * `gone` the Changes it listed before and no longer does. A gone one was
   * merged, closed or taken off the account's list; its branch's rows still
   * show it open until it is read.
   */
  return (login: string, entries: readonly InboxEntry[], gone: readonly ChangeKey[]) =>
    Effect.gen(function* () {
      const waiting = left.get(login) ?? new Set<ChangeKey>();
      left.set(login, waiting);
      for (const key of gone) if (store.forge(key).read?.value?.state === "open") waiting.add(key);
      for (const key of waiting) {
        if (!spend(login, GONE_CALLS)) return;
        if (!(yield* read(key))) return;
        waiting.delete(key);
      }
      // Asked for first: those are the reviews someone waits on.
      for (const entry of entries.toSorted((a, b) => Number(b.asked) - Number(a.asked))) {
        const key = inboxRow(entry).key;
        const news = `${newsOf(entry.pullRequest)}@${entry.updatedAt}`;
        if (!behind(key, news, entry)) continue;
        if (!spend(login, store.forge(key).read?.value?.state === "open" ? 1 : FIRST_CALLS)) return;
        if (!(yield* read(key))) return;
        seen.set(key, news);
      }
    });
}
