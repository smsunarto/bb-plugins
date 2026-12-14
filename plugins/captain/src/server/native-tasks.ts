import { grantDenied, problem, nativeSnapshots, type LinkBatch } from "./native-snapshots.ts";
import { linearUrl } from "../contract/task-url.ts";
import { mapLimit } from "./deadline.ts";
import { nativeWrites, type WriteOptions } from "./native-writes.ts";
import { pause, projectId, unwrap, type Scope, type Bindings } from "./native-bindings.ts";
import {
  SNAPSHOT_MAX_THREADS,
  OPEN_STATUSES,
  type TasksClient,
  type TasksTask,
} from "./tasks-client.ts";
import { collectEvidence, type TasksClientV2 } from "./tasks-v2.ts";
import { contract, type Result } from "./tasks-v2-contract.ts";
import type { Store } from "./store.ts";

type NativeTask = Extract<Result<"getTask">, { ok: true }>["task"];
type Paged = "listTaskThreads" | "listAttachments" | "listComments" | "crewSnapshot" | "listTasks";
type Row<M extends Paged> = Extract<Result<M>, { ok: true }>["items"][number];

function one(options: Scope[]) {
  const [scope] = options;
  if (!scope || options.length !== 1)
    pause("unbound or ambiguous team; select one bound bb project");
  return scope;
}
function issueScope(scopes: Scope[], task: Pick<TasksTask, "organizationId" | "teamId">) {
  return one(
    scopes.filter(
      (s) =>
        s.repo.linearTeamId === task.teamId && s.repo.linearOrganizationId === task.organizationId,
    ),
  );
}
const noPresets = async () => [];
const disabled = async () => pause("legacy provisioning unavailable in v2");
export function nativeTasks(
  client: TasksClientV2,
  bindings: Bindings,
  store: Store,
  options?: WriteOptions,
): TasksClient {
  const snapshots = nativeSnapshots(client, bindings);
  const writes = nativeWrites(client, bindings, store, options);
  // A detail call must retain the team of the preceding lookup. Never retry an issue on a different team.
  const seen = new Map<string, Map<string, Scope>>();
  function remember(scope: Scope, task: NativeTask): TasksTask {
    bindings.current(scope);
    const scopes = seen.get(task.id) ?? new Map<string, Scope>();
    const previous = scopes.get(scope.captainId);
    if (previous && projectId(previous) !== projectId(scope) && bindings.isCurrent(previous))
      pause("wrong_team: issue moved, rebind before continuing");
    scopes.set(scope.captainId, scope);
    seen.set(task.id, scopes);
    return { ...task, url: linearUrl(task.url), projectId: projectId(scope) };
  }
  async function rows<M extends Paged>(method: M, input: object, signal?: AbortSignal) {
    const result = await collectEvidence<Row<M>>(async (cursor) => {
      const args = contract[method].input.parse({ ...input, limit: 500, cursor });
      return client[method](args as never, signal) as Promise<Result<M>>;
    });
    return unwrap(result).items;
  }
  // Incomplete link evidence may enrich local rows but never remove them.
  async function readLinks(input: object, signal?: AbortSignal): Promise<LinkBatch> {
    for (let attempt = 0; ; attempt++) {
      const result: LinkBatch = { items: [], complete: true };
      let revision: string | undefined;
      const cursors = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await client.crewSnapshot(
          contract.crewSnapshot.input.parse({ ...input, cursor, limit: 500 }),
          signal,
        );
        if (!page.ok && page.error.code === "stale_cursor" && !attempt) break;
        const row = unwrap(page);
        if (revision && revision !== row.snapshot.revision) {
          if (attempt) pause("inconsistent crew revision");
          break;
        }
        revision = row.snapshot.revision;
        result.complete &&=
          row.snapshot.complete && row.snapshot.freshness === "current" && !row.truncated;
        result.items.push(...row.items);
        if (!row.nextCursor) return result;
        if (cursors.has(row.nextCursor)) pause("invalid crew continuation");
        cursor = row.nextCursor;
        cursors.add(cursor);
      } while (cursor);
    }
  }
  async function discover(candidates: Scope[], taskId: string, snapshot: boolean) {
    // A UUID-only command or a cold restart may have no remembered team. Only
    // discover among this Captain's grants. Never rediscover a pinned issue.
    const found = await mapLimit(candidates, 4, async (scope) => {
      const entry = snapshot ? snapshots.active(scope) : undefined;
      try {
        if (entry) return (await entry.detail(taskId)) ? scope : null;
        const { teamId, organizationId } = await bindings.validate(scope);
        const result = await client.getTask(
          contract.getTask.input.parse({ organizationId, teamId, taskId, consistency: "fresh" }),
        );
        if (!result.ok && result.error.code === "not_found") return null;
        unwrap(result);
        return scope;
      } catch (error) {
        // Another bound team may own this UUID. Only defer wrong_team.
        if (problem(error) === "wrong_team") return { error };
        throw error;
      }
    });
    const matches = found.filter((item): item is Scope => item !== null && "repo" in item);
    if (matches.length) return one(matches);
    for (const item of found) if (item && "error" in item) throw item.error;
    pause("not_found", { code: "not_found" });
  }
  function reserveAskComment(scopes: () => Scope[]): NonNullable<TasksClient["reserveAskComment"]> {
    return (kind, task, askId, body, author) => {
      const scope = issueScope(scopes(), task);
      writes.reserve(
        scope,
        { body, taskId: task.id, taskKey: task.key, evidence: { kind, askId } },
        scope.captainId,
        author,
      );
    };
  }
  function scoped(captainId?: string, bbProjectId?: string): TasksClient {
    function scopes() {
      const captains = captainId ? [store.captain(captainId)] : store.liveCaptains();
      return captains.flatMap(
        (c) =>
          c?.repos.flatMap((repo) =>
            repo.linearTeamId && (!bbProjectId || repo.bbProjectId === bbProjectId)
              ? [{ captainId: c.threadId, repo }]
              : [],
          ) ?? [],
      );
    }
    async function byId(taskId: string, snapshot = false) {
      if (bbProjectId) return one(scopes());
      const mapped = store.issueScope(taskId);
      if (mapped && captainId)
        return one(
          scopes().filter(
            (s) =>
              s.repo.linearOrganizationId === mapped.organizationId &&
              s.repo.linearTeamId === mapped.teamId,
          ),
        );
      const options = [...(seen.get(taskId)?.values() ?? [])].filter(
        (s) => !captainId || s.captainId === captainId,
      );
      if (options.length || !captainId) return one(options);
      const candidates = scopes();
      if (candidates.length <= 1) return one(candidates);
      return discover(candidates, taskId, snapshot);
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
      const result = unwrap(await client.getTask(detail));
      bindings.refresh(scope, result.task.key.split("-")[0]!);
      remember(scope, result.task);
      return {
        scope,
        task: result.task,
        mapRevision,
        detail,
        id: { organizationId, teamId, taskId: detail.taskId },
      };
    }
    async function lookupScope(taskKey: string) {
      const prefix = taskKey.split("-")[0];
      const match = (s: Scope) => s.repo.linearTeamKey === prefix;
      const bound = scopes();
      let candidates = bound.filter(match);
      if (!candidates.length) {
        await bindings.refreshKeys(bound);
        candidates = scopes().filter(match);
      }
      const scope = one(candidates);
      const { organizationId, teamId, grants } = await bindings.validate(scope);
      const repos = store.captain(scope.captainId)?.repos ?? [];
      const matches = grants.filter(
        (g) =>
          g.key === prefix &&
          repos.some(
            (r) => r.linearOrganizationId === g.organizationId && r.linearTeamId === g.teamId,
          ),
      );
      if (matches.length > 1) pause("ambiguous team key; use --issue <uuid>");
      return { scope, organizationId, teamId, prefix };
    }

    return {
      forCaptain: scoped,
      watchBinding(id, signal, notify) {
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
      },
      issueUrl(id, issueId, stored) {
        let denied = false;
        for (const repo of store.captain(id)?.repos ?? []) {
          const entry = snapshots.active({ captainId: id, repo });
          denied ||= entry?.unavailable() ?? false;
          const task = entry?.peek()?.items.find((t) => t.id === issueId);
          if (task) return linearUrl(task.url);
        }
        return denied ? null : linearUrl(store.issueScope(issueId)?.url ?? stored);
      },
      async projectSnapshot(id, statuses) {
        const scope = one(scopes().filter((s) => projectId(s) === id));
        const page = await snapshots.read(scope);
        return {
          tasks: page.items
            .filter((t) => statuses.includes(t.status))
            .map((t) => remember(scope, t)),
          truncated:
            page.truncated || !page.snapshot.complete || page.snapshot.freshness === "stale",
        };
      },
      deniedProjects(id) {
        const denied = new Map<string, string>();
        for (const repo of store.captain(id)?.repos ?? []) {
          const scope = { captainId: id, repo };
          if (snapshots.active(scope)?.unavailable())
            denied.set(projectId(scope), repo.bbProjectId);
        }
        return denied;
      },
      async snapshotTask(id) {
        for (const scope of scopes()) {
          const entry = snapshots.active(scope);
          if (!entry) continue;
          const page = entry.peek();
          if (!page) continue;
          const task = page.items.find((t) => t.id === id);
          if (task) return remember(scope, task);
        }
        const scope = await byId(id, true);
        const entry = snapshots.active(scope);
        if (!entry) return this.getTask(id);
        const task = await entry.detail(id);
        return task ? remember(scope, task) : null;
      },
      async allAttachments(id) {
        return rows("listAttachments", (await target(id)).detail);
      },
      recoverWrites: writes.recover,
      reserveAskComment: reserveAskComment(scopes),
      listPresets: noPresets,
      createPreset: disabled,
      createProject: disabled,
      linkProject: disabled,
      async listProjects() {
        return scopes().map((s) => ({
          id: projectId(s),
          native: s,
          name: s.repo.bbProjectId,
          prefix: s.repo.linearTeamKey!,
          linkedBbProjectId: null,
        }));
      },
      async getTaskByKey(taskKey) {
        const old = store.oldKey(taskKey);
        if (old === undefined)
          pause("missing or incomplete migration manifest; use --issue <uuid>");
        if (old?.status === "excluded")
          pause(
            "archived " +
              taskKey +
              " " +
              JSON.stringify(old.archiveLocator) +
              "; use --issue <uuid> for a current occupant",
          );
        const destination = old
          ? old.identifier +
            " " +
            (linearUrl(old.url) ?? "") +
            "; use --issue <uuid> for a current occupant"
          : "";
        if (old && old.legacyKey !== taskKey)
          pause("legacy alias " + taskKey + " maps to " + destination);
        try {
          if (!/^[A-Z][A-Z0-9]{0,6}-[1-9][0-9]*$/u.test(taskKey)) pause("invalid native issue key");
          const { scope, organizationId, teamId, prefix } = await lookupScope(taskKey);
          if (old && (old.teamId !== teamId || old.organizationId !== organizationId))
            pause("wrong team");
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
          if (!result.ok && result.error.code === "not_found" && !old) return null;
          const task = unwrap(result).task;
          if (old && old.issueId !== task.id) pause("legacy key collision");
          return remember(scope, task);
        } catch (error) {
          if (old) pause(String(error) + "; migrated to " + destination);
          throw error;
        }
      },
      async getTask(taskId) {
        const t = await target(taskId);
        return remember(t.scope, t.task);
      },
      async listOpenTasks(q) {
        const selected = q.projectId
          ? [one(scopes().filter((s) => projectId(s) === q.projectId))]
          : scopes();
        // Overview and adopt menus cap the number of rows they display. Preserve their cursor.
        if (q.projectId && !q.taskIds) {
          const scope = one(selected);
          const { organizationId, teamId } = await bindings.validate(scope);
          const args = contract.listTasks.input.parse({
            organizationId,
            teamId,
            limit: q.limit,
            cursor: q.cursor,
            filter: { kind: "team", statuses: q.statuses ?? OPEN_STATUSES },
          });
          const page = unwrap(await client.listTasks(args));
          if (!page.snapshot.complete || page.snapshot.freshness !== "current" || page.truncated)
            pause("incomplete native task page");
          return { tasks: page.items.map((t) => remember(scope, t)), nextCursor: page.nextCursor };
        }
        const lists = await Promise.all(
          selected.map(async (scope) => {
            const { organizationId, teamId } = await bindings.validate(scope);
            const filter = {
              kind: q.taskIds ? "ids" : "team",
              statuses: q.statuses ?? OPEN_STATUSES,
              ...(q.taskIds ? { taskIds: q.taskIds } : {}),
            };
            const page = await rows("listTasks", { organizationId, teamId, filter });
            return page.map((t) => remember(scope, t));
          }),
        );
        return { tasks: lists.flat(), nextCursor: null };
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
      async updateTaskStatus({ taskId, status }) {
        const t = await target(taskId);
        const args = contract.updateTask.input.parse({
          ...t.id,
          status,
          mapRevision: t.mapRevision,
          expectedStateId: t.task.stateId,
        });
        for (let attempt = 0; ; attempt++) {
          store.cutover.close();
          const r = await client.updateTask(args);
          if (r.ok || r.error.outcome !== "unknown") return remember(t.scope, unwrap(r).task);
          const current = unwrap(await client.getTask(t.detail)).task;
          if (current.status === status) return remember(t.scope, current);
          if (current.stateId !== args.expectedStateId)
            pause("conflict: intervening status change");
          if (attempt) pause("status change unconfirmed");
        }
      },
      async listSubtasks(taskId) {
        const { scope, id } = await target(taskId);
        return (
          await rows("listTasks", {
            organizationId: id.organizationId,
            teamId: id.teamId,
            filter: { kind: "children", parentTaskId: taskId },
          })
        ).map((t) => remember(scope, t));
      },
      async listAttachments(taskId) {
        return (await rows("listAttachments", (await target(taskId)).detail)).filter(
          (a) => a.commentId === null,
        );
      },
      async taskThreads(taskId) {
        return (await rows("listTaskThreads", (await target(taskId)).detail)).map(
          ({ threadId, liveStatus, presetName }) => ({
            threadId,
            liveStatus,
            presetName: presetName ?? undefined,
          }),
        );
      },
      async listTaskPullRequests(taskId) {
        return unwrap(await client.listTaskPullRequests((await target(taskId)).detail));
      },
      async attachThread({ taskId, ...fields }, signal) {
        const { id, detail } = await target(taskId);
        if (
          (await rows("listTaskThreads", detail, signal)).some(
            (l) => l.threadId === fields.threadId,
          )
        )
          return;
        store.cutover.close();
        const r = await client.taskThreadsAttach(
          contract.taskThreadsAttach.input.parse({ ...id, ...fields }),
          signal,
        );
        if (!r.ok && r.error.outcome === "unknown") {
          const links = await rows("listTaskThreads", detail, signal).catch(() => unwrap(r));
          if (links.some((l) => l.threadId === fields.threadId)) return;
          pause("attach not confirmed");
        }
        unwrap(r);
      },
      async detachThread({ taskId, threadId }) {
        const { detail, id } = await target(taskId);
        const links = await rows("listTaskThreads", detail);
        const [link, duplicate] = links.filter((l) => l.threadId === threadId);
        if (duplicate) pause("ambiguous thread attachment");
        if (link) {
          store.cutover.close();
          const r = await client.taskThreadsDetach({
            ...id,
            threadId: link.threadId,
            attachmentId: link.id,
          });
          if (
            !r.ok &&
            r.error.outcome === "unknown" &&
            !(await rows("listTaskThreads", detail)).some((l) => l.threadId === threadId)
          )
            return;
          unwrap(r);
        }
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
      async listComments(taskId, signal, supplied) {
        const { detail } = await target(taskId);
        const files = supplied ?? (await rows("listAttachments", detail, signal));
        const comments = await rows("listComments", detail, signal);
        const ids = new Set<string>(comments.map((c) => c.id));
        if (files.some((f) => f.commentId != null && !ids.has(f.commentId)))
          pause("incomplete comments: dangling attachment");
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
            kind: owned.has(c.id) ? "agent" : "external",
            threadId: owned.get(c.id)?.threadId ?? null,
            attachments: files.filter((a) => a.commentId === c.id),
          }));
      },
      nativeCrew,
      async crewSnapshot(threadIds, _since, signal) {
        return (await nativeCrew(threadIds, signal)).rows;
      },
    };
    async function nativeCrew(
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
      const candidates = scopes();
      const groups = await Promise.allSettled(
        candidates.map(async (scope) => {
          const entry = snapshots.active(scope);
          if (entry) await entry.read();
          const { organizationId, teamId } = await (entry
            ? bindings.snapshot(scope)
            : bindings.validate(scope));
          // Only publish a team after every batch succeeds. A missing batch cannot prove detachment.
          const pages = await mapLimit(
            batches,
            1,
            (batch) => {
              const load = (abort?: AbortSignal) =>
                readLinks({ organizationId, teamId, threadIds: batch }, abort);
              return entry ? entry.crew(batch, load) : load(signal);
            },
            signal,
          );
          signal?.throwIfAborted();
          return {
            complete: pages.every((p) => p.complete),
            rows: pages
              .flatMap((p) => p.items)
              .map((row) => ({
                threadId: row.threadId,
                liveStatus: row.liveStatus,
                attachedAt: row.attachedAt,
                updatedAt: row.updatedAt,
                lastNotifyingComment: null,
                presetName: row.presetName ?? "",
                task: remember(scope, row.task),
                parentTask: row.parentTask ? remember(scope, row.parentTask) : null,
              })),
          };
        }),
      );

      signal?.throwIfAborted();
      groups.forEach((group, index) => {
        if (group.status === "rejected" && grantDenied(group.reason)) {
          const scope = candidates[index]!;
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
  }
  return scoped();
}
