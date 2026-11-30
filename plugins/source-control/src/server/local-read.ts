/**
 * The local facet: each checkout read from its own host, once for every
 * thread on it, and which of the checkout's branches is each thread's. Knows
 * the host's workspace read and GitButler's branch naming; nothing about
 * GitHub.
 */
import { Effect } from "effect";
import {
  branchesOf,
  failed,
  findBranch,
  succeeded,
  type Facet,
  type Placement,
  type Problem,
  type WorkspaceValue,
} from "../core/change.ts";
import { boundedCache } from "./bounded-cache.ts";
import { callProblem, failureProblem, hostCall, offline, type HostCalls } from "./host-calls.ts";
import { checkoutId, type Placements } from "./placement.ts";
import type { Share } from "./shared.ts";
import type { Store } from "./store.ts";

/** Which branch of a shared GitButler checkout a thread works on. */
export type ThreadBranchLookup = {
  branchOf(
    threadId: string,
    place: { environmentId: string; path: string },
  ): Promise<string | null>;
  /** After a turn: reads the thread's new commands; returns every thread whose answer may have moved. */
  turnEnded(threadId: string, place: { environmentId: string; path: string }): Promise<string[]>;
  /** A rename made from the tab: the thread's branch follows it. */
  renamed(
    threadId: string,
    place: { environmentId: string; path: string },
    from: string,
    to: string,
  ): Promise<void>;
};

/**
 * What this server lifetime's last read of a checkout found. A stored read
 * from an earlier lifetime is not a check: the checkout may have gone since.
 */
export type CheckoutSeen = "read" | "not-git" | "detached";

/** Why a checkout whose last read found no repository, or no branch checked out, shows nothing; null otherwise. */
export function goneReason(found: CheckoutSeen | null, placement: Placement): string | null {
  const where = `${placement.path} on ${placement.hostName}`;
  if (found === "not-git") return `No git repository bb can read at ${where}.`;
  if (found === "detached") return `${where} has no branch checked out.`;
  return null;
}

/** Checkouts whose last finding is kept; the oldest is read again past it. */
const SEEN_MAX = 1024;

export function createLocalReads(deps: {
  store: Store;
  host: HostCalls;
  placements: Placements;
  branches: ThreadBranchLookup;
  share: Share;
  announce: (threadIds: Iterable<string>) => void;
  /**
   * A read found the checkout changed: its value, its problem, or whether
   * it is a repository with a branch checked out. Every reader of it is told.
   */
  checkoutRead?: (hostId: string, path: string) => void;
  now: () => number;
  deadlineMs: number;
}) {
  const { store, placements, announce } = deps;
  /** What the last read of each checkout found this lifetime, by `checkoutId`, oldest first. */
  const seen = boundedCache<string, CheckoutSeen>(SEEN_MAX);
  /** Records what a read found; whether that differs from the last read's finding. */
  const see = (id: string, found: CheckoutSeen): boolean => {
    const was = seen.get(id);
    seen.set(id, found);
    return was !== found;
  };

  /**
   * Read one checkout for every thread on it, unless its host is known to be
   * away; whether the read moved anything, and so told the checkout's readers.
   */
  const readCheckout = (placement: Placement) =>
    deps.share(
      `checkout:${checkoutId(placement)}`,
      Effect.gen(function* () {
        const { hostId, path } = placement;
        const id = checkoutId(placement);
        const previous = store.local(hostId, path);
        const threads = store.threadsAt(hostId, path);
        let next: Facet<WorkspaceValue>;
        // A read that fails says nothing new about what is there.
        let found: CheckoutSeen = seen.get(id) ?? "read";
        if (!(yield* placements.connected(hostId))) {
          next = failed(previous, offline(placement));
        } else {
          const started = deps.now();
          const answer = yield* hostCall(deps.deadlineMs, (options) =>
            deps.host.workspace(hostId, { path, readAs: store.readAs(hostId, path) }, options),
          ).pipe(Effect.result);
          if (answer._tag === "Failure") {
            const stillConnected = yield* placements.connected(hostId);
            const problem = callProblem(placement, answer.failure, stillConnected, deps.deadlineMs);
            // Once as the checkout turns slow, not on every watched re-read while it stays so.
            if (problem.kind === "host-slow" && previous.problem?.kind !== "host-slow")
              yield* Effect.logWarning(
                `Reading ${path} on ${placement.hostName} took ${deps.now() - started} ms, ` +
                  `past its ${deps.deadlineMs} ms deadline, with the host connected: ` +
                  `keeping its last read.`,
              );
            next = failed(previous, problem);
          } else if (!answer.success.ok) {
            next = failed(previous, failureProblem(placement, answer.success.error));
          } else if (answer.success.value.state === "workspace") {
            next = succeeded(answer.success.value.value, deps.now());
            found = "read";
          } else {
            const notGit = answer.success.value.state === "not-git";
            const reason = notGit
              ? "This thread's checkout is not a git repository."
              : "This thread's checkout has no branch checked out.";
            announce(placements.clear(threads, reason));
            const moved = see(id, notGit ? "not-git" : "detached");
            if (moved) deps.checkoutRead?.(hostId, path);
            return moved;
          }
        }
        const foundMoved = see(id, found);
        const changed = store.setLocal(hostId, path, next);
        if (changed) announce(threads);
        if (changed || foundMoved) deps.checkoutRead?.(hostId, path);
        return changed || foundMoved;
      }),
    );

  /** The thread's branch as last read: the checked-out one, or the one a GitButler thread named. */
  const settleBranch = Effect.fnUntraced(function* (threadId: string, placement: Placement) {
    const workspace = store.local(placement.hostId, placement.path).read?.value;
    if (!workspace) return;
    let branch: string | null = workspace.checkedOut;
    if (workspace.provider === "gitbutler") {
      const named = yield* Effect.tryPromise(() =>
        deps.branches.branchOf(threadId, {
          environmentId: placement.environmentId,
          path: placement.path,
        }),
      ).pipe(Effect.orElseSucceed(() => null));
      const all = branchesOf(workspace);
      branch =
        named && findBranch(workspace, named)
          ? named
          : all.length === 1
            ? all[0]!.branch.name
            : null;
    }
    if (store.setBranch(threadId, branch)) announce([threadId]);
  });

  /** A turn ended: the threads whose GitButler branch it may have moved. */
  const turnEnded = (threadId: string, placement: Placement) =>
    Effect.tryPromise(() =>
      deps.branches.turnEnded(threadId, {
        environmentId: placement.environmentId,
        path: placement.path,
      }),
    );

  /**
   * Another read of the checkout's host found it gone or too slow: the
   * checkout is marked so at once, keeping its last read, so the review page
   * moves to the forge's copy without waiting for the next checkout read.
   */
  const unreachable = (placement: Placement, problem: Problem) =>
    Effect.gen(function* () {
      const { hostId, path } = placement;
      const previous = store.local(hostId, path);
      if (problem.kind === "host-slow" && previous.problem?.kind !== "host-slow")
        yield* Effect.logWarning(
          `A read of ${path} on ${placement.hostName} ran past its ${problem.seconds} s ` +
            `deadline, with the host connected: keeping the checkout's last read.`,
        );
      if (!store.setLocal(hostId, path, failed(previous, problem))) return;
      announce(store.threadsAt(hostId, path));
      deps.checkoutRead?.(hostId, path);
    });

  return {
    readCheckout,
    /** What this lifetime's last read of the checkout found; null before its first read. */
    seen: (placement: Placement): CheckoutSeen | null => seen.get(checkoutId(placement)) ?? null,
    settleBranch,
    turnEnded,
    unreachable,
  };
}

export type LocalReads = ReturnType<typeof createLocalReads>;
