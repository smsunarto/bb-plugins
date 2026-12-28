/**
 * Branches named by their checkout's path (`local:<hostId>:<path>:<branch>`,
 * see `pathChangeKey`): what a `::source-control{path}` card's Open review
 * opens for a branch no listed checkout or pull request has.
 *
 * The key alone resolves it, so a review works with no card on screen and
 * across a restart. The path is reached as the card reaches it: on a host a
 * thread is placed on, at a path a card or a listed checkout has read. Each
 * server lifetime reads it again before the review shows it. Whichever
 * reader reads the checkout (its card, a thread placed there, or an open
 * review) tells the others through `keysAt`.
 *
 * Path Changes never join the listed checkouts' index: no pull request,
 * inbox or listed Change resolves to them.
 */
import { Effect } from "effect";
import { describeProblem, findBranch, type Placement, type Problem } from "../core/change.ts";
import { parsePathChangeKey, pathChangeKey } from "../core/checkout-work.ts";
import type { ChangeKey } from "../core/ids.ts";
import type { ChangeRow } from "../core/review.ts";
import { boundedCache } from "./bounded-cache.ts";
import { goneReason, type LocalReads } from "./local-read.ts";
import { localMatch, type LocalMatch } from "./review-change.ts";
import { rowsOf } from "./review-sources.ts";
import type { Store } from "./store.ts";

/** An open path review reads its checkout this often, as a card on screen does. */
export const PATH_READ_MS = 60_000;

/** Path Changes a reader was shown, kept so a re-shown reader's cache is told what moved meanwhile. */
const SHOWN_MAX = 256;

/** What a path Change shows now. */
export type PathState =
  | {
      kind: "match";
      match: LocalMatch;
      /**
       * The branch's listed Change, once a thread works in the checkout: the
       * branch's one review from then on, which this one links to.
       */
      listed: ChangeKey | null;
    }
  | { kind: "pending" }
  | { kind: "missing"; problem: Problem };

/** Where a Change's new runs (its guide, an agent thread) start. */
export type RunsAt =
  | { kind: "here" }
  /** A path Change whose checkout is not read yet, or not there: nothing starts until a read shows it. */
  | { kind: "unread"; detail: string }
  /** A path Change no thread works in: no agent can start there. */
  | { kind: "no-thread"; placement: Placement }
  /** A path Change a thread works in now: its runs are the listed Change's, the branch's one review. */
  | { kind: "listed"; key: ChangeKey; placement: Placement };

const unavailable = (detail: string): Problem => ({ kind: "unavailable", detail });

export function createPathChanges(deps: {
  store: Store;
  local: Pick<LocalReads, "readCheckout" | "readWhenDue" | "seen">;
}) {
  const { store } = deps;
  /** Open path reviews, by key: read while open. */
  const watched = new Map<ChangeKey, number>();
  /**
   * Path Changes shown this lifetime, oldest first: told when their
   * checkout's read moves, open or not, since a reader's cache keeps a
   * hidden one until it is told.
   */
  const shown = boundedCache<ChangeKey, true>(SHOWN_MAX);

  /** Every path Change shown this lifetime or open now. */
  const known = () => [...new Set([...shown.keys(), ...watched.keys()])];

  const at = (key: ChangeKey, hostId: string, path: string) => {
    const target = parsePathChangeKey(key);
    return target?.hostId === hostId && target.path === path;
  };

  /** Whether a thread is placed in the checkout itself, not another holding the same branch. */
  const placedAt = ({ hostId, path }: Placement) =>
    store.checkouts().some((each) => each.hostId === hostId && each.path === path);

  type Resolved = {
    target: { hostId: string; path: string; branch: string };
    /** The checkout the key names, when a card could reach it. */
    placement: Placement | null;
  };

  /**
   * A `local:` key no listed checkout resolves, read as a path Change; null
   * for any other key. Its placement is the card's reach: on a host a
   * thread is placed on, at a path a card or a listed checkout has read.
   */
  function resolve(key: ChangeKey): Resolved | null {
    const target = parsePathChangeKey(key);
    // A key the listed index resolves is that checkout's Change, not a path Change.
    if (!target || localMatch(store, key)) return null;
    const onHost = store.checkouts().find((each) => each.hostId === target.hostId);
    const facet = onHost ? store.local(target.hostId, target.path) : null;
    const placement =
      onHost && (facet?.read || facet?.problem || store.gone(target.hostId, target.path))
        ? { ...onHost, path: target.path }
        : null;
    return { target, placement };
  }

  /** The branch's rows as path Changes, so the stack rail opens its siblings the same way. */
  const pathRows = (placement: Placement, rows: ChangeRow[]): ChangeRow[] =>
    rows.map((row) => ({
      ...row,
      key: pathChangeKey({ hostId: placement.hostId, path: placement.path, branch: row.branch }),
    }));

  function stateOf({ target, placement }: Resolved): PathState {
    if (!placement)
      return {
        kind: "missing",
        problem: unavailable(
          `bb has no read of ${target.path} on a machine a thread works on, so it can't show this branch.`,
        ),
      };
    const { branch } = target;
    const where = `${placement.path} on ${placement.hostName}`;
    const seen = deps.local.seen(placement);
    const facet = store.local(placement.hostId, placement.path);
    // Only an answer of this lifetime's says so for good. A machine that has not given one is asked again.
    const gone = facet.problem ? null : goneReason(seen, placement);
    if (gone) return { kind: "missing", problem: unavailable(gone) };
    if (!seen || !facet.read)
      return facet.problem && seen
        ? { kind: "missing", problem: facet.problem }
        : { kind: "pending" };
    const workspace = facet.read.value;
    const listedRows = findBranch(workspace, branch) ? rowsOf(store, placement, { workspace }) : [];
    const listedKey = listedRows.find((each) => each.branch === branch)?.key ?? null;
    const rows = pathRows(placement, listedRows);
    const row = rows.find((each) => each.branch === branch);
    if (!row)
      return { kind: "missing", problem: unavailable(`${branch} is not a branch in ${where}.`) };
    const stack = rows.filter((each) => each.stack?.id === row.stack?.id);
    return {
      kind: "match",
      // Listed only once a thread is placed in this checkout, whose read holds the key.
      listed: placedAt(placement) ? listedKey : null,
      match: {
        placement,
        workspace,
        row,
        stack,
        index: stack.indexOf(row),
        problem: facet.problem,
        at: facet.read.at,
      },
    };
  }

  /** What the key's path Change shows; null when the key names no path Change. */
  const state = (key: ChangeKey): PathState | null => {
    const resolved = resolve(key);
    if (!resolved) return null;
    if (resolved.placement) shown.set(key, true);
    return stateOf(resolved);
  };

  /**
   * Read the key's checkout; nothing for a key that names no path Change.
   * `whenDue` reads it only if it is not slow and backing off.
   */
  const refresh = (key: ChangeKey, options: { whenDue?: boolean } = {}) =>
    Effect.suspend(() => {
      const placement = resolve(key)?.placement;
      if (!placement) return Effect.void;
      return options.whenDue
        ? deps.local.readWhenDue(placement)
        : deps.local.readCheckout(placement);
    });

  return {
    state,
    /** The checkout a host read for the key may go to: only the key's own, matched exactly. */
    placementFor(key: ChangeKey, source: { hostId: string; path: string }): Placement | null {
      const placement = resolve(key)?.placement ?? null;
      return placement?.hostId === source.hostId && placement.path === source.path
        ? placement
        : null;
    },
    /** Whether the key names a path Change, reachable yet or not. */
    names: (key: ChangeKey): boolean => resolve(key) !== null,
    /**
     * Where the key's new runs start: here for any key but a path Change. A
     * path Change starts nothing until its checkout is read and has the
     * branch, then only through the listed Change once a thread works there.
     */
    runsAt(key: ChangeKey): RunsAt {
      const resolved = resolve(key);
      if (!resolved) return { kind: "here" };
      const now = stateOf(resolved);
      if (now.kind === "pending")
        return { kind: "unread", detail: `bb is still reading ${resolved.target.path}.` };
      if (now.kind === "missing") return { kind: "unread", detail: describeProblem(now.problem) };
      const { placement } = now.match;
      return now.listed
        ? { kind: "listed", key: now.listed, placement }
        : { kind: "no-thread", placement };
    },
    refresh,
    /**
     * The path Changes a read of the checkout may have moved, whatever their
     * branch shows now: every one shown this lifetime, open or not.
     */
    keysAt: (hostId: string, path: string): ChangeKey[] =>
      known().filter((key) => at(key, hostId, path)),
    /** The path Changes on the host, shown this lifetime or open now. */
    keysOn: (hostId: string): ChangeKey[] =>
      known().filter((key) => parsePathChangeKey(key)?.hostId === hostId),
    /** The path reviews open now naming the checkout. */
    openAt: (hostId: string, path: string): ChangeKey[] =>
      [...watched.keys()].filter((key) => at(key, hostId, path)),
    /**
     * While the review is open: read the checkout now and once a minute,
     * each read waiting out the back-off of a checkout that stays slow. A
     * Change that is not there (no repository, or no such branch) is not
     * read again until Try again, or until another reader of the checkout
     * finds it back; a host that is away is.
     */
    watch: (key: ChangeKey) =>
      Effect.gen(function* () {
        watched.set(key, (watched.get(key) ?? 0) + 1);
        while (true) {
          const now = state(key);
          if (now?.kind !== "missing" || now.problem.kind !== "unavailable")
            yield* refresh(key, { whenDue: true });
          yield* Effect.sleep(PATH_READ_MS);
        }
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            const left = (watched.get(key) ?? 1) - 1;
            if (left > 0) watched.set(key, left);
            else watched.delete(key);
          }),
        ),
      ),
  };
}

export type PathChanges = ReturnType<typeof createPathChanges>;
