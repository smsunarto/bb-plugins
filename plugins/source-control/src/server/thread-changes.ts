import {
  isInternalBranch,
  branchesOf,
  changeKeyForBranch,
  EMPTY_FACET,
  findBranch,
  type ForgeAction,
  type ForgeResult,
  type Placement,
  type PullRequest,
  type ThreadChange,
  type WorkspaceValue,
} from "../core/change.ts";
/**
 * Each thread's Change, assembled from the store: where its checkout is
 * (placement), what the checkout holds (local read), its pull request (forge
 * read), and what runs while it is watched (watch). Reads served to clients
 * come from the store only; a host is called only while a surface watches a
 * thread, when the host signals a change, or when someone asks.
 *
 * A thread's tag is announced only when what a reader would see changed, so
 * an unchanged refresh costs no client a read.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Cause, Effect, Fiber } from "effect";
import { changeThreadsTag, checkoutThreadsTag, parsePathChangeKey } from "../core/checkout-work.ts";
import {
  changeTag,
  guideTag,
  hostTag,
  PAGE_SOURCES_TAG,
  threadTag,
  type ChangeKey,
} from "../core/ids.ts";
import { resolvePushes } from "./pr-ownership.ts";
import type { ThreadStatus } from "../core/status.ts";
import { createActions } from "./actions.ts";
import { createPathChanges, type PathChanges } from "./path-changes.ts";
import { createCheckoutWork } from "./checkout-work.ts";
import { createForgePublisher, createForgeReads, type ForgeReads } from "./forge-read.ts";
import type { ForgeSites } from "./forge-sites.ts";
import { HOST_DEADLINE_MS, WORKSPACE_DEADLINE_MS, type HostCalls } from "./host-calls.ts";
import {
  createLocalReads,
  threadCheckout,
  workingCheckout,
  type LocalReads,
  type Relisted,
} from "./local-read.ts";
import { branchOf, createOwnWork, NOTHING_OWN, shownOf } from "./own-work.ts";
import { checkoutId, createPlacements, type ThreadMove } from "./placement.ts";
import { createRemembered } from "./remembered.ts";
import { rowsOf } from "./review-sources.ts";
import { createReview } from "./review.ts";
import { withStackSummaryTags } from "./stack-summary.ts";
import { localMatch } from "./review-change.ts";
import type { Share } from "./shared.ts";
import { isPreparing, type Store } from "./store.ts";
import type { WorktreeHost } from "./worktree-host.ts";
import { createWatch } from "./watch.ts";

/** A row read from another surface is read again once it is this old. */
export const GLANCE_MS = 5 * 60_000;
/** A checkout's problem is news while its last read is no older than this. */
const NEWS_MS = 60_000;

export type ThreadChangesDeps = {
  bb: BbPluginApi;
  store: Store;
  sites: ForgeSites;
  host: HostCalls;
  share: Share;
  now: () => number;
  /** True once the plugin instance is going away: nothing is announced after. */
  disposed: () => boolean;
  actionDeadlineMs: number;
  /** How long a host read may take before it counts as slow. */
  hostDeadlineMs?: number;
  /** How long a checkout's workspace read may take before it counts as slow. */
  workspaceDeadlineMs?: number;
  /** Runs work no caller waits for. */
  fork: (work: Effect.Effect<void>) => void;
  /** Where a new worktree goes when no checkout has the Change. */
  worktreeHost: WorktreeHost;
  /** A read of the checkout of these open path reviews, or a thread arriving there. */
  pathReviewsMoved?: (
    keys: readonly ChangeKey[],
    checkout: { hostId: string; path: string },
  ) => void;
};

/**
 * Threads on the Change's branch: those read showing it that still show it,
 * and those at its checkout on it.
 */
function threadsOnChange(
  store: Store,
  key: ChangeKey,
  showing: Iterable<string> | undefined,
  keyOf: (threadId: string) => ChangeKey | null,
): string[] {
  const threads = new Set<string>();
  for (const threadId of showing ?? []) if (keyOf(threadId) === key) threads.add(threadId);
  const match = localMatch(store, key);
  for (const threadId of match ? store.threadsAt(match.placement.hostId, match.placement.path) : [])
    if (keyOf(threadId) === key) threads.add(threadId);
  return [...threads];
}

/** Cached pull requests for non-primary branches in the checkout's stacks, from the store only. */
function stackForgesOf(
  store: Store,
  hostId: string,
  workspace: WorkspaceValue | null,
  primaryBranch: string | null,
): Record<string, PullRequest> | undefined {
  if (!workspace) return undefined;
  let found: Record<string, PullRequest> | undefined;
  for (const { branch: entry } of branchesOf(workspace)) {
    if (entry.name === primaryBranch) continue;
    const pr = store.forge(changeKeyForBranch(hostId, workspace, entry), hostId).read?.value;
    if (!pr) continue;
    found ??= {};
    found[entry.name] = pr;
  }
  return found;
}

/** A branch of the thread's own checkout as a Change at its head, or why it is not one. */
function branchChange(
  store: Store,
  threadId: string,
  name: string,
): { key: ChangeKey; head: string | null } | { problem: string } {
  const where = store.placement(threadId);
  if (where?.state !== "checkout") return { problem: "This thread has no checkout." };
  const workspace = store.local(where.placement.hostId, where.placement.path).read?.value;
  const branch = workspace ? findBranch(workspace, name) : null;
  if (!workspace || !branch)
    return { problem: `${name} is not a branch in this thread's checkout.` };
  return { key: changeKeyForBranch(where.placement.hostId, workspace, branch), head: branch.head };
}

/**
 * A call to a reader bound once it exists: before `bind`, and once the
 * instance is disposed, the call does nothing.
 */
function relay<Args extends unknown[]>(disposed: () => boolean) {
  let target: (...args: Args) => void = () => {};
  return {
    call: (...args: Args) => {
      if (!disposed()) target(...args);
    },
    bind: (next: (...args: Args) => void) => {
      target = next;
    },
  };
}

/**
 * A thread arrived at a checkout or left it. The send trays offering threads
 * there and the thread's own cards always hear, and the host's path Changes
 * once its first thread arrives or its last leaves. Once bb starts or stops
 * listing the checkout, the page's hosts and the host's list hear at once,
 * and the checkout's Changes and cards too; an arrival with a path review
 * open tells those once the checkout is read, so that review's guide starts
 * from what the checkout holds.
 */
function tellThreadsMoved(readers: {
  invalidate: (tags: readonly string[]) => void;
  /** The checkout's Changes and cards, told that bb lists it or no longer does. */
  listingMoved: (hostId: string, path: string) => void;
  checkoutWork: { threadMoved(threadId: string): void };
  /** The trays offering the threads that work at the checkout. */
  trayTags: (hostId: string, path: string) => string[];
  /** The host's path Changes, but the checkout's own, which `listingMoved` tells. */
  hostPathTags: (hostId: string, except: string) => string[];
  /**
   * Reads the checkout, then tells its readers unless something told them
   * meanwhile; false when nothing waits on it.
   */
  readThenTell: (placement: Placement) => boolean;
}) {
  return ({ threadId, placement, arrived, listing, hostListing }: ThreadMove) => {
    const { hostId, path } = placement;
    readers.invalidate([
      ...readers.trayTags(hostId, path),
      ...(listing ? [PAGE_SOURCES_TAG, hostTag(hostId)] : []),
      // `hostListing` implies `listing`, so the checkout's own path Changes hear from `listingMoved`.
      ...(hostListing ? readers.hostPathTags(hostId, path) : []),
    ]);
    readers.checkoutWork.threadMoved(threadId);
    if (!listing) return;
    if (arrived && readers.readThenTell(placement)) return;
    readers.listingMoved(hostId, path);
  };
}

/**
 * Binds a checkout's news to its readers. A read tells every reader: its
 * lists, its Changes, path reviews and the cards naming it. Each move of a
 * thread tells the trays offering threads there and the thread's own cards,
 * and bb starting or stopping listing the checkout tells its lists, Changes
 * and cards.
 */
function bindCheckoutNews(deps: {
  store: Store;
  local: Pick<LocalReads, "readCheckout">;
  paths: Pick<PathChanges, "openAt" | "keysOn">;
  review: {
    checkoutRead(hostId: string, path: string): void;
    listingMoved(hostId: string, path: string): void;
  };
  checkoutWork: {
    checkoutRead(hostId: string, path: string): void;
    threadMoved(threadId: string): void;
  };
  invalidate: (tags: readonly string[]) => void;
  fork: (work: Effect.Effect<void>) => void;
  /** The path reviews open on a checkout that was read or a thread arrived at. */
  pathReviewsMoved: ThreadChangesDeps["pathReviewsMoved"];
  checkoutRead: ReturnType<typeof relay<[hostId: string, path: string, relisted?: Relisted]>>;
  threadsMoved: ReturnType<typeof relay<[move: ThreadMove]>>;
}) {
  const { store, paths, review, checkoutWork } = deps;
  /**
   * The arrivals whose read of the checkout has not ended share one token,
   * by `checkoutId`. Any tell of the checkout's readers meanwhile (a
   * departure, a read that moved it, another arrival's read ending) drops
   * it, so each read's end tells only if its arrival's token still stands.
   */
  const arriving = new Map<string, symbol>();
  const told = (hostId: string, path: string) => arriving.delete(checkoutId({ hostId, path }));
  // A path review a thread works in now starts the listed Change's guide, if it has none.
  const openPathReviews = (hostId: string, path: string) => {
    const open = paths.openAt(hostId, path);
    if (open.length > 0) deps.pathReviewsMoved?.(open, { hostId, path });
  };
  const listingMoved = (hostId: string, path: string) => {
    told(hostId, path);
    review.listingMoved(hostId, path);
    checkoutWork.checkoutRead(hostId, path);
  };
  deps.checkoutRead.bind((hostId, path, relisted) => {
    told(hostId, path);
    if (relisted) {
      const workspace = relisted.left;
      const left = workspace ? rowsOf(store, { hostId, path }, { workspace }) : [];
      deps.invalidate([
        PAGE_SOURCES_TAG,
        checkoutThreadsTag(hostId, path),
        ...left.flatMap(({ key }) => [changeTag(key), changeThreadsTag(key)]),
      ]);
    }
    review.checkoutRead(hostId, path);
    checkoutWork.checkoutRead(hostId, path);
    openPathReviews(hostId, path);
  });
  deps.threadsMoved.bind(
    tellThreadsMoved({
      invalidate: deps.invalidate,
      listingMoved,
      checkoutWork,
      trayTags: (hostId, path) => [
        checkoutThreadsTag(hostId, path),
        ...rowsOf(store, { hostId, path }).map((row) => changeThreadsTag(row.key)),
      ],
      hostPathTags: (hostId, except) =>
        paths
          .keysOn(hostId)
          .flatMap((key) =>
            parsePathChangeKey(key)?.path === except ? [] : [changeTag(key), guideTag(key)],
          ),
      readThenTell: (placement) => {
        const { hostId, path } = placement;
        if (paths.openAt(hostId, path).length === 0) return false;
        const id = checkoutId(placement);
        const mine = arriving.get(id) ?? Symbol(id);
        arriving.set(id, mine);
        deps.fork(
          deps.local.readCheckout(placement).pipe(
            Effect.andThen(
              Effect.sync(() => {
                // Answered already when a tell came meanwhile: a departure, or a read that moved it.
                if (arriving.get(id) !== mine) return;
                listingMoved(hostId, path);
                openPathReviews(hostId, path);
              }),
            ),
          ),
        );
        return true;
      },
    }),
  );
}

function createKeyThreadIndex() {
  const keyThreads = new Map<ChangeKey, Set<string>>();
  const threadKey = new Map<string, ChangeKey>();
  return {
    get: (key: ChangeKey) => keyThreads.get(key),
    set: (threadId: string, key: ChangeKey | null) => {
      const prev = threadKey.get(threadId);
      if (prev === (key ?? undefined)) return;
      if (prev) {
        threadKey.delete(threadId);
        const oldSet = keyThreads.get(prev);
        if (oldSet) {
          oldSet.delete(threadId);
          if (oldSet.size === 0) keyThreads.delete(prev);
        }
      }
      if (key) {
        threadKey.set(threadId, key);
        const threads = keyThreads.get(key) ?? new Set<string>();
        threads.add(threadId);
        keyThreads.set(key, threads);
      }
    },
  };
}

/**
 * Reads the thread's pull request when it is due: its branch's, or its last
 * Change's while the checkout has no branch to show, or none of the
 * thread's. bb's recorded branch infers nothing there, as bb still has the
 * checkout.
 */
function forgeWhenDue(deps: {
  store: Store;
  local: Pick<LocalReads, "gone">;
  forge: Pick<ForgeReads, "readIfDue">;
  remembered: Pick<ReturnType<typeof createRemembered>, "read">;
}) {
  return (threadId: string, placement: Placement): Effect.Effect<void> =>
    Effect.suspend(() => {
      const shown = deps.local.gone(placement) === null ? shownOf(deps.store, threadId) : "nothing";
      if (shown === "unknown") return Effect.void;
      return shown === "work"
        ? deps.forge.readIfDue(threadId, placement)
        : deps.remembered.read(threadId, null);
    });
}

/** What a thread shows, brought up to its checkout's last read with no call to a host. */
function createSettling(deps: {
  store: Store;
  local: Pick<LocalReads, "gone" | "readAt" | "due" | "settleBranch">;
  readForgeIfDue: ReturnType<typeof forgeWhenDue>;
  now: () => number;
}) {
  const { store, local, readForgeIfDue, now } = deps;
  /** What the thread did in a checkout others may share, then that work's pull request. */
  const settleOwn = (threadId: string): Effect.Effect<void> =>
    Effect.suspend(() => {
      const where = store.placement(threadId);
      if (where?.state !== "checkout" || where.shared === false) return Effect.void;
      const { placement } = where;
      return Effect.andThen(
        local.settleBranch(threadId, placement),
        readForgeIfDue(threadId, placement),
      );
    });

  return {
    settleOwn,
    /** A glance at a thread whose checkout was read lately; null when that read is due again. */
    glanceLately(threadId: string): Effect.Effect<void> | null {
      const where = store.placement(threadId);
      if (where?.state !== "checkout") return null;
      const { placement, shared } = where;
      const readAt =
        local.gone(placement) === null
          ? store.local(placement.hostId, placement.path).read?.at
          : local.readAt(placement);
      // A checkout that stays slow waits out its back-off, however old its last read;
      // its pull request does not, as on a watched tick.
      if (local.due(placement) && (readAt == null || now() - readAt >= GLANCE_MS)) return null;
      return shared === false ? readForgeIfDue(threadId, placement) : settleOwn(threadId);
    },
  };
}

export function createThreadChanges(deps: ThreadChangesDeps) {
  const {
    bb,
    store,
    now,
    share,
    hostDeadlineMs = HOST_DEADLINE_MS,
    workspaceDeadlineMs = WORKSPACE_DEADLINE_MS,
  } = deps;
  /** The threads each ChangeKey was last shown for, so a pull request read reaches all of them. */
  const keyThreads = createKeyThreadIndex();
  const setThreadKey = keyThreads.set;
  /** Every thread showing the Change: on its checkout, or from memory with none. */
  const showing = (key: ChangeKey): string[] => [
    ...(keyThreads.get(key) ?? []),
    ...remembered.threadsOf(key),
  ];

  function announce(threadIds: Iterable<string>): void {
    if (deps.disposed()) return;
    const tags = [...new Set(threadIds)].map(threadTag);
    if (tags.length > 0) bb.rpc.experimental_invalidate(tags);
  }

  /** The thread's Change from the store alone, on `named` when its branch is known and not recorded. */
  function row(threadId: string, named?: string): ThreadChange {
    const where = store.placement(threadId);
    if (!where) return { state: "pending" };
    if (where.state === "none") {
      setThreadKey(threadId, null);
      return { state: "none", reason: where.reason };
    }
    const { placement } = where;
    const gone = local.gone(placement);
    if (gone !== null) {
      setThreadKey(threadId, null);
      return { state: "none", reason: gone };
    }
    const facet = store.local(placement.hostId, placement.path);
    const shown = shownOf(store, threadId);
    if (shown !== "work") {
      setThreadKey(threadId, null);
      if (shown === "nothing") return { state: "none", reason: NOTHING_OWN };
      // Why the checkout cannot be read, without what it last held: whose that is is not known.
      return facet.problem
        ? {
            state: "checkout",
            placement,
            readOnly: false,
            branch: null,
            key: null,
            local: { read: null, problem: facet.problem },
            forge: EMPTY_FACET,
          }
        : { state: "pending" };
    }
    const branchName = named ?? branchOf(store, threadId);
    const workspace = facet.read?.value ?? null;
    const branch = workspace ? findBranch(workspace, branchName) : null;
    const primaryBranch = branch ? branchName : null;
    const key =
      workspace && branch ? changeKeyForBranch(placement.hostId, workspace, branch) : null;
    const stackForges = stackForgesOf(store, placement.hostId, workspace, primaryBranch);
    setThreadKey(threadId, key);
    return {
      state: "checkout",
      placement,
      readOnly: isInternalBranch(workspace?.checkedOut),
      branch: primaryBranch,
      key,
      local: facet,
      forge: key ? store.forge(key, placement.hostId) : EMPTY_FACET,
      ...(stackForges ? { stackForges } : {}),
    };
  }

  /** The branch out in the checkout bb made for the thread, when that is not recorded as the thread's. */
  function unrecorded(current: ThreadChange): string | undefined {
    if (current.state !== "checkout" || current.branch !== null) return undefined;
    const workspace = current.local.read?.value;
    return workspace && findBranch(workspace, workspace.checkedOut)
      ? (workspace.checkedOut ?? undefined)
      : undefined;
  }

  /** Whether this lifetime read the checkout lately, well or not: its problem is not an old one. */
  const readLately = (placement: Placement) =>
    now() - (local.readAt(placement) ?? Number.NEGATIVE_INFINITY) < NEWS_MS;

  /**
   * The row as a surface draws it: pending while the environment is being set
   * up, or while the branch out in the checkout bb made for the thread is not
   * recorded yet, and without a problem from before the read now starting.
   * Drawing it starts the watch, whose first read ends the last two however it
   * ends: a branch still not recorded is then drawn from the checkout's last read.
   */
  function drawn(threadId: string): ThreadChange {
    if (isPreparing(store.placement(threadId))) return { state: "pending" };
    let current = row(threadId);
    const out = unrecorded(current);
    if (out !== undefined) {
      if (!watch.settled(threadId)) return { state: "pending" };
      current = row(threadId, out);
    }
    if (current.state !== "checkout") return current;
    const { local: facet, placement } = current;
    return !facet.problem || watch.settled(threadId) || readLately(placement)
      ? current
      : { ...current, local: { ...facet, problem: null } };
  }

  /** A watched thread's first read ended: a problem it left as it was is told now. */
  const tellProblem = (threadId: string) => {
    const where = store.placement(threadId);
    if (where?.state !== "checkout" || !watch.watched(threadId)) return;
    if (store.local(where.placement.hostId, where.placement.path).problem) announce([threadId]);
  };

  const keyOf = (threadId: string): ChangeKey | null => {
    const current = row(threadId);
    return current.state === "checkout" ? current.key : null;
  };

  const invalidate = (tags: readonly string[]) => {
    if (!deps.disposed()) bb.rpc.experimental_invalidate(withStackSummaryTags(store, tags));
  };
  const owners = (key: ChangeKey): string[] =>
    threadsOnChange(store, key, keyThreads.get(key), keyOf);
  // Bound once the review page's reads exist; a checkout read, or a thread
  // arriving or leaving, reaches the checkout's readers through them.
  const checkoutRead = relay<[hostId: string, path: string, relisted?: Relisted]>(deps.disposed);
  const threadsMoved = relay<[move: ThreadMove]>(deps.disposed);
  const placements = createPlacements({ bb, store, now, threadsMoved: threadsMoved.call });
  const ownWork = createOwnWork({ bb, store, share });
  const local = createLocalReads({
    store,
    host: deps.host,
    placements,
    ownWork,
    share,
    announce,
    checkoutRead: checkoutRead.call,
    now,
    deadlineMs: workspaceDeadlineMs,
  });
  const paths = createPathChanges({ store, local });
  const beginForgeRead = createForgePublisher({
    store,
    invalidate,
    forgeChanged: (key, threadId) => {
      const stacked = store
        .checkoutsWith(key)
        .flatMap((place) => store.threadsAt(place.hostId, place.path));
      announce(threadId ? [threadId, ...showing(key), ...stacked] : [...showing(key), ...stacked]);
    },
    hostProblemChanged: (key, hostId, requester) => {
      const threads = showing(key).filter((threadId) => {
        const at = workingCheckout(store, threadId);
        return (at.ok ? at.placement : store.lastChange(threadId)?.host)?.hostId === hostId;
      });
      announce(requester ? [requester, ...threads] : threads);
    },
    forgeRead: (key) => review.items.settleIfBehind(key),
    readEnded: (key) => checkoutWork.forgeRead(key),
    now,
  });
  const forge = createForgeReads({ store, sites: deps.sites, share, beginForgeRead, now });

  /** Ask bb where the thread works; the thread's own readers are told when that moved. */
  const placeThread = (threadId: string) =>
    placements
      .settle(threadId)
      .pipe(Effect.tap(({ changed }) => Effect.sync(() => changed && announce([threadId]))));

  /** Local and forge together; the forge again if the local read moved the Change. */
  const refreshNow = Effect.fn("refreshThread")(function* (
    threadId: string,
    options?: { forceRemembered?: boolean },
  ) {
    const { where, changed, environment } = yield* placeThread(threadId);
    if (where.state === "none")
      return yield* remembered.read(threadId, environment, {
        // One being set up is asked about often: its last pull request waits until it is due.
        force: options?.forceRemembered ?? !(where.preparing && !changed),
      });
    const { placement } = where;
    // GitHub's answer does not wait for a slow or sleeping host. A checkout last found
    // without a branch, or with none of the thread's, has nothing to ask for until its read finds one.
    const forgeFirst = yield* Effect.forkChild(
      local.gone(placement) === null && shownOf(store, threadId) === "work"
        ? forge.readForge(threadId, placement)
        : Effect.succeed(null),
    );
    yield* local.readCheckout(placement);
    if (!watch.settled(threadId)) tellProblem(threadId);
    yield* local.settleBranch(threadId, placement);
    const keyBefore = yield* Fiber.join(forgeFirst);
    if (local.gone(placement) !== null || shownOf(store, threadId) === "nothing")
      return yield* readForgeIfDue(threadId, placement);
    const key = keyOf(threadId);
    if (key && key !== keyBefore) yield* forge.readForge(threadId, placement);
  });

  /** Read the thread now; concurrent requests for one thread share one read. */
  const refresh = (threadId: string, options?: { forceRemembered?: boolean }) =>
    share(
      `thread:${threadId}`,
      refreshNow(threadId, options).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? // Interrupted only: nothing failed, so nothing is caught.
              Effect.failCause(cause as Cause.Cause<never>)
            : Effect.logWarning(`Could not read the Change of ${threadId}`, Cause.pretty(cause)),
        ),
      ),
    );

  const review = createReview({
    bb,
    store,
    sites: deps.sites,
    local,
    host: deps.host,
    share,
    invalidate,
    beginForgeRead,
    fork: deps.fork,
    now,
    deadlineMs: hostDeadlineMs,
    threadsOnChange: owners,
    threadForgeHost: placements.threadForgeHost,
    worktreeHost: deps.worktreeHost,
    paths,
    checkoutWatched: ({ hostId, path }) => store.threadsAt(hostId, path).some(watch.watched),
    placeThread,
  });
  const remembered = createRemembered({
    store,
    announce,
    forgeDue: review.forgeDue,
    readForge: review.readForge,
    projectRepo: placements.projectRepo,
    forgeHost: placements.forgeHost,
    now,
    glanceMs: GLANCE_MS,
  });

  const readForgeIfDue = forgeWhenDue({ store, local, forge, remembered });

  const { settleOwn, glanceLately } = createSettling({ store, local, readForgeIfDue, now });

  const watch = createWatch({
    store,
    host: deps.host,
    placements,
    local,
    forge: { ...forge, readIfDue: readForgeIfDue },
    refresh,
    keyOf,
    isHostWatched: review.isHostWatched,
    settledUnread: tellProblem,
    unrecorded: (threadId) => unrecorded(row(threadId)) !== undefined,
    now,
    deadlineMs: hostDeadlineMs,
  });

  const actions = createActions({
    store,
    host: deps.host,
    placements,
    startRefresh: (threadId) => Effect.asVoid(Effect.forkDetach(refresh(threadId))),
    actionDeadlineMs: deps.actionDeadlineMs,
    hostDeadlineMs,
  });

  const checkoutWork = createCheckoutWork({
    store,
    placements: { settle: placeThread },
    local,
    readForge: review.readForge,
    forgeDue: review.forgeDue,
    readLately,
    invalidate,
  });
  bindCheckoutNews({
    store,
    local,
    paths,
    review,
    checkoutWork,
    invalidate,
    fork: deps.fork,
    pathReviewsMoved: deps.pathReviewsMoved,
    checkoutRead,
    threadsMoved,
  });

  return {
    /** Threads on the Change's branch, from the store and recent reads. */
    owners,
    /** Work a card names by path or branch, on the thread's own host. */
    checkoutWork,
    /** Branches named by their checkout's path, which a card's Open review opens. */
    paths,
    /** Stored rows only: serving a read never calls a host. */
    read(keys: readonly string[]): Record<string, ThreadChange> {
      return Object.fromEntries(keys.map((threadId) => [threadId, drawn(threadId)]));
    },
    /** Each thread's compact status, from the store only. */
    status(keys: readonly string[]): Record<string, ThreadStatus> {
      return Object.fromEntries(
        keys.map((threadId) => [threadId, remembered.status(threadId, row(threadId))]),
      );
    },
    /**
     * A list row came into view: read the thread once if it has never been
     * read or its last read is older than GLANCE_MS; a thread with no
     * checkout, its last Change's pull request. No watch follows; the
     * thread's own tab keeps it live.
     */
    glance: (threadId: string) =>
      Effect.suspend(() => {
        if (watch.watched(threadId)) return Effect.void;
        const where = store.placement(threadId);
        if (where?.state === "none" && !isPreparing(where)) {
          if (
            where.reason === "This thread no longer exists." ||
            where.reason === "This thread was deleted."
          )
            return Effect.void;
          return remembered.due(threadId)
            ? refresh(threadId, { forceRemembered: false })
            : Effect.void;
        }
        return glanceLately(threadId) ?? refresh(threadId, { forceRemembered: false });
      }),
    /** Read what the thread did in a shared checkout, once that was read. */
    settleOwn,
    /** Stored checks only, by ChangeKey. */
    checks(keys: readonly ChangeKey[]) {
      return Object.fromEntries(keys.map((key) => [key, store.checks(key)]));
    },
    /**
     * One write on the thread's pull request, at the head the reader saw. A
     * merge also names the Change the reader confirmed, and is refused once
     * the thread's checkout has moved to another one, whose pull request
     * could share the number, head and base.
     */
    forgeAction: Effect.fn("forgeAction")(function* (
      threadId: string,
      action: ForgeAction,
      expected: { number: number; head: string; key?: ChangeKey | undefined },
    ) {
      const at = workingCheckout(store, threadId);
      if (!at.ok) return { status: "failed", problem: at.problem } satisfies ForgeResult;
      if (action.kind === "merge" && (!expected.key || keyOf(threadId) !== expected.key))
        return {
          status: "conflict",
          detail: "The thread moved to another branch since you looked, so nothing was merged.",
        } satisfies ForgeResult;
      const { number, head } = expected;
      return yield* forge.act(threadId, at.placement, action, { number, head });
    }),
    refresh,
    /** The thread's Change from stored rows, if its checkout and branch are known. */
    keyOf,
    /** bb deleted the thread: it works in no checkout now, and that checkout's readers are told. */
    threadDeleted: (threadId: string) => {
      remembered.forget(threadId);
      setThreadKey(threadId, null);
      store.forgetThread(threadId);
      // bb deletes threads Source Control never placed, such as hidden runs: nothing to clear.
      const where = store.placement(threadId);
      if (where === null) return;
      announce(placements.clear([threadId], "This thread was deleted."));
      // Its cards say so, though it worked in no checkout to leave: leaving one found them.
      if (where.state !== "checkout") checkoutWork.threadMoved(threadId);
    },
    // Branch selection only needs Git on this checkout's host, never a forge or other machines.
    worktreeSource: Effect.fnUntraced(function* (threadId: string) {
      const { where } = yield* placeThread(threadId);
      if (where.state !== "checkout")
        return yield* Effect.fail(new Error("This thread has no checkout."));
      yield* local.readCheckout(where.placement, { retry: true });
      const current = threadCheckout(store, threadId);
      if (!current.ok) return yield* Effect.fail(new Error(current.problem.detail));
      const { hostId, path } = current.placement;
      const { read, problem } = store.local(hostId, path);
      if (!read || problem || hostId !== where.placement.hostId || path !== where.placement.path)
        return yield* Effect.fail(
          new Error("Cannot verify the current checkout. Retry when it is available."),
        );
      return read.value;
    }),
    readPublications: Effect.fnUntraced(function* (threadId: string) {
      yield* ownWork.catchUp(threadId, true);
      yield* resolvePushes(store, threadId, (key) => review.prLinkDetail(key, threadId));
    }),
    branchChange: branchChange.bind(null, store),
    review,
    connected: placements.connected,
    /** Probe forge sites again before the next read. */
    reprobe: deps.sites.reprobe,
    /** Explicit retry: probe forge sites again and check host connectivity fresh, then read. */
    retry: (threadId: string) =>
      Effect.sync(() => {
        deps.sites.reprobe();
        const where = store.placement(threadId);
        if (where?.state === "checkout") placements.invalidateHost(where.placement.hostId);
      }).pipe(Effect.andThen(refresh(threadId))),
    ...watch,
    ...actions,
  };
}
