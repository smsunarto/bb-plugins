/**
 * Where each thread's checkout is: resolved from the thread's environment
 * through bb, never by listing hosts, and stored so every read can be served
 * without asking bb again. Knows bb's threads and hosts; nothing about git.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Effect } from "effect";
import type { Placement } from "../core/change.ts";
import { githubRepo, type Repo } from "../core/ids.ts";
import { isSharedCheckout } from "../core/shared-checkout.ts";
import { boundedCache } from "./bounded-cache.ts";
import type { ForgeHost } from "./forge-sites.ts";
import { HOST_REMOVED, type Store, type ThreadPlacement } from "./store.ts";

/** How long a host lookup result is reused before asking bb again. */
export const HOST_LOOKUP_TTL_MS = 5_000;
const HOST_CACHE_MAX = 256;
const PROJECT_REPO_MAX = 512;
const THREAD_GONE = Symbol("thread gone");
/** A new thread, before bb has made its environment. */
const THREAD_STARTING = Symbol("thread starting");

/** What bb keeps of a thread's environment after its worktree goes. */
export type RecordedEnvironment = { branchName: string; hostId: string; projectId: string };

export const checkoutId = (placement: { hostId: string; path: string }) =>
  `${placement.hostId}\0${placement.path}`;

/** A thread arrived at a checkout or left it. */
export type ThreadMove = {
  threadId: string;
  placement: Placement;
  arrived: boolean;
  /**
   * Whether the checkout's threads went from none to one or from one to
   * none: only then does bb start or stop listing the checkout.
   */
  listing: boolean;
  /**
   * Whether the host's threads went from none to one or from one to none:
   * a path Change on the host is reachable only while a thread works there.
   */
  hostListing: boolean;
};

const GONE = Symbol("host gone");
/** An environment bb is still setting up. */
const PREPARING: ReadonlySet<string> = new Set(["creating", "provisioning"]);

/** The SDK's `BbHttpError` carries the HTTP status: 404 is bb's not-found error. */
export function isNotFound(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && typeof current === "object" && current !== null; depth += 1) {
    if ("status" in current && (current as { status?: unknown }).status === 404) return true;
    current = "cause" in current ? (current as { cause?: unknown }).cause : null;
  }
  return false;
}

export function createPlacements(deps: {
  bb: BbPluginApi;
  store: Store;
  now: () => number;
  /**
   * A thread arrived at a checkout or left it, as `settle` or `clear` stored
   * it. Called synchronously once the store holds every move of the call.
   */
  threadsMoved?: (move: ThreadMove) => void;
}) {
  const { bb, store } = deps;
  const checkoutOf = (where: ThreadPlacement | null) =>
    where?.state === "checkout" ? where.placement : null;
  /** Store the thread's placement; collects the moves `tellMoved` reports. */
  const place = (threadId: string, where: ThreadPlacement, moves: ThreadMove[]) => {
    const before = checkoutOf(store.placement(threadId));
    const changed = store.setPlacement(threadId, where, deps.now());
    const after = checkoutOf(where);
    if (before?.hostId === after?.hostId && before?.path === after?.path) return changed;
    const move = (placement: Placement, arrived: boolean, other: Placement | null) => {
      const here = store.threadsAt(placement.hostId, placement.path).length;
      const onHost = store.checkouts().filter((each) => each.hostId === placement.hostId).length;
      const first = arrived ? 1 : 0;
      const listing = here === first;
      moves.push({
        threadId,
        placement,
        arrived,
        listing,
        // The host's only thread, at its only checkout, and not a move within the host.
        hostListing: listing && onHost === first && other?.hostId !== placement.hostId,
      });
    };
    if (before) move(before, false, after);
    if (after) move(after, true, before);
    return changed;
  };
  const tellMoved = (moves: readonly ThreadMove[]) => {
    for (const move of moves) deps.threadsMoved?.(move);
  };
  const names = boundedCache<string, string>(HOST_CACHE_MAX);
  type HostRecord = Awaited<ReturnType<BbPluginApi["sdk"]["hosts"]["get"]>>;
  type LookupEntry = { value: HostRecord | typeof GONE; at: number };
  const hostCache = boundedCache<string, LookupEntry>(HOST_CACHE_MAX);
  const hostInflight = new Map<string, Promise<HostRecord | typeof GONE | null>>();

  const recordName = (hostId: string, record: HostRecord | null): string => {
    if (record?.name) {
      names.set(hostId, record.name);
      return record.name;
    }
    return names.get(hostId) ?? hostId;
  };

  /**
   * The host's record; `GONE` when bb answers that it has no such machine;
   * null when bb did not answer. Cached briefly and coalesced across callers.
   */
  const lookup = (hostId: string, options: { fresh?: boolean } = {}) =>
    Effect.suspend(() => {
      if (!options.fresh) {
        const cached = hostCache.get(hostId);
        if (cached && deps.now() - cached.at < HOST_LOOKUP_TTL_MS) {
          return Effect.succeed(cached.value);
        }
      }
      let inflight = options.fresh ? undefined : hostInflight.get(hostId);
      if (!inflight) {
        const work = bb.sdk.hosts
          .get({ hostId })
          .then(
            (record): HostRecord | typeof GONE => record,
            (error: unknown) => (isNotFound(error) ? GONE : null),
          )
          .then((result) => {
            if (result !== null) {
              hostCache.set(hostId, { value: result, at: deps.now() });
              if (result !== GONE && result.name) names.set(hostId, result.name);
            }
            if (hostInflight.get(hostId) === work) hostInflight.delete(hostId);
            return result;
          });
        hostInflight.set(hostId, work);
        inflight = work;
      }
      return Effect.callback<HostRecord | typeof GONE | null>((resume) => {
        let active = true;
        void inflight.then((value) => {
          if (active) resume(Effect.succeed(value));
          return undefined;
        });
        return Effect.sync(() => {
          active = false;
        });
      });
    });
  const host = (hostId: string, options?: { fresh?: boolean }) =>
    lookup(hostId, options).pipe(Effect.map((record) => (record === GONE ? null : record)));

  /**
   * Whether bb has the host connected now. Unknown counts as connected, so a
   * dead connection bb has not noticed yet reads as slow, not offline.
   */
  const connected = (hostId: string, options?: { fresh?: boolean }) =>
    host(hostId, options).pipe(Effect.map((record) => record?.status !== "disconnected"));

  /** Drops any cached lookup for a host (e.g. when removed or forgotten). */
  const invalidateHost = (hostId: string) => {
    hostCache.delete(hostId);
    hostInflight.delete(hostId);
  };
  const unsubscribeHostForgotten = store.onHostForgotten?.(invalidateHost);
  bb.onDispose?.(() => unsubscribeHostForgotten?.());

  /** Where an environment's checkout is, or why it has none. */
  const placementOf = Effect.fnUntraced(function* (environment: {
    id: string;
    hostId: string;
    path: string | null;
    status: string;
    managed: boolean;
    environmentProviderId: string | null;
  }) {
    if (PREPARING.has(environment.status))
      return {
        state: "none",
        reason: `This thread's environment is ${environment.status}.`,
        preparing: true,
      } as const;
    if (!environment.path)
      return {
        state: "none",
        reason: "This thread's environment has no workspace path yet.",
      } as const;
    if (environment.status !== "ready")
      return {
        state: "none",
        reason: `This thread's environment is ${environment.status}.`,
      } as const;
    // bb keeps a removed machine's environments pointing at it: the machine is what says it is gone.
    const record = yield* lookup(environment.hostId);
    if (record === GONE) return { state: "none", reason: HOST_REMOVED } as const;
    const hostName = recordName(environment.hostId, record);
    const placement: Placement = {
      hostId: environment.hostId,
      hostName,
      path: environment.path,
      environmentId: environment.id,
    };
    return { state: "checkout", placement, shared: isSharedCheckout(environment) } as const;
  });

  const threadEnvironment = (threadId: string) =>
    Effect.tryPromise(() => bb.sdk.threads.get({ threadId, include: "environment" })).pipe(
      Effect.map(
        (thread) =>
          ("environment" in thread ? thread.environment : null) ??
          (thread.status === "starting" ? THREAD_STARTING : null),
      ),
      Effect.catch((error) =>
        isNotFound(error) ? Effect.succeed(THREAD_GONE) : Effect.fail(error),
      ),
    );

  /** Where the thread's checkout is now, and what bb recorded of its environment. */
  const resolveThread = Effect.fn("resolvePlacement")(function* (threadId: string) {
    const environment = yield* threadEnvironment(threadId);
    if (environment === THREAD_GONE)
      return {
        where: { state: "none", reason: "This thread no longer exists." } as const,
        environment: null,
      };
    if (environment === THREAD_STARTING)
      return {
        where: { state: "none", reason: "This thread is starting.", preparing: true } as const,
        environment: null,
      };
    if (!environment)
      return {
        where: { state: "none", reason: "This thread has no project environment." } as const,
        environment: null,
      };
    // bb keeps the branch, host and project after it removes the worktree.
    const recorded: RecordedEnvironment | null = environment.branchName
      ? {
          branchName: environment.branchName,
          hostId: environment.hostId,
          projectId: environment.projectId,
        }
      : null;
    return { where: yield* placementOf(environment), environment: recorded };
  });

  /** Where the thread's checkout is now. */
  const resolve = (threadId: string) =>
    resolveThread(threadId).pipe(Effect.map((resolved) => resolved.where));

  /** Where an environment's checkout is now, by its id. */
  const forEnvironment = Effect.fn("environmentPlacement")(function* (environmentId: string) {
    const environment = yield* Effect.tryPromise(() => bb.sdk.environments.get({ environmentId }));
    return yield* placementOf(environment);
  });

  /** Each project's GitHub repository, from its remote; null for none. Remotes rarely move. */
  const repos = boundedCache<string, Repo | null>(PROJECT_REPO_MAX);
  const projectRepo = (projectId: string) =>
    Effect.suspend(() => {
      if (repos.has(projectId)) return Effect.succeed(repos.get(projectId) ?? null);
      return Effect.tryPromise(() => bb.sdk.projects.get({ projectId })).pipe(
        Effect.map((project) => githubRepo(project.gitRemoteUrl ?? null)),
        Effect.tap((repo) => Effect.sync(() => repos.set(projectId, repo))),
        // A failed lookup has not established that the project lacks a GitHub remote.
        Effect.orElseSucceed(() => undefined),
      );
    });

  return {
    connected,
    invalidateHost,
    resolve,
    projectRepo,
    /** A host as a forge read names it: bb's name for it, else its id. */
    forgeHost: (hostId: string) =>
      host(hostId).pipe(
        Effect.map((record): ForgeHost => ({
          hostId,
          hostName: recordName(hostId, record),
        })),
      ),
    /** A PR lookup needs the selected machine, even before its checkout is ready. */
    threadForgeHost: Effect.fnUntraced(
      function* (threadId: string) {
        const environment = yield* threadEnvironment(threadId);
        if (!environment || typeof environment === "symbol") return null;
        const { hostId } = environment;
        const record = yield* lookup(hostId);
        if (record === GONE) return null;
        return {
          hostId,
          hostName: recordName(hostId, record),
        } satisfies ForgeHost;
      },
      (effect) =>
        effect.pipe(
          Effect.timeout("2 seconds"),
          Effect.orElseSucceed(() => null),
        ),
    ),
    forEnvironment,
    /**
     * Resolve and store the thread's placement; `changed` when the stored one
     * moved. `environment` is what bb recorded of the thread's environment.
     */
    settle: Effect.fnUntraced(function* (threadId: string) {
      const resolved = yield* resolveThread(threadId);
      const where: ThreadPlacement = resolved.where;
      const moves: ThreadMove[] = [];
      const changed = place(threadId, where, moves);
      tellMoved(moves);
      return { where, environment: resolved.environment, changed };
    }),
    /** Mark threads as having no checkout, for `reason`; returns those that moved. */
    clear(threadIds: readonly string[], reason: string): string[] {
      const moves: ThreadMove[] = [];
      const cleared = threadIds.filter((threadId) =>
        place(threadId, { state: "none", reason }, moves),
      );
      tellMoved(moves);
      return cleared;
    },
  };
}

export type Placements = ReturnType<typeof createPlacements>;
