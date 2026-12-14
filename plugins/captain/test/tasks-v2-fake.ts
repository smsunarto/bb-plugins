import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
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
export const refusal = (
  code: Failure["error"]["code"],
  retryAfterMs: number | null = null,
): Failure => ({
  ok: false,
  error: { code, message: code, retryAfterMs, outcome: "no_write" },
});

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
  ) {
    return refusal("invalid_state_map");
  }
  return { ok: true, states, destinations, mapRevision: JSON.stringify(rows) };
}

export const initialRevision = JSON.stringify(workflow);
export const task = (n: number, parentId: string | null = null) => ({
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
});
const comment = (n: number, parentId: string | null = null) => ({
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
});
const link = {
  taskId: target.taskId,
  id: uuid(12),
  threadId: "thr_a",
  presetName: null as string | null,
  liveStatus: "unknown",
  attachedAt: now,
  updatedAt: now,
};

const CONTRACT_KEY: Record<string, keyof typeof contract> = {
  v2ListTeams: "listTeams",
  v2GetStateMap: "getStateMap",
  v2WatchChanges: "watchChanges",
  v2GetTaskByKey: "getTaskByKey",
  v2GetTask: "getTask",
  v2ListTasks: "listTasks",
  v2ListAttachments: "listAttachments",
  v2ListTaskThreads: "listTaskThreads",
  v2ListTaskPullRequests: "listTaskPullRequests",
  v2CrewSnapshot: "crewSnapshot",
  v2ListComments: "listComments",
  v2GetComment: "getComment",
  v2CreateTask: "createTask",
  v2UpdateTask: "updateTask",
  v2CreateComment: "createComment",
  v2TaskThreadsAttach: "taskThreadsAttach",
  v2TaskThreadsDetach: "taskThreadsDetach",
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
  teams = [{ ...bound, key: "BBP", name: "Plugins" }];
  projectMaps = new Map<string, unknown>();
  projectMap: unknown = { kind: "mapped", teamId: bound.teamId };
  attachments = new Map<string, { id: string; fileName: string; commentId: string | null }[]>([
    [
      target.taskId,
      [
        { id: uuid(8), fileName: "direct", commentId: null },
        { id: uuid(9), fileName: "reply", commentId: uuid(7) },
      ],
    ],
  ]);
  private files = new Map<
    string,
    { taskId: string; commentId: string | null; bytes: Buffer; sha256: string }
  >();
  add(targetId: string, source: string | Uint8Array, fileName: string) {
    const comment = this.comments.find((c) => c.id === targetId);
    const taskId = comment?.taskId ?? targetId;
    if (!this.tasks.some((t) => t.id === taskId)) throw new Error("unknown attachment target");
    const bytes = typeof source === "string" ? readFileSync(source) : Buffer.from(source);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const item = { id: randomUUID(), fileName, commentId: comment?.id ?? null };
    this.files.set(item.id, { taskId, commentId: item.commentId, bytes, sha256 });
    this.attachments.set(taskId, [...(this.attachments.get(taskId) ?? []), item]);
    this.revision++;
    return item;
  }
  get(id: string, outPath: string, targetId?: string) {
    const file = this.files.get(id);
    if (!file || (targetId !== undefined && targetId !== (file.commentId ?? file.taskId)))
      throw new Error("unknown attachment for target");
    writeFileSync(outPath, file.bytes);
    return { sha256: file.sha256, taskId: file.taskId, commentId: file.commentId };
  }
  private visibleTeam(args: { teamId: string; organizationId: string }) {
    return this.tasks.filter(
      (t) =>
        !t.archivedAt &&
        !t.trashed &&
        t.teamId === args.teamId &&
        t.organizationId === args.organizationId,
    );
  }
  tasks: (ReturnType<typeof task> & {
    sortOrder?: number;
    archivedAt?: string | null;
    trashed?: boolean;
  })[] = [task(3), task(4, target.taskId), task(5, target.taskId)];
  comments = [comment(6), comment(7, uuid(6))];
  links = [structuredClone(link)];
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
  currentMap(teamId: string, revision: string) {
    const map = stateMap(this.maps.get(teamId) ?? []);
    return !("destinations" in map)
      ? map
      : map.mapRevision === revision
        ? map
        : refusal("conflict");
  }
  private readonly handlers: Record<string, (args: never) => unknown> = {
    v2ListTeams: (args: ReturnType<typeof contract.listTeams.input.parse>) => ({
      ...this.page(args, this.teams),
      projectMap: this.projectMaps.has(args.bbProjectId)
        ? this.projectMaps.get(args.bbProjectId)
        : this.projectMap,
    }),
    v2GetStateMap: (args: ReturnType<typeof contract.getStateMap.input.parse>) => ({
      ...this.success,
      ...stateMap(this.maps.get(args.teamId) ?? []),
    }),
    v2WatchChanges: (args: ReturnType<typeof contract.watchChanges.input.parse>) => ({
      ...this.success,
      snapshot: { ...this.success.snapshot, complete: this.visibleTeam(args).length <= 2000 },
      kind: args.since === this.success.snapshot.revision ? "unchanged" : "reset",
    }),
    v2GetTaskByKey: ({
      taskKey,
      teamId,
      organizationId,
    }: ReturnType<typeof contract.getTaskByKey.input.parse>) => {
      const found = this.tasks.find(
        (t) => t.key === taskKey && t.teamId === teamId && t.organizationId === organizationId,
      );
      return found ? { ...this.success, task: found } : refusal("not_found");
    },
    v2GetTask: ({ taskId, teamId }: ReturnType<typeof contract.getTask.input.parse>) => {
      const found = this.tasks.find((t) => t.id === taskId);
      return !found
        ? refusal("not_found")
        : found.teamId === teamId
          ? { ...this.success, task: found }
          : refusal("wrong_team");
    },
    v2ListTasks: (args: ReturnType<typeof contract.listTasks.input.parse>) => {
      const f = args.filter;
      const team = this.visibleTeam(args).sort(
        (a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.id.localeCompare(b.id),
      );
      const partial = f.kind !== "ids" && team.length > 2000;
      const result = this.page(
        args,
        (partial ? team.slice(0, 2000) : team).filter((t) =>
          f.kind === "children"
            ? t.parentId === f.parentTaskId
            : f.statuses.some((s) => s === t.status) &&
              (f.kind === "team" || f.taskIds.some((id) => id === t.id)),
        ),
      );
      if (partial && "snapshot" in result) {
        result.snapshot.complete = false;
        result.truncated = result.nextCursor === null;
      }
      return result;
    },
    v2ListAttachments: (args: ReturnType<typeof contract.listAttachments.input.parse>) =>
      this.page(args, this.attachments.get(args.taskId) ?? []),
    v2ListTaskThreads: (args: ReturnType<typeof contract.listTaskThreads.input.parse>) =>
      this.page(
        args,
        this.links.flatMap(({ taskId, ...item }) => (taskId === args.taskId ? [item] : [])),
      ),
    v2ListTaskPullRequests: () => ({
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
    }),
    v2CrewSnapshot: (args: ReturnType<typeof contract.crewSnapshot.input.parse>) => {
      const requested = new Set<string>(args.threadIds);
      const tasks = new Map(
        this.tasks
          .filter((t) => t.teamId === args.teamId && t.organizationId === args.organizationId)
          .map((t) => [t.id, t]),
      );
      const rows = this.links
        .flatMap(({ taskId, ...item }) => {
          const found = tasks.get(taskId);
          if (!found || !requested.has(item.threadId)) return [];
          return [
            {
              ...item,
              task: found,
              parentTask: found.parentId ? (tasks.get(found.parentId) ?? null) : null,
              lastNotifyingComment: null,
            },
          ];
        })
        .sort(
          (a, b) =>
            a.threadId.localeCompare(b.threadId) ||
            a.task.id.localeCompare(b.task.id) ||
            a.id.localeCompare(b.id),
        );
      return this.page(args, rows);
    },
    v2ListComments: (args: ReturnType<typeof contract.listComments.input.parse>) =>
      this.page(
        args,
        this.comments.filter((c) => c.taskId === args.taskId),
      ),
    v2GetComment: ({ commentId }: ReturnType<typeof contract.getComment.input.parse>) => {
      const found = this.comments.find((c) => c.id === commentId);
      return found ? { ...this.success, comment: found } : refusal("not_found");
    },
    v2CreateTask: ({
      id,
      title,
      status,
      description,
      priority,
      teamId,
      organizationId,
      mapRevision,
    }: ReturnType<typeof contract.createTask.input.parse>) => {
      const map = this.currentMap(teamId, mapRevision);
      if (!("destinations" in map)) return map;
      const created = {
        ...task(30),
        key: (this.teams.find((t) => t.teamId === teamId)?.key ?? "BBP") + "-30",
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
    },
    v2UpdateTask: ({
      taskId,
      teamId,
      status,
      expectedStateId,
      mapRevision,
    }: ReturnType<typeof contract.updateTask.input.parse>) => {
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
    },
    v2CreateComment: ({
      id,
      body,
      taskId,
    }: ReturnType<typeof contract.createComment.input.parse>) => {
      const created = { ...comment(31), id, body, taskId };
      this.comments.push(created);
      return this.reply({ ok: true, comment: created });
    },
    v2TaskThreadsAttach: ({
      threadId,
      taskId,
      presetName,
    }: ReturnType<typeof contract.taskThreadsAttach.input.parse>) => {
      const existing = this.links.find((l) => l.taskId === taskId && l.threadId === threadId);
      const id = existing?.id ?? uuid(this.nextLink++);
      if (existing) existing.presetName = presetName;
      else this.links.push({ ...link, id, threadId, presetName, taskId });
      return this.reply({ ok: true, threadId, attachmentId: id });
    },
    v2TaskThreadsDetach: ({
      taskId,
      threadId,
      attachmentId,
    }: ReturnType<typeof contract.taskThreadsDetach.input.parse>) => {
      const index = this.links.findIndex(
        (l) => l.taskId === taskId && l.threadId === threadId && l.id === attachmentId,
      );
      if (index < 0) return refusal("not_found");
      this.links.splice(index, 1);
      return this.reply({ ok: true, threadId });
    },
  };
  handle(method: string, input: unknown): unknown {
    this.calls.push(method);
    const override = this.overrides.get(method);
    if (override) return override();
    if (method === "version") return version;
    const handler = this.handlers[method];
    const key = CONTRACT_KEY[method];
    if (!handler || !key) throw new Error("Missing RPC " + method);
    return handler(
      (method === "v2ListTaskPullRequests" ? input : contract[key].input.parse(input)) as never,
    );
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
