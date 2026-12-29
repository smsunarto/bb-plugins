import {
  isInternalBranch,
  changeKeyForBranch,
  EMPTY_FACET,
  findBranch,
  type Branch,
  type Facet,
  type Placement,
  type ThreadChange,
  type WorkspaceValue,
} from "../core/change.ts";
/**
 * Work an agent names by path or branch (`::source-control{path branch}`):
 * a checkout other than the one bb placed its thread on, such as another
 * repository or a worktree, or another branch of its own. Only the thread's
 * own host is asked, and only while a card for it is on screen.
 *
 * The checkout's read is stored with every other checkout's, so a row is
 * served from the store. The path joins no list: bb's lists stay the
 * checkouts threads are placed on.
 */
import { Effect } from "effect";
import {
  checkoutWorkTag,
  parseCheckoutWorkKey,
  type CheckoutTarget,
  type CheckoutWork,
} from "../core/checkout-work.ts";
import type { ChangeKey } from "../core/ids.ts";
import { boundedCache } from "./bounded-cache.ts";
import { goneReason, type LocalReads } from "./local-read.ts";
import type { Placements } from "./placement.ts";
import { localMatch } from "./review-change.ts";
import { isPreparing, notPlacedYet, type Store } from "./store.ts";
import { PREPARING_TICK_MS } from "./watch.ts";

/** What a card shows, as text to compare, and the Change it names. */
type Seen = { text: string; changeKey: ChangeKey | null };

/** Cards whose last announcement is kept; the oldest is forgotten past it. */
const ANNOUNCED_MAX = 256;

/** A card on screen reads its checkout again this often; the thread's turn ending reads it at once. */
export const CHECKOUT_WORK_MS = 60_000;

const NOT_READ: CheckoutWork = { row: { state: "pending" }, reviewable: false };
const none = (reason: string): CheckoutWork => ({
  row: { state: "none", reason },
  reviewable: false,
});

export function createCheckoutWork(deps: {
  store: Store;
  placements: Pick<Placements, "settle">;
  /** Reads the named checkout; every other reader of it is told through `checkoutRead`. */
  local: Pick<LocalReads, "readWhenDue" | "readCheckout" | "invalidateHost" | "gone">;
  /** Whether this lifetime read the checkout lately, well or not. */
  readLately: (placement: Placement) => boolean;
  /** Read the Change's pull request now. */
  readForge: (key: ChangeKey) => Effect.Effect<void>;
  /** Whether the Change's pull request is due another read. */
  forgeDue: (key: ChangeKey) => boolean;
  invalidate: (tags: readonly string[]) => void;
}) {
  const { store } = deps;
  /** Cards on screen, by key. */
  const watching = new Map<string, number>();
  /**
   * What each card was last told it shows, by key, oldest first. Kept once
   * the card leaves the screen, so its reader's cache is still told what
   * moved, and a card shown again compares with what it was told.
   */
  const announced = boundedCache<string, Seen>(ANNOUNCED_MAX);
  /** Cards on screen whose first read has ended, well or not. */
  const settled = new Set<string>();

  const placementOf = (target: CheckoutTarget): Placement | null => {
    const where = store.placement(target.threadId);
    if (where?.state !== "checkout") return null;
    return target.path === null ? where.placement : { ...where.placement, path: target.path };
  };

  /** Why the named checkout has no branch to show, in the thread's own words for its own checkout. */
  const goneAt = (placement: Placement, own: string): string | null =>
    placement.path === own
      ? deps.local.gone(placement)
      : goneReason(store.gone(placement.hostId, placement.path), placement);

  /**
   * The named work from the store alone. Only the card's own read says that the
   * branch is missing, and only when it got through: a host that is slow or
   * away is said instead. An older read's problem is not told either, unless recent.
   */
  function work(key: string, target: CheckoutTarget, said = settled.has(key)): CheckoutWork {
    const where = store.placement(target.threadId);
    if (!where) return NOT_READ;
    if (where.state === "none") return isPreparing(where) ? NOT_READ : none(where.reason);
    const placement = placementOf(target)!;
    const gone = goneAt(placement, where.placement.path);
    if (gone) return none(gone);
    const facet = store.local(placement.hostId, placement.path);
    const local = said || deps.readLately(placement) ? facet : { ...facet, problem: null };
    const workspace = local.read?.value ?? null;
    const name = target.branch ?? workspace?.checkedOut ?? null;
    const branch = workspace ? findBranch(workspace, name) : null;
    if (workspace && !branch) {
      if (!said) return NOT_READ;
      if (local.problem) return branchWork(placement, { ...local, read: null }, null);
      return none(
        name === null
          ? `${placement.path} has several branches applied. Name one with branch="…".`
          : `${name} is not a branch in ${placement.path}.`,
      );
    }
    return branchWork(placement, local, branch);
  }

  function branchWork(
    placement: Placement,
    local: Facet<WorkspaceValue>,
    branch: Branch | null,
  ): CheckoutWork {
    const workspace = local.read?.value ?? null;
    const key =
      workspace && branch ? changeKeyForBranch(placement.hostId, workspace, branch) : null;
    const forge = key ? store.forge(key) : EMPTY_FACET;
    const row: ThreadChange = {
      state: "checkout",
      placement,
      readOnly: isInternalBranch(workspace?.checkedOut),
      branch: branch?.name ?? null,
      key,
      local,
      forge,
    };
    return {
      row,
      reviewable: key !== null && (localMatch(store, key) !== null || !!forge.read?.value),
    };
  }

  /** What a reader would see, without the times of the reads behind it. */
  const seen = (key: string, target: CheckoutTarget, said?: boolean): Seen => {
    const { row, reviewable } = work(key, target, said);
    if (row.state !== "checkout") return { text: JSON.stringify(row), changeKey: null };
    const text = JSON.stringify([
      row.branch,
      row.key,
      row.local.read?.value ?? null,
      row.local.problem,
      // An unanswered lookup and a confirmed absence enable different card actions.
      row.forge.read !== null,
      row.forge.read?.value ?? null,
      row.forge.problem,
      reviewable,
    ]);
    return { text, changeKey: row.key };
  };

  /**
   * Tell the card if what it shows moved since it was last told. Compared
   * with that, not with the store before this read, as another reader of
   * the checkout may have stored it first.
   */
  const announce = (key: string, target: CheckoutTarget) => {
    const now = seen(key, target);
    if (announced.get(key)?.text === now.text) return;
    announced.set(key, now);
    deps.invalidate([checkoutWorkTag(key)]);
  };

  /** The card's read ended: what it was not told while that ran, it is told now. */
  const readEnded = (key: string, target: CheckoutTarget) => {
    if (!watching.has(key) || settled.has(key)) return;
    settled.add(key);
    announce(key, target);
  };

  /** Read the checkout and its branch's pull request (when due, or immediately on `force`); announce if moved. */
  const settle = Effect.fn("settleCheckoutWork")(function* (
    key: string,
    { force = false, retry = false } = {},
  ) {
    const target = parseCheckoutWorkKey(key);
    if (!target) return;
    if (notPlacedYet(store.placement(target.threadId)))
      yield* Effect.ignore(deps.placements.settle(target.threadId));
    const placement = placementOf(target);
    if (placement) {
      // Once a minute while the card shows; a checkout that stays slow waits out its back-off.
      yield* retry
        ? deps.local.readCheckout(placement, { retry })
        : deps.local.readWhenDue(placement);
      readEnded(key, target);
      const { row } = work(key, target);
      if (row.state === "checkout" && row.key && (force || deps.forgeDue(row.key)))
        yield* Effect.ignore(deps.readForge(row.key));
    }
    if (watching.has(key)) announce(key, target);
  });

  /** Stored rows only: serving a read never calls a host. */
  const read = (keys: readonly string[]): Record<string, CheckoutWork> =>
    Object.fromEntries(
      keys.map((key) => {
        const target = parseCheckoutWorkKey(key);
        return [key, target ? work(key, target) : none("This card names no checkout bb can read.")];
      }),
    );

  return {
    read,
    handlers: { workAtCheckout: ({ keys }: { keys: readonly string[] }) => read(keys) },
    /** While a card for the key is on screen: read now, then once a minute. */
    watch: (key: string) =>
      Effect.gen(function* () {
        watching.set(key, (watching.get(key) ?? 0) + 1);
        // What the card read as it mounted: the first read tells it only what moved since.
        const target = parseCheckoutWorkKey(key);
        // An answer held back is what it reads now, whatever it was told before.
        if (target) {
          const now = seen(key, target);
          if (!announced.has(key) || now.text !== seen(key, target, true).text)
            announced.set(key, now);
        }
        while (true) {
          yield* settle(key);
          const preparing = target && isPreparing(store.placement(target.threadId));
          yield* Effect.sleep(preparing ? PREPARING_TICK_MS : CHECKOUT_WORK_MS);
        }
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            const left = (watching.get(key) ?? 1) - 1;
            if (left > 0) watching.set(key, left);
            else {
              watching.delete(key);
              settled.delete(key);
            }
          }),
        ),
      ),
    /** Read what the card names now. */
    refresh: (key: string) => settle(key, { force: true }),
    /** A card's Try again: read what it names now, its host's connection asked for again. */
    retry: (key: string) =>
      Effect.suspend(() => {
        const target = parseCheckoutWorkKey(key);
        const placement = target && placementOf(target);
        if (placement) deps.local.invalidateHost(placement.hostId);
        return settle(key, { force: true, retry: true });
      }),
    /** Another reader found the checkout changed: the cards naming it are told, on screen or not. */
    checkoutRead(hostId: string, path: string) {
      for (const key of announced.keys()) {
        const target = parseCheckoutWorkKey(key);
        const placement = target ? placementOf(target) : null;
        if (target && placement?.hostId === hostId && placement.path === path)
          announce(key, target);
      }
    },
    /** Another reader's read of the Change's pull request ended: the cards showing it are told, on screen or not. */
    forgeRead(changeKey: ChangeKey) {
      for (const key of announced.keys())
        if (announced.get(key)?.changeKey === changeKey) announce(key, parseCheckoutWorkKey(key)!);
    },
    /** The thread arrived at a checkout or left it: the cards naming it are told, on screen or not. */
    threadMoved(threadId: string) {
      for (const key of announced.keys()) {
        const target = parseCheckoutWorkKey(key);
        if (target?.threadId === threadId) announce(key, target);
      }
    },
    /** The thread's turn ended, as after Ship to main: the cards on screen for it read again at once. */
    turnEnded: (threadId: string) =>
      Effect.forEach(
        [...watching.keys()].filter((key) => parseCheckoutWorkKey(key)?.threadId === threadId),
        (key) => settle(key, { force: true }),
        { concurrency: 3, discard: true },
      ),
  };
}
