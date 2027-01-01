import { Clock, Effect, Exit, Fiber, Scope } from "effect";
import { attempt, call, orFail, type Work } from "./effects.ts";
import { run } from "./runtime.ts";
import { CHANGED, pause, unwrap, type Bindings, type Scope as Team } from "./native-bindings.ts";
import { contract, type Result } from "./tasks-v2-contract.ts";
import type { TasksClientV2 } from "./tasks-v2.ts";
import { ALL_STATUSES } from "./tasks-client.ts";
import { WARM_UP_PROBE_MS, warmUps, type WarmUps } from "../core/warm-up.ts";

type Page = Extract<Result<"listTasks">, { ok: true }>;
type View = Pick<Page, "items" | "snapshot" | "truncated">;
type Change = Extract<Result<"watchChanges">, { ok: true }>;
const statuses = [...ALL_STATUSES];
export const TASKS_READ_MAX = 2_000;
/** Tries of one read whose data keeps changing before it is given up. */
const READ_TRIES = 3;
type CrewPage = Extract<Result<"crewSnapshot">, { ok: true }>;
export type LinkBatch = { items: CrewPage["items"]; complete: boolean };

/** A read under way or answered, for everybody who asks the same. */
type Shared<A> = { fiber: Fiber.Fiber<A, Error> | undefined };

export const teamOf = (scope: Team) =>
  JSON.stringify([scope.repo.linearOrganizationId, scope.repo.linearTeamId]);
export const problem = (error: unknown) => (error as { cause?: { code?: string } })?.cause?.code;
const bindingFaults = new Set([
  "unauthorized",
  "scope_mismatch",
  "forbidden",
  "wrong_team",
  "invalid_state_map",
  "conflict",
  "incompatible",
  "invalid_response",
]);
const shouldInvalidateBinding = (error: unknown) => bindingFaults.has(problem(error) ?? "");
export const grantDenied = (error: unknown) => {
  const code = problem(error);
  return code === "unauthorized" || code === "scope_mismatch";
};
const isCurrent = (stamp: View["snapshot"]) => stamp.complete && stamp.freshness === "current";
const sameStamp = (a: View["snapshot"], b: View["snapshot"]) =>
  a.generation === b.generation &&
  a.revision === b.revision &&
  a.freshness === b.freshness &&
  a.complete === b.complete;
const needsReset = (change: Change, prior?: View["snapshot"]) =>
  change.kind === "reset" ||
  !prior ||
  change.snapshot.generation !== prior.generation ||
  (change.kind === "changed" && change.workflowChanged);

const consistent = (delta: Page, stamp: View["snapshot"], prior: View) =>
  delta.snapshot.revision === stamp.revision &&
  delta.snapshot.generation === stamp.generation &&
  !delta.nextCursor &&
  !delta.truncated &&
  isCurrent(delta.snapshot) &&
  isCurrent(prior.snapshot) &&
  isCurrent(stamp);

const loadPages = Effect.fnUntraced(function* (
  page: (cursor?: string) => Work<Page>,
): Effect.fn.Return<View, Error> {
  let result = yield* page();
  const snapshot = { ...result.snapshot };
  const items = [...result.items];
  while (result.nextCursor && items.length < TASKS_READ_MAX && result.items.length) {
    result = yield* page(result.nextCursor);
    if (
      snapshot.revision !== result.snapshot.revision ||
      snapshot.generation !== result.snapshot.generation
    )
      return yield* attempt(() => pause("mixed projection revisions", CHANGED));
    snapshot.complete &&= result.snapshot.complete;
    if (result.snapshot.freshness === "stale") snapshot.freshness = "stale";
    items.push(...result.items);
  }
  const truncated = result.truncated || result.nextCursor !== null;
  snapshot.complete &&= !truncated;
  return { snapshot, items: items.slice(0, TASKS_READ_MAX), truncated };
});

/**
 * One copy of each watched team's tasks, kept current while anybody watches it.
 * Everything one team's copy does runs in fibers of its own scope, so the last
 * watcher to leave ends its reads and its long poll.
 */
export function nativeSnapshots(
  client: TasksClientV2,
  bindings: Bindings,
  warm: WarmUps = warmUps(),
) {
  // Retain only the last token between checks. A gap or restart forces
  // validation again before reusing the workflow, even with no viewers.
  const resumes = new Map<string, View["snapshot"]>();
  const entries = new Map<string, ReturnType<typeof create>>();

  const readPage = (scope: Team, cursor?: string, taskIds?: string[]) =>
    call(async (signal) => {
      const filter = taskIds ? { kind: "ids", taskIds, statuses } : { kind: "team", statuses };
      const answer = await client.listTasks(
        contract.listTasks.input.parse({
          organizationId: scope.repo.linearOrganizationId,
          teamId: scope.repo.linearTeamId,
          filter,
          limit: 500,
          cursor,
        }),
        signal,
      );
      return unwrap(taskIds ? answer : warm.note(teamOf(scope), answer));
    });
  // Kept as the entry's failure, a change between two pages would show for 30 s before any task.
  const readPages = (scope: Team) =>
    Effect.retry(
      loadPages((cursor) => readPage(scope, cursor)),
      {
        times: 1,
        while: (error) => ["stale_cursor", CHANGED.code].includes(problem(error) ?? ""),
      },
    );

  function create(scope: Team) {
    const life = Scope.makeUnsafe();
    const viewers = new Set<{ scope: Team; notify: () => void }>();
    const activeScope = () => {
      for (const viewer of viewers) if (bindings.isCurrent(viewer.scope)) return viewer.scope;
      return scope;
    };
    const bound = {
      organizationId: scope.repo.linearOrganizationId,
      teamId: scope.repo.linearTeamId,
    };
    let epoch = 0;
    let view: View | undefined;
    let pending: Fiber.Fiber<View, Error> | undefined;
    let denial: { code: string } | undefined;
    let lastError: unknown;
    let reload = false;
    // Link evidence is valid only for this exact projection revision. Local
    // thread state and reports are joined anew on every ten-second tick.
    const links = new Map<string, Shared<LinkBatch>>();
    const details = new Map<string, Shared<Page["items"][number] | null>>();
    const clearDetails = () => {
      links.clear();
      details.clear();
    };
    const throwFailure = () => {
      if (denial) pause("binding unavailable", denial);
      if (lastError !== undefined) throw lastError;
      pause("Linear changed during the read", CHANGED);
    };
    const checkEpoch = (before: number) => {
      if (before !== epoch) throwFailure();
    };
    const changed = () => {
      for (const viewer of viewers) viewer.notify();
    };
    const invalidate = (dropBinding: boolean, tell = true) => {
      epoch++;
      pending = undefined;
      clearDetails();
      if (dropBinding) bindings.invalidateSnapshot(activeScope());
      reload = true;
      if (view && view.snapshot.freshness !== "stale") {
        view = { ...view, snapshot: { ...view.snapshot, freshness: "stale" } };
      }
      if (tell) changed();
    };
    const stillLoading = () => warm.loading(teamOf(scope), lastError);
    const failed = (error: unknown) => {
      const denied = grantDenied(error);
      lastError = denied ? undefined : error;
      if (denied) {
        view = undefined;
        denial = { code: problem(error)! };
      }
      // Viewers read their crew by id when told, which asks Linear. While the team still loads
      // they have nothing new to read: only the end of the wait, or fresh rows going stale, is news.
      const news = !stillLoading() || view?.snapshot.freshness === "current";
      invalidate(shouldInvalidateBinding(error), news);
    };
    /** One read for everybody who asks. It ends with the entry, not with whoever asked first. */
    const share = <A>(read: Work<A>) =>
      Effect.runSync(Effect.forkIn(read, life, { startImmediately: true }));

    const cached = <T>(
      cache: Map<string, Shared<T>>,
      limit: number,
      id: string,
      load: Work<T>,
    ): Work<T> =>
      Effect.suspend(() => {
        const previous = cache.get(id)?.fiber;
        if (previous) return Fiber.join(previous);
        const before = epoch;
        const slot: Shared<T> = { fiber: undefined };
        if (cache.size >= limit) cache.delete(cache.keys().next().value!);
        cache.set(id, slot);
        slot.fiber = share(
          load.pipe(
            Effect.tap(() =>
              attempt(() => {
                checkEpoch(before);
                if (cache.get(id) !== slot) pause("snapshot revision changed", CHANGED);
              }),
            ),
            Effect.tapError((error) =>
              Effect.sync(() => {
                if (cache.get(id) !== slot) return;
                cache.delete(id);
                if (grantDenied(error)) failed(error);
              }),
            ),
          ),
        );
        return Fiber.join(slot.fiber);
      });
    const unlessDenied = <T>(read: Work<T>) =>
      Effect.andThen(
        attempt(() => {
          if (denial) pause("binding unavailable", denial);
        }),
        read,
      );

    const watchChange = (since: string | null, waitMs: number) =>
      call(async (signal) =>
        unwrap(
          await client.watchChanges(
            contract.watchChanges.input.parse({ ...bound, since, waitMs }),
            signal,
          ),
        ),
      );
    const checkResume = Effect.gen(function* () {
      const id = teamOf(scope);
      const prior = resumes.get(id);
      if (!prior) return;
      const change = yield* watchChange(prior.revision, 0);
      resumes.delete(id);
      if (needsReset(change, prior)) bindings.invalidateSnapshot(activeScope());
    });
    const fill = checkResume.pipe(
      Effect.andThen(call(() => bindings.snapshot(activeScope()))),
      Effect.andThen(readPages(scope)),
    );
    const refresh = Effect.suspend(() => {
      if (pending) return Fiber.join(pending);
      const before = epoch;
      pending = share(
        fill.pipe(
          Effect.tap((next) =>
            attempt(() => {
              checkEpoch(before);
              if (view) clearDetails();
              view = next;
              reload = false;
              denial = undefined;
              lastError = undefined;
            }),
          ),
          Effect.tapError((error) =>
            Effect.sync(() => {
              if (before === epoch) failed(error);
            }),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              if (before === epoch) pending = undefined;
            }),
          ),
        ),
      );
      return Fiber.join(pending);
    });
    const read = Effect.suspend(() => {
      if (view) return Effect.succeed(view);
      if (denial || (reload && !pending)) return attempt(throwFailure);
      return refresh;
    });
    const reloadAll = Effect.andThen(refresh, Effect.sync(changed));

    /** Rows of the issues that changed, when they fit the view as it stands. */
    const patched = (prior: View, delta: Page, stamp: View["snapshot"], asked: number) => {
      if (!consistent(delta, stamp, prior)) return null;
      const byId = new Map(delta.items.map((t) => [t.id, t]));
      // A membership change needs the wrapper's ordering. Team pages are cache-only.
      if (delta.items.length !== asked) return null;
      if (prior.items.filter((t) => byId.has(t.id)).length !== byId.size) return null;
      return { ...prior, snapshot: stamp, items: prior.items.map((t) => byId.get(t.id) ?? t) };
    };
    const poll = Effect.fnUntraced(function* (waitMs: number) {
      // A cold fill has no revision to probe. Polling from null would force a reset. Nor has a team
      // Tasks loads again: each reset would send every viewer to read its crew, from Linear.
      if ((!view && !denial) || stillLoading()) return yield* reloadAll;
      const before = epoch;
      const change = yield* watchChange(view?.snapshot.revision ?? null, waitMs);
      yield* attempt(() => checkEpoch(before));
      const stamp = change.snapshot;
      if (change.kind === "unchanged" && !reload && view && sameStamp(stamp, view.snapshot)) return;
      if (needsReset(change, view?.snapshot)) invalidate(true);
      if (!reload && view && change.kind === "changed" && change.issueIds.length) {
        const delta = yield* readPage(scope, undefined, change.issueIds);
        yield* attempt(() => checkEpoch(before));
        const next = patched(view, delta, stamp, change.issueIds.length);
        if (next) {
          clearDetails();
          view = next;
          changed();
          return;
        }
      }
      yield* reloadAll;
    });
    const watching = Effect.gen(function* () {
      let fallback = yield* Effect.andThen(read, Effect.sync(changed)).pipe(
        Effect.as(false),
        Effect.catch(() => Effect.succeed(true)),
      );
      for (;;) {
        if (fallback) yield* Effect.sleep(stillLoading() ? WARM_UP_PROBE_MS : 30_000);
        const start = yield* Clock.currentTimeMillis;
        const before = epoch;
        fallback = yield* orFail(poll(fallback ? 0 : 7000)).pipe(
          Effect.as(false),
          Effect.catch((error) =>
            Effect.sync(() => {
              if (before === epoch) failed(error);
              return true;
            }),
          ),
        );
        // Bound immediate unchanged replies from a restarting wrapper.
        if (!fallback && (yield* Clock.currentTimeMillis) - start < 25) yield* Effect.sleep(25);
      }
    });
    return {
      read: () => run(read),
      crew: (ids: string[], load: (signal: AbortSignal) => Promise<LinkBatch>) =>
        run(unlessDenied(cached(links, 64, JSON.stringify(ids), call(load)))),
      detail: (taskId: string) =>
        run(
          unlessDenied(
            cached(
              details,
              256,
              taskId,
              call(async (signal) => {
                const { teamId, organizationId } = await bindings.snapshot(activeScope());
                const result = await client.getTask(
                  contract.getTask.input.parse({
                    teamId,
                    organizationId,
                    taskId,
                    consistency: "snapshot",
                  }),
                  signal,
                );
                // Confirmed absence lasts exactly as long as a positive snapshot read.
                return !result.ok && result.error.code === "not_found" ? null : unwrap(result).task;
              }),
            ),
          ),
        ),
      viewers,
      start: () => void share(watching),
      stop: () => void Effect.runFork(Scope.close(life, Exit.void)),
      peek: () => view,
      unavailable: () => Boolean(denial),
    };
  }

  /**
   * Run `read` against the scope's watched data, or none, and again when that
   * data changed under it.
   */
  const reread = <T>(
    scope: Team,
    read: (entry: ReturnType<typeof create> | undefined) => Promise<T>,
  ): Promise<T> =>
    run(
      Effect.retry(
        call(() => read(entries.get(teamOf(scope)))),
        { times: READ_TRIES - 1, while: (error) => problem(error) === CHANGED.code },
      ),
    );

  function leave(scope: Team, entry: ReturnType<typeof create>) {
    entries.delete(teamOf(scope));
    entry.stop();
    const stamp = entry.peek()?.snapshot;
    if (stamp?.freshness === "current" && resumes.size < 128) resumes.set(teamOf(scope), stamp);
    else if (entry.unavailable()) bindings.invalidateSnapshot(scope);
    else bindings.dropWatched(scope);
  }

  return {
    reread,
    watch(scope: Team, signal: AbortSignal, notify: () => void) {
      if (signal.aborted) return;
      const id = teamOf(scope);
      const entry = entries.get(id) ?? create(scope);
      const viewer = { scope, notify };
      entry.viewers.add(viewer);
      signal.addEventListener(
        "abort",
        () => {
          entry.viewers.delete(viewer);
          if (!entry.viewers.size) leave(scope, entry);
        },
        { once: true },
      );
      if (!entries.has(id)) {
        entries.set(id, entry);
        entry.start();
      }
    },
    active: (scope: Team) => entries.get(teamOf(scope)),
    read: (scope: Team) =>
      reread(scope, async (existing) => {
        if (existing) return existing.read();
        try {
          await bindings.validate(scope);
          return await run(readPages(scope));
        } catch (error) {
          if (shouldInvalidateBinding(error)) bindings.invalidateSnapshot(scope);
          throw error;
        }
      }),
  };
}
