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
const success = { ok: true, snapshot: stamp };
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
  return { ...success, states, destinations, mapRevision: "map1" };
}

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
  id: uuid(12),
  threadId: "thr_a",
  presetName: null,
  liveStatus: "unknown",
  attachedAt: now,
  updatedAt: now,
};

export class V2Fake {
  calls: string[] = [];
  maps = new Map([[bound.teamId, workflow.slice()]]);
  projectMap: unknown = { kind: "mapped", teamId: bound.teamId };
  tasks = [task(3), task(4, target.taskId), task(5, target.taskId)];
  comments = [comment(6), comment(7, uuid(6))];
  links: Array<Omit<typeof link, "presetName"> & { presetName: string | null }> = [link];
  loseReply = false;
  overrides = new Map<string, () => unknown>();
  cursors = new Map<string, { offset: number; args: string }>();
  page(input: { limit: number; cursor?: string }, items: unknown[]) {
    const { limit, cursor, ...rest } = input;
    const args = JSON.stringify([this.calls.at(-1), limit, rest]);
    const token = cursor ? this.cursors.get(cursor) : { offset: 0, args };
    if (!token || token.args !== args) return refusal("stale_cursor");
    const end = token.offset + limit;
    const nextCursor = end < items.length ? "page-" + this.cursors.size : null;
    if (nextCursor) this.cursors.set(nextCursor, { offset: end, args });
    return { ...success, items: items.slice(token.offset, end), truncated: false, nextCursor };
  }
  reply(value: unknown) {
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
        return stateMap(this.maps.get(contract.getStateMap.input.parse(input).teamId) ?? []);
      case "v2WatchChanges":
        return {
          ...success,
          kind:
            contract.watchChanges.input.parse(input).since === stamp.revision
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
        return found ? { ...success, task: found } : refusal("not_found");
      }
      case "v2GetTask": {
        const { taskId, teamId } = contract.getTask.input.parse(input);
        const found = this.tasks.find((t) => t.id === taskId);
        if (!found) return refusal("not_found");
        return found.teamId === teamId ? { ...success, task: found } : refusal("wrong_team");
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
      case "v2ListTaskThreads":
        return this.page(contract.listTaskThreads.input.parse(input), this.links);
      case "v2ListTaskPullRequests":
        return {
          ...success,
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
        return this.page(
          contract.crewSnapshot.input.parse(input),
          this.links.map((l) => ({
            ...l,
            task: this.tasks[0],
            parentTask: null,
            lastNotifyingComment: null,
          })),
        );
      case "v2ListComments":
        return this.page(contract.listComments.input.parse(input), this.comments);
      case "v2GetComment": {
        const { commentId } = contract.getComment.input.parse(input);
        const found = this.comments.find((c) => c.id === commentId);
        return found ? { ...success, comment: found } : refusal("not_found");
      }
      default:
        return this.write(method, input);
    }
  }
  write(method: string, input: unknown) {
    switch (method) {
      case "v2CreateTask": {
        const { id, title, status, description, priority } = contract.createTask.input.parse(input);
        const created = {
          ...task(30),
          id,
          title,
          status,
          description,
          priority,
          stateId: uuid(status === "todo" ? 103 : 101),
        };
        this.tasks.push(created);
        return this.reply({ ok: true, task: created });
      }
      case "v2UpdateTask": {
        const { taskId, teamId, status, expectedStateId, mapRevision } =
          contract.updateTask.input.parse(input);
        const found = this.tasks.find((t) => t.id === taskId);
        const map = stateMap(this.maps.get(teamId) ?? []);
        if (!("destinations" in map)) return map;
        if (!found || found.stateId !== expectedStateId || mapRevision !== map.mapRevision)
          return refusal("conflict");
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
        const { threadId, presetName } = contract.taskThreadsAttach.input.parse(input);
        const id = uuid(15);
        this.links.push({ ...link, id, threadId, presetName });
        return this.reply({ ok: true, threadId, attachmentId: id });
      }
      case "v2TaskThreadsDetach": {
        const { threadId, attachmentId } = contract.taskThreadsDetach.input.parse(input);
        this.links = this.links.filter((l) => l.id !== attachmentId || l.threadId !== threadId);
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
          callRpc: async ({ method, input, pluginId, outputSchema }) => {
            if (pluginId !== "scott-tasks") throw new Error(pluginId);
            return outputSchema.parse(await this.handle(method, input));
          },
        },
      },
    });
  }
}
