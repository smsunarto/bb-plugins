import { createHash } from "node:crypto";
import { z } from "zod";
import { pullRequestsForThreads } from "../api";
import { liveStatusFromThread } from "../lifecycle/live-status";
import { failure, type Input, type Method } from "../shared/v2-contract";
import { applyLinks, budget, type Binding, type Cache, type LiveQuery, type Scope } from "./cache";
import {
  MissingGrant,
  fail,
  type Attachment,
  type Comment,
  type Data,
  type Issue,
  type Workflow,
} from "./data";
export const priorities = ["none", "urgent", "high", "medium", "low"];
export function task(scope: Scope, row: Issue, map?: Workflow) {
  if (row.team.id !== scope.teamId) fail("wrong_team");
  const status = map?.states.find((s) => s.id === row.state.id)?.status;
  if (!status) fail("invalid_state_map");
  const statusChangedAt =
    status === "done"
      ? row.completedAt
      : status === "canceled"
        ? row.canceledAt
        : status === "in_progress"
          ? row.startedAt
          : null;
  return {
    ...scope,
    id: row.id,
    key: row.identifier,
    url: row.url,
    title: row.title,
    description: row.description ?? "",
    priority: priorities[row.priority],
    stateId: row.state.id,
    status,
    parentId: row.parent?.id ?? null,
    updatedAt: row.updatedAt,
    statusChangedAt,
  };
}
function projectTasks(
  scope: Scope,
  rows: Issue[],
  map: Workflow | undefined,
  f: Input<"listTasks">["filter"],
) {
  const statuses = f.kind === "children" ? null : new Set(f.statuses);
  rows.sort(
    (a, c) =>
      (f.kind === "children"
        ? (a.subIssueSortOrder ?? Infinity) - (c.subIssueSortOrder ?? Infinity)
        : a.sortOrder - c.sortOrder) || a.id.localeCompare(c.id),
  );
  return rows
    .map((row) => task(scope, row, map))
    .filter((t) =>
      f.kind === "children" ? t.parentId === f.parentTaskId : statuses?.has(t.status),
    );
}
function requestedIssues(
  scope: Scope,
  ids: Set<string>,
  cached: Map<string, Issue>,
  extra: Issue[],
) {
  const selected = new Map<string, Issue>();
  for (const id of ids) {
    const row = cached.get(id);
    if (row) selected.set(id, row);
  }
  for (const row of extra) {
    if (row.team.id !== scope.teamId) fail("wrong_team");
    if (!ids.has(row.id)) continue;
    const previous = selected.get(row.id);
    if (!previous || Date.parse(previous.updatedAt) <= Date.parse(row.updatedAt))
      selected.set(row.id, row);
  }
  return [...selected.values()].filter((row) => !row.archivedAt && !row.trashed);
}
// The team revision only covers cached rows. Use the final sorted order so
// changing Linear's response order alone doesn't invalidate a continuation.
function overflowRevision(rows: Issue[], cached: Map<string, Issue>) {
  const versions = rows
    .filter((row) => cached.get(row.id) !== row)
    .map((row) => [row.id, row.updatedAt, row.state.id, row.sortOrder]);
  return versions.length ? hash(versions) : undefined;
}
function comment(row: Comment, taskId: string, appUserId: string) {
  if (row.issueId !== taskId) fail("scope_mismatch");
  const bot = row.botActor ?? (row.user?.id === appUserId ? row.user : null);
  const actor = bot ?? row.externalUser ?? row.user;
  return {
    ...row,
    taskId,
    authorName: actor?.name || "Unknown",
    actorId: actor?.id ?? null,
    actorKind: bot ? "bot" : row.externalUser ? "external" : row.user ? "user" : "unknown",
    source: { kind: "external", threadId: null },
  };
}
function hash(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
function page<T extends { id: string } | { teamId: string }>(
  method: Method,
  input: { cursor?: string; limit: number },
  items: T[],
  snapshot: {
    generation: string;
    revision: string;
    asOf: string;
    complete: boolean;
    freshness: string;
  },
  partial = false,
  overflowVersions?: string,
) {
  const { cursor, ...query } = input;
  // Cached task and crew rows already have a membership revision. Avoid hashing
  // thousands of issue descriptions for every page.
  const membership =
    method === "listTasks" || method === "crewSnapshot"
      ? items.map((row) => ("id" in row ? row.id : row.teamId))
      : items;
  const token = hash([
    method,
    query,
    snapshot.generation,
    snapshot.revision,
    membership,
    ...(overflowVersions ? [overflowVersions] : []),
  ]);
  const offset = cursor ? Number(cursor.split(".")[1]) : 0;
  if (
    cursor &&
    (cursor !== token + "." + offset ||
      !Number.isSafeInteger(offset) ||
      offset <= 0 ||
      offset >= items.length)
  )
    fail("stale_cursor");
  const end = offset + input.limit;
  const last = end >= items.length;
  return {
    ok: true,
    snapshot,
    items: items.slice(offset, end),
    nextCursor: last ? null : token + "." + end,
    truncated: last && partial,
  };
}
export async function teams(cache: Cache, d: Data, input: Input<"listTeams">) {
  const { organizations, projectMap } = await d.call("dataWorkspaces", {});
  const items: { organizationId: string; teamId: string; key: string; name: string }[] = [];
  const mapped = new Set<string>();
  const labelProjects = new Set<string>();
  const pending = organizations.values();
  async function discoverNext(): Promise<void> {
    const next = pending.next();
    if (next.done) return;
    const org = next.value;
    const cached = cache.organization(org.id);
    cached.checkGrant(org.appUserId, org.scopes);
    append(org, await cached.loadTeams(d));
    return discoverNext();
  }
  await Promise.all([discoverNext(), discoverNext()]);
  function append(
    org: (typeof organizations)[number],
    rows: { key: string; name: string; id: string }[],
  ) {
    const organizationId = org.id;
    for (const t of rows) {
      items.push({ organizationId, teamId: t.id, key: t.key, name: t.name });
      const entries = projectMap.filter(
        (m) =>
          m.team === t.key.toUpperCase() &&
          (m.workspace === null
            ? organizations.length === 1
            : m.workspace === organizationId ||
              m.workspace.toLowerCase() === org.urlKey.toLowerCase()),
      );
      // Mirror mappedProject: later entries win within a scope, then own
      // routes override shared ones for the same case-insensitive label.
      const routes = new Map(
        entries
          .sort((a, b) => Number(!!a.workspace) - Number(!!b.workspace))
          .map((m) => [m.label?.toLowerCase() ?? null, m.projectId]),
      );
      if (routes.get(null) === input.bbProjectId) mapped.add(t.id);
      routes.delete(null);
      for (const project of routes.values()) labelProjects.add(project);
    }
  }
  for (const [id, o] of cache.orgs)
    if (!organizations.some((org) => org.id === id)) {
      o.reset();
      cache.orgs.delete(id);
    }
  items.sort((a, b) => a.key.localeCompare(b.key) || a.teamId.localeCompare(b.teamId));
  const teamIds = [...mapped].sort();
  const resolution =
    teamIds.length > 1
      ? { kind: "ambiguous", teamIds }
      : teamIds.length
        ? { kind: "mapped", teamId: teamIds[0] }
        : labelProjects.has(input.bbProjectId)
          ? { kind: "labelScoped" }
          : null;
  return {
    ...page("listTeams", input, items, {
      generation: cache.generation,
      revision: hash([items, resolution]),
      asOf: new Date().toISOString(),
      freshness: "current",
      complete: true,
    }),
    projectMap: resolution,
  };
}
async function appActor(
  d: Data,
  scope: Scope,
  assigning?: Awaited<ReturnType<Data["delegateWorkspaces"]>>,
) {
  const { organizations } = assigning ?? (await d.call("dataWorkspaces", {}));
  const org = organizations.find((o) => o.id === scope.organizationId);
  if (
    !org?.appUserId ||
    (assigning &&
      (!org.scopes.some((s) => s === "app:assignable" || s === "write") ||
        !z.uuid().safeParse(org.appUserId).success))
  )
    fail("unauthorized");
  return org.appUserId;
}
async function delegation(
  d: Data,
  scope: Scope,
  value: "app" | null | undefined,
): Promise<{ delegateId?: string | null }> {
  if (value === undefined) return {};
  const workspaces = await d.delegateWorkspaces();
  if (!workspaces) fail("unavailable");
  if (value === null) return { delegateId: null };
  return { delegateId: await appActor(d, scope, workspaces) };
}
async function issue(d: Data, scope: Scope, id: string) {
  const rows = await d.pages("dataIssues", { ...scope, ids: [id] });
  if (rows.length && rows[0].id !== id) fail("scope_mismatch");
  if (rows.length) return rows[0];
  const row = await d.call("dataIssue", { ...scope, id }).catch((e) => {
    if (e instanceof MissingGrant) fail("not_found");
    throw e;
  });
  if (row.id !== id) fail("scope_mismatch");
  return row;
}
/** Rows from Linear. While calls are short, only what no usable live read covers is asked for. */
async function liveIssues({ b, org }: ReturnType<Cache["bind"]>, d: Data, query: LiveQuery) {
  const known = org.mayReuseLive(b) ? b.recallLive(query) : undefined;
  const missing = known ? known.missing : query;
  if (!missing) return { rows: known?.rows ?? [], at: known?.at ?? Date.now() };
  const start = Date.now();
  const read = known
    ? b.readLive(d, missing)
    : d.pages("dataIssues", { ...b.scope, ...missing }).then((rows) => ({ rows, at: start }));
  const { rows, at } = await read.catch((e) => {
    if (failure.safeParse(e).data?.error.code === "rate_limited") org.refusedAt = Date.now();
    throw e;
  });
  return { rows: [...(known?.rows ?? []), ...rows], at: Math.min(at, known?.at ?? at) };
}
// Even a write with an unknown outcome may have changed what was read before it.
function issueWrite(
  b: Binding,
  d: Data,
  method: "dataIssueCreate" | "dataIssueUpdate",
  input: object,
) {
  return d.call(method, input).finally(() => b.forgetLive());
}
function knowsState(map: Workflow | undefined, row: Issue) {
  return map?.states.some((s) => s.id === row.state.id);
}
export function handlers(cache: Cache, d: Data, scope: Scope, consumer: "rpc" | "cli" = "rpc") {
  const { b, org } = cache.bind(scope);
  const snapshot = (cached = false, includeLinks = false, taskIds?: string[]) => ({
    generation: cache.generation,
    // CLI detail cursors hash the complete fresh membership below. A background
    // team refresh between invocations must not invalidate an unchanged page.
    revision: consumer === "cli" ? "cli" : b.revision,
    asOf: new Date(cached && b.delta ? b.delta : Date.now()).toISOString(),
    complete: !cached || (!!b.full && !b.truncated),
    freshness:
      cached &&
      (!b.full ||
        b.uncertain ||
        (includeLinks && (org.linkUncertain || org.linkStale || org.linkDirty)) ||
        b.stale ||
        budget(org.level).stale ||
        b.hasPending(taskIds))
        ? "stale"
        : "current",
  });
  const target = (issueId: string) => ({ ...scope, issueId });
  async function workflow(fresh = false, check = false, reads = d) {
    if (!fresh && b.workflow && !b.stale) return b.workflow;
    const map = await b.loadMap(reads).catch((e) => {
      if (failure.safeParse(e).data?.error.code === "invalid_state_map") {
        b.workflow = undefined;
        b.problem = "invalid_state_map";
        b.full = 0;
        if (check) b.change([], true);
      }
      throw e;
    });
    b.setMap(map, check);
    return map;
  }
  async function targetedTasks(
    i: Input<"listTasks">,
    f: Extract<Input<"listTasks">["filter"], { kind: "ids" | "children" }>,
  ) {
    const invalidations = b.invalidations;
    const query = f.kind === "children" ? { parentId: f.parentTaskId } : { ids: f.taskIds };
    for (let attempt = 0; attempt < 2; attempt++) {
      const revision = b.revision;
      // A repeated gap replaces uncertainty without advancing the revision.
      const uncertain = b.uncertain;
      const [{ rows: fresh, at }, map] = await Promise.all([
        liveIssues({ b, org }, d, query),
        workflow(),
      ]);
      if (invalidations !== b.invalidations) fail(i.cursor ? "stale_cursor" : "warming", 2000);
      if (revision !== b.revision || uncertain !== b.uncertain) {
        if (i.cursor) fail("stale_cursor");
        continue;
      }
      const rows =
        f.kind === "ids"
          ? requestedIssues(scope, new Set(f.taskIds), new Map(), fresh)
          : fresh.filter((row) => !row.archivedAt && !row.trashed);
      const items = projectTasks(scope, rows, map, f);
      return page(
        "listTasks",
        i,
        items,
        { ...snapshot(), asOf: new Date(at).toISOString() },
        false,
        overflowRevision(rows, new Map()),
      );
    }
    fail("stale_cursor");
  }
  const { comments, links, live } = details(cache, d, scope);

  return {
    async getStateMap(i) {
      const map = await workflow(i.consistency === "fresh", true);
      return { ok: true, snapshot: snapshot(i.consistency === "snapshot"), ...map };
    },
    async watchChanges(i) {
      const result = await b.watch(i.since, i.waitMs, d.signal);
      return { ok: true, snapshot: snapshot(true), ...result };
    },
    async getTaskByKey(i) {
      const row = await d.call("dataIssue", { ...scope, id: i.taskKey });
      if (row.identifier !== i.taskKey) fail("not_found");
      const projected = task(scope, row, await workflow(!knowsState(b.workflow, row)));
      return { ok: true, snapshot: snapshot(), task: projected };
    },
    async getTask(i) {
      const cached =
        i.consistency === "snapshot" && b.full && !b.dirty.has(i.taskId) && b.issues.get(i.taskId);
      if (cached)
        return { ok: true, snapshot: snapshot(true), task: task(scope, cached, b.workflow) };
      const row = await issue(d, scope, i.taskId);
      const projected = task(scope, row, await workflow(!knowsState(b.workflow, row)));
      return { ok: true, snapshot: snapshot(), task: projected };
    },
    async listTasks(i) {
      b.checkProblem();
      const unavailable = i.cursor ? "stale_cursor" : "warming";
      const f = i.filter;
      if (
        (f.kind === "children" || f.kind === "ids") &&
        (!b.full ||
          b.uncertain ||
          b.stale ||
          b.hasPending(f.kind === "ids" ? f.taskIds : undefined))
      )
        return targetedTasks(i, f);
      if (!b.full) fail(unavailable, 2000);
      let rows: Issue[];
      if (f.kind === "ids") {
        const ids = new Set<string>(f.taskIds);
        const missing = b.truncated ? [...ids].filter((id) => !b.issues.has(id)) : [];
        const revision = b.revision;
        const extra = missing.length ? await d.pages("dataIssues", { ...scope, ids: missing }) : [];
        if (revision !== b.revision) fail(unavailable, 2000);
        rows = requestedIssues(scope, ids, b.issues, extra);
      } else rows = [...b.issues.values()];
      const items = projectTasks(scope, rows, b.workflow, f);
      if (f.kind === "ids")
        return page(
          "listTasks",
          i,
          items,
          { ...snapshot(true, false, f.taskIds), complete: true },
          false,
          overflowRevision(rows, b.issues),
        );
      return page("listTasks", i, items, snapshot(true), b.truncated);
    },
    async listAttachments(i) {
      const revision = b.revision;
      const rows = await d.pages("dataAttachments", target(i.taskId));
      if (consumer === "rpc" && i.consistency === "fresh" && cache.prefix) {
        if (revision !== b.revision) fail("stale_cursor");
        applyLinks(
          b,
          rows.filter((row) => row.url.startsWith(cache.prefix)),
          { issueId: i.taskId },
        );
      }
      const items = rows
        .filter((a) => a.metadata.bbKind !== "thread")
        .sort((a, c) => a.createdAt.localeCompare(c.createdAt) || a.id.localeCompare(c.id))
        .map((a) => ({
          id: a.id,
          fileName: a.title || a.url,
          commentId: z.uuid().safeParse(a.metadata.bbCommentId).data ?? null,
        }));
      return page("listAttachments", i, items, snapshot());
    },
    async listTaskThreads(i) {
      const fresh = i.consistency === "fresh";
      const source =
        consumer === "cli"
          ? threadLinks(await issueLinks(cache, d, scope, i.taskId), cache.prefix)
          : await links(fresh ? i.taskId : undefined);
      const p = page(
        "listTaskThreads",
        i,
        source.filter((l) => l.taskId === i.taskId),
        snapshot(!fresh, true),
      );
      return { ...p, items: await live(p.items) };
    },
    async listTaskPullRequests(i) {
      const fresh = i.consistency === "fresh";
      const rows = await live(
        (await links(fresh ? i.taskId : undefined)).filter((l) => l.taskId === i.taskId),
      );
      const prs = await pullRequestsForThreads(
        d.bb,
        rows.map((r) => ({ ...r, liveStatus: r.liveStatus === "unknown" ? "idle" : r.liveStatus })),
      );
      return { ok: true, snapshot: snapshot(!fresh, true), ...prs };
    },
    async crewSnapshot(i) {
      b.checkProblem();
      if (!b.full) fail(i.cursor ? "stale_cursor" : "warming", 2000);
      const wanted = new Set<string>(i.threadIds);
      const rows = (await links(undefined, i.cursor))
        .flatMap((l) => {
          const row = b.issues.get(l.taskId);
          if (!row || !wanted.has(l.threadId)) return [];
          const parent = row.parent && b.issues.get(row.parent.id);
          return [
            {
              ...l,
              task: task(scope, row, b.workflow),
              parentTask: parent ? task(scope, parent, b.workflow) : null,
              lastNotifyingComment: null,
            },
          ];
        })
        .sort(
          (a, c) =>
            a.threadId.localeCompare(c.threadId) ||
            a.taskId.localeCompare(c.taskId) ||
            a.id.localeCompare(c.id),
        );
      const p = page("crewSnapshot", i, rows, snapshot(true, true), b.truncated);
      return { ...p, items: await live(p.items) };
    },
    async createTask(i) {
      const map = await workflow(b.workflow?.mapRevision !== i.mapRevision, true, d.forWrite());
      if (map.mapRevision !== i.mapRevision) fail("conflict");
      const delegate = await delegation(d, scope, i.delegate);
      return recordWrite(
        b,
        await issueWrite(b, d, "dataIssueCreate", {
          ...scope,
          id: i.id,
          fields: {
            ...delegate,
            title: i.title,
            description: i.description,
            priority: priorities.indexOf(i.priority),
            stateId: map.destinations[i.status],
          },
        }),
        map,
        delegate.delegateId,
      );
    },
    async updateTask(i) {
      const reads = d.forWrite();
      const [current, map] =
        i.status === undefined
          ? [undefined, await workflow(false, false, reads)]
          : await Promise.all([
              reads.call("dataIssue", { ...scope, id: i.taskId }),
              workflow(b.workflow?.mapRevision !== i.mapRevision, true, reads),
            ]);
      if (
        current &&
        (current.id !== i.taskId ||
          current.state.id !== i.expectedStateId ||
          map.mapRevision !== i.mapRevision)
      )
        fail("conflict");
      const delegate = await delegation(d, scope, i.delegate);
      return recordWrite(
        b,
        await issueWrite(b, d, "dataIssueUpdate", {
          ...target(i.taskId),
          fields: {
            ...delegate,
            ...(i.status === undefined ? {} : { stateId: map.destinations[i.status] }),
          },
        }),
        map,
        delegate.delegateId,
      );
    },
    async taskThreadsAttach(i) {
      if (!cache.prefix) fail("unavailable");
      const { projectId } = await d.bb.sdk.threads.get({ threadId: i.threadId });
      const url =
        cache.prefix + encodeURIComponent(projectId) + "/threads/" + encodeURIComponent(i.threadId);
      const row = await d.call("dataAttachmentUpsert", {
        ...target(i.taskId),
        url,
        title: "bb thread",
        metadata: {
          bbKind: "thread",
          bbVersion: 1,
          bbThreadId: i.threadId,
          ...(i.presetName === null ? {} : { bbPresetName: i.presetName }),
        },
      });
      b.confirmLink(i.taskId, row.id, row);
      return { ok: true, threadId: i.threadId, attachmentId: row.id };
    },
    async taskThreadsDetach(i) {
      const link = (await links(i.taskId)).find(
        (l) => l.id === i.attachmentId && l.threadId === i.threadId && l.taskId === i.taskId,
      );
      if (!link) fail("scope_mismatch");
      await d.call("dataAttachmentDelete", {
        ...target(i.taskId),
        id: link.id,
        url: b.links.get(link.id)?.url,
      });
      b.confirmLink(i.taskId, link.id, null);
      return { ok: true, threadId: i.threadId };
    },
    async createComment(i) {
      const actorId = await appActor(d, scope);
      // Confirm attribution before submitting an irreversible comment.
      if (!actorId) fail("unauthorized");
      const row = await d.call("dataCommentCreate", {
        ...target(i.taskId),
        id: i.id,
        body: i.body,
      });
      b.change([i.taskId]);
      return { ok: true, comment: comment(row, i.taskId, actorId) };
    },
    async getComment(i) {
      const [actorId, row] = await Promise.all([
        appActor(d, scope),
        d
          .call("dataComment", { organizationId: scope.organizationId, id: i.commentId })
          .catch(async (e) => {
            if (!(e instanceof MissingGrant)) throw e;
            const found = (await comments(i.taskId)).find((c) => c.id === i.commentId);
            if (!found) fail("not_found");
            return found;
          }),
      ]);
      if ("issue" in row && row.issue.team.id !== scope.teamId) fail("wrong_team");
      return { ok: true, snapshot: snapshot(), comment: comment(row, i.taskId, actorId) };
    },
    async listComments(i) {
      const [actorId, rows] = await Promise.all([appActor(d, scope), comments(i.taskId)]);
      return page(
        "listComments",
        i,
        rows.map((c) => comment(c, i.taskId, actorId)),
        snapshot(),
      );
    },
  } satisfies {
    [M in Exclude<Method, "version" | "listTeams">]: (i: Input<M>) => Promise<unknown>;
  };
}

function details(cache: Cache, d: Data, scope: Scope) {
  const { b } = cache.bind(scope);
  async function comments(taskId: string) {
    const rows: Comment[] = [];
    const seen = new Set<string>();
    let continuation: string | undefined;
    for (;;) {
      const result = await d.call("dataComments", {
        ...scope,
        issueId: taskId,
        ...(continuation ? { continuation } : {}),
      });
      rows.push(...result.nodes);
      if (!result.continuation) break;
      if (seen.has(result.continuation)) fail("invalid_response");
      continuation = result.continuation;
      seen.add(continuation);
    }
    return rows.sort(
      (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id),
    );
  }
  async function links(issueId?: string, cursor?: string) {
    if (!cache.prefix) fail("unavailable");
    if (issueId) {
      const revision = b.revision;
      const rows = await issueLinks(cache, d, scope, issueId);
      if (revision !== b.revision) fail("stale_cursor");
      applyLinks(
        b,
        rows.filter((row) => row.url.startsWith(cache.prefix)),
        { issueId },
      );
    } else if (!b.linkFull) fail(cursor ? "stale_cursor" : "warming", 2000);
    return threadLinks([...b.links.values()], cache.prefix);
  }
  async function live<T extends { threadId: string }>(items: T[]) {
    const result = [];
    for (let i = 0; i < items.length; i += 12) {
      d.signal.throwIfAborted();
      result.push(
        ...(await Promise.all(
          items.slice(i, i + 12).map(async (item) => {
            try {
              return {
                ...item,
                liveStatus:
                  liveStatusFromThread(await d.bb.sdk.threads.get({ threadId: item.threadId })) ??
                  "unknown",
              };
            } catch {
              return { ...item, liveStatus: "unknown" as const };
            }
          }),
        )),
      );
    }
    return result;
  }
  return { comments, links, live };
}
export function recordWrite(
  b: import("./cache").Binding,
  row: Issue,
  map: Workflow,
  delegateId?: string | null,
) {
  if (
    delegateId !== undefined &&
    (delegateId === null ? row.delegate !== null : row.delegate?.id !== delegateId)
  )
    fail("unknown_outcome", null, true);
  const scope = b.scope;

  const previous = b.issues.get(row.id);
  const result = { ok: true, task: task(scope, row, map) };
  if (previous && Date.parse(previous.updatedAt) > Date.parse(row.updatedAt)) return result;
  if (previous || b.issues.size < 2000) {
    b.issues.set(row.id, row);
    b.written.add(row);
    if (b.dirty.has(row.id)) b.expediteWrite(row.id);
  } else b.truncated = true;
  b.change([row.id]);
  return result;
}

function threadLinks(rows: Attachment[], prefix: string) {
  return rows
    .flatMap((a) => {
      const { bbThreadId, bbPresetName, bbKind } = a.metadata;
      if (
        bbKind !== "thread" ||
        typeof bbThreadId !== "string" ||
        !bbThreadId ||
        !a.url.startsWith(prefix)
      )
        return [];
      const [project, segment, id, ...rest] = a.url.slice(prefix.length).split("/");
      if (!project || segment !== "threads" || id !== encodeURIComponent(bbThreadId) || rest.length)
        return [];
      return [
        {
          id: a.id,
          taskId: a.issue.id,
          threadId: bbThreadId,
          presetName: typeof bbPresetName === "string" ? bbPresetName : null,
          attachedAt: a.createdAt,
          updatedAt: a.updatedAt,
        },
      ];
    })
    .sort((a, b) => a.attachedAt.localeCompare(b.attachedAt) || a.id.localeCompare(b.id));
}

async function issueLinks(cache: Cache, d: Data, scope: Scope, issueId: string) {
  if (!cache.prefix) fail("unavailable");
  const rows = await d.pages("dataAttachments", { ...scope, issueId });
  return rows.filter((a) => a.issue.team.id === scope.teamId && a.issue.id === issueId);
}
// The CLI has a thread ID but no attachment ID. Read only the issue's links,
// without hydrating threads, and let Linear recheck ownership and URL on delete.
export async function detachThread(
  cache: Cache,
  d: Data,
  scope: Scope,
  issueId: string,
  threadId: string,
) {
  const rows = await issueLinks(cache, d, scope, issueId);
  const link = threadLinks(rows, cache.prefix).find(
    (l) => l.taskId === issueId && l.threadId === threadId,
  );
  const row = rows.find((a) => a.id === link?.id);
  if (!row || row.issue.team.id !== scope.teamId) fail("not_found");
  await d.call("dataAttachmentDelete", { ...scope, issueId, id: row.id, url: row.url });
  cache.orgs
    .get(scope.organizationId)
    ?.bindings.get(scope.teamId)
    ?.confirmLink(issueId, row.id, null);
  return { threadId };
}
