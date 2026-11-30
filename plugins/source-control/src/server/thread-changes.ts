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
import {
  changeKeyForBranch,
  EMPTY_FACET,
  findBranch,
  type ForgeAction,
  type ForgeResult,
  type Placement,
  type ThreadChange,
} from "../core/change.ts";
import { changeThreadsTag, checkoutThreadsTag, parsePathChangeKey } from "../core/checkout-work.ts";
import { changeTag, guideTag, threadTag, type ChangeKey } from "../core/ids.ts";
import type { ThreadStatus } from "../core/status.ts";
import { createActions } from "./actions.ts";
import { createPathChanges, type PathChanges } from "./path-changes.ts";
import { createCheckoutWork } from "./checkout-work.ts";
import { createForgePublisher, createForgeReads } from "./forge-read.ts";
import type { ForgeSites } from "./forge-sites.ts";
import { HOST_DEADLINE_MS, type HostCalls } from "./host-calls.ts";
import { createLocalReads, type LocalReads, type ThreadBranchLookup } from "./local-read.ts";
import { checkoutId, createPlacements, type ThreadMove } from "./placement.ts";
import { createRemembered } from "./remembered.ts";
import { rowsOf } from "./review-sources.ts";
import { boundedCache } from "./bounded-cache.ts";
import { createReview, type CheckoutNews } from "./review.ts";
import { localMatch } from "./review-change.ts";
import type { Share } from "./shared.ts";
import type { Store } from "./store.ts";
import type { WorktreeHost } from "./worktree-host.ts";
import { createWatch } from "./watch.ts";

/** Checkouts whose count of told reads is kept; the oldest is forgotten past it. */
const TOLD_MAX = 256;

/** A row read from another surface is read again once it is this old. */
export const GLANCE_MS = 5 * 60_000;

export type ThreadChangesDeps = {
  bb: BbPluginApi;
  store: Store;
  sites: ForgeSites;
  host: HostCalls;
  branches: ThreadBranchLookup;
  share: Share;
  now: () => number;
  /** True once the plugin instance is going away: nothing is announced after. */
  disposed: () => boolean;
  actionDeadlineMs: number;
  /** How long a host read may take before the host counts as offline. */
  hostDeadlineMs?: number;
  /** Runs work no caller waits for. */
  fork: (work: Effect.Effect<void>) => void;
  /** Where a new worktree goes when no checkout has the Change. */
  worktreeHost: WorktreeHost;
  /** A read of the checkout of these open path reviews, or a thread arriving there. */
  pathReviewsMoved?: (keys: readonly ChangeKey[]) => void;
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
 * listing the checkout, every reader of it hears, through the same fan-out
 * as a read; an arrival with a path review open reads the checkout first,
 * so that review's guide starts from what the checkout holds.
 */
function tellThreadsMoved(readers: {
  invalidate: (tags: readonly string[]) => void;
  checkoutRead: (hostId: string, path: string, why: CheckoutNews) => void;
  checkoutWork: { threadMoved(threadId: string): void };
  /** The trays offering the threads that work at the checkout. */
  trayTags: (hostId: string, path: string) => string[];
  /** The host's path Changes, but the checkout's own, which its fan-out tells. */
  hostPathTags: (hostId: string, except: string | null) => string[];
  /** Reads the checkout, then tells its readers unless the read did; false when nothing waits on it. */
  readThenTell: (placement: Placement) => boolean;
}) {
  return ({ threadId, placement, arrived, listing, hostListing }: ThreadMove) => {
    const { hostId, path } = placement;
    readers.invalidate([
      ...readers.trayTags(hostId, path),
      ...(hostListing ? readers.hostPathTags(hostId, listing ? path : null) : []),
    ]);
    readers.checkoutWork.threadMoved(threadId);
    if (!listing) return;
    if (arrived && readers.readThenTell(placement)) return;
    readers.checkoutRead(hostId, path, arrived ? "arrived" : "threads");
  };
}

/** One checkout read, told to each of its readers in turn. */
function tellEach(
  readers: readonly { checkoutRead(hostId: string, path: string, why: CheckoutNews): void }[],
) {
  return (hostId: string, path: string, why: CheckoutNews = "read") => {
    for (const reader of readers) reader.checkoutRead(hostId, path, why);
  };
}

/**
 * The path reviews open on a checkout, told it was read or a thread arrived:
 * one a thread works in now starts the listed Change's guide, if it has none.
 */
function openPathReviews(
  paths: { openAt(hostId: string, path: string): ChangeKey[] },
  pathReviewsMoved: ((keys: readonly ChangeKey[]) => void) | undefined,
) {
  return {
    checkoutRead(hostId: string, path: string, why: CheckoutNews = "read") {
      // A thread leaving starts nothing.
      if (why === "threads") return;
      const open = paths.openAt(hostId, path);
      if (open.length > 0) pathReviewsMoved?.(open);
    },
  };
}

/**
 * Binds a checkout's news to its readers. A read, or bb starting or
 * stopping listing it, tells every reader: its lists, its Changes, path
 * reviews and the cards naming it. Each move of a thread also tells the
 * trays offering threads there and the thread's own cards.
 */
function bindCheckoutNews(deps: {
  store: Store;
  local: Pick<LocalReads, "readCheckout">;
  paths: Pick<PathChanges, "openAt" | "keysOn">;
  review: { checkoutRead(hostId: string, path: string, why: CheckoutNews): void };
  checkoutWork: {
    checkoutRead(hostId: string, path: string): void;
    threadMoved(threadId: string): void;
  };
  invalidate: (tags: readonly string[]) => void;
  fork: (work: Effect.Effect<void>) => void;
  pathReviewsMoved: ((keys: readonly ChangeKey[]) => void) | undefined;
  checkoutRead: ReturnType<typeof relay<[hostId: string, path: string, why?: CheckoutNews]>>;
  threadsMoved: ReturnType<typeof relay<[move: ThreadMove]>>;
}) {
  const { store, paths, checkoutRead } = deps;
  const fanOut = tellEach([
    deps.review,
    deps.checkoutWork,
    openPathReviews(paths, deps.pathReviewsMoved),
  ]);
  /** How often each checkout's readers were told, so a read that told them is not told again. */
  const told = boundedCache<string, number>(TOLD_MAX);
  checkoutRead.bind((hostId, path, why = "read") => {
    const id = checkoutId({ hostId, path });
    told.set(id, (told.get(id) ?? 0) + 1);
    fanOut(hostId, path, why);
  });
  deps.threadsMoved.bind(
    tellThreadsMoved({
      invalidate: deps.invalidate,
      checkoutRead: checkoutRead.call,
      checkoutWork: deps.checkoutWork,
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
        const before = told.get(id) ?? 0;
        deps.fork(
          deps.local.readCheckout(placement).pipe(
            Effect.exit,
            Effect.andThen(
              Effect.sync(() => {
                // A read that moved anything told every reader already.
                if ((told.get(id) ?? 0) === before) checkoutRead.call(hostId, path, "arrived");
              }),
            ),
          ),
        );
        return true;
      },
    }),
  );
}

export function createThreadChanges(deps: ThreadChangesDeps) {
  const { bb, store, now, share, hostDeadlineMs = HOST_DEADLINE_MS } = deps;
  /** The threads each ChangeKey was last shown for, so a pull request read reaches all of them. */
  const keyThreads = new Map<ChangeKey, Set<string>>();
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

  /** The thread's Change from the store alone. */
  function row(threadId: string): ThreadChange {
    const where = store.placement(threadId);
    if (!where) return { state: "pending" };
    if (where.state === "none") return where;
    const { placement } = where;
    const local = store.local(placement.hostId, placement.path);
    const branchName = store.branch(threadId);
    const workspace = local.read?.value ?? null;
    const branch = workspace ? findBranch(workspace, branchName) : null;
    const key =
      workspace && branch ? changeKeyForBranch(placement.hostId, workspace, branch) : null;
    if (key) {
      const threads = keyThreads.get(key) ?? new Set<string>();
      threads.add(threadId);
      keyThreads.set(key, threads);
    }
    return {
      state: "checkout",
      placement,
      readAsGit: store.readAs(placement.hostId, placement.path) === "git",
      branch: branch ? branchName : null,
      key,
      local,
      forge: key ? store.forge(key, placement.hostId) : EMPTY_FACET,
    };
  }

  const keyOf = (threadId: string): ChangeKey | null => {
    const current = row(threadId);
    return current.state === "checkout" ? current.key : null;
  };

  const invalidate = (tags: readonly string[]) => {
    if (!deps.disposed()) bb.rpc.experimental_invalidate(tags);
  };
  const owners = (key: ChangeKey): string[] =>
    threadsOnChange(store, key, keyThreads.get(key), keyOf);
  // Bound once the review page's reads exist; a checkout read, or a thread
  // arriving or leaving, reaches the checkout's readers through them.
  const checkoutRead = relay<[hostId: string, path: string, why?: CheckoutNews]>(deps.disposed);
  const threadsMoved = relay<[move: ThreadMove]>(deps.disposed);
  const placements = createPlacements({ bb, store, now, threadsMoved: threadsMoved.call });
  const local = createLocalReads({
    store,
    host: deps.host,
    placements,
    branches: deps.branches,
    share,
    announce,
    checkoutRead: checkoutRead.call,
    now,
    deadlineMs: hostDeadlineMs,
  });
  const paths = createPathChanges({ store, local });
  const beginForgeRead = createForgePublisher({
    store,
    invalidate,
    forgeChanged: (key, threadId) =>
      announce(threadId ? [threadId, ...showing(key)] : showing(key)),
    hostProblemChanged: (key, hostId, requester) => {
      const threads = showing(key).filter((threadId) => {
        const placement = store.placement(threadId);
        return (
          (placement?.state === "checkout"
            ? placement.placement.hostId
            : store.lastChange(threadId)?.host.hostId) === hostId
        );
      });
      announce(requester ? [requester, ...threads] : threads);
    },
    forgeRead: (key) => review.items.settleIfBehind(key),
    now,
  });
  const forge = createForgeReads({ store, sites: deps.sites, share, beginForgeRead, now });

  /** Local and forge together; the forge again if the local read moved the Change. */
  const refreshNow = Effect.fn("refreshThread")(function* (threadId: string) {
    const { where, changed, environment } = yield* placements.settle(threadId);
    if (changed) announce([threadId]);
    if (where.state === "none") return yield* remembered.read(threadId, environment);
    const { placement } = where;
    // GitHub's answer does not wait for a slow or sleeping host.
    const forgeFirst = yield* Effect.forkChild(forge.readForge(threadId, placement));
    yield* local.readCheckout(placement);
    yield* local.settleBranch(threadId, placement);
    const keyBefore = yield* Fiber.join(forgeFirst);
    const key = keyOf(threadId);
    if (key && key !== keyBefore) yield* forge.readForge(threadId, placement);
  });

  /** Read the thread now; concurrent requests for one thread share one read. */
  const refresh = (threadId: string) =>
    share(
      `thread:${threadId}`,
      refreshNow(threadId).pipe(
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

  const watch = createWatch({
    store,
    host: deps.host,
    placements,
    local,
    forge,
    refresh,
    keyOf,
    now,
    deadlineMs: hostDeadlineMs,
  });

  const actions = createActions({
    store,
    host: deps.host,
    placements,
    startRefresh: (threadId) => Effect.asVoid(Effect.forkDetach(refresh(threadId))),
    refresh,
    renamed: deps.branches.renamed.bind(deps.branches),
    announce,
    actionDeadlineMs: deps.actionDeadlineMs,
    hostDeadlineMs,
  });

  const checkoutWork = createCheckoutWork({
    store,
    placements,
    local,
    readForge: review.readForge,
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
      return Object.fromEntries(keys.map((threadId) => [threadId, row(threadId)]));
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
        if (where?.state === "none")
          return remembered.due(threadId) ? refresh(threadId) : Effect.void;
        const readAt =
          where?.state === "checkout"
            ? store.local(where.placement.hostId, where.placement.path).read?.at
            : undefined;
        return readAt !== undefined && now() - readAt < GLANCE_MS ? Effect.void : refresh(threadId);
      }),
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
      const where = store.placement(threadId);
      if (where?.state !== "checkout")
        return {
          status: "failed",
          problem: { kind: "moved", detail: "This thread has no checkout." },
        } satisfies ForgeResult;
      if (action.kind === "merge" && (!expected.key || keyOf(threadId) !== expected.key))
        return {
          status: "conflict",
          detail: "The thread moved to another branch since you looked, so nothing was merged.",
        } satisfies ForgeResult;
      const { number, head } = expected;
      return yield* forge.act(threadId, where.placement, action, { number, head });
    }),
    refresh,
    /** The thread's Change from stored rows, if its checkout and branch are known. */
    keyOf,
    /** bb deleted the thread: it works in no checkout now, and that checkout's readers are told. */
    threadDeleted: (threadId: string) => {
      // bb deletes threads Source Control never placed, such as hidden runs: nothing to clear.
      if (store.placement(threadId) === null) return;
      announce(placements.clear([threadId], "This thread was deleted."));
      // Its cards say so, though it worked in no checkout to leave.
      checkoutWork.threadMoved(threadId);
    },
    branchChange: branchChange.bind(null, store),
    review,
    /** Probe forge sites again before the next read. */
    reprobe: deps.sites.reprobe,
    /** Explicit retry: probe forge sites again, then read. Background refreshes use `refresh`. */
    retry: (threadId: string) =>
      Effect.sync(() => deps.sites.reprobe()).pipe(Effect.andThen(refresh(threadId))),
    ...watch,
    ...actions,
  };
}
