/**
 * Branches named by their checkout's path (`local:<hostId>:<path>:<branch>`,
 * see `pathChangeKey`): what a `::source-control{path}` card's Open review
 * opens for a branch no listed checkout or pull request has.
 *
 * The key alone resolves it, so a review works with no card on screen and
 * across a restart. The path is reached as the card reaches it: on a host a
 * thread is placed on, at a path a card or a listed checkout has read. Each
 * server lifetime reads it again before the review shows it, and a Change
 * being watched reads it on every round, so a moved head, a removed
 * checkout or another branch checked out shows within one round.
 *
 * Path Changes never join the listed checkouts' index: no pull request,
 * inbox or listed Change resolves to them.
 */
import { Effect } from "effect";
import { findBranch, type Placement, type Problem } from "../core/change.ts";
import { parsePathChangeKey, pathChangeKey } from "../core/checkout-work.ts";
import { changeTag, type ChangeKey } from "../core/ids.ts";
import type { ChangeRow } from "../core/review.ts";
import type { LocalReads } from "./local-read.ts";
import { checkoutId } from "./placement.ts";
import { localMatch, moved, type LocalMatch } from "./review-change.ts";
import { rowsOf } from "./review-sources.ts";
import type { Store } from "./store.ts";

/** What a path Change shows now. */
export type PathState =
  | { kind: "match"; match: LocalMatch }
  | { kind: "pending" }
  | { kind: "missing"; problem: Problem };

export function createPathChanges(deps: {
  store: Store;
  local: Pick<LocalReads, "readCheckout">;
  invalidate: (tags: readonly string[]) => void;
}) {
  const { store } = deps;
  /**
   * Checkouts read this server lifetime, by `checkoutId`: whether the last
   * read found a repository. A stored read from an earlier lifetime is not
   * a check: the checkout may have gone since.
   */
  const checked = new Map<string, "read" | "unreadable">();

  /** A `local:` key no listed checkout resolves, read as a path Change; null for any other key. */
  function targetOf(key: ChangeKey) {
    const target = parsePathChangeKey(key);
    // A key the listed index resolves is that checkout's Change, not a path Change.
    return target && !localMatch(store, key) ? target : null;
  }

  /**
   * The checkout the key names, when a card could reach it: on a host a
   * thread is placed on, at a path a card or a listed checkout has read.
   */
  function placementOf(key: ChangeKey): { placement: Placement; branch: string } | null {
    const target = targetOf(key);
    if (!target) return null;
    const onHost = store.checkouts().find((each) => each.hostId === target.hostId);
    if (!onHost) return null;
    const facet = store.local(target.hostId, target.path);
    if (!facet.read && !facet.problem) return null;
    return { placement: { ...onHost, path: target.path }, branch: target.branch };
  }

  /** The branch's rows as path Changes, so the stack rail opens its siblings the same way. */
  const pathRows = (placement: Placement, rows: ChangeRow[]): ChangeRow[] =>
    rows.map((row) => ({
      ...row,
      key: pathChangeKey({ hostId: placement.hostId, path: placement.path, branch: row.branch }),
    }));

  function state(key: ChangeKey): PathState | null {
    const target = targetOf(key);
    if (!target) return null;
    const found = placementOf(key);
    if (!found)
      return {
        kind: "missing",
        problem: moved(
          `bb has no read of ${target.path} on a machine a thread works on, so it can't show this branch.`,
        ),
      };
    const { placement, branch } = found;
    const where = `${placement.path} on ${placement.hostName}`;
    const check = checked.get(checkoutId(placement));
    if (check === "unreadable")
      return { kind: "missing", problem: moved(`No git repository bb can read at ${where}.`) };
    const facet = store.local(placement.hostId, placement.path);
    if (!check || !facet.read)
      return facet.problem && check
        ? { kind: "missing", problem: facet.problem }
        : { kind: "pending" };
    const workspace = facet.read.value;
    if (!findBranch(workspace, branch))
      return { kind: "missing", problem: moved(`${branch} is not a branch in ${where}.`) };
    const rows = pathRows(placement, rowsOf(store, placement, { workspace }));
    const row = rows.find((each) => each.branch === branch);
    if (!row) return { kind: "missing", problem: moved(`${branch} is not a branch in ${where}.`) };
    const stack = rows.filter((each) => each.stack?.id === row.stack?.id);
    return {
      kind: "match",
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

  /** Every path Change the checkout's last read holds. */
  const tagsOf = (placement: Placement): string[] =>
    (store.local(placement.hostId, placement.path).read?.value.stacks ?? []).flatMap((stack) =>
      stack.branches.map((each) =>
        changeTag(
          pathChangeKey({ hostId: placement.hostId, path: placement.path, branch: each.name }),
        ),
      ),
    );

  /**
   * Read the checkout now and record what the read found. A read that
   * stored neither a value nor a problem found no repository there. Open
   * reviews of its branches read again when what they show moved.
   */
  const read = Effect.fn("readPathCheckout")(function* (placement: Placement) {
    const id = checkoutId(placement);
    const before = store.local(placement.hostId, placement.path);
    const tagsBefore = tagsOf(placement);
    const was = checked.get(id);
    yield* Effect.ignore(deps.local.readCheckout(placement));
    const after = store.local(placement.hostId, placement.path);
    const now =
      after.problem === null && after.read?.at === before.read?.at ? "unreadable" : "read";
    checked.set(id, now);
    const seen = (facet: typeof after) =>
      JSON.stringify([facet.read?.value ?? null, facet.problem]);
    const changed = now !== was || seen(after) !== seen(before);
    const tags = [...new Set([...tagsBefore, ...tagsOf(placement)])];
    if (changed && tags.length > 0) deps.invalidate(tags);
    return now;
  });

  return {
    /** What the key's path Change shows; null when the key names no path Change. */
    state,
    /** The checkout a host read for the key may go to: only the key's own, matched exactly. */
    placementFor(key: ChangeKey, source: { hostId: string; path: string }): Placement | null {
      const found = placementOf(key);
      if (!found) return null;
      const { placement } = found;
      return placement.hostId === source.hostId && placement.path === source.path
        ? placement
        : null;
    },
    /** Whether the key is a path Change. */
    isPath: (key: ChangeKey) => placementOf(key) !== null,
    /** The card's read: shares what a read found with the reviews of its branches. */
    read,
    /** Whether the checkout's last read this lifetime found no repository. */
    unreadable: (placement: Placement) => checked.get(checkoutId(placement)) === "unreadable",
    /** Read the key's checkout now; nothing for a key that names no path Change. */
    refresh: (key: ChangeKey) =>
      Effect.suspend(() => {
        const found = placementOf(key);
        return found ? Effect.asVoid(read(found.placement)) : Effect.void;
      }),
  };
}

export type PathChanges = ReturnType<typeof createPathChanges>;
