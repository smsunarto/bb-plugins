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
function problem(error: unknown) {
  return (error as { cause?: { code?: string } })?.cause?.code;
}
function delay(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    }
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
    if (signal.aborted) finish();
  });
}

export function nativeSnapshots(client: TasksClientV2, bindings: Bindings) {
  // Retain only the last token between checks. A gap or restart forces
  // validation again before reusing the workflow, even with no viewers.
  const resumes = new Map<string, View["snapshot"]>();
  const entries = new Map<string, ReturnType<typeof create>>();
  function create(scope: Scope) {
    const stop = new AbortController();
    const { signal } = stop;
    const viewers = new Set<() => void>();
    let view: View | undefined;
    let pending: Promise<View> | undefined;
    let unavailable = false;
    let reload = false;
    // Link evidence is valid only for this exact projection revision. Local
    // thread state and reports are joined anew on every ten-second tick.
    const links = new Map<string, Promise<LinkBatch>>();
    function crew(ids: string[], load: (signal: AbortSignal) => Promise<LinkBatch>) {
      if (unavailable) pause("binding unavailable");
      const id = JSON.stringify(ids);
      const previous = links.get(id);
      if (previous) return previous;
      const read = load(signal)
        .then((items) => {
          signal.throwIfAborted();
          if (links.get(id) !== read) pause("crew revision changed");
          return items;
        })
        .catch((error) => {
          if (links.get(id) === read) {
            links.delete(id);
            if (["unauthorized", "scope_mismatch"].includes(problem(error) ?? "")) failed(error);
          }
          throw error;
        });
      if (links.size >= 64) links.clear();
      links.set(id, read);
      return read;
    }
    const bound = {
      organizationId: scope.repo.linearOrganizationId,
      teamId: scope.repo.linearTeamId,
    };
    function changed() {
      if (!signal.aborted) for (const notify of viewers) notify();
    }
    function stale() {
      if (!view || view.snapshot.freshness === "stale") return;
      view = { ...view, snapshot: { ...view.snapshot, freshness: "stale" } };
      changed();
    }
    function invalidate() {
      links.clear();
      bindings.invalidateSnapshot(scope);
      reload = true;
      stale();
    }
    function failed(error: unknown) {
      if (signal.aborted) return;
      const code = problem(error);
      if (code === "unauthorized" || code === "scope_mismatch") {
        view = undefined;
        unavailable = true;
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
          bindings.invalidateSnapshot(scope);
      }
      await bindings.snapshot(scope);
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
      return (pending ??= fill()
        .then((next) => {
          signal.throwIfAborted();
          if (view) links.clear();
          view = next;
          reload = false;
          unavailable = false;
          return next;
        })
        .catch((error) => {
          failed(error);
          throw error;
        })
        .finally(() => {
          pending = undefined;
        }));
    }
    async function read() {
      if (view) return view;
      if (unavailable || (reload && !pending)) pause("binding unavailable");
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
      const since = view?.snapshot.revision ?? null;
      const change = unwrap(
        await client.watchChanges(
          contract.watchChanges.input.parse({ ...bound, since, waitMs }),
          signal,
        ),
      );
      signal.throwIfAborted();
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
        if (consistent(delta, stamp, view)) {
          const byId = new Map(delta.items.map((t) => [t.id, t]));
          // A membership change needs the wrapper's ordering. Team pages are cache-only.
          if (
            delta.items.length === change.issueIds.length &&
            view.items.filter((t) => byId.has(t.id)).length === byId.size
          ) {
            links.clear();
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
        if (fallback) await delay(30000, signal);
        if (signal.aborted) return;
        const start = Date.now();
        try {
          await poll(fallback ? 0 : 7000);
          fallback = false;
          // Bound immediate unchanged replies from a restarting wrapper.
          if (Date.now() - start < 25) await delay(25, signal);
        } catch (error) {
          failed(error);
          fallback = true;
        }
      }
    }
    return { read, crew, run, viewers, stop, peek: () => view, unavailable: () => unavailable };
  }
  function watch(scope: Scope, signal: AbortSignal, notify: () => void) {
    if (signal.aborted) return;
    const id = key(scope);
    const entry = entries.get(id) ?? create(scope);
    const callback = () => notify();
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
