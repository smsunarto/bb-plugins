import { sleep } from "./deadline.ts";
import { CHANGED, pause, unwrap, type Bindings, type Scope } from "./native-bindings.ts";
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

export const teamOf = (scope: Scope) =>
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

async function loadPages(page: (cursor?: string) => Promise<Page>): Promise<View> {
  let result = await page();
  const snapshot = { ...result.snapshot };
  const items = [...result.items];
  while (result.nextCursor && items.length < TASKS_READ_MAX && result.items.length) {
    result = await page(result.nextCursor);
    if (
      snapshot.revision !== result.snapshot.revision ||
      snapshot.generation !== result.snapshot.generation
    )
      pause("mixed projection revisions", CHANGED);
    snapshot.complete &&= result.snapshot.complete;
    if (result.snapshot.freshness === "stale") snapshot.freshness = "stale";
    items.push(...result.items);
  }
  const truncated = result.truncated || result.nextCursor !== null;
  snapshot.complete &&= !truncated;
  return { snapshot, items: items.slice(0, TASKS_READ_MAX), truncated };
}

export function nativeSnapshots(
  client: TasksClientV2,
  bindings: Bindings,
  warm: WarmUps = warmUps(),
) {
  // Retain only the last token between checks. A gap or restart forces
  // validation again before reusing the workflow, even with no viewers.
  const resumes = new Map<string, View["snapshot"]>();
  const entries = new Map<string, ReturnType<typeof create>>();

  async function readPage(scope: Scope, cursor?: string, signal?: AbortSignal, taskIds?: string[]) {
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
    const result = unwrap(taskIds ? answer : warm.note(teamOf(scope), answer));
    signal?.throwIfAborted();
    return result;
  }
  async function readPages(scope: Scope, signal?: AbortSignal) {
    const page = (cursor?: string) => readPage(scope, cursor, signal);
    try {
      return await loadPages(page);
    } catch (error) {
      // Kept as the entry's failure, a change between two pages would show for 30 s before any task.
      if (!["stale_cursor", CHANGED.code].includes(problem(error) ?? "")) throw error;
      return loadPages(page);
    }
  }
  function create(scope: Scope) {
    const stop = new AbortController();
    const { signal } = stop;
    const viewers = new Set<{ scope: Scope; notify: () => void }>();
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
    let pending: Promise<View> | undefined;
    let denial: { code: string } | undefined;
    let lastError: unknown;
    let reload = false;
    // Link evidence is valid only for this exact projection revision. Local
    // thread state and reports are joined anew on every ten-second tick.
    const links = new Map<string, Promise<LinkBatch>>();
    const details = new Map<string, Promise<Page["items"][number] | null>>();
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
      signal.throwIfAborted();
      if (before !== epoch) throwFailure();
    };
    const changed = () => {
      if (!signal.aborted) for (const viewer of viewers) viewer.notify();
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
      if (signal.aborted) return;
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
    function cached<T>(
      cache: Map<string, Promise<T>>,
      limit: number,
      id: string,
      load: (signal: AbortSignal) => Promise<T>,
    ) {
      if (denial) pause("binding unavailable", denial);
      const previous = cache.get(id);
      if (previous) return previous;
      const before = epoch;
      const read = load(signal)
        .then((value) => {
          checkEpoch(before);
          if (cache.get(id) !== read) pause("snapshot revision changed", CHANGED);
          return value;
        })
        .catch((error) => {
          if (cache.get(id) === read) {
            cache.delete(id);
            if (grantDenied(error)) failed(error);
          }
          throw error;
        });
      if (cache.size >= limit) cache.delete(cache.keys().next().value!);
      cache.set(id, read);
      return read;
    }
    const watchChange = async (since: string | null, waitMs: number) => {
      const result = unwrap(
        await client.watchChanges(
          contract.watchChanges.input.parse({ ...bound, since, waitMs }),
          signal,
        ),
      );
      signal.throwIfAborted();
      return result;
    };
    async function checkResume() {
      const id = teamOf(scope);
      const prior = resumes.get(id);
      if (!prior) return;
      const change = await watchChange(prior.revision, 0);
      resumes.delete(id);
      if (needsReset(change, prior)) bindings.invalidateSnapshot(activeScope());
    }
    async function fill() {
      await checkResume();
      await bindings.snapshot(activeScope());
      signal.throwIfAborted();
      return readPages(scope, signal);
    }
    function refresh() {
      const before = epoch;
      return (pending ??= fill()
        .then((next) => {
          checkEpoch(before);
          if (view) clearDetails();
          view = next;
          reload = false;
          denial = undefined;
          lastError = undefined;
          return next;
        })
        .catch((error) => {
          if (before === epoch) failed(error);
          throw error;
        })
        .finally(() => {
          if (before === epoch) pending = undefined;
        }));
    }
    const read = async () => {
      if (view) return view;
      if (denial || (reload && !pending)) throwFailure();
      return refresh();
    };
    async function poll(waitMs: number) {
      // A cold fill has no revision to probe. Polling from null would force a reset. Nor has a team
      // Tasks loads again: each reset would send every viewer to read its crew, from Linear.
      if ((!view && !denial) || stillLoading()) {
        await refresh();
        changed();
        return;
      }
      const before = epoch;
      const change = await watchChange(view?.snapshot.revision ?? null, waitMs);
      checkEpoch(before);
      const stamp = change.snapshot;
      if (change.kind === "unchanged" && !reload && view && sameStamp(stamp, view.snapshot)) return;
      if (needsReset(change, view?.snapshot)) invalidate(true);
      if (!reload && view && change.kind === "changed" && change.issueIds.length) {
        const delta = await readPage(scope, undefined, signal, change.issueIds);
        checkEpoch(before);
        if (consistent(delta, stamp, view)) {
          const byId = new Map(delta.items.map((t) => [t.id, t]));
          // A membership change needs the wrapper's ordering. Team pages are cache-only.
          if (
            delta.items.length === change.issueIds.length &&
            view.items.filter((t) => byId.has(t.id)).length === byId.size
          ) {
            clearDetails();
            view = { ...view, snapshot: stamp, items: view.items.map((t) => byId.get(t.id) ?? t) };
            changed();
            return;
          }
        }
      }
      await refresh();
      changed();
    }
    async function run() {
      let fallback = false;
      try {
        await read();
        changed();
      } catch {
        fallback = true;
      }
      while (!signal.aborted) {
        if (fallback) await sleep(stillLoading() ? WARM_UP_PROBE_MS : 30000, signal);
        if (signal.aborted) return;
        const start = Date.now();
        const before = epoch;
        try {
          await poll(fallback ? 0 : 7000);
          fallback = false;
          // Bound immediate unchanged replies from a restarting wrapper.
          if (Date.now() - start < 25) await sleep(25, signal);
        } catch (error) {
          if (before === epoch) failed(error);
          fallback = true;
        }
      }
    }
    return {
      read,
      crew: (ids: string[], load: (signal: AbortSignal) => Promise<LinkBatch>) =>
        cached(links, 64, JSON.stringify(ids), load),
      detail: (taskId: string) =>
        cached(details, 256, taskId, async (abort) => {
          const { teamId, organizationId } = await bindings.snapshot(activeScope());
          const result = await client.getTask(
            contract.getTask.input.parse({
              teamId,
              organizationId,
              taskId,
              consistency: "snapshot",
            }),
            abort,
          );
          // Confirmed absence lasts exactly as long as a positive snapshot read.
          return !result.ok && result.error.code === "not_found" ? null : unwrap(result).task;
        }),
      run,
      viewers,
      stop,
      peek: () => view,
      unavailable: () => Boolean(denial),
    };
  }

  /**
   * Run `read` against the scope's watched data, or none, and again when that
   * data changed under it.
   */
  async function reread<T>(
    scope: Scope,
    read: (entry: ReturnType<typeof create> | undefined) => Promise<T>,
  ): Promise<T> {
    for (let left = READ_TRIES - 1; ; left--) {
      try {
        return await read(entries.get(teamOf(scope)));
      } catch (error) {
        if (problem(error) !== CHANGED.code || left === 0) throw error;
      }
    }
  }

  return {
    reread,
    watch(scope: Scope, signal: AbortSignal, notify: () => void) {
      if (signal.aborted) return;
      const id = teamOf(scope);
      const entry = entries.get(id) ?? create(scope);
      const callback = { scope, notify };
      entry.viewers.add(callback);
      signal.addEventListener(
        "abort",
        () => {
          entry.viewers.delete(callback);
          if (!entry.viewers.size) {
            entries.delete(id);
            entry.stop.abort();
            const stamp = entry.peek()?.snapshot;
            if (stamp?.freshness === "current" && resumes.size < 128) resumes.set(id, stamp);
            else if (entry.unavailable()) bindings.invalidateSnapshot(scope);
            else bindings.dropWatched(scope);
          }
        },
        { once: true },
      );
      if (!entries.has(id)) {
        entries.set(id, entry);
        void entry.run();
      }
    },
    active: (scope: Scope) => entries.get(teamOf(scope)),
    read: (scope: Scope) =>
      reread(scope, async (existing) => {
        if (existing) return existing.read();
        try {
          await bindings.validate(scope);
          return await readPages(scope);
        } catch (error) {
          if (shouldInvalidateBinding(error)) bindings.invalidateSnapshot(scope);
          throw error;
        }
      }),
  };
}
