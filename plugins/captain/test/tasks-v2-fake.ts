import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, vi } from "vite-plus/test";
import { bindings } from "../src/server/native-bindings.ts";
import { nativeSnapshots } from "../src/server/native-snapshots.ts";
import { nativeTasks } from "../src/server/native-tasks.ts";
import type { Store } from "../src/server/store.ts";
import {
  contract,
  type Failure,
  type Input,
  type Method,
} from "../src/server/tasks-v2-contract.ts";
import { selectTasksClient } from "../src/server/tasks-v2.ts";
import {
  captainHost,
  captainSession,
  deferred,
  newCaptain,
  queuedRow,
  runPasses,
  seedTaskOwner,
  sleep,
  type CaptainHost,
  type FakeOptions,
} from "./test-host.ts";
export { runPasses, sleep };

export const sha256 = (data: string | Uint8Array) =>
  createHash("sha256").update(data).digest("hex");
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
  capabilities: "issue-id comment-id team-map snapshot-watch thread-pr files delegate-app".split(
    " ",
  ),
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
const workflow: [keyof typeof types, string, number][] = [
  ["triage", "Triage", 2],
  ["backlog", "Backlog", 1],
  ["unstarted", "Ready", 3],
  ["started", "Doing", 4],
  ["started", "In Review", 5],
  ["completed", "Done", 6],
  ["canceled", "Canceled", 7],
  ["canceled", "Duplicate", 8],
];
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
  for (const s of states) destinations[s.status] ??= s.id;
  const reviews = states.filter((s) => s.status === "in_review").length;
  return Object.keys(destinations).length !== 6 || reviews !== 1
    ? refusal("invalid_state_map")
    : { ok: true, states, destinations, mapRevision: JSON.stringify(rows) };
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

type RpcKey = Exclude<Method, "version">;
type FakeTaskRow = ReturnType<typeof task> & {
  delegate?: "app" | null | undefined;
  sortOrder?: number;
  archivedAt?: string | null;
  trashed?: boolean;
};

export class V2Fake {
  capabilities = [...version.capabilities];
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
  tasks: FakeTaskRow[] = [task(3), task(4, target.taskId), task(5, target.taskId)];
  comments = [comment(6), comment(7, uuid(6))];
  links = [structuredClone(link)];
  loseReply = false;
  overrides = new Map<string, () => unknown>();
  cursors = new Map<string, { offset: number; args: string }>();

  callsOf(method: string) {
    return this.calls.filter((c) => c === method);
  }
  pageOf<T>(items: T[], extra: Record<string, unknown> = {}) {
    return { ...this.success, items, nextCursor: null, truncated: false, ...extra };
  }
  fail(method: string, code: Failure["error"]["code"], retryAfterMs: number | null = null) {
    this.overrides.set(method, () => refusal(code, retryAfterMs));
  }
  hang(method: string) {
    this.overrides.set(method, () => new Promise(() => {}));
  }
  defer(method: string) {
    const d = deferred<unknown>();
    this.overrides.set(method, () => d.promise);
    return d;
  }
  addTeam(key = "ALT", projectId?: string, map?: unknown, n = 40) {
    const team = { organizationId: uuid(n), teamId: uuid(n + 1), key, name: "Other" };
    this.teams.push(team);
    this.maps.set(team.teamId, structuredClone(this.maps.get(bound.teamId)!));
    if (projectId)
      this.projectMaps.set(
        projectId,
        map === undefined ? { kind: "mapped", teamId: team.teamId } : map,
      );
    return team;
  }
  intercept(fn: (method: string, input: unknown, next: () => unknown) => unknown) {
    const orig = this.handle.bind(this);
    this.handle = (m, input) => fn(m, input, () => orig(m, input));
    return () => {
      this.handle = orig;
    };
  }
  add(targetId: string, source: string | Uint8Array, fileName: string) {
    const found = this.comments.find((c) => c.id === targetId);
    const taskId = found?.taskId ?? targetId;
    if (!this.tasks.some((t) => t.id === taskId)) throw new Error("unknown attachment target");
    const bytes = typeof source === "string" ? readFileSync(source) : Buffer.from(source);
    const item = { id: randomUUID(), fileName, commentId: found?.id ?? null };
    this.files.set(item.id, { taskId, commentId: item.commentId, bytes, sha256: sha256(bytes) });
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
  private visibleTeam(a: { teamId: string; organizationId: string }) {
    return this.tasks.filter(
      (t) =>
        !t.archivedAt &&
        !t.trashed &&
        t.teamId === a.teamId &&
        t.organizationId === a.organizationId,
    );
  }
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
    return this.pageOf(items.slice(token.offset, end), { nextCursor });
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
  private readonly handlers: { [K in RpcKey]: (a: Input<K>) => unknown } = {
    listTeams: (a) => ({
      ...this.page(a, this.teams),
      projectMap: this.projectMaps.has(a.bbProjectId)
        ? this.projectMaps.get(a.bbProjectId)
        : this.projectMap,
    }),
    getStateMap: (a) => ({ ...this.success, ...stateMap(this.maps.get(a.teamId) ?? []) }),
    watchChanges: (a) => ({
      ...this.success,
      snapshot: { ...this.success.snapshot, complete: this.visibleTeam(a).length <= 2000 },
      kind: a.since === this.success.snapshot.revision ? "unchanged" : "reset",
    }),
    getTaskByKey: (a) => {
      const f = this.tasks.find(
        (t) =>
          t.key === a.taskKey && t.teamId === a.teamId && t.organizationId === a.organizationId,
      );
      return f ? { ...this.success, task: f } : refusal("not_found");
    },
    getTask: (a) => {
      const f = this.tasks.find((t) => t.id === a.taskId);
      return !f
        ? refusal("not_found")
        : f.teamId === a.teamId
          ? { ...this.success, task: f }
          : refusal("wrong_team");
    },
    listTasks: (a) => {
      const f = a.filter;
      const team = this.visibleTeam(a).sort(
        (x, y) => (x.sortOrder ?? 0) - (y.sortOrder ?? 0) || x.id.localeCompare(y.id),
      );
      const partial = f.kind !== "ids" && team.length > 2000;
      const rows = (partial ? team.slice(0, 2000) : team).filter((t) =>
        f.kind === "children"
          ? t.parentId === f.parentTaskId
          : f.statuses.some((s) => s === t.status) &&
            (f.kind === "team" || f.taskIds.some((id) => id === t.id)),
      );
      const res = this.page(a, rows);
      if (partial && "snapshot" in res) {
        res.snapshot.complete = false;
        res.truncated = res.nextCursor === null;
      }
      return res;
    },
    listAttachments: (a) => this.page(a, this.attachments.get(a.taskId) ?? []),
    listTaskThreads: (a) =>
      this.page(
        a,
        this.links.flatMap(({ taskId, ...item }) => (taskId === a.taskId ? [item] : [])),
      ),
    listTaskPullRequests: () => ({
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
    crewSnapshot: (a) => {
      const req = new Set<string>(a.threadIds);
      const byId = new Map(
        this.tasks
          .filter((t) => t.teamId === a.teamId && t.organizationId === a.organizationId)
          .map((t) => [t.id, t]),
      );
      const rows = this.links.flatMap(({ taskId, ...item }) => {
        const found = byId.get(taskId);
        return found && req.has(item.threadId)
          ? [
              {
                ...item,
                task: found,
                parentTask: found.parentId ? (byId.get(found.parentId) ?? null) : null,
                lastNotifyingComment: null,
              },
            ]
          : [];
      });
      rows.sort(
        (x, y) =>
          x.threadId.localeCompare(y.threadId) ||
          x.task.id.localeCompare(y.task.id) ||
          x.id.localeCompare(y.id),
      );
      return this.page(a, rows);
    },
    listComments: (a) =>
      this.page(
        a,
        this.comments.filter((c) => c.taskId === a.taskId),
      ),
    getComment: (a) => {
      const f = this.comments.find((c) => c.id === a.commentId);
      return f ? { ...this.success, comment: f } : refusal("not_found");
    },
    createTask: ({ mapRevision, ...a }) => {
      const map = this.currentMap(a.teamId, mapRevision);
      if (!("destinations" in map)) return map;
      const key = (this.teams.find((t) => t.teamId === a.teamId)?.key ?? "BBP") + "-30";
      const created = { ...task(30), ...a, key, stateId: map.destinations[a.status]! };
      this.tasks.push(created);
      return this.reply({ ok: true, task: created });
    },
    updateTask: (a) => {
      const found = this.tasks.find((t) => t.id === a.taskId);
      if (a.status === undefined) {
        if (!found) return refusal("not_found");
        if (a.delegate !== undefined) found.delegate = a.delegate;
        return this.reply({ ok: true, task: found });
      }
      const map = this.currentMap(a.teamId, a.mapRevision!);
      if (!("destinations" in map)) return map;
      if (!found || found.stateId !== a.expectedStateId) return refusal("conflict");
      if (a.delegate !== undefined) found.delegate = a.delegate;
      const statusChangedAt = ["done", "canceled", "in_progress"].includes(a.status) ? now : null;
      Object.assign(found, {
        status: a.status,
        stateId: map.destinations[a.status],
        statusChangedAt,
      });
      return this.reply({ ok: true, task: found });
    },
    createComment: ({ id, body, taskId }) => {
      const created = { ...comment(31), id, body, taskId };
      this.comments.push(created);
      return this.reply({ ok: true, comment: created });
    },
    taskThreadsAttach: ({ threadId, taskId, presetName }) => {
      const existing = this.links.find((l) => l.taskId === taskId && l.threadId === threadId);
      const id = existing?.id ?? uuid(this.nextLink++);
      if (existing) existing.presetName = presetName;
      else this.links.push({ ...link, id, threadId, presetName, taskId });
      return this.reply({ ok: true, threadId, attachmentId: id });
    },
    taskThreadsDetach: ({ taskId, threadId, attachmentId }) => {
      const i = this.links.findIndex(
        (l) => l.taskId === taskId && l.threadId === threadId && l.id === attachmentId,
      );
      if (i < 0) return refusal("not_found");
      this.links.splice(i, 1);
      return this.reply({ ok: true, threadId });
    },
  };
  handle(method: string, input: unknown): unknown {
    this.calls.push(method);
    const override = this.overrides.get(method);
    if (override) return override();
    if (method === "version") return { ...version, capabilities: this.capabilities };
    const key = (
      method.length > 2 && method.startsWith("v2") ? method[2]!.toLowerCase() + method.slice(3) : ""
    ) as RpcKey;
    const handler = this.handlers[key];
    if (!handler) throw new Error("Missing RPC " + method);
    return handler(
      (key === "listTaskPullRequests" ? input : contract[key].input.parse(input)) as never,
    );
  }
  host() {
    return createFakePluginHost({
      pluginId: "captain",
      sdk: {
        plugins: {
          callRpc: async ({ method, input, pluginId, signal, outputSchema }) => {
            this.lastSignal = signal;
            if (pluginId !== "linear-agent") throw new Error(pluginId);
            return outputSchema.parse(await this.handle(method, input));
          },
        },
      },
    });
  }
}

const toArgs = (cmd: string | string[]) => (typeof cmd === "string" ? cmd.split(" ") : cmd);
export async function otherScope(host: CaptainHost) {
  const captainId = await newCaptain(host, ["--name", "Other", "--repo", "rampage"]);
  return { captainId, repo: host.server.store.captain(captainId)!.repos[0]! };
}
export const openTestAsk = (
  store: Store,
  captainId: string,
  extra: Partial<Parameters<Store["openAsk"]>[0]> = {},
) =>
  store.openAsk({
    captainId,
    kind: "access",
    taskKey: "BBP-3",
    issueId: uuid(3),
    text: "Cold",
    detail: "",
    options: ["Done", "Later"],
    askedAt: 1,
    ...extra,
  });
export const migratedEntry = (
  legacyTaskId: string,
  legacyKey: string,
  legacyProject: string,
  n: number,
  extra: Record<string, unknown> = {},
) => ({
  legacyTaskId,
  legacyKey,
  legacyProject,
  aliases: [] as string[],
  status: "migrated",
  ...bound,
  issueId: uuid(n),
  identifier: "BBP-" + n,
  url: task(n).url,
  comments: [] as unknown[],
  files: [] as unknown[],
  ...extra,
});
export const excludedEntry = (
  legacyTaskId: string,
  legacyKey: string,
  legacyProject: string,
  exportDigest: string,
  page: number,
  index: number,
) => ({
  legacyTaskId,
  legacyKey,
  legacyProject,
  aliases: [] as string[],
  status: "excluded",
  archiveLocator: { exportDigest, page, index },
});
/** Store a manifest as the one-time move to Linear left it. */
export function sealManifest(host: CaptainHost, manifest: object) {
  const body = JSON.stringify(manifest);
  const db = host.bb.storage.database();
  db.prepare("INSERT INTO migration_manifest(version,body) VALUES(1,?)").run(body);
  db.prepare("INSERT INTO migration_checkpoints(version,digest,audit) VALUES(1,?,'{}')").run(
    sha256(body),
  );
}
export function migrationManifest(
  pages: unknown[][],
  tasks: unknown[],
  dependencies: unknown[] = [],
) {
  const lines = pages.map((items, i) => JSON.stringify({ page: i + 1, tasks: items }));
  const raw = lines.join("\n") + "\n";
  const digest = sha256(raw);
  const meta = lines.map((l, i) => ({ page: i + 1, count: pages[i]!.length, digest: sha256(l) }));
  return {
    raw,
    digest,
    manifest: { version: 1, export: { digest, pages: meta }, tasks, dependencies },
  };
}
export async function v2Session(
  opts: FakeOptions & {
    captainArgs?: string[];
    expectedActorId?: string;
    clearCalls?: boolean;
    extraTeam?: string;
  } = {},
) {
  const { expectedActorId, clearCalls, extraTeam, ...sessionOpts } = opts;
  const v2 = sessionOpts.v2 ?? new V2Fake();
  if (extraTeam) v2.addTeam(extraTeam, "proj_rampage");
  const session = await captainSession({ tasksDeadlineMs: 10_000, ...sessionOpts, v2 });
  const { host, captainId, run, as, rpc } = session;
  const { store, registry } = host.server;
  const client = selectTasksClient(host.bb, "v2");
  const warn = vi.fn();
  const binds = bindings(client, store, registry, warn);
  const tasks = nativeTasks(client, binds, store, { warn, expectedActorId }).forCaptain!(captainId);
  const snapshots = nativeSnapshots(client, binds);
  const scope = { captainId, repo: store.captain(captainId)!.repos[0]! };
  const cli = (cmd: string | string[], threadId?: string) =>
    threadId === undefined ? as(toArgs(cmd)) : run(toArgs(cmd), threadId);
  const ok = async (cmd: string | string[], threadId?: string) => {
    const r = await cli(cmd, threadId);
    expect(r.exitCode, r.stderr).toBe(0);
    return r;
  };
  if (extraTeam) await ok("repo add rampage");
  if (clearCalls) v2.calls = [];
  return Object.assign(session, {
    v2,
    store,
    registry,
    warn,
    tasks,
    snapshots,
    scope,
    ok,
    fail: async (cmd: string | string[], threadId?: string) => {
      const r = await cli(cmd, threadId);
      expect(r.exitCode).not.toBe(0);
      return r;
    },
    stderr: async (cmd: string | string[], text: string, threadId?: string) => {
      const r = await cli(cmd, threadId);
      expect(r.stderr).toContain(text);
      return r;
    },
    capRpc: (method = "tasks") => rpc(method, { captainId }),
    adopt: (
      threadId: string,
      taskRef: Record<string, unknown>,
      extra: Record<string, unknown> = {},
    ) => rpc("adopt", { captainId, threadId, role: "implement", task: taskRef, ...extra }),
    own: (taskId: string, taskKey: string) =>
      seedTaskOwner(store, captainId, taskId, taskKey, { at: 0 }),
    passes: (n = 1) => runPasses(host, n),
    reloadAndPass: async (n = 2) => {
      await host.reload();
      await runPasses(host, n);
    },
    bindRam: async () => {
      const other = v2.addTeam("RAM", "proj_rampage", null);
      await ok("repo add rampage --unbound");
      await ok(`repo bind rampage --team ${other.teamId}`);
      return other;
    },
    watchRpc: async (fn: () => Promise<void>, method = "tasks", wait: boolean | number = true) => {
      const stop = host.harness.behavior.experimental_watchRpc(method, { input: { captainId } });
      try {
        if (wait)
          await vi.waitFor(() =>
            expect(v2.calls.filter((c) => c === "v2WatchChanges").length).toBeGreaterThanOrEqual(
              typeof wait === "number" ? wait : 1,
            ),
          );
        await fn();
      } finally {
        stop();
      }
    },
    watchSnap: async (fn: () => Promise<void>, fakeTimers = false) => {
      const stop = new AbortController();
      if (fakeTimers) vi.useFakeTimers();
      try {
        snapshots.watch(scope, stop.signal, () => {});
        await fn();
      } finally {
        stop.abort();
        if (fakeTimers) vi.useRealTimers();
      }
    },
  });
}

export const SWITCH_ARGS =
  "switch-model --provider codex --model gpt-6.3-astra --reasoning medium --captain".split(" ");
export const releasedFor = (host: CaptainHost, threadId: string) =>
  host.released.filter((r) => r.threadId === threadId);
export async function switchSession(options: FakeOptions = {}) {
  const host = await captainHost(options);
  const id = await newCaptain(host);
  const { store, registry } = host.server;
  const move = (target = id, ...extra: string[]) => host.runCli([...SWITCH_ARGS, target, ...extra]);
  const abort = () => host.runCli(["switch-model", "--captain", id, "--abort"]);
  return {
    host,
    id,
    store,
    registry,
    move,
    abort,
    moveOk: async (target = id, ...extra: string[]) => {
      const r = await move(target, ...extra);
      expect(r.exitCode, r.stderr).toBe(0);
      return r;
    },
    moveErr: async (text: string, target = id) =>
      expect((await move(target)).stderr).toContain(text),
    addMember: (threadId: string, extra: Record<string, unknown> = {}) =>
      host.addThread({
        id: threadId,
        parentThreadId: id,
        parentNotifications: "stuck",
        status: "idle",
        ...extra,
      }),
    setMeta: (
      threadId: string,
      set: Parameters<typeof host.bb.sdk.threads.updatePluginMetadata>[0]["set"],
    ) => host.bb.sdk.threads.updatePluginMetadata({ threadId, set }),
    getMeta: (threadId: string) => host.bb.sdk.threads.getPluginMetadata({ threadId }),
    writeNotes: (content: string) =>
      host.runCli(["drive", "write", "NOTES.md", "--content", content, "--captain", id]),
    auto: (r: { automationId: string | null }) => host.automations.rows.get(r.automationId!)!,
    failArchive: async () => {
      host.archiveFails.add(id);
      return { res: await move(), next: store.modelMove(id)!.successor };
    },
    lostAck: (next: string, keys: string[]) => {
      host.harness.sdk.stub("threads.send", async (req: { input: [{ text: string }] }) => {
        host.queued.set(
          next,
          keys.map((k) => queuedRow(k, req.input[0].text, { kind: "time" })),
        );
        throw new Error("lost ack");
      });
    },
  };
}
export async function beforeBinding() {
  const s = await switchSession();
  s.host.sdkFailing.add("projects.get");
  expect((await s.move()).exitCode).toBe(1);
  s.host.sdkFailing.clear();
  return { ...s, next: s.store.modelMove(s.id)!.successor };
}
