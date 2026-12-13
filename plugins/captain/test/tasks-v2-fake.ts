import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { contract, type Failure } from "../src/server/tasks-v2-contract.ts";

export const uuid = (n: number) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
export const bound = { organizationId: uuid(1), teamId: uuid(2) };
export const target = { ...bound, taskId: uuid(3) };
export const fresh = { ...target, consistency: "fresh" } as const;
const now = "2026-12-01T00:00:00Z";
export const stamp = {
  generation: "one",
  revision: "rev1",
  asOf: now,
  freshness: "current",
  complete: true,
};

export const version = {
  ok: true,
  major: 2,
  minor: 0,
  capabilities: ["issue-id", "comment-id", "team-map", "snapshot-watch", "thread-pr", "files"],
};
export function refusal(
  code: Failure["error"]["code"],
  retryAfterMs: number | null = null,
): Failure {
  return { ok: false, error: { code, message: code, retryAfterMs, outcome: "no_write" } };
}

const types = {
  triage: "backlog",
  backlog: "backlog",
  unstarted: "todo",
  started: "in_progress",
  completed: "done",
  canceled: "canceled",
};
const workflow = [
  ["triage", "Triage", 2],
  ["backlog", "Backlog", 1],
  ["unstarted", "Ready", 3],
  ["started", "Doing", 4],
  ["started", "In Review", 5],
  ["completed", "Done", 6],
  ["canceled", "Canceled", 7],
  ["canceled", "Duplicate", 8],
] satisfies [keyof typeof types, string, number][];
function stateMap(rows: typeof workflow) {
  const states = rows
    .map(([type, name, position]) => ({
      id: uuid(100 + position),
      name,
      position,
      status: type === "started" && /\breview\b/iu.test(name) ? "in_review" : types[type],
    }))
    .sort((a, b) => a.position - b.position);
  const destinations: Record<string, string> = {};
  for (const state of states) destinations[state.status] ??= state.id;
  if (
    Object.keys(destinations).length !== 6 ||
    states.filter((s) => s.status === "in_review").length !== 1
  )
    return refusal("invalid_state_map");
  return { ok: true, states, destinations, mapRevision: JSON.stringify(rows) };
}

export const initialRevision = JSON.stringify(workflow);
function task(n: number, parentId: string | null = null) {
  return {
    ...bound,
    id: uuid(n),
    key: "BBP-" + n,
    url: "https://linear.app/team/issue/BBP-" + n,
    title: "Task " + n,
    description: "",
    priority: "none",
    stateId: uuid(101),
    status: "backlog",
    parentId,
    updatedAt: now,
    statusChangedAt: null,
  };
}
function comment(n: number, parentId: string | null = null) {
  return {
    id: uuid(n),
    taskId: target.taskId,
    parentId,
    body: "Comment " + n,
    createdAt: now,
    updatedAt: now,
    authorName: "Crew",
    actorId: uuid(42),
    actorKind: "bot",
    source: { kind: "external", threadId: null },
  };
}
const link = {
  taskId: target.taskId,
  id: uuid(12),
  threadId: "thr_a",
  presetName: null,
  liveStatus: "unknown",
  attachedAt: now,
  updatedAt: now,
};

export class V2Fake {
  revision = 1;
  nextLink = 15;
  get success() {
    return { ok: true, snapshot: { ...stamp, revision: "rev" + this.revision } };
  }
  calls: string[] = [];
  lastSignal?: AbortSignal;
  maps = new Map([[bound.teamId, structuredClone(workflow)]]);
  projectMap: unknown = { kind: "mapped", teamId: bound.teamId };
  tasks = [task(3), task(4, target.taskId), task(5, target.taskId)];
  comments = [comment(6), comment(7, uuid(6))];
  links: Array<Omit<typeof link, "presetName"> & { presetName: string | null }> = [
    structuredClone(link),
  ];
  loseReply = false;
  overrides = new Map<string, () => unknown>();
  cursors = new Map<string, { offset: number; args: string }>();
  page(input: { limit: number; cursor?: string }, items: unknown[]) {
    const { limit, cursor, ...rest } = input;
    const args = JSON.stringify([
      this.calls.at(-1),
      limit,
      rest,
      this.success.snapshot.revision,
      items,
    ]);
    const token = cursor ? this.cursors.get(cursor) : { offset: 0, args };
    if (!token || token.args !== args) return refusal("stale_cursor");
    const end = token.offset + limit;
    const nextCursor = end < items.length ? "page-" + this.cursors.size : null;
    if (nextCursor) this.cursors.set(nextCursor, { offset: end, args });
    return { ...this.success, items: items.slice(token.offset, end), truncated: false, nextCursor };
  }
  reply(value: unknown) {
    this.revision++;
    if (this.loseReply) throw new Error("lost reply");
    return value;
  }
  handle(method: string, input: unknown): unknown {
    this.calls.push(method);
    const override = this.overrides.get(method);
    if (override) return override();
    switch (method) {
      case "version":
        return version;
      case "v2ListTeams":
        return {
          ...this.page(contract.listTeams.input.parse(input), [
            { ...bound, key: "BBP", name: "Plugins" },
          ]),
          projectMap: this.projectMap,
        };
      case "v2GetStateMap":
        return {
          ...this.success,
          ...stateMap(this.maps.get(contract.getStateMap.input.parse(input).teamId) ?? []),
        };
      case "v2WatchChanges":
        return {
          ...this.success,
          kind:
            contract.watchChanges.input.parse(input).since === this.success.snapshot.revision
              ? "unchanged"
              : "reset",
        };
      default:
        return this.read(method, input);
    }
  }
  read(method: string, input: unknown): unknown {
    switch (method) {
      case "v2GetTaskByKey": {
        const { taskKey } = contract.getTaskByKey.input.parse(input);
        const found = this.tasks.find((t) => t.key === taskKey);
        return found ? { ...this.success, task: found } : refusal("not_found");
      }
      case "v2GetTask": {
        const { taskId, teamId } = contract.getTask.input.parse(input);
        const found = this.tasks.find((t) => t.id === taskId);
        if (!found) return refusal("not_found");
        return found.teamId === teamId ? { ...this.success, task: found } : refusal("wrong_team");
      }
      case "v2ListTasks": {
        const args = contract.listTasks.input.parse(input);
        const f = args.filter;
        return this.page(
          args,
          this.tasks.filter((t) =>
            f.kind === "children"
              ? t.parentId === f.parentTaskId
              : f.statuses.some((s) => s === t.status) &&
                (f.kind === "team" || f.taskIds.some((id) => id === t.id)),
          ),
        );
      }
      case "v2ListAttachments":
        return this.page(contract.listAttachments.input.parse(input), [
          { id: uuid(8), fileName: "direct", commentId: null },
          { id: uuid(9), fileName: "reply", commentId: uuid(7) },
        ]);
      case "v2ListTaskThreads": {
        const args = contract.listTaskThreads.input.parse(input);
        return this.page(
          args,
          this.links.flatMap(({ taskId, ...item }) => (taskId === args.taskId ? [item] : [])),
        );
      }
      case "v2ListTaskPullRequests":
        return {
          ...this.success,
          pullRequests: [
            {
              url: "https://github.com/org/project/pull/1",
              number: 1,
              title: "Changes",
              state: "open",
              threadIds: ["thr_a"],
            },
          ],
          unavailableThreadIds: ["thr_b"],
        };
      case "v2CrewSnapshot":
        return this.crew(input);
      case "v2ListComments": {
        const args = contract.listComments.input.parse(input);
        return this.page(
          args,
          this.comments.filter((c) => c.taskId === args.taskId),
        );
      }
      case "v2GetComment": {
        const { commentId } = contract.getComment.input.parse(input);
        const found = this.comments.find((c) => c.id === commentId);
        return found ? { ...this.success, comment: found } : refusal("not_found");
      }
      default:
        return this.write(method, input);
    }
  }
  crew(input: unknown) {
    const args = contract.crewSnapshot.input.parse(input);
    const requested = new Set<string>(args.threadIds);
    const tasks = new Map(
      this.tasks
        .filter((t) => t.teamId === args.teamId && t.organizationId === args.organizationId)
        .map((t) => [t.id, t]),
    );
    const rows = this.links.flatMap(({ taskId, ...item }) => {
      const task = tasks.get(taskId);
      if (!task || !requested.has(item.threadId)) return [];
      const parentTask = task.parentId ? (tasks.get(task.parentId) ?? null) : null;
      return [{ ...item, task, parentTask, lastNotifyingComment: null }];
    });
    rows.sort(
      (a, b) =>
        a.threadId.localeCompare(b.threadId) ||
        a.task.id.localeCompare(b.task.id) ||
        a.id.localeCompare(b.id),
    );
    return this.page(args, rows);
  }
  currentMap(teamId: string, revision: string) {
    const map = stateMap(this.maps.get(teamId) ?? []);
    if (!("destinations" in map)) return map;
    return map.mapRevision === revision ? map : refusal("conflict");
  }
  write(method: string, input: unknown) {
    switch (method) {
      case "v2CreateTask": {
        const { id, title, status, description, priority, teamId, organizationId, mapRevision } =
          contract.createTask.input.parse(input);
        const map = this.currentMap(teamId, mapRevision);
        if (!("destinations" in map)) return map;
        const created = {
          ...task(30),
          id,
          title,
          status,
          description,
          priority,
          teamId,
          organizationId,
          stateId: map.destinations[status]!,
        };
        this.tasks.push(created);
        return this.reply({ ok: true, task: created });
      }
      case "v2UpdateTask": {
        const { taskId, teamId, status, expectedStateId, mapRevision } =
          contract.updateTask.input.parse(input);
        const found = this.tasks.find((t) => t.id === taskId);
        const map = this.currentMap(teamId, mapRevision);
        if (!("destinations" in map)) return map;
        if (!found || found.stateId !== expectedStateId) return refusal("conflict");
        Object.assign(found, {
          status,
          stateId: map.destinations[status],
          statusChangedAt: ["done", "canceled", "in_progress"].includes(status) ? now : null,
        });
        return this.reply({ ok: true, task: found });
      }
      case "v2CreateComment": {
        const { id, body, taskId } = contract.createComment.input.parse(input);
        const created = { ...comment(31), id, body, taskId };
        this.comments.push(created);
        return this.reply({ ok: true, comment: created });
      }
      case "v2TaskThreadsAttach": {
        const { threadId, taskId, presetName } = contract.taskThreadsAttach.input.parse(input);
        const existing = this.links.find((l) => l.taskId === taskId && l.threadId === threadId);
        const id = existing?.id ?? uuid(this.nextLink++);
        if (existing) existing.presetName = presetName;
        else this.links.push({ ...link, id, threadId, presetName, taskId });
        return this.reply({ ok: true, threadId, attachmentId: id });
      }
      case "v2TaskThreadsDetach": {
        const { taskId, threadId, attachmentId } = contract.taskThreadsDetach.input.parse(input);
        const index = this.links.findIndex(
          (l) => l.taskId === taskId && l.threadId === threadId && l.id === attachmentId,
        );
        if (index < 0) return refusal("not_found");
        this.links.splice(index, 1);
        return this.reply({ ok: true, threadId });
      }
      default:
        throw new Error("Missing RPC " + method);
    }
  }
  host() {
    return createFakePluginHost({
      pluginId: "captain",
      sdk: {
        plugins: {
          callRpc: async ({ method, input, pluginId, signal, outputSchema }) => {
            this.lastSignal = signal;
            if (pluginId !== "scott-tasks") throw new Error(pluginId);
            return outputSchema.parse(await this.handle(method, input));
          },
        },
      },
    });
  }
}
