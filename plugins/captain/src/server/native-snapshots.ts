import { sleep } from "./deadline.ts";
import { pause, unwrap, type Bindings, type Scope } from "./native-bindings.ts";
import { contract, type Result } from "./tasks-v2-contract.ts";
import type { TasksClientV2 } from "./tasks-v2.ts";
import { OPEN_STATUSES } from "./tasks-client.ts";

type Page = Extract<Result<"listTasks">, { ok: true }>;
type View = Pick<Page, "items" | "snapshot" | "truncated">;
const statuses = [...OPEN_STATUSES, "done", "canceled"];
export const TASKS_READ_MAX = 2_000;
type CrewPage = Extract<Result<"crewSnapshot">, { ok: true }>;
export type LinkBatch = { items: CrewPage["items"]; complete: boolean };

function key(scope: Scope) {
  return JSON.stringify([scope.repo.linearOrganizationId, scope.repo.linearTeamId]);
}
export function problem(error: unknown) {
  return (error as { cause?: { code?: string } })?.cause?.code;
}
export function grantDenied(error: unknown) {
  const code = problem(error);
  return code === "unauthorized" || code === "scope_mismatch";
}

export function nativeSnapshots(client: TasksClientV2, bindings: Bindings) {
  // Retain only the last token between checks. A gap or restart forces
  // validation again before reusing the workflow, even with no viewers.
  const resumes = new Map<string, View["snapshot"]>();
  const entries = new Map<string, ReturnType<typeof create>>();
  function create(scope: Scope) {
    const stop = new AbortController();
    const { signal } = stop;
    const viewers = new Set<{ scope: Scope; notify: () => void }>();
    function activeScope() {
      for (const viewer of viewers) if (bindings.isCurrent(viewer.scope)) return viewer.scope;
      // Unwatched, one-shot reads have no subscribers.
      return scope;
    }
    let epoch = 0;
    function checkEpoch(before: number) {
      signal.throwIfAborted();
      if (before !== epoch) pause("binding unavailable", denial);
    }
    let view: View | undefined;
    let pending: Promise<View> | undefined;
    let denial: { code: string } | undefined;
    let reload = false;
    // Link evidence is valid only for this exact projection revision. Local
    // thread state and reports are joined anew on every ten-second tick.
    const links = new Map<string, Promise<LinkBatch>>();
    const details = new Map<string, Promise<Page["items"][number] | null>>();
    function clearDetails() {
      links.clear();
      details.clear();
    }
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
          if (cache.get(id) !== read) pause("snapshot revision changed");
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
    function crew(ids: string[], load: (signal: AbortSignal) => Promise<LinkBatch>) {
      return cached(links, 64, JSON.stringify(ids), load);
    }
    function detail(taskId: string) {
      return cached(details, 256, taskId, async (abort) => {
        const { teamId, organizationId } = await bindings.snapshot(activeScope());
        const args = contract.getTask.input.parse({
          teamId,
          organizationId,
          taskId,
          consistency: "snapshot",
        });
        const result = await client.getTask(args, abort);
        // Confirmed absence lasts exactly as long as a positive snapshot read.
        if (!result.ok && result.error.code === "not_found") return null;
        return unwrap(result).task;
      });
    }
    const bound = {
      organizationId: scope.repo.linearOrganizationId,
      teamId: scope.repo.linearTeamId,
    };
    function changed() {
      if (!signal.aborted) for (const viewer of viewers) viewer.notify();
    }
    function stale() {
      if (!view || view.snapshot.freshness === "stale") return;
      view = { ...view, snapshot: { ...view.snapshot, freshness: "stale" } };
      changed();
    }
    function invalidate() {
      epoch++;
      pending = undefined;
      clearDetails();
      bindings.invalidateSnapshot(activeScope());
      reload = true;
      stale();
    }
    function failed(error: unknown) {
      if (signal.aborted) return;
      const code = problem(error);
      if (code === "unauthorized" || code === "scope_mismatch") {
        view = undefined;
        denial = { code };
        invalidate();
        changed();
      } else invalidate();
    }
    async function page(cursor?: string, taskIds?: string[]) {
      const filter = taskIds ? { kind: "ids", taskIds, statuses } : { kind: "team", statuses };
      const result = unwrap(
        await client.listTasks(
          contract.listTasks.input.parse({ ...bound, filter, limit: 500, cursor }),
          signal,
        ),
      );
      signal.throwIfAborted();
      return result;
    }
    async function fill() {
      const prior = resumes.get(key(scope));
      if (prior) {
        resumes.delete(key(scope));
        const result = unwrap(
          await client.watchChanges(
            contract.watchChanges.input.parse({ ...bound, since: prior.revision, waitMs: 0 }),
            signal,
          ),
        );
        signal.throwIfAborted();
        if (
          result.kind === "reset" ||
          result.snapshot.generation !== prior.generation ||
          (result.kind === "changed" && result.workflowChanged)
        )
          bindings.invalidateSnapshot(activeScope());
      }
      await bindings.snapshot(activeScope());
      signal.throwIfAborted();
      for (let attempt = 0; ; attempt++) {
        try {
          let result = await page();
          const snapshot = { ...result.snapshot };
          const items = [...result.items];
          while (result.nextCursor && items.length < TASKS_READ_MAX && result.items.length) {
            result = await page(result.nextCursor);
            if (
              snapshot.revision !== result.snapshot.revision ||
              snapshot.generation !== result.snapshot.generation
            )
              pause("mixed projection revisions");
            snapshot.complete &&= result.snapshot.complete;
            if (result.snapshot.freshness === "stale") snapshot.freshness = "stale";
            items.push(...result.items);
          }
          const truncated = result.truncated || result.nextCursor !== null;
          snapshot.complete &&= !truncated;
          return { snapshot, items: items.slice(0, TASKS_READ_MAX), truncated };
        } catch (error) {
          if (attempt || problem(error) !== "stale_cursor") throw error;
        }
      }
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
    async function read() {
      if (view) return view;
      if (denial || (reload && !pending)) pause("binding unavailable", denial);
      return refresh();
    }
    function consistent(delta: Page, stamp: View["snapshot"], prior: View) {
      return (
        delta.snapshot.revision === stamp.revision &&
        delta.snapshot.generation === stamp.generation &&
        delta.snapshot.complete &&
        delta.snapshot.freshness === "current" &&
        !delta.nextCursor &&
        !delta.truncated &&
        prior.snapshot.complete &&
        prior.snapshot.freshness === "current" &&
        stamp.complete &&
        stamp.freshness === "current"
      );
    }
    function unchanged(stamp: View["snapshot"]) {
      return (
        !reload &&
        view &&
        stamp.generation === view.snapshot.generation &&
        stamp.revision === view.snapshot.revision &&
        stamp.freshness === view.snapshot.freshness &&
        stamp.complete === view.snapshot.complete
      );
    }
    async function poll(waitMs: number) {
      const before = epoch;
      const since = view?.snapshot.revision ?? null;
      const change = unwrap(
        await client.watchChanges(
          contract.watchChanges.input.parse({ ...bound, since, waitMs }),
          signal,
        ),
      );
      checkEpoch(before);
      const stamp = change.snapshot;
      if (change.kind === "unchanged" && unchanged(stamp)) return;
      if (
        change.kind === "reset" ||
        !view ||
        stamp.generation !== view.snapshot.generation ||
        (change.kind === "changed" && change.workflowChanged)
      )
        invalidate();
      if (!reload && view && change.kind === "changed" && change.issueIds.length) {
        const delta = await page(undefined, change.issueIds);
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
        if (fallback) await sleep(30000, signal);
        if (signal.aborted) return;
        const start = Date.now();
        try {
          await poll(fallback ? 0 : 7000);
          fallback = false;
          // Bound immediate unchanged replies from a restarting wrapper.
          if (Date.now() - start < 25) await sleep(25, signal);
        } catch (error) {
          failed(error);
          fallback = true;
        }
      }
    }
    return {
      read,
      crew,
      detail,
      run,
      viewers,
      stop,
      peek: () => view,
      unavailable: () => Boolean(denial),
    };
  }
  function watch(scope: Scope, signal: AbortSignal, notify: () => void) {
    if (signal.aborted) return;
    const id = key(scope);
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
          if (stamp && stamp.freshness === "current" && resumes.size < 128) resumes.set(id, stamp);
          else bindings.invalidateSnapshot(scope);
        }
      },
      { once: true },
    );
    if (!entries.has(id)) {
      entries.set(id, entry);
      void entry.run();
    }
  }
  return {
    watch,
    active: (scope: Scope) => entries.get(key(scope)),
    async read(scope: Scope) {
      const existing = entries.get(key(scope));
      if (existing) return existing.read();
      try {
        return await create(scope).read();
      } finally {
        if (!entries.has(key(scope))) bindings.invalidateSnapshot(scope);
      }
    },
  };
}
