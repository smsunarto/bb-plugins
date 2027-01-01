import {
  grantDenied,
  problem,
  nativeSnapshots,
  teamOf,
  type LinkBatch,
} from "./native-snapshots.ts";
import { linearUrl } from "../core/task-url.ts";
import { Effect } from "effect";
import { call } from "./effects.ts";
import { keyedLock } from "./locks.ts";
import { run } from "./runtime.ts";
import { nativeWrites, type WriteOptions } from "./native-writes.ts";
import {
  CHANGED,
  pause,
  projectId,
  UNBOUND,
  unwrap,
  type Bindings,
  type Scope,
} from "./native-bindings.ts";
import {
  ALL_STATUSES,
  OPEN_STATUSES,
  SNAPSHOT_MAX_THREADS,
  type TasksClient,
  type TasksTask,
} from "./tasks-client.ts";
import { collectEvidence, type TasksClientV2 } from "./tasks-v2.ts";
import { contract, type Result } from "./tasks-v2-contract.ts";
import type { Store } from "./store.ts";
import { warmUps, type WarmUps } from "../core/warm-up.ts";

type NativeTask = Extract<Result<"getTask">, { ok: true }>["task"];
type Paged = "listTaskThreads" | "listAttachments" | "listComments" | "crewSnapshot" | "listTasks";
type Row<M extends Paged> = Extract<Result<M>, { ok: true }>["items"][number];
type Snapshots = ReturnType<typeof nativeSnapshots>;

const SNAPSHOT_TASK_BATCH_SIZE = 50;

function one(options: Scope[]) {
  const [scope] = options;
  if (!scope || options.length !== 1)
    pause("unbound or ambiguous team; select one bound bb project", UNBOUND);
  return scope;
}

const sameTeam = (s: Scope, team: { organizationId?: string | null; teamId?: string | null }) =>
  s.repo.linearTeamId === team.teamId && s.repo.linearOrganizationId === team.organizationId;

// Incomplete link evidence may enrich local rows but never remove them.
async function readLinksOnce(
  client: TasksClientV2,
  input: object,
  retryable: boolean,
  signal?: AbortSignal,
): Promise<LinkBatch | null> {
  const result: LinkBatch = { items: [], complete: true };
  let revision: string | undefined;
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await client.crewSnapshot(
      contract.crewSnapshot.input.parse({ ...input, cursor, limit: 500 }),
      signal,
    );
    if (!page.ok && page.error.code === "stale_cursor" && retryable) return null;
    const row = unwrap(page);
    if (revision && revision !== row.snapshot.revision) {
      if (retryable) return null;
      pause("inconsistent crew revision", CHANGED);
    }
    revision = row.snapshot.revision;
    result.complete &&=
      row.snapshot.complete && row.snapshot.freshness === "current" && !row.truncated;
    result.items.push(...row.items);
    if (!row.nextCursor) return result;
    if (cursors.has(row.nextCursor)) pause("invalid crew continuation", CHANGED);
    cursor = row.nextCursor;
    cursors.add(cursor);
  } while (cursor);
  return result;
}

async function readLinks(client: TasksClientV2, input: object, signal?: AbortSignal) {
  return (
    (await readLinksOnce(client, input, true, signal)) ??
    (await readLinksOnce(client, input, false, signal))!
  );
}

function checkRevision(
  prior: { revision: string; generation: string } | undefined,
  next: { revision: string; generation: string },
  retryable: boolean,
): "ok" | "retry" {
  if (!prior || (prior.revision === next.revision && prior.generation === next.generation))
    return "ok";
  if (retryable) return "retry";
  pause("inconsistent task revision", CHANGED);
}

async function readTaskPagesOnce(
  client: TasksClientV2,
  input: {
    organizationId: string;
    teamId: string;
    filter: object;
  },
  opts: { retryable: boolean; allowWarming?: boolean; maxItems?: number; signal?: AbortSignal },
): Promise<Row<"listTasks">[] | "retry" | "warming"> {
  const items: Row<"listTasks">[] = [];
  let stamp: { revision: string; generation: string } | undefined;
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = await client.listTasks(
      contract.listTasks.input.parse({ ...input, cursor, limit: 500 }),
      opts.signal,
    );
    if (!page.ok && opts.allowWarming && page.error.code === "warming") return "warming";
    if (!page.ok && opts.retryable && page.error.code === "stale_cursor") return "retry";
    const row = unwrap(page);
    if (checkRevision(stamp, row.snapshot, opts.retryable) === "retry") return "retry";
    stamp = row.snapshot;
    items.push(...row.items);
    if (opts.maxItems !== undefined && items.length >= opts.maxItems)
      return items.slice(0, opts.maxItems);
    if (row.truncated || !row.nextCursor) return items;
    if (cursors.has(row.nextCursor)) pause("invalid task continuation", CHANGED);
    cursor = row.nextCursor;
    cursors.add(cursor);
  }
}

async function readTaskPages(
  client: TasksClientV2,
  input: {
    organizationId: string;
    teamId: string;
    filter: object;
  },
  opts: { allowWarming?: boolean; maxItems?: number; signal?: AbortSignal } = {},
): Promise<Row<"listTasks">[] | "warming"> {
  const first = await readTaskPagesOnce(client, input, { ...opts, retryable: true });
  if (first !== "retry") return first;
  const second = await readTaskPagesOnce(client, input, { ...opts, retryable: false });
  return second === "retry"
    ? pause("stale_cursor: task list incomplete after restart", CHANGED)
    : second;
}

const excludedMessage = (taskKey: string, archiveLocator: unknown) =>
  `archived ${taskKey} ${JSON.stringify(archiveLocator)}; use --issue <uuid> for a current occupant`;

function checkLegacyKey(store: Store, taskKey: string) {
  const old = store.oldKey(taskKey);
  if (old === undefined) pause("missing or incomplete migration manifest; use --issue <uuid>");
  if (old?.status === "excluded") return { old: null, excluded: old, destination: "" };
  const destination = old
    ? `${old.identifier} ${linearUrl(old.url) ?? ""}; use --issue <uuid> for a current occupant`
    : "";
  if (old && old.legacyKey !== taskKey) pause(`legacy alias ${taskKey} maps to ${destination}`);
  return { old, excluded: null, destination };
}

function watchBinding(
  bindings: Bindings,
  snapshots: Snapshots,
  id: string,
  signal: AbortSignal,
  notify: () => void,
) {
  const leases = new Map<string, AbortController>();
  let initial = true;
  bindings.watchRepos(id, signal, (repos) => {
    const removed = new Set(leases.keys());
    for (const repo of repos) {
      if (!repo.linearOrganizationId || !repo.linearTeamId) continue;
      const scope = { captainId: id, repo };
      const key = projectId(scope);
      removed.delete(key);
      if (leases.has(key)) continue;
      const child = new AbortController();
      leases.set(key, child);
      snapshots.watch(scope, AbortSignal.any([signal, child.signal]), notify);
    }
    for (const key of removed) {
      leases.get(key)?.abort();
      leases.delete(key);
    }
    if (!initial) notify();
    initial = false;
  });
}

function makeShared(
  client: TasksClientV2,
  bindings: Bindings,
  store: Store,
  options?: WriteOptions,
) {
  const warm = warmUps();
  const snapshots = nativeSnapshots(client, bindings, warm);
  const writes = nativeWrites(client, bindings, store, options);
  // A detail call must retain the team of the preceding lookup. Never retry an issue on a different team.
  const seen = new Map<string, Map<string, Scope>>();
  function remember(scope: Scope, task: NativeTask): TasksTask {
    bindings.current(scope);
    const scopes = seen.get(task.id) ?? new Map<string, Scope>();
    const previous = scopes.get(scope.captainId);
    if (previous && projectId(previous) !== projectId(scope) && bindings.isCurrent(previous))
      pause("wrong_team: issue moved, rebind before continuing", UNBOUND);
    scopes.set(scope.captainId, scope);
    seen.set(task.id, scopes);
    return { ...task, url: linearUrl(task.url), projectId: projectId(scope) };
  }
  async function rows<M extends Paged>(method: M, input: object, signal?: AbortSignal) {
    return unwrap(
      await collectEvidence<Row<M>>(async (cursor) => {
        const args = contract[method].input.parse({ ...input, limit: 500, cursor });
        return client[method](args as never, signal) as Promise<Result<M>>;
      }),
    ).items;
  }
  /** One issue from the scope's watched data, or read afresh when nothing watches it. */
  const readDetail = (scope: Scope, taskId: string) =>
    snapshots.reread(scope, async (entry) => {
      if (entry) return entry.detail(taskId);
      const { teamId, organizationId } = await bindings.validate(scope);
      const result = await client.getTask(
        contract.getTask.input.parse({ organizationId, teamId, taskId, consistency: "fresh" }),
      );
      return !result.ok && result.error.code === "not_found" ? null : unwrap(result).task;
    });
  async function discover(candidates: Scope[], taskId: string, snapshot: boolean) {
    // A UUID-only command or a cold restart may have no remembered team. Only
    // discover among this Captain's grants. Never rediscover a pinned issue.
    const look = async (scope: Scope) => {
      try {
        if (snapshot && snapshots.active(scope))
          return (await readDetail(scope, taskId)) ? scope : null;
        const { teamId, organizationId } = await bindings.validate(scope);
        const r = await client.getTask(
          contract.getTask.input.parse({ organizationId, teamId, taskId, consistency: "fresh" }),
        );
        if (!r.ok && r.error.code === "not_found") return null;
        unwrap(r);
        return scope;
      } catch (error) {
        // Another bound team may own this UUID. Only defer wrong_team.
        if (problem(error) === "wrong_team") return { error };
        throw error;
      }
    };
    const found = await run(
      Effect.forEach(candidates, (scope) => call(() => look(scope)), { concurrency: 4 }),
    );
    const matches = found.filter((item): item is Scope => item !== null && "repo" in item);
    if (matches.length) return one(matches);
    for (const item of found) if (item && "error" in item) throw item.error;
    pause("not_found", { code: "not_found" });
  }
  return {
    client,
    bindings,
    store,
    snapshots,
    warm,
    writes,
    seen,
    remember,
    rows,
    readDetail,
    discover,
    repairing: keyedLock(),
  };
}

type Shared = ReturnType<typeof makeShared>;

function makeScopeCtx(shared: Shared, captainId?: string, bbProjectId?: string) {
  const { client, bindings, store, seen, remember, discover } = shared;
  const scopes = () =>
    (captainId ? [store.captain(captainId)] : store.liveCaptains()).flatMap(
      (c) =>
        c?.repos.flatMap((repo) =>
          repo.linearTeamId && (!bbProjectId || repo.bbProjectId === bbProjectId)
            ? [{ captainId: c.threadId, repo }]
            : [],
        ) ?? [],
    );
  const seenOptions = (taskId: string) =>
    [...(seen.get(taskId)?.values() ?? [])].filter((s) => !captainId || s.captainId === captainId);
  async function byId(taskId: string, snapshot = false) {
    if (bbProjectId) return one(scopes());
    const mapped = store.issueScope(taskId);
    if (mapped && captainId) return one(scopes().filter((s) => sameTeam(s, mapped)));
    const options = seenOptions(taskId);
    if (options.length || !captainId) return one(options);
    const candidates = scopes();
    return candidates.length <= 1 ? one(candidates) : discover(candidates, taskId, snapshot);
  }
  async function target(taskId: string) {
    const scope = await byId(taskId);
    const { organizationId, teamId, mapRevision } = await bindings.validate(scope);
    const detail = contract.getTask.input.parse({
      organizationId,
      teamId,
      taskId,
      consistency: "fresh",
    });
    const { task } = unwrap(await client.getTask(detail));
    bindings.refresh(scope, task.key.split("-")[0]!);
    remember(scope, task);
    return {
      scope,
      task,
      mapRevision,
      detail,
      id: { organizationId, teamId, taskId: detail.taskId },
    };
  }
  function localScope(taskId: string, candidates: Scope[]): Scope | null {
    const single = (list: Scope[]) => (list.length === 1 ? list[0]! : null);
    if (bbProjectId) return single(candidates);
    const mapped = store.issueScope(taskId);
    if (mapped) return single(candidates.filter((s) => sameTeam(s, mapped)));
    return single(seenOptions(taskId)) ?? single(candidates);
  }
  async function lookupScope(taskKey: string, allowMissing = false) {
    const prefix = taskKey.split("-")[0];
    const match = (s: Scope) => s.repo.linearTeamKey === prefix;
    const bound = scopes();
    let candidates = bound.filter(match);
    if (!candidates.length) {
      await bindings.refreshKeys(bound);
      candidates = scopes().filter(match);
    }
    if (!candidates.length && allowMissing) return null;
    const scope = one(candidates);
    const { organizationId, teamId, grants } = await bindings.validate(scope);
    const repos = store.captain(scope.captainId)?.repos ?? [];
    const matches = grants.filter(
      (g) =>
        g.key === prefix && repos.some((r) => sameTeam({ captainId: scope.captainId, repo: r }, g)),
    );
    if (matches.length > 1) pause("ambiguous team key; use --issue <uuid>");
    return { scope, organizationId, teamId, prefix };
  }
  return { scopes, byId, localScope, target, lookupScope };
}

type ScopeCtx = ReturnType<typeof makeScopeCtx>;

async function readNativeCrew(
  { client, bindings, snapshots, remember }: Shared,
  candidates: Scope[],
  threadIds: readonly string[],
  signal?: AbortSignal,
  deniedProjects?: Map<string, string>,
) {
  if (!threadIds.length) return { rows: [], complete: true };
  signal?.throwIfAborted();
  const ids = [...new Set(threadIds)];
  const batches: string[][] = [];
  for (let start = 0; start < ids.length; start += SNAPSHOT_MAX_THREADS)
    batches.push(ids.slice(start, start + SNAPSHOT_MAX_THREADS));
  const readScope = (scope: Scope) =>
    snapshots.reread(scope, async (entry) => {
      if (entry) await entry.read();
      const { organizationId, teamId } = await (entry
        ? bindings.snapshot(scope)
        : bindings.validate(scope));
      // Only publish a team after every batch succeeds. A missing batch cannot prove detachment.
      const pages: LinkBatch[] = [];
      for (const batch of batches) {
        const load = (abort?: AbortSignal) =>
          readLinks(client, { organizationId, teamId, threadIds: batch }, abort);
        pages.push(await (entry ? entry.crew(batch, load) : load(signal)));
        signal?.throwIfAborted();
      }
      return {
        complete: pages.every((p) => p.complete),
        rows: pages
          .flatMap((p) => p.items)
          .map((r) => ({
            threadId: r.threadId,
            liveStatus: r.liveStatus,
            attachedAt: r.attachedAt,
            updatedAt: r.updatedAt,
            presetName: r.presetName ?? "",
            task: remember(scope, r.task),
            parentTask: r.parentTask ? remember(scope, r.parentTask) : null,
          })),
      };
    });
  const groups = await Promise.allSettled(candidates.map(readScope));
  signal?.throwIfAborted();
  groups.forEach((group, i) => {
    if (group.status === "rejected" && grantDenied(group.reason)) {
      const scope = candidates[i]!;
      deniedProjects?.set(projectId(scope), scope.repo.bbProjectId);
    }
  });
  const failed = groups.find((g) => g.status === "rejected");
  if (failed && groups.every((g) => g.status === "rejected")) throw failed.reason;
  // An unavailable team is never evidence of detachment.
  return {
    rows: groups.flatMap((g) => (g.status === "fulfilled" ? g.value.rows : [])),
    complete:
      groups.length > 0 && groups.every((g) => g.status === "fulfilled" && g.value.complete),
  };
}

type WriteKeys =
  | "recoverWrites"
  | "reserveAskComment"
  | "reserveReport"
  | "createTask"
  | "setTaskDelegate"
  | "updateTaskStatus"
  | "attachThread"
  | "detachThread"
  | "createComment";

async function loadScopeChunks(
  { client, bindings, snapshots, remember }: Shared,
  scope: Scope,
  ids: readonly string[],
  result: Map<string, TasksTask>,
  signal?: AbortSignal,
): Promise<"done" | "warming"> {
  const entry = snapshots.active(scope);
  const { organizationId, teamId } = await (entry
    ? bindings.snapshot(scope)
    : bindings.validate(scope));
  for (let i = 0; i < ids.length; i += SNAPSHOT_TASK_BATCH_SIZE) {
    signal?.throwIfAborted();
    const chunk = ids.slice(i, i + SNAPSHOT_TASK_BATCH_SIZE);
    const items = await readTaskPages(
      client,
      {
        organizationId,
        teamId,
        filter: { kind: "ids", taskIds: chunk, statuses: [...ALL_STATUSES] },
      },
      { allowWarming: true, signal },
    );
    if (items === "warming") return "warming";
    for (const task of items) result.set(task.id, remember(scope, task));
  }
  return "done";
}

function fillFromActiveSnapshots(
  shared: Shared,
  candidates: Scope[],
  wanted: ReadonlySet<string>,
  result: Map<string, TasksTask>,
) {
  for (const scope of candidates) {
    const items = shared.snapshots.active(scope)?.peek()?.items;
    if (!items) continue;
    for (const task of items)
      if (wanted.has(task.id) && !result.has(task.id))
        result.set(task.id, shared.remember(scope, task));
  }
}

function groupByLocalScope(
  ids: readonly string[],
  candidates: Scope[],
  localScope: (taskId: string, candidates: Scope[]) => Scope | null,
) {
  const byScope = new Map<string, { scope: Scope; ids: string[] }>();
  const unmapped: string[] = [];
  for (const id of ids) {
    const scope = localScope(id, candidates);
    if (!scope) {
      unmapped.push(id);
      continue;
    }
    const key = projectId(scope);
    const bucket = byScope.get(key) ?? byScope.set(key, { scope, ids: [] }).get(key)!;
    bucket.ids.push(id);
  }
  return { byScope, unmapped };
}

async function readSnapshotTasks(
  shared: Shared,
  candidates: Scope[],
  ids: readonly string[],
  localScope: (taskId: string, candidates: Scope[]) => Scope | null,
  signal?: AbortSignal,
  deniedProjects?: Map<string, string>,
): Promise<Map<string, TasksTask>> {
  const result = new Map<string, TasksTask>();
  if (!ids.length || !candidates.length) return result;
  const wanted = new Set(ids);
  fillFromActiveSnapshots(shared, candidates, wanted, result);
  const remaining = [...wanted].filter((id) => !result.has(id));
  if (!remaining.length) return result;
  const { byScope, unmapped } = groupByLocalScope(remaining, candidates, localScope);
  const warming = new Set<string>();
  const load = async (scope: Scope, scopeIds: readonly string[]) => {
    const key = projectId(scope);
    if (deniedProjects?.has(key) || warming.has(key)) return;
    if ((await loadScopeChunks(shared, scope, scopeIds, result, signal)) === "warming")
      warming.add(key);
  };
  for (const { scope, ids: scopeIds } of byScope.values()) await load(scope, scopeIds);
  let pending = unmapped.filter((id) => !result.has(id));
  for (const scope of candidates) {
    if (!pending.length) break;
    await load(scope, pending);
    pending = pending.filter((id) => !result.has(id));
  }
  return result;
}

/** Records whether a crew read found Tasks still loading, as whole-team reads do. */
async function noteCrew<T>(warm: WarmUps, key: string, read: Promise<T>): Promise<T> {
  try {
    const crew = await read;
    warm.note(key, { ok: true });
    return crew;
  } catch (error) {
    warm.note(key, { ok: false, error: { code: problem(error) ?? "" } });
    throw error;
  }
}

function readMethods(
  shared: Shared,
  { scopes, byId, localScope, target, lookupScope }: ScopeCtx,
  captainId = "",
): Omit<TasksClient, "forCaptain" | WriteKeys> {
  const { client, bindings, store, snapshots, remember, rows, readDetail } = shared;
  const byProject = (id: string) => one(scopes().filter((s) => projectId(s) === id));
  const captainRepos = (id: string) => store.captain(id)?.repos ?? [];
  const crewKey = `crew ${captainId}`;

  return {
    watchBinding: (id, signal, notify) => watchBinding(bindings, snapshots, id, signal, notify),
    issueUrl(id, issueId, stored) {
      let denied = false;
      for (const repo of captainRepos(id)) {
        const entry = snapshots.active({ captainId: id, repo });
        denied ||= entry?.unavailable() ?? false;
        const task = entry?.peek()?.items.find((t) => t.id === issueId);
        if (task) return linearUrl(task.url);
      }
      return denied ? null : linearUrl(store.issueScope(issueId)?.url ?? stored);
    },
    // Says no rather than fail where the repo is gone since: its own error is the one to show.
    stillLoading: (id, error) =>
      scopes().some((s) => projectId(s) === id && shared.warm.loading(teamOf(s), error)),
    async projectSnapshot(id, statuses) {
      const scope = byProject(id);
      const page = await snapshots.read(scope);
      return {
        tasks: page.items.filter((t) => statuses.includes(t.status)).map((t) => remember(scope, t)),
        truncated: page.truncated || !page.snapshot.complete || page.snapshot.freshness === "stale",
      };
    },
    deniedProjects(id) {
      const denied = new Map<string, string>();
      for (const repo of captainRepos(id)) {
        const scope = { captainId: id, repo };
        if (snapshots.active(scope)?.unavailable()) denied.set(projectId(scope), repo.bbProjectId);
      }
      return denied;
    },
    async snapshotTask(id) {
      for (const scope of scopes()) {
        const task = snapshots
          .active(scope)
          ?.peek()
          ?.items.find((t) => t.id === id);
        if (task) return remember(scope, task);
      }
      const scope = await byId(id, true);
      if (!snapshots.active(scope)) {
        const t = await target(id);
        return remember(t.scope, t.task);
      }
      const task = await readDetail(scope, id);
      return task ? remember(scope, task) : null;
    },
    snapshotTasks: (ids, signal, denied) =>
      readSnapshotTasks(shared, scopes(), ids, localScope, signal, denied),
    allAttachments: async (id) => rows("listAttachments", (await target(id)).detail),
    listProjects: async () =>
      scopes().map((s) => ({
        id: projectId(s),
        native: s,
        name: s.repo.bbProjectId,
        prefix: s.repo.linearTeamKey!,
      })),
    async getTaskByKey(taskKey) {
      const { old, excluded, destination } = checkLegacyKey(store, taskKey);
      const archived = () => pause(excludedMessage(taskKey, excluded!.archiveLocator));
      try {
        if (!/^[A-Z][A-Z0-9]{0,6}-[1-9][0-9]*$/u.test(taskKey))
          return excluded ? archived() : pause("invalid native issue key");
        const looked = await lookupScope(taskKey, excluded !== null);
        if (!looked) return archived();
        const { scope, organizationId, teamId, prefix } = looked;
        if (old && (old.teamId !== teamId || old.organizationId !== organizationId))
          pause("wrong team", UNBOUND);
        if (bindings.current(scope).linearTeamKey !== prefix)
          pause("team renamed; use its current key");
        const result = await client.getTaskByKey(
          contract.getTaskByKey.input.parse({
            organizationId,
            teamId,
            taskKey,
            consistency: "fresh",
          }),
        );
        if (!result.ok && result.error.code === "not_found") {
          if (excluded) return archived();
          if (!old) return null;
        }
        const { task } = unwrap(result);
        if (old && old.issueId !== task.id && !store.hasLiveTaskOwner(task.id))
          pause("legacy key collision");
        return remember(scope, task);
      } catch (error) {
        if (old)
          pause(
            `${String(error)}; migrated to ${destination}`,
            (error as { cause?: unknown }).cause,
          );
        throw error;
      }
    },
    getTask: async (taskId) => {
      const t = await target(taskId);
      return remember(t.scope, t.task);
    },
    async listOpenTasks(q) {
      const selected = q.projectId ? [byProject(q.projectId)] : scopes();
      const statuses = q.statuses ?? OPEN_STATUSES;
      // Overview and adopt menus cap the number of rows they display. Preserve their cursor.
      if (q.projectId && !q.taskIds) {
        const scope = one(selected);
        const { organizationId, teamId } = await bindings.validate(scope);
        const answer = await client.listTasks(
          contract.listTasks.input.parse({
            organizationId,
            teamId,
            limit: q.limit,
            cursor: q.cursor,
            filter: { kind: "team", statuses },
          }),
        );
        const page = unwrap(shared.warm.note(teamOf(scope), answer));
        if (!page.snapshot.complete || page.snapshot.freshness !== "current" || page.truncated)
          pause("incomplete native task page", CHANGED);
        return { tasks: page.items.map((t) => remember(scope, t)), nextCursor: page.nextCursor };
      }
      const filter = q.taskIds
        ? { kind: "ids", statuses, taskIds: q.taskIds }
        : { kind: "team", statuses };
      const lists = await Promise.all(
        selected.map(async (scope) => {
          const { organizationId, teamId } = await bindings.validate(scope);
          return (await rows("listTasks", { organizationId, teamId, filter })).map((t) =>
            remember(scope, t),
          );
        }),
      );
      return { tasks: lists.flat(), nextCursor: null };
    },
    listSubtasks: async (taskId) => {
      const {
        scope,
        id: { organizationId, teamId },
      } = await target(taskId);
      const items = await readTaskPages(
        client,
        {
          organizationId,
          teamId,
          filter: { kind: "children", parentTaskId: taskId },
        },
        { allowWarming: true, maxItems: SNAPSHOT_MAX_THREADS },
      );
      return items === "warming" ? [] : items.map((t) => remember(scope, t));
    },
    listAttachments: async (taskId) =>
      (await rows("listAttachments", (await target(taskId)).detail)).filter(
        (a) => a.commentId === null,
      ),
    taskThreads: async (taskId) =>
      (await rows("listTaskThreads", (await target(taskId)).detail)).map(
        ({ threadId, liveStatus, presetName }) => ({
          threadId,
          liveStatus,
          presetName: presetName ?? undefined,
        }),
      ),
    listTaskPullRequests: async (taskId) =>
      unwrap(await client.listTaskPullRequests((await target(taskId)).detail)),
    async listComments(taskId, signal, supplied) {
      const { detail } = await target(taskId);
      const files = supplied ?? (await rows("listAttachments", detail, signal));
      const comments = await rows("listComments", detail, signal);
      const ids = new Set<string>(comments.map((c) => c.id));
      if (files.some((f) => f.commentId != null && !ids.has(f.commentId)))
        pause("incomplete comments: dangling attachment", CHANGED);
      const owned = new Map(
        store.evidence(detail.organizationId, detail.teamId, taskId).map((e) => [e.id, e]),
      );
      return comments
        .sort(
          (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id),
        )
        .map((c) => ({
          parentId: c.parentId,
          id: c.id,
          body: c.body,
          authorName: owned.get(c.id)?.authorName ?? c.authorName,
          createdAt: c.createdAt,
          kind: owned.has(c.id) ? ("agent" as const) : ("external" as const),
          threadId: owned.get(c.id)?.threadId ?? null,
          attachments: files.filter((a) => a.commentId === c.id),
        }));
    },
    nativeCrew: (ids, signal, denied) =>
      noteCrew(shared.warm, crewKey, readNativeCrew(shared, scopes(), ids, signal, denied)),
    crewLoading: shared.warm.loading.bind(null, crewKey),
  };
}

function writeMethods(
  shared: Shared,
  { scopes, target, byId }: ScopeCtx,
): Pick<TasksClient, WriteKeys> {
  const { client, bindings, store, writes, remember, rows } = shared;
  const desired = (taskId: string) => (store.hasLiveTaskOwner(taskId) ? ("app" as const) : null);
  // Initial writes can overlap: a new owner must not wait for a lost reply.
  // Serialize repairs across Captains and recheck ownership on both sides of every RPC.
  function reconcileDelegate(scope: Scope, taskId: string, signal?: AbortSignal) {
    const repair = async () => {
      for (;;) {
        const { organizationId, teamId } = await bindings.validate(scope);
        const delegate = desired(taskId);
        const args = contract.updateTask.input.parse({ organizationId, teamId, taskId, delegate });
        const r = await client.updateTask(args, signal);
        if (delegate === desired(taskId)) return remember(scope, unwrap(r).task);
        if (!r.ok && r.error.outcome !== "unknown") unwrap(r);
      }
    };
    return run(shared.repairing(taskId, () => call(repair)));
  }
  const hasThread = async (detail: object, threadId: string, signal?: AbortSignal) =>
    (await rows("listTaskThreads", detail, signal)).some((l) => l.threadId === threadId);
  return {
    recoverWrites: writes.recover,
    reserveAskComment(kind, task, askId, body, author) {
      const scope = one(scopes().filter((s) => sameTeam(s, task)));
      writes.reserve(
        scope,
        { body, taskId: task.id, taskKey: task.key, evidence: { kind, askId } },
        scope.captainId,
        author,
      );
    },
    reserveReport(task, { body, evidence, author, threadId }) {
      // Any repo on the team will do: the comment names the team, not the repo.
      const scope = one(
        scopes()
          .filter((s) => sameTeam(s, task))
          .slice(0, 1),
      );
      writes.reserve(
        scope,
        { body, taskId: task.id, taskKey: task.key, evidence },
        threadId,
        author,
      );
    },
    async createTask(input) {
      const scope = one(scopes().filter((s) => projectId(s) === input.projectId));
      const { organizationId, teamId } = await bindings.validate(scope);
      const { projectId: _project, adoptThread, ...fields } = input;
      const task = contract.createTask.input
        .omit({ id: true, mapRevision: true })
        .parse({ organizationId, teamId, ...fields, priority: input.priority ?? "none" });
      const row = await writes.submit(
        scope,
        { task, adopt: adoptThread },
        adoptThread ?? scope.captainId,
        store.captain(scope.captainId)?.name ?? scope.captainId,
      );
      if (!("title" in row) || row.title === undefined) pause("missing task");
      return remember(scope, row);
    },
    async setTaskDelegate({ taskId, delegate }, signal) {
      if (!(await client.supports("delegate-app", signal))) return;
      const scope = await byId(taskId);
      const { organizationId, teamId } = await bindings.validate(scope);
      if (delegate !== desired(taskId)) return;
      const args = contract.updateTask.input.parse({ organizationId, teamId, taskId, delegate });
      const r = await client.updateTask(args, signal);
      if (r.ok ? delegate !== desired(taskId) : r.error.outcome === "unknown") {
        await reconcileDelegate(scope, taskId, signal);
        return;
      }
      remember(scope, unwrap(r).task);
    },
    async updateTaskStatus({ taskId, status, delegate, from }) {
      const t = await target(taskId);
      const delegating = delegate !== undefined && (await client.supports("delegate-app"));
      if (from && !from.includes(t.task.status))
        return delegating ? reconcileDelegate(t.scope, taskId) : remember(t.scope, t.task);
      for (let attempt = 0; ; attempt++) {
        const delegation = delegating ? { delegate: desired(taskId) } : {};
        const args = contract.updateTask.input.parse({
          ...delegation,
          ...t.id,
          status,
          mapRevision: t.mapRevision,
          expectedStateId: t.task.stateId,
        });
        const r = await client.updateTask(args);
        if (r.ok && delegating && delegation.delegate !== desired(taskId))
          return reconcileDelegate(t.scope, taskId);
        if (!r.ok && r.error.code === "conflict") pause(`conflict: ${r.error.message}`, CHANGED);
        if (r.ok || r.error.outcome !== "unknown") return remember(t.scope, unwrap(r).task);
        const current = unwrap(await client.getTask(t.detail)).task;
        if (current.status === status) {
          if (!delegating) return remember(t.scope, current);
          return reconcileDelegate(t.scope, taskId);
        }
        if (current.stateId !== args.expectedStateId)
          pause("conflict: intervening status change", CHANGED);
        if (attempt) pause("status change unconfirmed", CHANGED);
      }
    },
    async attachThread({ taskId, ...fields }, signal) {
      const { id, detail } = await target(taskId);
      if (await hasThread(detail, fields.threadId, signal)) return;
      const r = await client.taskThreadsAttach(
        contract.taskThreadsAttach.input.parse({ ...id, ...fields }),
        signal,
      );
      if (!r.ok && r.error.outcome === "unknown") {
        if (await hasThread(detail, fields.threadId, signal).catch(() => unwrap(r))) return;
        pause("attach not confirmed", CHANGED);
      }
      unwrap(r);
    },
    async detachThread({ taskId, threadId }) {
      const { detail, id } = await target(taskId);
      const [link, duplicate] = (await rows("listTaskThreads", detail)).filter(
        (l) => l.threadId === threadId,
      );
      if (duplicate) pause("ambiguous thread attachment");
      if (!link) return;
      const r = await client.taskThreadsDetach({
        ...id,
        threadId: link.threadId,
        attachmentId: link.id,
      });
      if (!r.ok && r.error.outcome === "unknown" && !(await hasThread(detail, threadId))) return;
      unwrap(r);
    },
    async createComment({ taskId, body, evidence, author, threadId }) {
      if (!evidence) pause("missing comment provenance");
      const t = await target(taskId);
      return writes.submit(
        t.scope,
        { body, taskId, taskKey: t.task.key, evidence },
        threadId,
        author,
      );
    },
  };
}

export function nativeTasks(
  client: TasksClientV2,
  bindings: Bindings,
  store: Store,
  options?: WriteOptions,
): TasksClient {
  const shared = makeShared(client, bindings, store, options);
  const scoped = (captainId?: string, bbProjectId?: string): TasksClient => {
    const ctx = makeScopeCtx(shared, captainId, bbProjectId);
    return {
      forCaptain: scoped,
      ...readMethods(shared, ctx, captainId),
      ...writeMethods(shared, ctx),
    };
  };
  return scoped();
}
