import { mapLimit } from "./deadline.ts";
import { randomUUID } from "node:crypto";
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

export function nativeTasks(client: TasksClientV2, bindings: Bindings, store: Store): TasksClient {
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
    return { ...task, projectId: projectId(scope) };
  }
  async function rows<M extends Paged>(method: M, input: object, signal?: AbortSignal) {
    const result = await collectEvidence<Row<M>>(async (cursor) => {
      const args = contract[method].input.parse({ ...input, limit: 500, cursor });
      return client[method](args as never, signal) as Promise<Result<M>>;
    });
    return unwrap(result).items;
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
    function one(options: Scope[]) {
      const [scope] = options;
      if (!scope || options.length !== 1)
        pause("unbound or ambiguous team; select one bound bb project");
      return scope;
    }
    function byId(taskId: string) {
      if (bbProjectId) return one(scopes());
      const options = [...(seen.get(taskId)?.values() ?? [])].filter(
        (s) => !captainId || s.captainId === captainId,
      );
      return one(options.length ? options : captainId ? scopes() : []);
    }
    async function target(taskId: string) {
      const scope = byId(taskId);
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
    const disabled = async () => pause("legacy provisioning unavailable in v2");
    return {
      forCaptain: scoped,
      listPresets: async () => [],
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
        if (!/^[A-Z][A-Z0-9]{0,6}-[1-9][0-9]*$/u.test(taskKey)) pause("invalid native issue key");
        const prefix = taskKey.split("-")[0];
        const match = (s: Scope) => s.repo.linearTeamKey === prefix;
        const bound = scopes();
        let candidates = bound.filter(match);
        if (!candidates.length) {
          await Promise.allSettled(bound.map(bindings.refreshKey));
          candidates = scopes().filter(match);
        }
        const scope = one(candidates);
        const { organizationId, teamId } = await bindings.validate(scope);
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
        if (!result.ok && result.error.code === "not_found") return null;
        return remember(scope, unwrap(result).task);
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
        if (q.projectId && !q.search && !q.taskIds) {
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
            return page
              .filter((t) => !q.search || t.description.includes(q.search))
              .map((t) => remember(scope, t));
          }),
        );
        return { tasks: lists.flat(), nextCursor: null };
      },
      async createTask(input) {
        const scope = one(scopes().filter((s) => projectId(s) === input.projectId));
        const bound = await bindings.validate(scope);
        const { projectId: _, ...fields } = input;
        const args = contract.createTask.input.parse({
          ...bound,
          ...fields,
          priority: input.priority ?? "none",
          id: randomUUID(),
        });
        return remember(scope, unwrap(await client.createTask(args)).task);
      },
      async updateTaskStatus({ taskId, status }) {
        const t = await target(taskId);
        const args = contract.updateTask.input.parse({
          ...t.id,
          status,
          mapRevision: t.mapRevision,
          expectedStateId: t.task.stateId,
        });
        return remember(t.scope, unwrap(await client.updateTask(args)).task);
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
        const { id } = await target(taskId);
        unwrap(
          await client.taskThreadsAttach(
            contract.taskThreadsAttach.input.parse({ ...id, ...fields }),
            signal,
          ),
        );
      },
      async detachThread({ taskId, threadId }) {
        const { detail, id } = await target(taskId);
        const links = await rows("listTaskThreads", detail);
        const [link, duplicate] = links.filter((l) => l.threadId === threadId);
        if (duplicate) pause("ambiguous thread attachment");
        if (link)
          unwrap(
            await client.taskThreadsDetach({
              ...id,
              threadId: link.threadId,
              attachmentId: link.id,
            }),
          );
      },
      async createComment({ taskId, body }) {
        const t = await target(taskId);
        return unwrap(
          await client.createComment(
            contract.createComment.input.parse({ ...t.id, id: randomUUID(), body }),
          ),
        ).comment;
      },
      async listComments(taskId, signal) {
        const { detail } = await target(taskId);
        const files = await rows("listAttachments", detail, signal);
        return (await rows("listComments", detail, signal)).map((c) => ({
          id: c.id,
          body: c.body,
          authorName: c.authorName,
          createdAt: c.createdAt,
          kind: c.source.kind,
          threadId: c.source.threadId,
          attachments: files.filter((a) => a.commentId === c.id),
        }));
      },
      nativeCrew,
      async crewSnapshot(threadIds, _since, signal) {
        return (await nativeCrew(threadIds, signal)).rows;
      },
    };
    async function nativeCrew(threadIds: readonly string[], signal?: AbortSignal) {
      if (!threadIds.length) return { rows: [], complete: true };
      signal?.throwIfAborted();
      const ids = [...new Set(threadIds)];
      const batches: string[][] = [];
      for (let start = 0; start < ids.length; start += SNAPSHOT_MAX_THREADS)
        batches.push(ids.slice(start, start + SNAPSHOT_MAX_THREADS));
      const groups = await Promise.allSettled(
        scopes().map(async (scope) => {
          const { organizationId, teamId } = await bindings.validate(scope);
          // Only publish a team after every batch succeeds. A missing batch cannot prove detachment.
          const pages = await mapLimit(
            batches,
            1,
            (batch) => rows("crewSnapshot", { organizationId, teamId, threadIds: batch }, signal),
            signal,
          );
          signal?.throwIfAborted();
          return pages.flat().map((row) => ({
            threadId: row.threadId,
            liveStatus: row.liveStatus,
            attachedAt: row.attachedAt,
            updatedAt: row.updatedAt,
            lastNotifyingComment: null,
            presetName: row.presetName ?? "",
            task: remember(scope, row.task),
            parentTask: row.parentTask ? remember(scope, row.parentTask) : null,
          }));
        }),
      );

      signal?.throwIfAborted();
      const failed = groups.find((g) => g.status === "rejected");
      if (failed && groups.every((g) => g.status === "rejected")) throw failed.reason;
      // An unavailable team is never evidence of detachment.
      return {
        rows: groups.flatMap((g) => (g.status === "fulfilled" ? g.value : [])),
        complete: !failed && groups.length > 0,
      };
    }
  }
  return scoped();
}
