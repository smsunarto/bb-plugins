import { Data } from "./data";
import samples from "../shared/v2-fixtures/methods.json";
import { stateMap } from "../../linear-agent/src/server/state-map";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, test, expect, onTestFinished, vi } from "vite-plus/test";
import { dataContract } from "../../linear-agent/src/server/data-contract";
import {
  BURST,
  DATA_LIMITS,
  RateGate,
  dataAdmission,
} from "../../linear-agent/src/server/rate-gate";
import { selectTasksClient, collectEvidence } from "../../captain/src/server/tasks-v2";
import { contract, wireName, type Method, type Input } from "../shared/v2-contract";
import { registerTasksCli } from "../cli";
import { registerV2 } from "./index";
import { applyLinks, budget, Binding, type LiveQuery } from "./cache";
import {
  organizationId,
  teamId,
  taskId,
  fixtures,
  sample,
  scope,
  watch,
  list,
  states,
  map,
  stamps,
  issue,
  comment,
  appUrl,
  link,
  file,
  page,
  ok,
  denied,
  epoch,
  team,
  mapping,
  discovery,
  Key,
} from "../test/fixtures";
function setup(incompatible = false, cli = false) {
  const { replies, links } = fixtures();
  const calls: { method: string; input: Record<string, unknown> }[] = [];
  const errors: unknown[] = [];
  const tasks = createFakePluginHost({
    pluginId: "scott-tasks",
    appUrl,
    sdk: {
      hosts: { list: async () => [{ id: "host", name: "test" }] as never },
      files: {
        read: async ({ path }) =>
          ({
            content: path.endsWith("huge") ? "x".repeat(10 * 1024 * 1024 + 1) : "abc",
            contentEncoding: "utf8",
          }) as never,
        write: async () => ({ outcome: "written" }) as never,
      },
      threads: {
        spawn: async () => ({ id: "thr_a" }),
        get: async ({ threadId }) => {
          if (threadId === "other") throw Error();
          return { id: threadId, projectId: "p", status: "idle" } as never;
        },
      },
      plugins: {
        callRpc: async ({ pluginId, method, input, outputSchema }) => {
          if (pluginId === "source-control") throw Error();
          const key = method as Key;
          if (incompatible && method === "dataVersion") return outputSchema.parse(ok("1.0"));
          if (replies[key] instanceof Error) throw replies[key];
          const schema = dataContract[key];
          try {
            const args = schema.input.parse(input);
            calls.push({ method, input: args });
            const reply = replies[key] ?? ok(page("teamIds" in args ? links : [file, ...links]));
            const value = typeof reply === "function" ? await reply(args) : reply;
            return outputSchema.parse(schema.output.parse(value));
          } catch (e) {
            errors.push(e);
            throw e;
          }
        },
      },
    },
  });
  const db = vi.spyOn(tasks.bb.storage, "database").mockImplementation(() => {
    throw Error("SQLite");
  });
  const toggle = registerV2(tasks.bb);
  toggle(true);
  if (cli)
    registerTasksCli(
      tasks.bb,
      new Proxy(
        {},
        {
          get() {
            throw Error("Local store accessed");
          },
        },
      ) as never,
      { name: "Tasks", version: "test" },
      toggle.current,
    );
  const call = (method: string, input: unknown, pluginId = "captain") =>
    tasks.harness.callRpc(method, input, { experimental_caller: { kind: "plugin", pluginId } });
  const wire: string[] = [];
  const overrides = new Map<string, () => unknown>();
  const captain = createFakePluginHost({
    pluginId: "captain",
    sdk: {
      plugins: {
        callRpc: async ({ method, input, outputSchema }) => {
          wire.push(method);
          const override = overrides.get(method);
          return outputSchema.parse(override ? await override() : await call(method, input));
        },
      },
    },
  });
  onTestFinished(async () => {
    vi.useRealTimers();
    await captain.harness.lifecycle.dispose();
    await tasks.harness.lifecycle.dispose();
    expect(errors).toEqual([]);
    expect(db).not.toHaveBeenCalled();
  });
  const client = selectTasksClient(captain.bb as Parameters<typeof selectTasksClient>[0], "v2");
  const warm = async () => {
    await client.getStateMap(sample("getStateMap"));
    await new Promise((resolve) => setTimeout(resolve, 5));
  };
  return {
    tasks,
    setIncompatible(value: boolean) {
      incompatible = value;
    },
    client,
    replies,
    links,
    calls,
    toggle,
    call,
    wire,
    overrides,
    warm,
  };
}
test("opaque workspace identifiers survive discovery and Captain's next request", async () => {
  const { client, replies, calls } = setup();
  const id = "workspaceA";
  replies.dataWorkspaces = ok({
    ...discovery,
    organizations: discovery.organizations.map((org) => ({ ...org, id })),
  });
  expect(await client.listTeams(list)).toMatchObject({
    ok: true,
    items: [{ organizationId: id, teamId }],
  });
  expect(calls.find((c) => c.method === "dataTeams")?.input.organizationId).toBe(id);
  expect(await client.getStateMap(sample("getStateMap", { organizationId: id }))).toMatchObject({
    ok: true,
  });
});

test("fractional retry delays round up without turning a refused write into an unknown outcome", async () => {
  const { tasks, replies } = setup();
  const d = new Data(tasks.bb, new AbortController().signal);
  replies.dataIssueUpdate = { ...denied("rate_limited"), retryAfterMs: 0.5 };
  await expect(
    d.call("dataIssueUpdate", { ...scope, issueId: taskId, fields: { title: "changed" } }),
  ).rejects.toMatchObject({
    error: { code: "rate_limited", outcome: "no_write", retryAfterMs: 1 },
  });
  expect(d.submitted).toBe(false);
});

test("all registered RPCs via Captain, no database access, v1 dark mode", async () => {
  const { client, wire, warm, toggle, call, calls } = setup();
  expect(await client.version({})).toMatchObject({ major: 2 });
  await warm();
  for (const method of Object.keys(contract) as Method[]) {
    const input =
      method === "listTeams"
        ? list
        : method === "watchChanges"
          ? watch
          : method === "updateTask"
            ? sample(method, { expectedStateId: states[1].id })
            : sample(method);
    const result = await client[method](input as never);
    expect(result, method).toMatchObject({ ok: true });
    expect(wire).toContain(wireName(method));
  }
  expect(calls.find((c) => c.method === "dataSubscribe")?.input.background).toBe(false);
  expect(calls.find((c) => c.method === "dataIssueCreate")?.input).toMatchObject({
    id: taskId,
    fields: { stateId: states[1].id },
  });
  toggle(false);
  for (const m of Object.keys(contract) as Method[])
    expect(await call(wireName(m), {})).toMatchObject(
      m === "version" ? { major: 1 } : { error: { code: "unavailable", outcome: "no_write" } },
    );
});
test("cold warming and crew filtering before pagination, missing threads and PRs", async () => {
  const { client, call, warm } = setup();
  expect(await call(wireName("listTasks"), sample("listTasks"))).toMatchObject({
    error: { code: "warming" },
  });
  await warm();
  expect(await client.crewSnapshot(sample("crewSnapshot", { limit: 1 }))).toMatchObject({
    items: [{ threadId: "thr_a", parentTask: null, lastNotifyingComment: null }],
    nextCursor: null,
  });
  expect(await client.listTaskThreads(sample("listTaskThreads"))).toMatchObject({
    items: expect.arrayContaining([expect.objectContaining({ liveStatus: "unknown" })]),
  });
  expect(await client.listTaskPullRequests(sample("listTaskPullRequests"))).toMatchObject({
    unavailableThreadIds: expect.arrayContaining(["thr_a"]),
  });
  expect(await client.listAttachments(sample("listAttachments"))).toMatchObject({
    items: [{ commentId: comment.id }],
  });
});
test("UUID absence, archive check, scope mismatch and denial", async () => {
  const { client, replies } = setup();
  replies.dataIssues = ok(page([]));
  replies.dataIssue = denied("wrong_team");
  expect(await client.getTask(sample("getTask"))).toMatchObject({ error: { code: "wrong_team" } });
  replies.dataIssue = denied("missing_grant");
  expect(await client.getTask(sample("getTask"))).toMatchObject({ error: { code: "not_found" } });
  replies.dataIssue = ok({ ...issue, archivedAt: stamps.updatedAt });
  expect(await client.getTask(sample("getTask"))).toMatchObject({ task: { id: taskId } });
  replies.dataIssues = denied("missing_grant");
  expect(await client.getTask(sample("getTask"))).toMatchObject({
    error: { code: "unauthorized" },
  });
  replies.dataComment = ok({ ...comment, issue, issueId: crypto.randomUUID() });
  expect(await client.getComment(sample("getComment"))).toMatchObject({
    error: { code: "scope_mismatch" },
  });
  expect(await client.getTaskByKey(sample("getTaskByKey", { taskKey: "OLD-1" }))).toMatchObject({
    error: { code: "not_found" },
  });
});
test("state conflicts and uncertain versus refused mutations", async () => {
  const { client, replies, calls } = setup();
  expect(await client.updateTask(sample("updateTask"))).toMatchObject({
    error: { code: "conflict" },
  });
  expect(await client.createTask(sample("createTask", { mapRevision: "old" }))).toMatchObject({
    error: { code: "conflict" },
  });
  replies.dataStateMap = denied("invalid_state_map");
  expect(await client.createTask(sample("createTask", { mapRevision: "unseen" }))).toMatchObject({
    error: { code: "invalid_state_map" },
  });
  expect(calls.some((c) => c.method === "dataIssueCreate")).toBe(false);
  replies.dataCommentCreate = denied("missing_grant");
  expect(await client.createComment(sample("createComment"))).toMatchObject({
    error: { outcome: "no_write" },
  });
  replies.dataCommentCreate = denied("unknown_outcome");
  expect(await client.createComment(sample("createComment"))).toMatchObject({
    error: { outcome: "unknown" },
  });
  expect(await client.getComment(sample("getComment"))).toMatchObject({
    comment: { id: comment.id },
  });
});
test("project mappings include stale keys, labels, ambiguous and plain teams", async () => {
  vi.useFakeTimers();
  const { client, replies } = setup();
  expect(await client.listTeams(list)).toMatchObject({ projectMap: { kind: "mapped", teamId } });
  replies.dataWorkspaces = ok({ ...discovery, projectMap: [{ ...mapping, label: "x" }] });
  expect(await client.listTeams(list)).toMatchObject({ projectMap: { kind: "labelScoped" } });
  replies.dataWorkspaces = ok({ ...discovery, projectMap: [{ ...mapping, team: "OLD" }] });
  expect(await client.listTeams(list)).toMatchObject({ projectMap: null });
  await vi.advanceTimersByTimeAsync(600001);
  replies.dataTeams = ok(page([team, { ...team, key: "B", id: crypto.randomUUID() }]));
  replies.dataWorkspaces = ok({ ...discovery, projectMap: [mapping, { ...mapping, team: "B" }] });
  expect(await client.listTeams(list)).toMatchObject({ projectMap: { kind: "ambiguous" } });
});
test("feed caller, long poll, epoch and sequence gaps, lifecycle generation", async () => {
  const { client, warm, call, toggle } = setup();
  await warm();
  const send = (seq: number, feedEpoch = epoch, caller = "linear-agent") =>
    call(
      "linearDataChanged",
      { feedEpoch, seq, changes: [{ ...scope, entity: "Issue", id: taskId }] },
      caller,
    );
  await expect(send(1, epoch, "captain")).rejects.toThrow();
  const initial = await client.watchChanges(watch);
  if (!initial.ok) throw Error();
  const since = initial.snapshot.revision;
  const poll = client.watchChanges({ ...watch, since, waitMs: 7000 });
  await new Promise((resolve) => setTimeout(resolve, 5));
  await send(1);
  expect(await poll).toMatchObject({ kind: "changed", issueIds: [taskId] });
  await send(3);
  const reset = await client.watchChanges({ ...watch, since });
  if (!reset.ok) throw Error();
  expect(reset.kind).toBe("reset");
  expect(await client.listTasks(sample("listTasks"))).toMatchObject({
    snapshot: { complete: true, freshness: "stale" },
  });
  const org = toggle.current()?.orgs.get(organizationId);
  expect(org?.linkFull).toBeGreaterThan(0);
  expect(org?.linkUncertain).toBe(true);
  await expectLinks(client, "stale");
  await send(2);
  expect(org?.seq).toBe(3);
  await send(1, crypto.randomUUID());
  expect(org?.seq).toBe(1);
  expect(org?.bindings.get(teamId)?.full).toBe(0);
  expect(await client.watchChanges({ ...watch, since: reset.snapshot.revision })).toMatchObject({
    kind: "reset",
  });
  toggle(false);
  toggle(true);
  expect(await client.watchChanges(watch)).toMatchObject({ error: { code: "incompatible" } });
});
test("revision and membership invalidate cursors, drain comment continuations", async () => {
  const { client, warm, replies } = setup();
  await warm();
  const continuation = crypto.randomUUID();
  const reply = {
    ...comment,
    id: crypto.randomUUID(),
    parentId: comment.id,
    createdAt: stamps.updatedAt,
  };
  replies.dataComments = (i: { continuation?: string }) =>
    i.continuation
      ? ok({ nodes: [reply], continuation: null })
      : ok({ nodes: [comment], continuation });
  const args = sample("listComments", { limit: 1 });
  const first = await client.listComments(args);
  if (!first.ok || !first.nextCursor) throw Error();
  const next = { ...args, cursor: first.nextCursor };
  expect(await client.listComments(next)).toMatchObject({ items: [{ id: reply.id }] });
  replies.dataComments = ok({ nodes: [comment], continuation: null });
  expect(await client.listComments(next)).toMatchObject({ error: { code: "stale_cursor" } });
  replies.dataComments = ok({ nodes: [comment, reply], continuation: null });
  await client.createComment(sample("createComment"));
  expect(await client.listComments(next)).toMatchObject({ error: { code: "stale_cursor" } });
});
async function truncatedTeam() {
  const host = setup();
  const { warm, replies } = host;
  const rows = Array.from({ length: 2001 }, (_, sortOrder) => ({
    ...issue,
    id: crypto.randomUUID(),
    sortOrder,
  }));
  // Insert the cached side of the sortOrder tie first, but give it the larger UUID.
  rows[1].id = "ffffffff-ffff-4fff-8fff-ffffffffffff";
  rows[2000].id = "00000000-0000-4000-8000-000000000010";
  replies.dataIssues = ({ after = "0" }: { after?: string }) =>
    ok(page(rows.slice(+after, +after + 100), +after < 2000 ? String(+after + 100) : null));
  await warm();
  const byIds = (taskIds: string[], limit = 10) =>
    sample("listTasks", { limit, filter: { kind: "ids", taskIds, statuses: ["todo"] } });
  return { ...host, rows, byIds };
}
test("2000 issue cap, deterministic pages and partial evidence", async () => {
  const { client, rows } = await truncatedTeam();
  const args = sample("listTasks", { limit: 500 });
  let cursor;
  for (let i = 0; i < 4; i++) {
    const r = await client.listTasks({ ...args, cursor });
    if (!r.ok) throw Error(r.error.code);
    expect(r.snapshot.complete).toBe(false);
    expect(r.items).toHaveLength(500);
    expect(r.items[0].id).toBe(rows[i * 500].id);
    expect(r.truncated).toBe(i === 3);
    cursor = r.nextCursor ?? undefined;
  }
  expect(await collectEvidence(() => client.listTasks(args))).toMatchObject({
    error: { code: "invalid_response" },
  });
});
test("truncated team resolves only missing IDs and pages the merged active tasks", async () => {
  const { client, rows, replies, calls, byIds } = await truncatedTeam();
  const cached = rows[1];
  const overflow = { ...rows[2000], sortOrder: cached.sortOrder };
  const archived = { ...issue, id: crypto.randomUUID(), archivedAt: stamps.updatedAt };
  const trashed = { ...issue, id: crypto.randomUUID(), trashed: true };
  const backlog = { ...issue, id: crypto.randomUUID(), state: states[0] };
  const missing = [overflow.id, archived.id, trashed.id, backlog.id];
  const args = byIds([cached.id, ...missing, rows[0].id], 2);
  replies.dataIssues = ({ after }: { after?: string }) =>
    ok(
      after
        ? page([archived, trashed, backlog])
        : page([overflow, { ...overflow, updatedAt: stamps.createdAt, sortOrder: -1 }], "more"),
    );
  const first = await client.listTasks(args);
  if (!first.ok || !first.nextCursor) throw Error("expected a second page");
  expect(calls.filter((c) => c.method === "dataIssues" && c.input.ids)).toMatchObject([
    { input: { ...scope, ids: missing } },
    { input: { ...scope, ids: missing, after: "more" } },
  ]);
  expect(first).toMatchObject({
    items: [{ id: rows[0].id }, { id: overflow.id }],
    snapshot: { complete: true },
    truncated: false,
  });
  const next = { ...args, cursor: first.nextCursor };
  expect(await client.listTasks(next)).toMatchObject({
    items: [{ id: cached.id }],
    nextCursor: null,
    truncated: false,
    snapshot: {
      complete: true,
      revision: first.snapshot.revision,
      generation: first.snapshot.generation,
    },
  });
  replies.dataIssues = ok(page([{ ...overflow, sortOrder: -1 }, archived, trashed, backlog]));
  expect(await client.listTasks(next)).toMatchObject({ error: { code: "stale_cursor" } });
  replies.dataIssues = ok(page([]));
  expect(await client.listTasks(next)).toMatchObject({ error: { code: "stale_cursor" } });
});
test("overflow continuation after same-order status change", async () => {
  const { client, rows, replies } = await truncatedTeam();
  const a = { ...rows[2000], sortOrder: -1 };
  const args = sample("listTasks", {
    limit: 1,
    filter: { kind: "ids", taskIds: [a.id, rows[0].id], statuses: ["todo", "backlog"] },
  });
  replies.dataIssues = ok(page([a]));
  const first = await client.listTasks(args);
  if (!first.ok || !first.nextCursor) throw Error();
  expect(first.items[0].status).toBe("todo");
  const next = { ...args, cursor: first.nextCursor };
  expect(await client.listTasks(next)).toMatchObject({ ok: true });
  replies.dataIssues = ok(page([{ ...a, sortOrder: 5 }]));
  expect(await client.listTasks(next)).toMatchObject({ error: { code: "stale_cursor" } });
  replies.dataIssues = ok(page([{ ...a, state: states[0], updatedAt: "2026-01-03T00:00:00Z" }]));
  expect(await client.listTasks(args)).toMatchObject({ items: [{ status: "backlog" }] });
  expect(await client.listTasks(next)).toMatchObject({ error: { code: "stale_cursor" } });
});

test("cached IDs are complete without a lookup while child lists stay partial", async () => {
  const { client, rows, calls, byIds } = await truncatedTeam();
  const reads = () => calls.filter((c) => c.method === "dataIssues").length;
  const before = reads();
  expect(await client.listTasks(byIds([rows[0].id]))).toMatchObject({
    items: [{ id: rows[0].id }],
    truncated: false,
    snapshot: { complete: true },
  });
  expect(
    await client.listTasks(
      sample("listTasks", { filter: { kind: "children", parentTaskId: rows[0].id } }),
    ),
  ).toMatchObject({
    items: [],
    truncated: true,
    snapshot: { complete: false },
  });
  expect(reads()).toBe(before);
});
test("overflow lookups preserve team and grant failures", async () => {
  const { client, rows, replies, byIds } = await truncatedTeam();
  const args = byIds([rows[2000].id]);
  replies.dataIssues = ok(page([{ ...rows[2000], team: { id: crypto.randomUUID() } }]));
  expect(await client.listTasks(args)).toMatchObject({ error: { code: "wrong_team" } });
  replies.dataIssues = denied("missing_grant");
  expect(await client.listTasks(args)).toMatchObject({ error: { code: "unauthorized" } });
});
test("children and status/ID intersections, parent join and B7", async () => {
  const { client, warm, replies } = setup();
  const parent = { ...issue, id: crypto.randomUUID(), state: states[0] };
  const child = { ...issue, parent, subIssueSortOrder: 2 };
  const earlier = { ...child, id: crypto.randomUUID(), subIssueSortOrder: 1 };
  replies.dataIssues = ok(page([child, parent, earlier]));
  await warm();
  expect(
    await client.listTasks(
      sample("listTasks", { filter: { kind: "children", parentTaskId: parent.id } }),
    ),
  ).toMatchObject({ items: [{ id: earlier.id }, { id: taskId }] });
  expect(
    await client.listTasks(
      sample("listTasks", {
        filter: { kind: "ids", taskIds: [parent.id, taskId], statuses: ["backlog"] },
      }),
    ),
  ).toMatchObject({ items: [{ id: parent.id }] });
  expect(await client.crewSnapshot(sample("crewSnapshot"))).toMatchObject({
    items: [{ parentTask: { id: parent.id } }],
  });
  for (const state of states) {
    replies.dataIssue = ok({
      ...issue,
      state,
      startedAt: stamps.createdAt,
      completedAt: stamps.updatedAt,
      canceledAt: stamps.updatedAt,
    });
    const statusChangedAt =
      state.status === "in_progress"
        ? stamps.createdAt
        : ["canceled", "done"].includes(state.status)
          ? stamps.updatedAt
          : null;
    expect(await client.getTaskByKey(sample("getTaskByKey"))).toMatchObject({
      task: { statusChangedAt },
    });
  }
});
test("watch overflow and expiry, four rate budget steps", async () => {
  vi.useFakeTimers();
  const b = new Binding(scope, new AbortController().signal);
  const since = b.revision;
  b.change(Array.from({ length: 501 }, () => crypto.randomUUID()));
  const signal = new AbortController().signal;
  expect(await b.watch(since, 0, signal)).toEqual({ kind: "reset" });
  const next = b.revision;
  b.change([taskId]);
  vi.advanceTimersByTime(601000);
  expect(await b.watch(next, 0, signal)).toEqual({ kind: "reset" });
  vi.useRealTimers();
  expect(
    [0, 1, 2, 3, 4]
      .map(budget)
      .map((x) => [x.window / 1000, x.full / 60000, x.delta / 60000, x.stale]),
  ).toEqual([
    [30, 60, 5, false],
    [120, 60, 5, false],
    [120, 180, 5, false],
    [120, 180, 15, false],
    [120, 180, 15, true],
  ]);
});
test("Captain blocks writes after missing required RPC and recovers explicitly", async () => {
  const { client, overrides, wire } = setup();
  overrides.set("v2GetTask", () => {
    throw Error("missing");
  });
  expect((await client.getTask(sample("getTask"))).ok).toBe(false);
  expect((await client.createTask(sample("createTask"))).ok).toBe(false);
  expect(wire).not.toContain("v2CreateTask");
  overrides.clear();
  client.invalidate();
  expect((await client.createTask(sample("createTask"))).ok).toBe(true);
});
test("malformed replies, lost writes and caller cancellation", async () => {
  const { client, overrides, wire } = setup();
  const aborted = AbortSignal.abort();
  expect(await client.createTask(sample("createTask"), aborted)).toMatchObject({
    error: { outcome: "no_write" },
  });
  expect(wire).toHaveLength(0);
  overrides.set("v2CreateTask", () => ({ ok: false }));
  expect(await client.createTask(sample("createTask"))).toMatchObject({
    error: { outcome: "unknown" },
  });
  client.invalidate();
  overrides.set("v2CreateTask", () => {
    throw Error("lost");
  });
  expect(await client.createTask(sample("createTask"))).toMatchObject({
    error: { outcome: "unknown" },
  });
  expect(await client.getTask(sample("getTask"))).toMatchObject({ task: { id: taskId } });
});

test("background rate failures degrade to stale while fresh calls retain reserve", async () => {
  vi.useFakeTimers();
  const { client, replies, calls } = setup();
  await client.watchChanges(watch);
  await vi.advanceTimersByTimeAsync(10);
  replies.dataSubscribe = denied("rate_limited");
  await vi.advanceTimersByTimeAsync(360000);
  expect(await client.listTasks(sample("listTasks"))).toMatchObject({
    snapshot: { freshness: "current" },
  });
  await vi.advanceTimersByTimeAsync(30000);
  expect(calls.filter((c) => c.method === "dataSubscribe")).toHaveLength(5);
  expect(await client.listTasks(sample("listTasks"))).toMatchObject({
    snapshot: { freshness: "stale" },
  });
  expect(await client.getTask(sample("getTask"))).toMatchObject({
    snapshot: { freshness: "current" },
  });
  expect(
    [...calls].reverse().find((c) => c.method === "dataIssues")?.input.background,
  ).toBeUndefined();
});
test("coalesced webhook, safety delta, subscription renewal and hourly workflow change", async () => {
  vi.useFakeTimers();
  const { client, calls, call, replies } = setup();
  await client.watchChanges(watch);
  await vi.advanceTimersByTimeAsync(10);
  for (const seq of [1, 2])
    await call(
      "linearDataChanged",
      { feedEpoch: epoch, seq, changes: [{ ...scope, entity: "Issue", id: taskId }] },
      "linear-agent",
    );
  await vi.advanceTimersByTimeAsync(29000);
  expect(calls.filter((c) => c.method === "dataIssues")).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(2000);
  expect(calls.filter((c) => c.method === "dataIssues").map((c) => c.input.ids)).toEqual([
    undefined,
    [taskId],
  ]);
  await vi.advanceTimersByTimeAsync(270000);
  expect(calls.find((c) => c.method === "dataIssues" && c.input.since)?.input.background).toBe(
    true,
  );
  expect(calls.filter((c) => c.method === "dataSubscribe")).toHaveLength(2);
  replies.dataStateMap = ok({ ...map, mapRevision: "r2" });
  await vi.advanceTimersByTimeAsync(3290000);
  const prior = await client.watchChanges(watch);
  if (!prior.ok) throw Error();
  await vi.advanceTimersByTimeAsync(11000);
  expect(await client.watchChanges({ ...watch, since: prior.snapshot.revision })).toMatchObject({
    kind: "changed",
    workflowChanged: true,
  });
});
test("grant changes reset and prewrite detects workflow changes", async () => {
  const { client, replies, warm } = setup();
  await warm();
  const initial = await client.watchChanges(watch);
  if (!initial.ok) throw Error();
  replies.dataStateMap = ok({ ...map, mapRevision: "r2" });
  await client.createTask(sample("createTask", { mapRevision: "r2" }));
  expect(await client.watchChanges({ ...watch, since: initial.snapshot.revision })).toMatchObject({
    kind: "changed",
    workflowChanged: true,
  });
  replies.dataWorkspaces = ok({
    ...discovery,
    organizations: [{ ...discovery.organizations[0], scopes: ["read"] }],
  });
  await client.listTeams(list);
  expect(await client.watchChanges({ ...watch, since: initial.snapshot.revision })).toMatchObject({
    kind: "reset",
  });
});
test("budgeted retry once, warming beyond budget, no write retry", async () => {
  vi.useFakeTimers();
  const { client, replies, wire } = setup();
  replies.dataIssue = { ...denied("offline"), retryAfterMs: 20 };
  const p = client.getTaskByKey(sample("getTaskByKey"));
  await vi.advanceTimersByTimeAsync(300);
  expect(await p).toMatchObject({ error: { code: "offline" } });
  expect(wire.filter((m) => m === "v2GetTaskByKey")).toHaveLength(2);
  replies.dataCommentCreate = { ...denied("rate_limited"), retryAfterMs: 20 };
  expect(await client.createComment(sample("createComment"))).toMatchObject({
    error: { outcome: "no_write" },
  });
  expect(wire.filter((m) => m === "v2CreateComment")).toHaveLength(1);
});
test("deadline bounds hung reads, transport cancellation after submission", async () => {
  vi.useFakeTimers();
  const { client, replies, overrides } = setup();
  replies.dataIssue = () => new Promise(() => {});
  const read = client.getTaskByKey(sample("getTaskByKey"));
  await vi.advanceTimersByTimeAsync(8000);
  expect(await read).toMatchObject({ error: { code: "timeout" } });
  client.invalidate();
  overrides.set("v2CreateComment", () => new Promise(() => {}));
  const controller = new AbortController();
  const write = client.createComment(sample("createComment"), controller.signal);
  await vi.advanceTimersByTimeAsync(5);
  controller.abort();
  expect(await write).toMatchObject({ error: { code: "aborted", outcome: "unknown" } });
  client.invalidate();
  const hung = client.createComment(sample("createComment"));
  await vi.advanceTimersByTimeAsync(10001);
  expect(await hung).toMatchObject({ error: { code: "timeout", outcome: "unknown" } });
});
test("concurrent calls share version with independent cancellation, invalidate on reconnect", async () => {
  const { client, wire } = setup();
  const controller = new AbortController();
  const first = client.getTask(sample("getTask"), controller.signal);
  const second = client.getTask(sample("getTask"));
  controller.abort();
  expect(await first).toMatchObject({ error: { code: "aborted" } });
  expect((await second).ok).toBe(true);
  expect(wire).toEqual(["version", "v2GetTask"]);
  client.invalidate();
  await client.getTask(sample("getTask"));
  expect(wire.slice(-2)).toEqual(["version", "v2GetTask"]);
});
test("closed inputs, missing capabilities and malformed fresh evidence refuse writes", async () => {
  const { client, overrides, wire, call } = setup();
  const invalid = { ...sample("createTask"), extra: true };
  expect(await client.createTask(invalid)).toMatchObject({ error: { code: "invalid_input" } });
  expect(wire).toEqual([]);
  expect(await call("v2CreateTask", invalid)).toMatchObject({ error: { outcome: "no_write" } });
  overrides.set("version", () => ({ ok: true, major: 2, minor: 0, capabilities: [] }));
  expect(await client.createTask(sample("createTask"))).toMatchObject({
    error: { code: "incompatible" },
  });
  overrides.clear();
  const output = samples.find((s) => s.method === "getTask")?.output;
  for (const bad of [
    null,
    { ...output, snapshot: { ...output?.snapshot, complete: false } },
    { ...output, task: { ...output?.task, id: crypto.randomUUID() } },
  ]) {
    overrides.set("v2GetTask", () => bad);
    expect(await client.getTask(sample("getTask"))).toMatchObject({
      error: { code: "invalid_response" },
    });
  }
});
test("stale continuation restarts once and discards prior pages", async () => {
  const { client, replies, warm } = setup();
  await warm();
  const items = [file, { ...file, id: crypto.randomUUID() }];
  let n = 0;
  replies.dataAttachments = () => ok(page(++n === 1 ? items : items.slice(1)));
  const read = (cursor?: Input<"listAttachments">["cursor"]) =>
    client.listAttachments(sample("listAttachments", { limit: 1, cursor }));
  expect(await collectEvidence(read)).toMatchObject({ ok: true, items: [{ id: items[1].id }] });
  expect(n).toBe(3);
});
test("wrong-issue detach and inconsistent unknown write fail closed", async () => {
  const { client, overrides, warm, calls } = setup();
  await warm();
  expect(
    await client.taskThreadsDetach(sample("taskThreadsDetach", { taskId: crypto.randomUUID() })),
  ).toMatchObject({ error: { code: "scope_mismatch" } });
  expect(calls.some((c) => c.method === "dataAttachmentDelete")).toBe(false);
  overrides.set("v2CreateComment", () => ({
    ok: false,
    error: { code: "unknown_outcome", outcome: "no_write", message: "", retryAfterMs: null },
  }));
  expect(await client.createComment(sample("createComment"))).toMatchObject({
    error: { outcome: "unknown" },
  });
});
test("Linear classification, lowest position and ambiguous review refusal", async () => {
  const { client, replies } = setup();
  const rows = states.map((s, i) => ({
    ...s,
    type: ["backlog", "unstarted", "started", "started", "completed", "canceled"][i],
    name: i === 3 ? "In Review" : s.name,
  }));
  const triage = {
    ...rows[0],
    type: "triage",
    name: "Triage",
    position: -1,
    id: crypto.randomUUID(),
  };
  const review = { ...rows[3], id: crypto.randomUUID() };
  const read = async (input: Parameters<typeof stateMap>[1]) => {
    const value = stateMap(teamId, input, "");
    replies.dataStateMap = value ? ok(value) : denied("invalid_state_map");
    return client.getStateMap(sample("getStateMap"));
  };
  expect(await read([...rows, triage])).toMatchObject({ destinations: { backlog: triage.id } });
  expect(await read([...rows, review])).toMatchObject({ error: { code: "invalid_state_map" } });
  expect(await read(rows.filter((r) => r !== rows[3]))).toMatchObject({
    error: { code: "invalid_state_map" },
  });
});
test("each batch of duplicate link IDs keeps its newest row", () => {
  const older = link("thr_a");
  const latest = { ...older, title: "new", updatedAt: "2026-01-03T00:00:00Z" };
  for (const source of ["full", "delta", { issueId: issue.id }] as const) {
    const binding = new Binding(scope, new AbortController().signal);
    applyLinks(binding, [latest, older], source);
    expect(binding.links.get(older.id)).toEqual(latest);
    applyLinks(binding, [older], source);
    expect(binding.links.get(older.id)).toEqual(latest);
  }
});

test("per issue link upsert, isolated stores, and detach ownership", async () => {
  const { client, warm, replies, links } = setup();
  const other = setup();
  const child = { ...issue, id: crypto.randomUUID(), parent: { id: taskId } };
  replies.dataIssues = ok(page([issue, child]));
  await Promise.all([warm(), other.warm()]);
  const attach = async (row: typeof issue | typeof child, id: string) => {
    const a = {
      ...link("thr_a", id),
      issue: row,
      metadata: { bbKind: "thread", bbThreadId: "thr_a", bbPresetName: "review" },
    };
    replies.dataAttachmentUpsert = ok(a);
    expect(
      await client.taskThreadsAttach(
        sample("taskThreadsAttach", { taskId: row.id, presetName: "review" }),
      ),
    ).toMatchObject({ attachmentId: id });
  };
  await attach(issue, links[1].id);
  const childLink = crypto.randomUUID();
  await attach(child, childLink);
  const crew = await client.crewSnapshot(sample("crewSnapshot"));
  if (!crew.ok) throw Error();
  expect(crew.items).toHaveLength(2);
  expect(crew.items.find((item) => item.id === childLink)).toMatchObject({
    parentTask: { id: taskId },
    presetName: "review",
  });
  expect(await other.client.crewSnapshot(sample("crewSnapshot"))).toMatchObject({
    items: [{ presetName: null }],
  });
});
test("cold generation switch aborts concurrent reads and old long polls", async () => {
  const { client, warm, toggle, overrides } = setup();
  await warm();
  overrides.set("v2ListTeams", () => new Promise(() => {}));
  const pending = client.listTeams(list);
  toggle(false);
  toggle(true);
  expect(await client.getTask(sample("getTask"))).toMatchObject({
    error: { code: "incompatible" },
  });
  expect(await pending).toMatchObject({ error: { code: "aborted" } });
});
test("watch returns unchanged at 7s and cancels waiters on backend switch", async () => {
  const { client, warm, toggle } = setup();
  await warm();
  vi.useFakeTimers();
  const first = await client.watchChanges(watch);
  if (!first.ok) throw Error();
  const args = { ...watch, since: first.snapshot.revision, waitMs: 7000 };
  const poll = client.watchChanges(args);
  await vi.advanceTimersByTimeAsync(7000);
  expect(await poll).toMatchObject({ kind: "unchanged" });
  const pending = client.watchChanges(args);
  await vi.advanceTimersByTimeAsync(1);
  toggle(false);
  expect((await pending).ok).toBe(false);
});
test("invalid native keys, missing handshake and warming budget", async () => {
  const { client, overrides, wire, call } = setup();
  for (const taskKey of ["BBP-03", "TOOLONGX-1", "bbp-3"])
    expect(await call("v2GetTaskByKey", { ...sample("getTaskByKey"), taskKey })).toMatchObject({
      error: { code: "invalid_input" },
    });
  overrides.set("version", () => {
    throw Error("missing");
  });
  expect(await client.getTask(sample("getTask"))).toMatchObject({ error: { code: "unavailable" } });
  expect(wire).toEqual(["version"]);
  overrides.clear();
  vi.useFakeTimers();
  overrides.set(
    "v2GetTask",
    () =>
      new Promise((resolve) =>
        setTimeout(
          () =>
            resolve({
              ok: false,
              error: { code: "warming", message: "", retryAfterMs: 3000, outcome: "no_write" },
            }),
          8000,
        ),
      ),
  );
  const pending = client.getTask(sample("getTask"));
  await vi.advanceTimersByTimeAsync(8000);
  expect(await pending).toMatchObject({ error: { code: "warming" } });
});
test("incompatible Linear version refuses negotiation and direct submissions", async () => {
  const { client, call, calls } = setup(true);
  expect(await client.version({})).toMatchObject({
    error: { code: "incompatible", outcome: "no_write" },
  });
  expect(await call("v2CreateTask", sample("createTask"))).toMatchObject({
    error: { code: "incompatible", outcome: "no_write" },
  });
  expect(calls).toEqual([]);
});
test("Linear transport before versus after mutation dispatch", async () => {
  const { client, replies } = setup();
  replies.dataStateMap = Error("offline");
  expect(await client.createTask(sample("createTask"))).toMatchObject({
    error: { outcome: "no_write" },
  });
  client.invalidate();
  replies.dataStateMap = ok(map);
  replies.dataIssueCreate = Error("lost");
  expect(await client.createTask(sample("createTask"))).toMatchObject({
    error: { outcome: "unknown" },
  });
});
test("page direct and reply files, then refuse a second stale restart", async () => {
  const { client, warm, replies, wire, overrides } = setup();
  await warm();
  const direct = {
    ...file,
    id: crypto.randomUUID(),
    metadata: {},
    createdAt: "2025-12-01T00:00:00Z",
  };
  replies.dataAttachments = ok(page([file, direct]));
  const read = (cursor?: Input<"listAttachments">["cursor"]) =>
    client.listAttachments(sample("listAttachments", { limit: 1, cursor }));
  expect(await collectEvidence(read)).toMatchObject({
    items: [{ commentId: null }, { commentId: comment.id }],
  });
  overrides.set("v2ListAttachments", () => ({
    ok: false,
    error: { code: "stale_cursor", message: "", outcome: "no_write", retryAfterMs: null },
  }));
  expect(await collectEvidence(read)).toMatchObject({ error: { code: "stale_cursor" } });
  expect(wire.filter((m) => m === "v2ListAttachments")).toHaveLength(4);
});
test("links survive team invalidation", async () => {
  vi.useFakeTimers();
  const { client, call } = setup();
  await client.watchChanges(watch);
  await vi.advanceTimersByTimeAsync(10);
  const crew = () => client.crewSnapshot(sample("crewSnapshot"));
  expect(await crew()).toMatchObject({ items: [{ threadId: "thr_a" }] });
  await call(
    "linearDataChanged",
    {
      feedEpoch: epoch,
      seq: 1,
      changes: [{ ...scope, entity: "IssueLabel", id: crypto.randomUUID(), issueId: null }],
    },
    "linear-agent",
  );
  await vi.advanceTimersByTimeAsync(1100);
  expect(await crew()).toMatchObject({
    snapshot: { freshness: "current", complete: true },
    items: [{ threadId: "thr_a" }],
  });
});
test("overlapping refetch respects the window", async () => {
  vi.useFakeTimers();
  const { client, call, calls, replies } = setup();
  await client.watchChanges(watch);
  await vi.advanceTimersByTimeAsync(10);
  const notify = (seq: number) =>
    call(
      "linearDataChanged",
      { feedEpoch: epoch, seq, changes: [{ ...scope, entity: "Issue", id: taskId }] },
      "linear-agent",
    );
  await notify(1);
  let seq = 1;
  replies.dataIssues = async () => {
    await notify(++seq);
    return ok(page([issue]));
  };
  await vi.advanceTimersByTimeAsync(34000);
  expect(calls.filter((c) => c.method === "dataIssues" && c.input.ids)).toHaveLength(1);
});
test("archive check distinguishes installation loss", async () => {
  const { client, replies, warm } = setup();
  await warm();
  const before = await client.watchChanges(watch);
  if (!before.ok) throw Error();
  replies.dataIssues = ok(page([]));
  replies.dataIssue = denied("missing_grant");
  expect(await client.getTask(sample("getTask"))).toMatchObject({ error: { code: "not_found" } });
  replies.dataIssue = denied("uninstalled");
  expect(await client.getTask(sample("getTask"))).toMatchObject({
    error: { code: "unauthorized" },
  });
  expect(await client.watchChanges({ ...watch, since: before.snapshot.revision })).toMatchObject({
    kind: "reset",
  });
});
test("unresolved teamless events coalesce", async () => {
  vi.useFakeTimers();
  const { client, call, calls } = setup();
  await client.watchChanges(watch);
  await vi.advanceTimersByTimeAsync(10);
  for (let seq = 1; seq <= 3; seq++) {
    await call(
      "linearDataChanged",
      {
        feedEpoch: epoch,
        seq,
        changes: [
          {
            organizationId,
            teamId: null,
            entity: "Comment",
            id: crypto.randomUUID(),
            issueId: crypto.randomUUID(),
          },
        ],
      },
      "linear-agent",
    );
    await vi.advanceTimersByTimeAsync(1100);
  }
  expect(calls.filter((c) => c.method === "dataIssues")).toHaveLength(1);
  expect(await client.listTasks(sample("listTasks"))).toMatchObject({
    snapshot: { freshness: "stale" },
  });
  await vi.advanceTimersByTimeAsync(29000);
  expect(calls.filter((c) => c.method === "dataIssues")).toHaveLength(2);
  expect(await client.listTasks(sample("listTasks"))).toMatchObject({
    snapshot: { freshness: "current" },
  });
});
test("late mutation receipt cannot regress newer status", async () => {
  const { client, replies, warm } = setup();
  await warm();
  const first = { ...issue, state: states[2], updatedAt: "2026-02-01T00:00:00Z" };
  const second = { ...issue, state: states[3], updatedAt: "2026-02-02T00:00:00Z" };
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const sent = new Promise<void>((resolve) => {
    started = resolve;
  });
  replies.dataIssueUpdate = async () => {
    started();
    await gate;
    return ok(first);
  };
  const slow = client.updateTask(
    sample("updateTask", { expectedStateId: issue.state.id, status: states[2].status }),
  );
  await sent;
  replies.dataIssue = ok(first);
  replies.dataIssueUpdate = ok(second);
  expect(
    await client.updateTask(
      sample("updateTask", { expectedStateId: first.state.id, status: states[3].status }),
    ),
  ).toMatchObject({ ok: true });
  release();
  expect(await slow).toMatchObject({ ok: true });
  expect(
    await client.listTasks(
      sample("listTasks", { filter: { kind: "team", statuses: states.map((s) => s.status) } }),
    ),
  ).toMatchObject({ items: [{ updatedAt: second.updatedAt }] });
});
test("shadowed label routes are ignored", async () => {
  const { client, replies } = setup();
  replies.dataWorkspaces = ok({
    ...discovery,
    projectMap: [
      { ...mapping, label: "bug" },
      { ...mapping, label: "Bug", projectId: "q" },
    ],
  });
  expect(await client.listTeams(sample("listTeams", { ...list, bbProjectId: "q" }))).toMatchObject({
    projectMap: { kind: "labelScoped" },
  });
  expect(await client.listTeams(list)).toMatchObject({ projectMap: null });
});
test("workspace label shadows a later shared route without shadowing different labels", async () => {
  const { client, replies } = setup();
  replies.dataWorkspaces = ok({
    ...discovery,
    projectMap: [
      { ...mapping, workspace: "ORG", label: "BUG", projectId: "q" },
      { ...mapping, label: "Bug" },
      { ...mapping, label: "docs", projectId: "r" },
    ],
  });
  expect(await client.listTeams(list)).toMatchObject({ projectMap: null });
  for (const bbProjectId of ["q", "r"])
    expect(await client.listTeams(sample("listTeams", { ...list, bbProjectId }))).toMatchObject({
      projectMap: { kind: "labelScoped" },
    });
});
test("issue events racing full and link scans do not cause a one-second retry loop", async () => {
  vi.useFakeTimers();
  const { client, replies, calls, call, links } = setup();
  let seq = 0;
  const notify = () =>
    call(
      "linearDataChanged",
      { feedEpoch: epoch, seq: ++seq, changes: [{ ...scope, entity: "Issue", id: taskId }] },
      "linear-agent",
    );
  replies.dataIssues = async () => {
    await notify();
    return ok(page([issue]));
  };
  replies.dataAttachments = async () => {
    await notify();
    return ok(page(links));
  };
  await client.watchChanges(watch);
  await vi.advanceTimersByTimeAsync(4500);
  for (const method of ["dataIssues", "dataAttachments"])
    expect(calls.filter((c) => c.method === method)).toHaveLength(1);
  expect(await client.crewSnapshot(sample("crewSnapshot"))).toMatchObject({
    items: [{ threadId: "thr_a" }],
    snapshot: { freshness: "stale" },
  });
  await vi.advanceTimersByTimeAsync(30000);
  expect(calls.filter((c) => c.method === "dataIssues" && c.input.ids)).toHaveLength(1);
});
test("delta consumes fetched pending IDs and keeps only events arriving mid-scan", async () => {
  vi.useFakeTimers();
  const { client, replies, calls, call } = setup();
  const id = crypto.randomUUID();
  const notify = (seq: number, key: string) =>
    call(
      "linearDataChanged",
      { feedEpoch: epoch, seq, changes: [{ ...scope, entity: "Issue", id: key }] },
      "linear-agent",
    );
  await client.watchChanges(watch);
  await vi.advanceTimersByTimeAsync(290000);
  await notify(1, taskId);
  replies.dataIssues = async ({ since }: { since?: string }) => {
    if (since) await notify(2, id);
    return ok(page([issue]));
  };
  await vi.advanceTimersByTimeAsync(45000);
  expect(
    calls.filter((c) => c.method === "dataIssues" && c.input.ids).map((c) => c.input.ids),
  ).toEqual([[id]]);
  expect(calls.filter((c) => c.method === "dataIssues" && c.input.since)).toHaveLength(1);
});
test("a repeatedly dirtied first team cannot starve a second due team", async () => {
  vi.useFakeTimers();
  const { client, call, calls, replies } = setup();
  const second = crypto.randomUUID();
  replies.dataTeams = ok(page([team, { ...team, id: second, key: "TWO" }]));
  await client.watchChanges(watch);
  await vi.advanceTimersByTimeAsync(5);
  await client.watchChanges(sample("watchChanges", { ...watch, teamId: second }));
  replies.dataIssues = ({ teamId: id }: { teamId: string }) =>
    ok(page([{ ...issue, team: { id } }]));
  await vi.advanceTimersByTimeAsync(2000);
  const send = (seq: number, id: string) =>
    call(
      "linearDataChanged",
      {
        feedEpoch: epoch,
        seq,
        changes: [{ organizationId, teamId: id, entity: "Issue", id: taskId }],
      },
      "linear-agent",
    );
  await send(1, teamId);
  await send(2, second);
  let seq = 2;
  replies.dataIssues = async ({ teamId: id }: { teamId: string }) => {
    if (id === teamId) await send(++seq, id);
    return ok(page([{ ...issue, team: { id } }]));
  };
  await vi.advanceTimersByTimeAsync(35000);
  expect(
    calls.filter((c) => c.method === "dataIssues" && c.input.ids).map((c) => c.input.teamId),
  ).toEqual([teamId, second]);
});
test("throttled targeted attempts respect the widened window", async () => {
  vi.useFakeTimers();
  const { client, call, calls, replies } = setup();
  await client.watchChanges(watch);
  await vi.advanceTimersByTimeAsync(10);
  await call(
    "linearDataChanged",
    { feedEpoch: epoch, seq: 1, changes: [{ ...scope, entity: "Issue", id: taskId }] },
    "linear-agent",
  );
  replies.dataIssues = denied("rate_limited");
  const count = () => calls.filter((c) => c.method === "dataIssues" && c.input.ids).length;
  await vi.advanceTimersByTimeAsync(149000);
  expect(count()).toBe(1);
  await vi.advanceTimersByTimeAsync(3000);
  expect(count()).toBe(2);
});
test("an older link scan cannot overwrite a newer confirmed upsert", async () => {
  const { client, warm, replies, links } = setup();
  await warm();
  const latest = {
    ...links[1],
    updatedAt: "2026-02-02T00:00:00Z",
    metadata: { ...links[1].metadata, bbPresetName: "review" },
  };
  replies.dataAttachmentUpsert = ok(latest);
  expect(
    await client.taskThreadsAttach(sample("taskThreadsAttach", { presetName: "review" })),
  ).toMatchObject({ attachmentId: latest.id });
  expect(await client.listTaskThreads(sample("listTaskThreads"))).toMatchObject({
    items: expect.arrayContaining([
      expect.objectContaining({ id: latest.id, presetName: "review" }),
    ]),
  });
});
test("uncertain rescan honors widened window", async () => {
  vi.useFakeTimers();
  const { client, call, calls, replies } = setup();
  await client.watchChanges(watch);
  await vi.advanceTimersByTimeAsync(10);
  replies.dataIssues = denied("rate_limited");
  await call(
    "linearDataChanged",
    {
      feedEpoch: epoch,
      seq: 1,
      changes: [{ ...scope, entity: "IssueLabel", id: crypto.randomUUID(), issueId: null }],
    },
    "linear-agent",
  );
  await vi.advanceTimersByTimeAsync(95000);
  const attempts = () => calls.filter((c) => c.method === "dataIssues").length - 1;
  expect(attempts()).toBe(1);
  await vi.advanceTimersByTimeAsync(25000);
  expect(attempts()).toBe(1);
  await vi.advanceTimersByTimeAsync(1000);
  expect(attempts()).toBe(2);
});
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
test("cold link scan respects confirmed detach", async () => {
  vi.useFakeTimers();
  const { client, replies, links } = setup();
  const sent = deferred(),
    gate = deferred();
  replies.dataAttachments = async ({ background }: { background?: boolean }) => {
    if (background === false) {
      sent.resolve();
      await gate.promise;
    }
    return ok(page(links));
  };
  await client.watchChanges(watch);
  await sent.promise;
  expect(await client.taskThreadsDetach(sample("taskThreadsDetach"))).toMatchObject({ ok: true });
  gate.resolve();
  await vi.advanceTimersByTimeAsync(10);
  expect(await client.crewSnapshot(sample("crewSnapshot"))).toMatchObject({ items: [] });
});
test("unchanged fresh read cannot hide newer scan data", async () => {
  vi.useFakeTimers();
  const { client, replies, links, call } = setup();
  await client.watchChanges(watch);
  await vi.advanceTimersByTimeAsync(10);
  await call(
    "linearDataChanged",
    {
      feedEpoch: epoch,
      seq: 1,
      changes: [{ ...scope, entity: "Attachment", id: links[1].id, issueId: taskId }],
    },
    "linear-agent",
  );
  const gate = deferred();
  let pending = false;
  replies.dataAttachments = async ({ background }: { background?: boolean }) => {
    if (background) {
      pending = true;
      await gate.promise;
      return ok(page([]));
    }
    return ok(page(links));
  };
  await vi.advanceTimersByTimeAsync(31000);
  expect(pending).toBe(true);
  expect(await client.listTaskThreads(sample("listTaskThreads"))).toMatchObject({ ok: true });
  gate.resolve();
  await vi.advanceTimersByTimeAsync(10);
  expect(await client.crewSnapshot(sample("crewSnapshot"))).toMatchObject({ items: [] });
});
test("confirmed attach wins only over the overlapping link scan", async () => {
  vi.useFakeTimers();
  const { client, replies, call, links } = setup();
  const sent = deferred();
  const gate = deferred();
  replies.dataAttachments = async () => {
    sent.resolve();
    await gate.promise;
    return ok(page([]));
  };
  await client.watchChanges(watch);
  await sent.promise;
  expect(await client.taskThreadsAttach(sample("taskThreadsAttach"))).toMatchObject({ ok: true });
  gate.resolve();
  await vi.advanceTimersByTimeAsync(10);
  const crew = () => client.crewSnapshot(sample("crewSnapshot"));
  expect(await crew()).toMatchObject({ items: [{ threadId: "thr_a" }] });
  await call(
    "linearDataChanged",
    {
      feedEpoch: epoch,
      seq: 1,
      changes: [{ ...scope, entity: "Attachment", id: links[1].id, issueId: taskId }],
    },
    "linear-agent",
  );
  await vi.advanceTimersByTimeAsync(31000);
  expect(await crew()).toMatchObject({ items: [] });
});
test("page captured before fresh deletion must not restore that link", async () => {
  vi.useFakeTimers();
  const { client, replies, links, call } = setup();
  await client.watchChanges(watch);
  await vi.advanceTimersByTimeAsync(10);
  await call(
    "linearDataChanged",
    {
      feedEpoch: epoch,
      seq: 1,
      changes: [{ ...scope, entity: "Attachment", id: links[1].id, issueId: taskId }],
    },
    "linear-agent",
  );
  const gate = deferred();
  let pageTwo = false;
  replies.dataAttachments = async ({
    background,
    after,
  }: {
    background?: boolean;
    after?: string;
  }) => {
    if (!background) return ok(page([]));
    if (!after) return ok(page(links, "page2"));
    pageTwo = true;
    await gate.promise;
    return ok(page([]));
  };
  await vi.advanceTimersByTimeAsync(31000);
  expect(pageTwo).toBe(true);
  expect(await client.listTaskThreads(sample("listTaskThreads"))).toMatchObject({ items: [] });
  gate.resolve();
  await vi.advanceTimersByTimeAsync(10);
  expect(await client.crewSnapshot(sample("crewSnapshot"))).toMatchObject({ items: [] });
});
test("fresh attachment changes survive a stale scan and leave other issues alone", async () => {
  vi.useFakeTimers();
  const { client, replies, links, call } = setup();
  const otherId = crypto.randomUUID();
  const other = { ...link("thr_b"), issue: { ...issue, id: otherId } };
  replies.dataIssues = ok(page([issue, other.issue]));
  replies.dataAttachments = ok(page([...links, other]));
  await client.watchChanges(watch);
  await vi.advanceTimersByTimeAsync(10);
  await call(
    "linearDataChanged",
    {
      feedEpoch: epoch,
      seq: 1,
      changes: [{ ...scope, entity: "Attachment", id: links[1].id, issueId: taskId }],
    },
    "linear-agent",
  );
  const gate = deferred();
  const changed = { ...links[1], metadata: { ...links[1].metadata, bbPresetName: "changed" } };
  const added = link("thr_c");
  let pending = false;
  replies.dataAttachments = async ({
    background,
    after,
  }: {
    background?: boolean;
    after?: string;
  }) => {
    if (!background) return ok(page([changed, added]));
    if (!after) return ok(page([...links, other], "page2"));
    pending = true;
    await gate.promise;
    return ok(page([]));
  };
  await vi.advanceTimersByTimeAsync(31000);
  expect(pending).toBe(true);
  expect(await client.listAttachments(sample("listAttachments"))).toMatchObject({
    ok: true,
    items: [],
  });
  const crew = () =>
    client.crewSnapshot(
      sample("crewSnapshot", { threadIds: ["other", "thr_a", "thr_b", "thr_c"] }),
    );
  const expected = {
    items: [
      { threadId: "thr_a", presetName: "changed" },
      { threadId: "thr_b", task: { id: otherId } },
      { threadId: "thr_c" },
    ],
  };
  gate.resolve();
  await vi.advanceTimersByTimeAsync(10);
  expect(await crew()).toMatchObject(expected);
});

test("comment writes, reads and pages agree on installation and actor precedence", async () => {
  const { client, replies } = setup();
  const app = { id: "bot", name: "App" },
    human = { id: "human", name: "Human" },
    outside = { id: "ext", name: "External" };
  for (const [actors, actorKind, actorId] of [
    [{ user: app }, "bot", "bot"],
    [{ user: app, externalUser: outside }, "bot", "bot"],
    [{ user: human }, "user", "human"],
    [{ user: human, externalUser: outside }, "external", "ext"],
    [{ user: app, botActor: { type: "app", name: "Bot", id: null } }, "bot", null],
    [{ botActor: { type: "app", name: "Bot", id: "other" } }, "bot", "other"],
    [{}, "unknown", null],
  ] as const) {
    const row = { ...comment, ...actors };
    replies.dataCommentCreate = ok(row);
    replies.dataComment = ok({ ...row, issue });
    replies.dataComments = ok({ nodes: [row], continuation: null });
    const expected = { actorKind, actorId };
    expect(await client.createComment(sample("createComment"))).toMatchObject({
      comment: expected,
    });
    expect(await client.getComment(sample("getComment"))).toMatchObject({ comment: expected });
    expect(await client.listComments(sample("listComments"))).toMatchObject({ items: [expected] });
  }
});

function native() {
  const fixture = setup(false, true);
  const { tasks } = fixture;
  const run = (...args: string[]) =>
    tasks.harness.runCli([...args, "--json"], { projectId: "p", threadId: "thr_a", cwd: "/work" });
  async function pass(...args: string[]) {
    const result = await run(...args);
    expect(result.exitCode, result.stderr).toBe(0);
    return JSON.parse(result.stdout!);
  }
  return { ...fixture, run, pass };
}
test("native commands use Linear and never open Tasks storage", async () => {
  const { pass, run, calls, replies, tasks, links } = native();
  replies.dataAttachments = ok(page([file, ...links]));
  expect(await pass("project", "list")).toMatchObject({ projectMap: { kind: "mapped", teamId } });
  expect(await pass("project", "show", "ops")).toMatchObject({ project: { teamId } });
  expect(await pass("create", "--title", "Test", "--project", "ops")).toMatchObject({
    task: { id: taskId, key: "OPS-1" },
  });
  expect(calls.find((c) => c.method === "dataIssueCreate")?.input).toMatchObject({
    ...scope,
    fields: { title: "Test" },
  });
  expect(await pass("list", "--status", "todo")).toMatchObject({ tasks: [{ id: taskId }] });
  for (const address of ["ops-1", taskId]) {
    expect(await pass("show", address)).toMatchObject({ task: { key: "OPS-1" } });
    await pass(
      "update",
      address,
      "--title",
      "hi",
      "--status",
      "todo",
      "--priority",
      "high",
      "--description-file",
      "note",
      "--due",
      "2027-01-01",
      "--parent",
      "OPS-1",
    );
    expect(
      calls
        .slice()
        .reverse()
        .find((c) => c.method === "dataIssueUpdate")?.input,
    ).toMatchObject({
      issueId: taskId,
      fields: {
        title: "hi",
        stateId: states[1].id,
        priority: 2,
        description: "abc",
        dueDate: "2027-01-01",
        parentId: taskId,
      },
    });
    await pass("update", address, "--no-parent", "--no-due", "--description", "new");
    expect(
      calls
        .slice()
        .reverse()
        .find((c) => c.method === "dataIssueUpdate")?.input,
    ).toMatchObject({ fields: { description: "new", parentId: null, dueDate: null } });
    const start = calls.length;
    expect(await pass("comment", address, "--body", "Hi")).toMatchObject({
      comment: { id: comment.id, body: "Hi", taskId },
    });
    expect(await pass("attachment", "list", address)).toMatchObject({
      attachments: [{ id: file.id, commentId: comment.id }],
    });
    const expected = { threadId: "thr_a", attachmentId: links[1].id };
    expect(await pass("attach", address)).toMatchObject(expected);
    expect(await pass("threads", address)).toMatchObject({
      taskThreads: expect.arrayContaining([
        expect.objectContaining({ id: expected.attachmentId, threadId: "thr_a", taskId }),
      ]),
    });
    expect(await pass("detach", address)).toMatchObject({ threadId: "thr_a" });
    expect(await pass("dispatch", address, "--provider", "codex", "--model", "m")).toMatchObject(
      expected,
    );
    const recorded = (method: string) =>
      calls
        .slice(start)
        .filter((c) => c.method === method && !c.input.background)
        .map((c) => c.input);
    const target = { ...scope, issueId: taskId };
    expect(recorded("dataCommentCreate")).toMatchObject([{ ...target, body: "Hi" }]);
    expect(recorded("dataAttachments")).toMatchObject([target, target, target]);
    const upsert = {
      ...target,
      url: links[1].url,
      metadata: { bbKind: "thread", bbThreadId: "thr_a" },
    };
    expect(recorded("dataAttachmentUpsert")).toMatchObject([upsert, upsert]);
    expect(recorded("dataAttachmentDelete")).toMatchObject([
      { ...target, id: links[1].id, url: links[1].url },
    ]);
  }
  const spawn = [{ projectId: "p", providerId: "codex", model: "m", title: "OPS-1 task" }];
  expect(tasks.harness.sdk.callsTo("threads.spawn")).toMatchObject([spawn, spawn]);
  replies.dataIssue = ok({ ...issue, identifier: "OPS-2" });
  expect((await run("show", "OPS-1")).exitCode).toBe(1);
  expect((await run("show", "01ARZ3NDEKTSV4RRFFQ69G5FAV")).exitCode).toBe(1);
});
test("retired verbs and flags refuse before discovery", async () => {
  const { run, calls } = native();
  for (const args of [
    "move",
    "project create",
    "project update",
    "project link",
    "folder list",
    "folder create",
    "folder update",
    "folder delete",
    "preset show",
    "preset create",
    "preset update",
    "preset delete",
    "label create",
    "label delete",
    "preset list",
    "label list",
    "seed-demo",
    "update OPS-1 --add-label a",
    "update OPS-1 --remove-label b",
    "dispatch OPS-1 --preset name",
  ]) {
    expect(await run(...args.split(" "))).toMatchObject({
      exitCode: 1,
      stderr: expect.stringContaining("managed in Linear"),
    });
  }
  expect(calls).toEqual([]);
});
const assetUrl = "https://uploads.linear.app/example/file";
const integrity = {
  size: 3,
  sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
};
test("client files, comment UUID, verified ownership, and stateless repair", async () => {
  const { pass, run, calls, replies } = native();
  replies.dataUpload = ok(assetUrl);
  replies.dataDownload = ok("YWJj");
  for (const args of [
    ["ops-1", "--comment", comment.id],
    [comment.id],
    [taskId, "--comment", comment.id],
  ]) {
    await pass("attachment", "add", ...args, "--file", "f");
    expect(
      calls
        .slice()
        .reverse()
        .find((c) => c.method === "dataAttachmentUpsert")?.input,
    ).toMatchObject({
      issueId: taskId,
      url: assetUrl,
      metadata: { ...integrity, bbCommentId: comment.id },
    });
  }
  replies.dataComment = denied("missing_grant");
  await pass("attachment", "add", taskId, "--file", "f");
  expect(
    (await run("attachment", "add", "OPS-1", "--comment", comment.id, "--file", "f")).exitCode,
  ).toBe(1);
  replies.dataComment = ok({ ...comment, issueId: teamId, issue: { ...issue, id: teamId } });
  expect(
    (await run("attachment", "add", "OPS-1", "--comment", comment.id, "--file", "f")).exitCode,
  ).toBe(1);
  replies.dataAttachmentUpsert = denied("offline");
  expect(await run("attachment", "add", "OPS-1", "--file", "f")).toMatchObject({
    exitCode: 1,
    stderr: expect.stringContaining(assetUrl),
  });
  replies.dataAttachmentUpsert = ok(file);
  await pass("attachment", "add", "OPS-1", "--asset-url", assetUrl);
  expect(
    (
      await run(
        "attachment",
        "add",
        "OPS-1",
        "--asset-url",
        "https://uploads.linear.app.example.org",
      )
    ).exitCode,
  ).toBe(1);
  expect(calls.filter((c) => c.method === "dataUpload")).toHaveLength(5);
});
test("reject oversized files before upload", async () => {
  const { run, calls } = native();
  expect((await run("attachment", "add", "OPS-1", "--file", "huge")).stderr).toContain("10 MiB");
  expect(calls.some((c) => c.method === "dataUpload")).toBe(false);
});
test("downloads verify before client write and remove only unlinks", async () => {
  const { pass, run, tasks, calls, replies } = native();
  const args = ["attachment", "get", file.id, "--out", "out"];
  replies.dataDownload = ok("YWJj");
  for (const metadata of [{ size: 1 }, { sha256: "bad" }]) {
    replies.dataAttachment = ok({ ...file, url: assetUrl, metadata });
    expect((await run(...args)).stderr).toContain("mismatch");
  }
  replies.dataAttachment = ok(file);
  expect((await run(...args)).exitCode).toBe(1);
  expect(tasks.harness.sdk.callsTo("files.write")).toHaveLength(0);
  replies.dataAttachment = ok({ ...file, url: assetUrl, metadata: integrity });
  await pass(...args);
  expect(tasks.harness.sdk.callsTo("files.write")).toMatchObject([
    [{ hostId: "host", path: "/work/out", content: "YWJj" }],
  ]);
  await pass("attachment", "remove", file.id);
  expect(calls.find((c) => c.method === "dataAttachmentDelete")?.input).toMatchObject({
    issueId: taskId,
    id: file.id,
    url: assetUrl,
  });
});

test("native list follows filtered pages and exposes a continuation", async () => {
  const { pass, replies, calls } = native();
  replies.dataIssues = ({ after }: { after?: string }) =>
    after ? ok(page([issue], "more")) : ok(page([{ ...issue, title: "other" }], "second"));
  expect(await pass("list", "--limit", "1", "--search", "task")).toMatchObject({
    tasks: [{ id: taskId }],
    nextCursor: "more",
  });
  expect(calls.filter((c) => c.method === "dataIssues")).toMatchObject([
    { input: { first: 100 } },
    { input: { first: 100, after: "second" } },
  ]);
});

test("native list forwards priority, resumes within a batch, and stops after five pages", async () => {
  const { pass, calls, replies } = native();
  replies.dataIssues = ok(page([]));
  await pass("list", "--limit", "1", "--priority", "urgent");
  const reads = () => calls.filter((c) => c.method === "dataIssues");
  expect(reads()).toMatchObject([{ input: { priority: 1, first: 1 } }]);
  const next = { ...issue, id: crypto.randomUUID(), priority: 1 };
  replies.dataIssues = ok(page([issue, next]));
  for (const filter of [
    ["--priority", "none,urgent"],
    ["--search", "task"],
  ]) {
    const args = ["list", "--limit", "1", ...filter];
    const first = await pass(...args);
    expect(first.tasks).toMatchObject([{ id: issue.id }]);
    expect(await pass(...args, "--cursor", first.nextCursor)).toMatchObject({
      tasks: [{ id: next.id }],
      nextCursor: null,
    });
  }
  expect(reads()).toHaveLength(5);
  replies.dataIssues = ({ after }: { after?: string }) =>
    ok(page([issue], String(Number(after ?? 0) + 1)));
  expect(await pass("list", "--limit", "1", "--search", "absent")).toMatchObject({
    tasks: [],
    nextCursor: "5",
  });
  expect(reads()).toHaveLength(10);
});
test("native pages reach the 501st row and detach reads one issue without thread hydration", async () => {
  const { pass, calls, replies, tasks } = native();
  const links = Array.from({ length: 501 }, (_, i) =>
    link(
      "thr_" + String(i).padStart(3, "0"),
      "00000000-0000-4000-8000-" + String(i).padStart(12, "0"),
    ),
  );
  const files = links.map((l) => ({ ...file, id: l.id }));
  replies.dataComments = ok({
    nodes: links.map((l) => ({ ...comment, id: l.id })),
    continuation: null,
  });
  const pages =
    (rows: typeof links | typeof files) =>
    ({ after }: { after?: string }) => {
      const start = Number(after ?? 0);
      return ok(page(rows.slice(start, start + 100), start < 500 ? String(start + 100) : null));
    };
  replies.dataAttachments = pages(links);
  expect(await pass("detach", "ops-1", "--thread", "thr_500")).toMatchObject({
    threadId: "thr_500",
  });
  expect(tasks.harness.sdk.callsTo("threads.get")).toHaveLength(0);
  expect(calls.filter((c) => c.method === "dataAttachments")).toHaveLength(6);
  expect(calls.find((c) => c.method === "dataAttachmentDelete")?.input).toMatchObject({
    id: links[500].id,
    url: links[500].url,
  });
  for (const [command, field] of [
    ["show", "comments"],
    ["threads", "taskThreads"],
    ["attachment list", "attachments"],
  ]) {
    if (field === "attachments") replies.dataAttachments = pages(files);
    const args = [...command.split(" "), "OPS-1"];
    const first = await pass(...args);
    expect(first[field]).toHaveLength(500);
    expect(await pass(...args, "--cursor", first.nextCursor)).toMatchObject({
      [field]: [{ id: links[500].id }],
      nextCursor: null,
    });
  }
});

test("concurrent discovery shares team reads until expiration or a grant reset", async () => {
  vi.useFakeTimers();
  const { client, calls, replies } = setup();
  const count = () => calls.filter((c) => c.method === "dataTeams").length;
  await Promise.all([client.listTeams(list), client.listTeams(list)]);
  await client.listTeams(list);
  expect(count()).toBe(1);
  replies.dataWorkspaces = ok({
    ...discovery,
    organizations: [{ ...discovery.organizations[0], appUserId: "new" }],
  });
  await client.listTeams(list);
  expect(count()).toBe(2);
  await vi.advanceTimersByTimeAsync(300000);
  await client.listTeams(list);
  expect(count()).toBe(2);
  await vi.advanceTimersByTimeAsync(300001);
  replies.dataTeams = denied("missing_grant");
  expect(await client.listTeams(list)).toMatchObject({ error: { code: "unauthorized" } });
  replies.dataTeams = ok(page([team]));
  expect(await client.listTeams(list)).toMatchObject({ ok: true });
  expect(count()).toBe(4);
});
test("shared state map, matching create and snapshot avoid redundant reads", async () => {
  const { client, calls, warm } = setup();
  await warm();
  calls.length = 0;
  const read = () => client.getStateMap(sample("getStateMap", { consistency: "fresh" }));
  await Promise.all([read(), read()]);
  expect(calls.filter((c) => c.method === "dataStateMap")).toHaveLength(1);
  calls.length = 0;
  expect(await client.createTask(sample("createTask"))).toMatchObject({ ok: true });
  expect(await client.getTask(sample("getTask", { consistency: "snapshot" }))).toMatchObject({
    task: { id: taskId },
  });
  expect(calls.filter((c) => c.method !== "dataVersion").map((c) => c.method)).toEqual([
    "dataIssueCreate",
  ]);
  expect(await client.createTask(sample("createTask", { mapRevision: "old" }))).toMatchObject({
    error: { code: "conflict" },
  });
  expect(calls.filter((c) => c.method === "dataStateMap")).toHaveLength(1);
});
test("fresh thread and pull request reads use only issue attachments", async () => {
  const { client, calls, warm } = setup();
  await warm();
  calls.length = 0;
  expect(
    await client.listTaskThreads(sample("listTaskThreads", { consistency: "fresh" })),
  ).toMatchObject({ ok: true });
  expect(
    await client.listTaskPullRequests(sample("listTaskPullRequests", { consistency: "fresh" })),
  ).toMatchObject({ ok: true });
  expect(calls.filter((c) => c.method === "dataAttachments").map((c) => c.input)).toEqual(
    Array.from({ length: 2 }, () => ({ ...scope, issueId: taskId, first: 100 })),
  );
});
test("immediate dispatch after create and webhook pages current children and IDs", async () => {
  const { client, calls, warm, call, replies } = setup();
  await warm();
  expect(await client.createTask(sample("createTask"))).toMatchObject({ ok: true });
  await call(
    "linearDataChanged",
    { feedEpoch: epoch, seq: 1, changes: [{ ...scope, entity: "Issue", id: taskId }] },
    "linear-agent",
  );
  const child = { ...issue, id: crypto.randomUUID(), parent: { id: taskId } };
  const second = { ...child, id: crypto.randomUUID(), subIssueSortOrder: 1 };
  replies.dataIssues = ok(
    page([
      child,
      second,
      { ...child, id: crypto.randomUUID(), trashed: true },
      { ...child, id: crypto.randomUUID(), archivedAt: stamps.updatedAt },
    ]),
  );
  const args = sample("listTasks", {
    limit: 1,
    filter: { kind: "children", parentTaskId: taskId },
  });
  const first = await client.listTasks(args);
  const snapshot = { complete: true, freshness: "current" };
  expect(first).toMatchObject({ snapshot, items: [{ id: second.id }] });
  if (!first.ok || !first.nextCursor) throw Error();
  expect(await client.listTasks({ ...args, cursor: first.nextCursor })).toMatchObject({
    snapshot,
    items: [{ id: child.id }],
    nextCursor: null,
  });
  await call(
    "linearDataChanged",
    { feedEpoch: epoch, seq: 2, changes: [{ ...scope, entity: "Issue", id: child.id }] },
    "linear-agent",
  );
  expect(
    await client.listTasks(
      sample("listTasks", { filter: { kind: "ids", taskIds: [child.id], statuses: ["todo"] } }),
    ),
  ).toMatchObject({ snapshot, items: [{ id: child.id }] });
  expect(
    calls
      .filter((c) => c.method === "dataIssues")
      .slice(-3)
      .map((c) => c.input),
  ).toMatchObject([{ parentId: taskId }, { parentId: taskId }, { ids: [child.id] }]);
});
test("short bucket refusals never degrade an organization", async () => {
  vi.useFakeTimers();
  const { client, replies, toggle } = setup();
  await client.watchChanges(watch);
  await vi.advanceTimersByTimeAsync(10);
  replies.dataSubscribe = { ...denied("rate_limited"), retryAfterMs: 1000 };
  await vi.advanceTimersByTimeAsync(305000);
  expect(toggle.current()?.orgs.get(organizationId)?.level).toBe(0);
  expect(await client.listTasks(sample("listTasks"))).toMatchObject({
    snapshot: { freshness: "current" },
  });
});
test("thirteen teams warm within thirteen ticks and a write echo reconciles on the next tick", async () => {
  vi.useFakeTimers();
  const { client, replies, calls, call, toggle } = setup();
  const teams = [
    team,
    ...Array.from({ length: 12 }, (_, n) => ({ ...team, id: crypto.randomUUID(), key: "T" + n })),
  ];
  replies.dataTeams = ok(page(teams));
  replies.dataIssues = ({ teamId: id }: { teamId: string }) =>
    ok(page([{ ...issue, team: { id } }]));
  await Promise.all(
    teams.map((t) => client.watchChanges(sample("watchChanges", { ...watch, teamId: t.id }))),
  );
  await vi.advanceTimersByTimeAsync(13000);
  expect(calls.filter((c) => c.method === "dataIssues")).toHaveLength(13);
  expect(calls.filter((c) => c.method === "dataTeams")).toHaveLength(1);
  await client.createTask(sample("createTask"));
  await call(
    "linearDataChanged",
    { feedEpoch: epoch, seq: 1, changes: [{ ...scope, entity: "Issue", id: taskId }] },
    "linear-agent",
  );
  const b = toggle.current()?.orgs.get(organizationId)?.bindings.get(teamId);
  expect(b?.dirty.has(taskId)).toBe(true);
  await vi.advanceTimersByTimeAsync(1000);
  expect(b?.dirty.has(taskId)).toBe(false);
  expect([...calls].reverse().find((c) => c.method === "dataIssues")?.input.ids).toEqual([taskId]);
});
test("a healthy refresh clears sustained degradation after five minutes", async () => {
  vi.useFakeTimers();
  const { client, replies, toggle } = setup();
  await client.watchChanges(watch);
  await vi.advanceTimersByTimeAsync(10);
  replies.dataSubscribe = denied("rate_limited");
  await vi.advanceTimersByTimeAsync(391000);
  const org = toggle.current()?.orgs.get(organizationId);
  expect(org?.level).toBe(4);
  replies.dataSubscribe = ok({ feedEpoch: epoch });
  await vi.advanceTimersByTimeAsync(331000);
  expect(org?.level).toBe(0);
});

test("first sequence after Tasks reload adopts the running feed without cooling any team", async () => {
  vi.useFakeTimers();
  const { client, call, replies, toggle } = setup();
  const teams = [
    team,
    ...Array.from({ length: 12 }, (_, n) => ({ ...team, id: crypto.randomUUID(), key: "T" + n })),
  ];
  replies.dataTeams = ok(page(teams));
  replies.dataIssues = ({ teamId: id }: { teamId: string }) =>
    ok(page(id === teamId ? [issue] : []));
  await Promise.all(
    teams.map((t) => client.watchChanges(sample("watchChanges", { ...watch, teamId: t.id }))),
  );
  await vi.advanceTimersByTimeAsync(13000);
  const org = toggle.current()?.orgs.get(organizationId);
  if (!org) throw Error();
  expect(org.epoch).toBe(epoch);
  expect(org.seq).toBe(0);
  const send = (seq: number) =>
    call(
      "linearDataChanged",
      { feedEpoch: epoch, seq, changes: [{ ...scope, entity: "Issue", id: taskId }] },
      "linear-agent",
    );
  await send(43);
  expect(org.seq).toBe(43);
  expect(org.bindings.size).toBe(13);
  expect(org.bindings.get(teamId)?.dirty.has(taskId)).toBe(true);
  for (const b of org.bindings.values()) {
    expect(b.full).toBeGreaterThan(0);
    expect(b.uncertain).toBeDefined();
  }
  expect(org.linkFull).toBeGreaterThan(0);
  expect(org.linkUncertain).toBe(true);
  await expectLinks(client, "stale");
  expect(
    await client.listTaskThreads(sample("listTaskThreads", { consistency: "fresh" })),
  ).toMatchObject({
    snapshot: { complete: true, freshness: "current" },
  });
  await send(45);
  for (const b of org.bindings.values()) {
    expect(b.full).toBeGreaterThan(0);
    expect(b.uncertain).toBeDefined();
  }
  await vi.advanceTimersByTimeAsync(13000);
  for (const b of org.bindings.values()) expect(b.uncertain).toBeUndefined();
  expect(org.linkFull).toBeGreaterThan(0);
  expect(org.linkUncertain).toBe(false);
  await expectLinks(client, "current");
});

test("a link scan started before a sequence gap cannot certify the index", async () => {
  vi.useFakeTimers();
  const { client, call, replies, toggle, links } = setup();
  const send = (seq: number) =>
    call(
      "linearDataChanged",
      { feedEpoch: epoch, seq, changes: [{ ...scope, entity: "Issue", id: taskId }] },
      "linear-agent",
    );
  let scans = 0;
  replies.dataAttachments = async () => {
    if (++scans === 1) {
      await send(43);
      await send(45);
    }
    return ok(page(links));
  };
  await client.watchChanges(watch);
  await vi.advanceTimersByTimeAsync(10);
  const org = toggle.current()?.orgs.get(organizationId);
  expect(scans).toBe(1);
  expect(org?.linkFull).toBe(0);
  expect(org?.bindings.get(teamId)?.linkFull).toBe(0);
  expect(await call(wireName("crewSnapshot"), sample("crewSnapshot"))).toMatchObject({
    error: { code: "warming" },
  });
  expect(await client.crewSnapshot(sample("crewSnapshot", { cursor: "old" }))).toMatchObject({
    error: { code: "stale_cursor" },
  });
  await vi.advanceTimersByTimeAsync(1000);
  expect(scans).toBe(2);
  expect(org?.linkFull).toBeGreaterThan(0);
});

test.each(["children", "ids"] as const)(
  "a superseded %s query retries once and refuses a second race",
  async (kind) => {
    const { warm, call, replies } = setup();
    await warm();
    const child = { ...issue, id: crypto.randomUUID(), parent: { id: taskId } };
    let seq = 0;
    const notify = () =>
      call(
        "linearDataChanged",
        { feedEpoch: epoch, seq: ++seq, changes: [{ ...scope, entity: "Issue", id: child.id }] },
        "linear-agent",
      );
    await notify();
    const filter =
      kind === "children"
        ? { kind, parentTaskId: taskId }
        : { kind, taskIds: [child.id], statuses: ["todo"] };
    const args = sample("listTasks", { filter });
    let reads = 0;
    replies.dataIssues = async () => {
      if (++reads === 2) return ok(page([child]));
      await notify();
      return ok(page([]));
    };
    expect(await call("v2ListTasks", args)).toMatchObject({
      items: [{ id: child.id }],
      snapshot: { complete: true, freshness: "current" },
    });
    expect(reads).toBe(2);
    expect(await call("v2ListTasks", args)).toMatchObject({ error: { code: "stale_cursor" } });
    expect(reads).toBe(4);
  },
);
test("a webhook during a targeted continuation rejects that cursor without retry", async () => {
  const { warm, call, replies } = setup();
  await warm();
  const notify = (seq: number) =>
    call(
      "linearDataChanged",
      { feedEpoch: epoch, seq, changes: [{ ...scope, entity: "Issue", id: taskId }] },
      "linear-agent",
    );
  await notify(1);
  const args = sample("listTasks", {
    limit: 1,
    filter: { kind: "children", parentTaskId: taskId },
  });
  const rows = [1, 2].map(() => ({ ...issue, id: crypto.randomUUID(), parent: { id: taskId } }));
  let reads = 0;
  replies.dataIssues = async () => {
    if (++reads === 2) await notify(2);
    return ok(page(rows));
  };
  const first = contract.listTasks.output.parse(await call("v2ListTasks", args));
  if (!first.ok || !first.nextCursor) throw Error();
  expect(await call("v2ListTasks", { ...args, cursor: first.nextCursor })).toMatchObject({
    error: { code: "stale_cursor" },
  });
  expect(reads).toBe(2);
});
test.each(["dataTeams", "dataStateMap"] as const)(
  "aborting the first %s caller leaves the joiner live",
  async (method) => {
    const { tasks, toggle, replies, calls } = setup();
    const cache = toggle.current();
    if (!cache) throw Error();
    vi.spyOn(cache, "tick").mockImplementation(() => {});
    const { org, b } = cache.bind(scope);
    const gate = deferred();
    replies[method] = async () => {
      await gate.promise;
      return ok(method === "dataTeams" ? page([team]) : map);
    };
    const load = (signal: AbortSignal) => {
      const d = new Data(tasks.bb, signal);
      return method === "dataTeams" ? org.loadTeams(d) : b.loadMap(d);
    };
    const controller = new AbortController();
    const first = load(controller.signal);
    const second = load(cache.stop.signal);
    controller.abort();
    await expect(first).rejects.toBe(controller.signal.reason);
    gate.resolve();
    await expect(second).resolves.toMatchObject(
      method === "dataTeams" ? [{ id: teamId }] : { mapRevision: map.mapRevision },
    );
    expect(calls.filter((c) => c.method === method)).toHaveLength(1);
  },
);

test.each(["cold", "repeat"])("a %s gap during an issue read cannot hide a child", async (mode) => {
  vi.useFakeTimers();
  const { client, call, replies, toggle } = setup();
  const other = crypto.randomUUID();
  const notify = (seq: number) =>
    call(
      "linearDataChanged",
      {
        feedEpoch: epoch,
        seq,
        changes: [{ organizationId, teamId: other, entity: "Issue", id: crypto.randomUUID() }],
      },
      "linear-agent",
    );
  const child = { ...issue, id: crypto.randomUUID(), parent: { id: taskId } };
  let reads = 0;
  replies.dataIssues = async ({ background }: { background?: boolean }) => {
    if (background === false) {
      if (mode === "cold") await notify(2);
      return ok(page([]));
    }
    if (++reads === 1 && mode === "repeat") {
      await notify(4);
      return ok(page([]));
    }
    return ok(page([child]));
  };
  await client.watchChanges(watch);
  await vi.advanceTimersByTimeAsync(10);
  if (mode === "repeat") await notify(2);
  const binding = toggle.current()?.orgs.get(organizationId)?.bindings.get(teamId);
  expect(binding?.full).toBeGreaterThan(0);
  expect(binding?.uncertain).toBeDefined();
  const args = sample("listTasks", { filter: { kind: "children", parentTaskId: taskId } });
  expect(await client.listTasks(args)).toMatchObject({
    snapshot: { complete: true, freshness: "current" },
    items: [{ id: child.id }],
  });
  expect(reads).toBe(mode === "cold" ? 1 : 2);
});

async function expectLinks(client: ReturnType<typeof setup>["client"], freshness: string) {
  const snapshot = { complete: true, freshness };
  expect(await client.crewSnapshot(sample("crewSnapshot"))).toMatchObject({
    snapshot,
    items: [{ threadId: "thr_a" }],
  });
  expect(
    await client.listTaskThreads(sample("listTaskThreads", { consistency: "snapshot" })),
  ).toMatchObject({
    snapshot,
    items: expect.arrayContaining([expect.objectContaining({ threadId: "thr_a" })]),
  });
}

async function warmPair() {
  vi.useFakeTimers();
  const fixture = setup();
  const { client, replies, toggle } = fixture;
  const other = { ...team, id: crypto.randomUUID(), key: "NEW" };
  replies.dataTeams = ok(page([team, other]));
  replies.dataIssues = ({ teamId: id }: { teamId: string }) =>
    ok(page(id === teamId ? [issue] : []));
  await client.watchChanges(watch);
  await client.watchChanges(sample("watchChanges", { ...watch, teamId: other.id }));
  await vi.advanceTimersByTimeAsync(2000);
  const org = toggle.current()?.orgs.get(organizationId);
  if (!org) throw Error();
  expect(org.bindings.size).toBe(2);
  for (const b of org.bindings.values()) {
    expect(b.full).toBeGreaterThan(0);
    expect(b.linkFull).toBeGreaterThan(0);
  }
  const { call, links } = fixture;
  const attachment = (seq: number) =>
    call(
      "linearDataChanged",
      {
        feedEpoch: epoch,
        seq,
        changes: [
          {
            ...scope,
            teamId: crypto.randomUUID(),
            entity: "Attachment",
            id: links[0].id,
            issueId: crypto.randomUUID(),
          },
        ],
      },
      "linear-agent",
    );
  return { ...fixture, org, other, attachment };
}

test.each(["offline", "rate_limited"])(
  "dirty links stay readable through %s and a racing attachment",
  async (code) => {
    const { client, attachment: notify, replies, links, org } = await warmPair();
    const gate = deferred();
    let scans = 0;
    replies.dataAttachments = async () => {
      if (++scans === 1) {
        await gate.promise;
        return denied(code);
      }
      if (scans === 2) await notify(2);
      return ok(page(links));
    };
    await notify(1);
    await vi.advanceTimersByTimeAsync(30000);
    expect(scans).toBe(1);
    await expectLinks(client, "stale");
    gate.resolve();
    await vi.advanceTimersByTimeAsync(1);
    expect(org.retry).toBeGreaterThan(Date.now());
    await expectLinks(client, "stale");
    const window = budget(org.level).window;
    await vi.advanceTimersByTimeAsync(Math.max(org.retry, org.linkDirty + window) - Date.now());
    expect(scans).toBe(2);
    await expectLinks(client, "stale");
    await vi.advanceTimersByTimeAsync(window - 1);
    expect(scans).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(scans).toBe(3);
    await expectLinks(client, "current");
  },
);

test("a gap during a warm full scan needs a second scan", async () => {
  const { client, replies, org, links } = await warmPair();
  const previous = org.linkFull;
  org.reconcileGap();
  replies.dataAttachments = () => {
    org.reconcileGap();
    return ok(page(links));
  };
  await vi.advanceTimersByTimeAsync(1000);
  expect(org.linkFull).toBe(previous);
  expect(org.linkUncertain).toBe(true);
  await expectLinks(client, "stale");
  replies.dataAttachments = ok(page(links));
  await vi.advanceTimersByTimeAsync(1000);
  expect(org.linkFull).toBeGreaterThan(previous);
  expect(org.linkUncertain).toBe(false);
});

test("a new binding and its invalid map leave sibling links readable", async () => {
  vi.useFakeTimers();
  const { client, replies, toggle, links } = setup();
  const other = { ...team, id: crypto.randomUUID(), key: "NEW" };
  replies.dataTeams = ok(page([team, other]));
  await client.watchChanges(watch);
  await vi.advanceTimersByTimeAsync(1000);
  const gate = deferred();
  replies.dataStateMap = denied("invalid_state_map");
  replies.dataAttachments = async () => {
    await gate.promise;
    return ok(page(links));
  };
  const b = toggle.current()?.bind({ ...scope, teamId: other.id }).b;
  await expectLinks(client, "current");
  await vi.advanceTimersByTimeAsync(10);
  expect(b?.problem).toBe("invalid_state_map");
  expect(b?.linkFull).toBe(0);
  await expectLinks(client, "current");
  gate.resolve();
  await vi.advanceTimersByTimeAsync(10);
  expect(b?.linkFull).toBeGreaterThan(0);
});

test("entity grant misses share a 30 second team check without resetting watches", async () => {
  const { call, client, org, calls, replies, links } = await warmPair();
  replies.dataAttachments = ok(page(links));
  const before = [...org.bindings.values()].map((b) => ({ ...b.scope, since: b.revision }));
  const count = () => calls.filter((c) => c.method === "dataTeams").length;
  const initial = count();
  const miss = async (method: Method, key: Key, extra: object = {}) => {
    const saved = replies[key];
    replies[key] = denied("missing_grant");
    expect(await call(wireName(method), sample(method, extra)), method).toMatchObject({
      error: { code: "unauthorized" },
    });
    replies[key] = saved;
  };
  await miss("getTaskByKey", "dataIssue");
  await miss("updateTask", "dataIssueUpdate", { expectedStateId: states[1].id });
  await miss("listComments", "dataComments");
  await miss("listAttachments", "dataAttachments");
  await miss("listTaskThreads", "dataAttachments", { consistency: "fresh" });
  await miss("createComment", "dataCommentCreate");
  await miss("taskThreadsAttach", "dataAttachmentUpsert");
  await miss("taskThreadsDetach", "dataAttachmentDelete");
  await vi.advanceTimersByTimeAsync(29999);
  await miss("getTaskByKey", "dataIssue");
  expect(count()).toBe(initial + 1);
  for (const args of before) {
    expect(await client.watchChanges(sample("watchChanges", { ...watch, ...args }))).toMatchObject({
      kind: "unchanged",
    });
    const b = org.bindings.get(args.teamId);
    expect(b?.full).toBeGreaterThan(0);
    expect(b?.linkFull).toBeGreaterThan(0);
  }
  expect(org.resets).toBe(0);
  await vi.advanceTimersByTimeAsync(1);
  replies.dataTeams = denied("missing_grant");
  await miss("getTaskByKey", "dataIssue");
  await vi.advanceTimersByTimeAsync(1);
  expect(count()).toBe(initial + 2);
  expect(org.resets).toBe(1);
  for (const b of org.bindings.values()) expect([b.full, b.linkFull]).toEqual([0, 0]);
});

test("team revocation bypasses cached grants before the next link scan", async () => {
  const { client, org, other, replies, calls } = await warmPair();
  const revoked = org.bindings.get(other.id);
  if (!revoked) throw Error();
  const revision = org.bindings.get(teamId)?.revision;
  replies.dataTeams = ok(page([team]));
  replies.dataIssues = denied("missing_grant");
  revoked.delta = 0;
  org.links = 0;
  calls.length = 0;
  await vi.advanceTimersByTimeAsync(1000);
  expect(org.bindings.has(other.id)).toBe(false);
  expect(calls.find((c) => c.method === "dataAttachments")?.input.teamIds).toEqual([teamId]);
  expect(org.resets).toBe(0);
  expect(org.bindings.get(teamId)?.revision).toBe(revision);
  await expectLinks(client, "current");
});

test("a denied team still listed by discovery stays out of attachment scans", async () => {
  const { org, other, replies, calls } = await warmPair();
  const revoked = org.bindings.get(other.id);
  if (!revoked) throw Error();
  replies.dataIssues = denied("missing_grant");
  revoked.delta = 0;
  org.links = 0;
  calls.length = 0;
  await vi.advanceTimersByTimeAsync(5000);
  expect(revoked.problem).toBe("unauthorized");
  expect(revoked.linkFull).toBe(0);
  expect(calls.filter((c) => c.method === "dataAttachments").map((c) => c.input.teamIds)).toEqual([
    [teamId],
  ]);
});

test("attachment denial prunes a revoked team and retries only the surviving team", async () => {
  const { org, other, replies, links, client, attachment } = await warmPair();
  replies.dataTeams = ok(page([team]));
  const scans: string[][] = [];
  replies.dataAttachments = ({ teamIds }: { teamIds: string[] }) => {
    scans.push(teamIds);
    return teamIds.includes(other.id) ? denied("missing_grant") : ok(page(links));
  };
  await attachment(1);
  await vi.advanceTimersByTimeAsync(30000);
  expect(scans).toEqual([[teamId, other.id], [teamId]]);
  expect(org.resets).toBe(0);
  expect(org.bindings.has(other.id)).toBe(false);
  await expectLinks(client, "current");
});

test.each(["offline", "rate_limited", "missing_grant"])(
  "periodic link delta stays stale during %s backoff",
  async (code) => {
    const { org, replies, client, calls, links } = await warmPair();
    org.links = Date.now() - budget(org.level).delta;
    calls.length = 0;
    replies.dataAttachments = denied(code);
    await vi.advanceTimersByTimeAsync(1000);
    expect(org.retry).toBeGreaterThan(Date.now());
    expect(org.resets).toBe(0);
    await expectLinks(client, "stale");
    replies.dataAttachments = ok(page(links));
    await vi.advanceTimersByTimeAsync(29999);
    expect(calls.filter((c) => c.method === "dataAttachments")).toHaveLength(1);
    await expectLinks(client, "stale");
    await vi.advanceTimersByTimeAsync(1);
    expect(calls.filter((c) => c.method === "dataAttachments")).toHaveLength(2);
    await expectLinks(client, "current");
  },
);

test.each([0, 31000])(
  "a racing attachment waits a full window after a %i ms scan",
  async (delay) => {
    const { org, replies, attachment, links, client } = await warmPair();
    const gate = deferred();
    let scans = 0;
    replies.dataAttachments = async () => {
      scans++;
      await gate.promise;
      return ok(page(links));
    };
    await attachment(1);
    const started = Date.now() + 30000;
    await vi.advanceTimersByTimeAsync(30000 + delay);
    expect(scans).toBe(1);
    await attachment(2);
    gate.resolve();
    await vi.advanceTimersByTimeAsync(29999);
    expect(scans).toBe(1);
    expect(org.linkFull).toBe(started);
    await expectLinks(client, "stale");
    await vi.advanceTimersByTimeAsync(1);
    expect(scans).toBe(2);
    await expectLinks(client, "current");
  },
);

test("cached denial on crew and task lists leaves siblings warm", async () => {
  const { org, other, replies, client } = await warmPair();
  const revoked = org.bindings.get(other.id);
  if (!revoked) throw Error();
  replies.dataIssues = denied("missing_grant");
  revoked.delta = 0;
  await vi.advanceTimersByTimeAsync(1000);
  expect(revoked.problem).toBe("unauthorized");
  const expected = { error: { code: "unauthorized" } };
  expect(await client.crewSnapshot(sample("crewSnapshot", { teamId: other.id }))).toMatchObject(
    expected,
  );
  expect(await client.listTasks(sample("listTasks", { teamId: other.id }))).toMatchObject(expected);
  expect(org.resets).toBe(0);
  await expectLinks(client, "current");
});

test("invalidating a warm team cools only its links during the rescan", async () => {
  const { org, other, replies, links, client, call } = await warmPair();
  const b = org.bindings.get(other.id);
  if (!b) throw Error();
  const gate = deferred();
  replies.dataStateMap = denied("invalid_state_map");
  replies.dataAttachments = async () => {
    await gate.promise;
    return ok(page(links));
  };
  b.full = Date.now() - budget(org.level).full;
  await vi.advanceTimersByTimeAsync(1000);
  expect(b.problem).toBe("invalid_state_map");
  expect(b.linkFull).toBe(0);
  expect(
    await call(
      wireName("listTaskThreads"),
      sample("listTaskThreads", { teamId: other.id, consistency: "snapshot" }),
    ),
  ).toMatchObject({ error: { code: "warming" } });
  await expectLinks(client, "current");
  gate.resolve();
  await vi.advanceTimersByTimeAsync(1);
  expect(b.linkFull).toBeGreaterThan(0);
  await expectLinks(client, "current");
});

test.each([
  ["dataAttachments", "offline", false],
  ["dataAttachments", "uninstalled", false],
  ["dataAttachments", "offline", true],
  ["dataIssues", "offline", false],
] as const)(
  "%s installation loss bypasses %s discovery (gap %s)",
  async (method, discoveryError, gap) => {
    const { org, replies, calls, attachment } = await warmPair();
    calls.length = 0;
    replies.dataTeams = denied(discoveryError);
    replies[method] = async () => {
      if (gap) await attachment(2);
      return denied("uninstalled");
    };
    if (method === "dataAttachments") org.links = 0;
    else for (const b of org.bindings.values()) b.delta = 0;
    await vi.advanceTimersByTimeAsync(1000);
    expect(org.resets).toBe(1);
    expect(calls.some((c) => c.method === "dataTeams")).toBe(false);
    for (const b of org.bindings.values()) expect([b.full, b.linkFull]).toEqual([0, 0]);
  },
);

test.each([false, true])("link scans honor provider backoff (mid-scan gap %s)", async (gap) => {
  const { org, replies, client, attachment, links } = await warmPair();
  org.links = 0;
  let scans = 0;
  replies.dataAttachments = async () => {
    if (++scans > 1) return ok(page(links));
    if (gap) await attachment(2);
    return { ...denied("rate_limited"), retryAfterMs: 60000 };
  };
  await vi.advanceTimersByTimeAsync(1000);
  expect(org.linkUncertain).toBe(gap);
  expect(org.retry).toBe(Date.now() + 60000);
  expect(org.linkStale).toBe(true);
  await expectLinks(client, "stale");
  await vi.advanceTimersByTimeAsync(31000);
  expect(scans).toBe(1);
  await expectLinks(client, "stale");
  await vi.advanceTimersByTimeAsync(29000);
  expect(scans).toBe(2);
  expect(org.linkStale).toBe(false);
  await expectLinks(client, "current");
});

test("cold issue fills precede older warm scans and cold links get foreground priority", async () => {
  const { org, calls, other } = await warmPair();
  const warm = org.bindings.get(teamId),
    cold = org.bindings.get(other.id);
  if (!warm || !cold) throw Error();
  calls.length = 0;
  warm.delta = 0;
  cold.full = 0;
  await vi.advanceTimersByTimeAsync(1000);
  expect(calls.find((c) => c.method === "dataIssues")?.input).toMatchObject({
    teamId: other.id,
    background: false,
  });
  expect(cold.full).toBeGreaterThan(0);
  calls.length = 0;
  await vi.advanceTimersByTimeAsync(1000);
  expect(calls.find((c) => c.method === "dataIssues")?.input).toMatchObject({
    teamId,
    background: true,
  });
  cold.linkFull = 0;
  calls.length = 0;
  await vi.advanceTimersByTimeAsync(1000);
  expect(calls.find((c) => c.method === "dataAttachments")?.input.background).toBe(false);
  expect(cold.linkFull).toBeGreaterThan(0);
  warm.full = Date.now() - budget(org.level).full;
  org.linkDirty = Date.now() - budget(org.level).window;
  calls.length = 0;
  await vi.advanceTimersByTimeAsync(1000);
  for (const method of ["dataIssues", "dataAttachments"])
    expect(calls.find((c) => c.method === method)?.input.background).toBe(true);
});

test.each([true, false])(
  "long provider backoff depends on remaining cold bindings (%s)",
  async (cold) => {
    const { org, replies, tasks, links } = await warmPair();
    if (cold) for (const b of org.bindings.values()) b.linkFull = 0;
    org.links = 0;
    replies.dataAttachments = { ...denied("rate_limited"), retryAfterMs: 3000000 };
    await vi.advanceTimersByTimeAsync(1000);
    const delay = cold ? 120000 : 3000000;
    expect(org.retry).toBe(Date.now() + delay);
    expect(tasks.harness.logEntries).toContainEqual({
      level: "warn",
      message: `Linear refresh failed organizationId=${organizationId} code=rate_limited retryAfterMs=3000000 retryInMs=${delay} level=1 cold=${cold}`,
    });
    replies.dataAttachments = ok(page(links));
    await vi.advanceTimersByTimeAsync(119999);
    expect(org.linkStale).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(org.linkStale).toBe(!cold);
  },
);

test("short local retries warn once per code per 30 seconds without degradation", async () => {
  const { org, replies, tasks } = await warmPair();
  org.links = 0;
  replies.dataAttachments = { ...denied("rate_limited"), retryAfterMs: 1000 };
  const warnings = () =>
    tasks.harness.logEntries.filter(
      (e) => e.level === "warn" && e.message.startsWith("Linear refresh failed"),
    );
  await vi.advanceTimersByTimeAsync(30000);
  expect(warnings()).toHaveLength(1);
  expect(org.level).toBe(0);
  await vi.advanceTimersByTimeAsync(10000);
  expect(warnings()).toHaveLength(2);
  replies.dataAttachments = denied("offline");
  await vi.advanceTimersByTimeAsync(10000);
  expect(warnings()[2]?.message).toContain("code=offline");
});

test.each(["offline", "invalid_state_map"] as const)(
  "a cold team failing with %s gets first attempt without starving a warm sibling",
  async (code) => {
    const { org, calls, other, replies } = await warmPair();
    const warm = org.bindings.get(teamId),
      cold = org.bindings.get(other.id);
    if (!warm || !cold) throw Error();
    warm.delta = 0;
    cold.invalidate();
    calls.length = 0;
    if (code === "invalid_state_map") replies.dataStateMap = denied(code);
    else
      replies.dataIssues = ({ teamId: id }: { teamId: string }) =>
        id === other.id ? denied(code) : ok(page([issue]));
    const start = Date.now();
    await vi.advanceTimersByTimeAsync(32000);
    const teams = calls
      .filter((c) => c.method === "dataStateMap" || c.method === "dataIssues")
      .map((c) => (c.input.teamId === other.id ? "cold" : "warm"));
    expect(teams[0]).toBe("cold");
    expect(teams).toContain("warm");
    expect(warm.delta).toBeGreaterThan(start);
    expect(cold.full).toBe(0);
  },
);

test.each([true, false])(
  "renewal rechecks scan priority after subscription (changed epoch %s)",
  async (changed) => {
    const { org, calls, replies } = await warmPair();
    org.renewal = 0;
    for (const b of org.bindings.values()) b.delta = 0;
    replies.dataSubscribe = ok({ feedEpoch: changed ? crypto.randomUUID() : epoch });
    calls.length = 0;
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls.find((c) => c.method === "dataSubscribe")?.input.background).toBe(true);
    expect(org.resets).toBe(Number(changed));
    for (const method of changed
      ? ["dataTeams", "dataStateMap", "dataIssues", "dataAttachments"]
      : ["dataIssues"])
      expect(calls.find((c) => c.method === method)?.input.background, method).toBe(!changed);
  },
);

test("a renewal reset makes the failure log and retry cap cold", async () => {
  const { org, replies, tasks } = await warmPair();
  org.renewal = 0;
  for (const b of org.bindings.values()) b.delta = 0;
  replies.dataSubscribe = ok({ feedEpoch: crypto.randomUUID() });
  replies.dataIssues = { ...denied("rate_limited"), retryAfterMs: 3000000 };
  await vi.advanceTimersByTimeAsync(1000);
  expect(org.retry).toBe(Date.now() + 120000);
  expect(tasks.harness.logEntries).toContainEqual({
    level: "warn",
    message: `Linear refresh failed organizationId=${organizationId} code=rate_limited retryAfterMs=3000000 retryInMs=120000 level=1 cold=true`,
  });
});

test.each([true, false])(
  "cold retries rotate past warm discovery (blocked %s)",
  async (blocked) => {
    const { org, calls, other, replies } = await warmPair();
    const warm = org.bindings.get(teamId),
      cold = org.bindings.get(other.id);
    if (!warm || !cold) throw Error();
    cold.full = warm.delta = 0;
    calls.length = 0;
    const limited = { ...denied("rate_limited"), retryAfterMs: 3000000 };
    const issues = replies.dataIssues;
    replies.dataIssues = limited;
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls.find((c) => c.method === "dataIssues")?.input).toMatchObject({
      teamId: other.id,
      background: false,
    });
    expect(org.retry).toBe(Date.now() + 120000);
    replies.dataIssues = issues;
    org.teams = 0;
    replies.dataTeams = ({ background }: { background?: boolean }) =>
      blocked && background ? limited : ok(page([team, other]));
    calls.length = 0;
    await vi.advanceTimersByTimeAsync(120000);
    expect(calls.find((c) => c.method === "dataTeams")?.input.background).toBe(true);
    expect(cold.full).toBe(0);
    expect(warm.delta > 0).toBe(!blocked);
    await vi.advanceTimersByTimeAsync(blocked ? 120000 : 1000);
    expect(cold.full).toBeGreaterThan(0);
    expect(calls.filter((c) => c.method === "dataTeams").map((c) => c.input.background)).toEqual(
      blocked ? [true, false] : [true],
    );
    expect(
      calls.find((c) => c.method === "dataIssues" && c.input.teamId === other.id)?.input.background,
    ).toBe(false);
  },
);

test("delegate-app is optional and status and delegation share one write", async () => {
  const { call, calls, replies, warm } = setup();
  const appUserId = crypto.randomUUID();
  replies.dataWorkspaces = ok({
    ...discovery,
    organizations: [{ ...discovery.organizations[0], appUserId }],
  });
  expect(await call("version", {})).toMatchObject({
    major: 2,
    minor: 0,
    capabilities: expect.arrayContaining(["delegate-app"]),
  });
  await warm();
  for (const delegate of ["app", null, undefined]) {
    expect(await call("v2CreateTask", { ...sample("createTask"), delegate })).toMatchObject({
      ok: true,
    });
    const fields = [...calls].reverse().find((c) => c.method === "dataIssueCreate")?.input.fields;
    if (delegate === undefined) expect(fields).not.toHaveProperty("delegateId");
    else expect(fields).toMatchObject({ delegateId: delegate === null ? null : appUserId });
  }
  const target = { ...scope, taskId };
  const transition = sample("updateTask", {
    expectedStateId: issue.state.id,
    status: states[2].status,
  });
  for (const input of [
    target,
    { ...target, status: "todo", delegate: null },
    { ...target, expectedStateId: issue.state.id },
    { ...target, mapRevision: "old", delegate: "app" },
    { ...target, delegate: "app", extra: true },
    { ...target, delegate: "other" },
  ])
    expect(await call("v2UpdateTask", input)).toMatchObject({
      error: { code: "invalid_input", outcome: "no_write" },
    });
  for (const input of [
    { ...target, delegate: "app" },
    { ...target, delegate: null },
    transition,
    { ...transition, delegate: "app" },
  ])
    expect(await call("v2UpdateTask", input)).toMatchObject({ ok: true, task: { id: taskId } });
  expect(
    calls.filter((c) => c.method === "dataIssueUpdate").map((c) => c.input.fields),
  ).toStrictEqual([
    { delegateId: appUserId },
    { delegateId: null },
    { stateId: states[2].id },
    { stateId: states[2].id, delegateId: appUserId },
  ]);
});
test("delegating without assignment rights refuses before writing", async () => {
  const { call, calls, replies } = setup();
  replies.dataWorkspaces = ok({
    ...discovery,
    organizations: [
      { ...discovery.organizations[0], appUserId: crypto.randomUUID(), scopes: ["read"] },
    ],
  });
  expect(await call("v2UpdateTask", { ...scope, taskId, delegate: "app" })).toMatchObject({
    error: { code: "unauthorized", outcome: "no_write" },
  });
  expect(calls.some((c) => c.method === "dataIssueUpdate")).toBe(false);
});

test("a Linear rollback withdraws delegate-app and rejects delegation without disturbing baseline writes", async () => {
  const { call, calls, replies } = setup();
  expect(await call("version", {})).toMatchObject({
    capabilities: expect.arrayContaining(["delegate-app"]),
  });
  replies.dataWorkspaces = ok({
    organizations: discovery.organizations,
    projectMap: discovery.projectMap,
  });
  const create = sample("createTask");
  const update = sample("updateTask", { expectedStateId: issue.state.id });
  for (const delegate of ["app", null]) {
    const refusal = { error: { code: "unavailable", outcome: "no_write" } };
    expect(await call("v2CreateTask", { ...create, delegate })).toMatchObject(refusal);
    expect(await call("v2UpdateTask", { ...update, delegate })).toMatchObject(refusal);
    expect(await call("v2UpdateTask", { ...scope, taskId, delegate })).toMatchObject(refusal);
  }
  expect(
    calls.filter((c) => c.method === "dataIssueCreate" || c.method === "dataIssueUpdate"),
  ).toHaveLength(0);
  expect(await call("version", {})).toMatchObject({
    major: 2,
    minor: 0,
    capabilities: expect.not.arrayContaining(["delegate-app"]),
  });
  expect(await call("v2CreateTask", create)).toMatchObject({ ok: true });
  expect(await call("v2UpdateTask", update)).toMatchObject({ ok: true });
});
test.each(["omitted", "mismatched"])(
  "an %s delegate after dispatch has unknown outcome",
  async (mode) => {
    const { call, replies } = setup();
    replies.dataWorkspaces = ok({
      ...discovery,
      organizations: [{ ...discovery.organizations[0], appUserId: crypto.randomUUID() }],
    });
    replies.dataIssueCreate = replies.dataIssueUpdate = ok(
      mode === "omitted" ? issue : { ...issue, delegate: { id: crypto.randomUUID() } },
    );
    const unknown = { error: { code: "unknown_outcome", outcome: "unknown" } };
    for (const delegate of ["app", null]) {
      expect(await call("v2CreateTask", sample("createTask", { delegate }))).toMatchObject(unknown);
      expect(
        await call(
          "v2UpdateTask",
          sample("updateTask", { expectedStateId: issue.state.id, delegate }),
        ),
      ).toMatchObject(unknown);
      expect(await call("v2UpdateTask", { ...scope, taskId, delegate })).toMatchObject(unknown);
    }
  },
);

const byIds = sample("listTasks", {
  filter: { kind: "ids", taskIds: [taskId], statuses: [issue.state.status] },
});
const children = sample("listTasks", { filter: { kind: "children", parentTaskId: taskId } });
test.each([{ linkDirty: 1 }, { linkStale: true }, { linkUncertain: true }])(
  "link flags %j do not cool issues",
  async (flags) => {
    const { org, calls, client } = await warmPair();
    Object.assign(org, flags);
    calls.length = 0;
    expect(await client.listTasks(byIds)).toMatchObject({
      items: [{ id: taskId }],
      snapshot: { freshness: "current" },
    });
    await expectLinks(client, "stale");
    expect(calls.filter((c) => c.method === "dataIssues")).toHaveLength(0);
  },
);
test("an ID list is stale only for its own pending changes", async () => {
  const { org, call, calls, client, replies } = await warmPair();
  const b = org.bindings.get(teamId)!;
  const reads = () => calls.filter((c) => c.method === "dataIssues").length;
  const changed = (seq: number, id: string) =>
    call(
      "linearDataChanged",
      { feedEpoch: epoch, seq, changes: [{ ...scope, entity: "Issue", id }] },
      "linear-agent",
    );
  calls.length = 0;

  await changed(1, crypto.randomUUID());
  expect(b.dirty.size).toBe(1);
  expect(await client.listTasks(byIds)).toMatchObject({
    items: [{ id: taskId, title: issue.title }],
    snapshot: { freshness: "current", complete: true },
  });
  expect(await collectEvidence(() => client.listTasks(byIds))).toMatchObject({
    ok: true,
    items: [{ id: taskId }],
  });
  expect(await client.listTasks(sample("listTasks"))).toMatchObject({
    items: [{ id: taskId }],
    snapshot: { freshness: "stale" },
  });
  expect(await client.getTask(sample("getTask", { consistency: "snapshot" }))).toMatchObject({
    task: { id: taskId },
    snapshot: { freshness: "stale" },
  });
  expect(reads()).toBe(0);

  await changed(2, taskId);
  replies.dataIssues = ok(page([{ ...issue, title: "renamed" }]));
  expect(await client.listTasks(byIds)).toMatchObject({
    items: [{ id: taskId, title: "renamed" }],
    snapshot: { freshness: "current", complete: true },
  });
  expect(reads()).toBe(1);
  expect(calls.at(-1)?.input).toMatchObject({ ids: [taskId] });

  // A refused live read must surface instead of falling back to the cached row.
  replies.dataIssues = denied("rate_limited");
  expect(await client.listTasks(byIds)).toMatchObject({ error: { code: "rate_limited" } });
});
test("level four only targets cold or affected slices", async () => {
  const { org, calls, client } = await warmPair();
  org.level = 4;
  const b = org.bindings.get(teamId)!;
  calls.length = 0;
  const check = async (input: Input<"listTasks">, freshness: string, count: number) => {
    expect(await client.listTasks(input)).toMatchObject({ snapshot: { freshness } });
    expect(calls.filter((c) => c.method === "dataIssues")).toHaveLength(count);
  };
  await check(byIds, "stale", 0);
  await check(children, "stale", 0);
  b.dirty.set(crypto.randomUUID(), Symbol());
  await check(byIds, "stale", 0);
  await check(children, "current", 1);
  b.dirty.set(taskId, Symbol());
  await check(byIds, "current", 2);
  b.dirty.clear();
  b.full = 0;
  await check(byIds, "current", 3);
  await check(children, "current", 4);
});
test.each(["getTask", "getTaskByKey"] as const)(
  "%s refreshes a stale or unknown workflow only",
  async (method) => {
    const { org, client, calls, replies } = await warmPair();
    const read = () =>
      method === "getTask"
        ? client.getTask(sample("getTask", { consistency: "fresh" }))
        : client.getTaskByKey(sample("getTaskByKey"));
    calls.length = 0;
    const count = () => calls.filter((c) => c.method === "dataStateMap").length;
    expect(await read()).toMatchObject({ ok: true });
    expect(count()).toBe(0);
    org.bindings.get(teamId)!.stale = true;
    expect(await read()).toMatchObject({ ok: true });
    expect(count()).toBe(1);
    org.bindings.get(teamId)!.stale = false;
    replies.dataIssues = ok(page([]));
    replies.dataIssue = ok({ ...issue, state: { ...issue.state, id: crypto.randomUUID() } });
    expect(await read()).toMatchObject({ error: { code: "invalid_state_map" } });
    expect(count()).toBe(2);
  },
);
test("matching status update reuses map and mismatches validate before writing", async () => {
  const { client, calls, replies } = await warmPair();
  calls.length = 0;
  const update = (mapRevision: string) =>
    client.updateTask(sample("updateTask", { mapRevision, expectedStateId: issue.state.id }));
  const count = () => calls.filter((c) => c.method === "dataStateMap").length;
  expect(await update(map.mapRevision)).toMatchObject({ ok: true });
  expect(count()).toBe(0);
  expect(await update("old")).toMatchObject({ error: { code: "conflict" } });
  expect(count()).toBe(1);
  replies.dataStateMap = denied("invalid_state_map");
  expect(await update("old")).toMatchObject({ error: { code: "invalid_state_map" } });
  expect(count()).toBe(2);
  expect(calls.filter((c) => c.method === "dataIssueUpdate")).toHaveLength(1);
});
test.each([11000, 90])("warm reserve wait %i respects retry floor", async (retryAfterMs) => {
  const { org, replies, calls } = await warmPair();
  org.links = 0;
  calls.length = 0;
  replies.dataAttachments = { ...denied("rate_limited"), retryAfterMs };
  await vi.advanceTimersByTimeAsync(1000);
  expect(org.level).toBe(0);
  expect(org.retry).toBe(Date.now() + Math.max(10000, retryAfterMs));
  await vi.advanceTimersByTimeAsync(9999);
  expect(calls.filter((c) => c.method === "dataAttachments")).toHaveLength(1);
});
test("watches reuse version until explicit probe, transport loss or new feed", async () => {
  const { call, calls, replies, setIncompatible } = await warmPair();
  const poll = () => call(wireName("watchChanges"), watch);
  const count = () => calls.filter((c) => c.method === "dataVersion").length;
  calls.length = 0;
  await poll();
  await poll();
  expect(count()).toBe(0);
  await call("version", {});
  expect(count()).toBe(1);
  replies.dataIssues = Error("down");
  await call(wireName("getTask"), sample("getTask", { consistency: "fresh" }));
  await poll();
  expect(count()).toBe(2);
  await call(
    "linearDataChanged",
    {
      feedEpoch: crypto.randomUUID(),
      seq: 1,
      changes: [{ ...scope, entity: "Issue", id: taskId }],
    },
    "linear-agent",
  );
  await poll();
  expect(count()).toBe(3);
  setIncompatible(true);
  expect(await call("version", {})).toMatchObject({ error: { code: "incompatible" } });
  setIncompatible(false);
  expect(await poll()).toMatchObject({ ok: true });
  expect(count()).toBe(4);
});

test("native version mismatch invalidates the next RPC watch", async () => {
  const { warm, call, run, setIncompatible } = native();
  const poll = () => call(wireName("watchChanges"), watch);
  await warm();
  expect(await poll()).toMatchObject({ ok: true });
  setIncompatible(true);
  expect(await run("project", "list")).toMatchObject({
    exitCode: 1,
    stderr: expect.stringContaining("incompatible"),
  });
  expect(await poll()).toMatchObject({ error: { code: "incompatible" } });
  setIncompatible(false);
  expect(await poll()).toMatchObject({ ok: true });
});

test("native transport failure after negotiation forces one RPC recheck", async () => {
  const { warm, call, run, calls, replies } = native();
  const poll = () => call(wireName("watchChanges"), watch);
  await warm();
  expect(await poll()).toMatchObject({ ok: true });
  replies.dataWorkspaces = Error("offline");
  expect((await run("project", "list")).exitCode).toBe(1);
  calls.length = 0;
  expect(await poll()).toMatchObject({ ok: true });
  expect(await poll()).toMatchObject({ ok: true });
  expect(calls.filter((c) => c.method === "dataVersion")).toHaveLength(1);
});

/**
 * Sends the fixture's Linear calls through the real rate gate from now on. A
 * foreground call waits up to 3 s for a token, as linear-agent's data-rpc.ts
 * lets it. `other` keeps calls coming that no cache can absorb.
 */
function rateGated({ replies }: Pick<ReturnType<typeof setup>, "replies">) {
  const gate = new RateGate({ load: () => null, save: () => {} });
  type Call = { method: string; ids?: string[]; refused: boolean; overtakes: boolean };
  const seen: Call[] = [];
  async function admit(method: string, input: { ids?: string[]; background?: boolean }) {
    const { stream, reserve } = dataAdmission(method, input);
    for (let patience = stream ? 0 : 3000; ;) {
      const answer = gate.admitData(organizationId, Date.now(), stream, method, reserve);
      const call = { method, ids: input.ids, overtakes: reserve === "refresh" };
      if (typeof answer === "function") {
        answer(new Headers({ "x-complexity": "50" }));
        seen.push({ ...call, refused: false });
        return;
      }
      if (answer > patience) {
        seen.push({ ...call, refused: true });
        return { ...denied("rate_limited"), retryAfterMs: answer };
      }
      patience -= answer;
      await new Promise((resolve) => setTimeout(resolve, answer));
    }
  }
  for (const method of [
    "dataTeams",
    "dataStateMap",
    "dataIssue",
    "dataIssues",
    "dataComments",
    "dataAttachments",
    "dataIssueCreate",
    "dataIssueUpdate",
    "dataCommentCreate",
  ] as const) {
    const reply = replies[method] ?? ok(page([]));
    replies[method] = async (input: object) =>
      (await admit(method, input)) ?? (typeof reply === "function" ? reply(input) : reply);
  }
  return {
    gate,
    seen,
    drain() {
      while (gate.take(organizationId, Date.now()) === 0);
    },
    /** Foreground reads that filled the hourly ceiling, the oldest expiring in five minutes. */
    useUpHour(reads: number = DATA_LIMITS.foreground.requests, apartMs = 550, points = 1) {
      for (let n = reads; n > 0; n--) {
        const settle = gate.admitData(organizationId, Date.now() - n * apartMs, false);
        if (typeof settle !== "function") throw Error();
        settle(new Headers({ "x-complexity": String(points) }));
      }
    },
    /** Calls Linear has yet to answer, each held at the most it can cost for five seconds. */
    run(calls: number) {
      for (let n = 0; n < calls; n++) {
        const settle = gate.admitData(organizationId, Date.now(), false);
        if (typeof settle !== "function") throw Error();
        setTimeout(() => settle(new Headers({ "x-complexity": "50" })), 5000);
      }
    },
    other: (every: number) => setInterval(() => void admit("dataComments", {}), every),
  };
}

test.each([
  ["a feed gap", 2, 60],
  ["an ordinary change", 1, 90],
])("the cache recovers from %s on an empty bucket under steady live reads", async (_, seq, s) => {
  const fixture = await warmPair();
  const { org, call, client } = fixture;
  const linear = rateGated(fixture);
  linear.drain();
  await call(
    "linearDataChanged",
    { feedEpoch: epoch, seq, changes: [{ ...scope, entity: "Issue", id: taskId }] },
    "linear-agent",
  );
  // Twice the refill: half the reads repeat, half can only be read live.
  const timers = [
    setInterval(() => void client.listTasks(byIds), 500),
    setInterval(() => void client.listTasks(children), 500),
    linear.other(500),
    setInterval(() => void client.getTask(sample("getTask", { consistency: "fresh" })), 500),
  ];
  const settled = () => [...org.bindings.values()].every((b) => !b.readsLive) && !org.linkUncertain;
  expect(settled()).toBe(false);
  await vi.advanceTimersByTimeAsync(s * 1000);
  expect(settled()).toBe(true);
  linear.seen.length = 0;
  expect(await client.listTasks(byIds)).toMatchObject({ snapshot: { freshness: "current" } });
  expect(linear.seen).toEqual([]);
  timers.forEach(clearInterval);
});

// 79 calls fit the 120 a refresh may pass reads for in ten minutes; 170 do not.
test.each([
  [5, 60],
  [12, 720],
])("thirteen teams of %i pages recover from a feed gap within %i s", async (pages, s) => {
  const fixture = await warmPair();
  const { org, call, client, replies } = fixture;
  const teams = [team, ...Array.from({ length: 12 }, () => ({ ...team, id: crypto.randomUUID() }))];
  replies.dataTeams = ok(page(teams));
  org.teams = 0;
  replies.dataIssues = ({ teamId: id, ids, after }: Record<string, string>) => {
    const n = ids ? pages : Number(after ?? 1);
    return ok(page(id === teamId && n === 1 ? [issue] : [], n < pages ? String(n + 1) : null));
  };
  for (const { id } of teams)
    await client.watchChanges(sample("watchChanges", { ...watch, teamId: id }));
  await vi.advanceTimersByTimeAsync(20000);
  const settled = () =>
    org.bindings.size === 13 && [...org.bindings.values()].every((b) => !b.readsLive);
  expect(settled()).toBe(true);
  const linear = rateGated(fixture);
  linear.drain();
  await call(
    "linearDataChanged",
    { feedEpoch: epoch, seq: 2, changes: [{ ...scope, entity: "Issue", id: taskId }] },
    "linear-agent",
  );
  const timer = linear.other(250);
  let seconds = 0;
  for (; seconds < 3000 && !settled(); seconds++) await vi.advanceTimersByTimeAsync(1000);
  expect(seconds).toBeLessThanOrEqual(s);
  clearInterval(timer);
});

test("the cache recovers when reads have used up the hour", async () => {
  const fixture = await warmPair();
  const { org, call, client } = fixture;
  const linear = rateGated(fixture);
  linear.useUpHour();
  await call(
    "linearDataChanged",
    { feedEpoch: epoch, seq: 2, changes: [{ ...scope, entity: "Issue", id: taskId }] },
    "linear-agent",
  );
  expect(await client.listTasks(byIds)).toMatchObject({ error: { code: "rate_limited" } });
  const timer = linear.other(250);
  await vi.advanceTimersByTimeAsync(150000);
  expect([...org.bindings.values()].some((b) => b.readsLive)).toBe(false);
  expect(linear.seen.some((c) => !c.overtakes && !c.refused)).toBe(false);
  clearInterval(timer);
});

describe("a refresh refused while the cache is healthy does not hold back a later one", () => {
  type Linear = ReturnType<typeof rateGated>;
  const spent: [string, number, (linear: Linear) => void][] = [
    ["the background ceiling is reached", 30, (l) => l.useUpHour(4800, 600)],
    ["the background ceiling was reached minutes ago", 400, (l) => l.useUpHour(4800, 600)],
    ["the foreground ceiling is reached", 30, (l) => l.useUpHour()],
    [
      "calls are running on top of 1.2M points",
      1,
      (l) => {
        l.useUpHour(120, 10000, 10000);
        l.run(140);
      },
    ],
    ["only running calls hold the allowance", 1, (l) => l.run(215)],
  ];
  const doubts = ["change", "gap", "stale mark"] as const;
  test.each(
    spent.flatMap(([state, after, spend]) =>
      doubts.map((doubt) => ({ state, doubt, after, spend })),
    ),
  )("$state, then a $doubt", async ({ doubt, after, spend }) => {
    const fixture = await warmPair();
    const { org, call, client } = fixture;
    const bindings = [...org.bindings.values()];
    const linear = rateGated(fixture);
    spend(linear);
    for (const b of bindings) b.delta = 0;
    await vi.advanceTimersByTimeAsync(1000);
    expect(linear.seen.some((c) => c.refused)).toBe(true);
    expect(bindings.some((b) => b.readsLive)).toBe(false);
    await vi.advanceTimersByTimeAsync((after - 1) * 1000);

    if (doubt === "stale mark") for (const b of bindings) b.stale = true;
    else
      await call(
        "linearDataChanged",
        {
          feedEpoch: epoch,
          seq: doubt === "gap" ? 2 : 1,
          changes: [{ ...scope, entity: "Issue", id: taskId }],
        },
        "linear-agent",
      );
    expect(bindings.some((b) => b.readsLive)).toBe(true);
    linear.seen.length = 0;
    let seconds = 0;
    for (; seconds < 4000 && bindings.some((b) => b.readsLive); seconds++) {
      if (seconds % 5 === 0) void client.listTasks(byIds);
      await vi.advanceTimersByTimeAsync(1000);
    }
    const live = linear.seen.filter((c) => c.ids && !c.overtakes && !c.refused);
    expect(seconds).toBeLessThanOrEqual(150);
    expect(live.length).toBeLessThanOrEqual(30);
  });

  test("nor one that was already waiting for its turn", async () => {
    const fixture = await warmPair();
    const { org, call, other } = fixture;
    const changed = org.bindings.get(teamId)!;
    const healthy = org.bindings.get(other.id)!;
    const linear = rateGated(fixture);
    linear.useUpHour(4800, 600);
    org.level = 1;
    org.lastLimit = Date.now();
    await call(
      "linearDataChanged",
      { feedEpoch: epoch, seq: 1, changes: [{ ...scope, entity: "Issue", id: taskId }] },
      "linear-agent",
    );
    await vi.advanceTimersByTimeAsync(60000);
    healthy.delta = 0;
    await vi.advanceTimersByTimeAsync(1000);
    expect(linear.seen.at(-1)).toMatchObject({ refused: true });
    expect(changed.readsLive).toBe(true);
    await vi.advanceTimersByTimeAsync(65000);
    expect(changed.readsLive).toBe(false);
  });

  test("and one that fails for another reason is not tried every second", async () => {
    const fixture = await warmPair();
    const { org, call, calls, replies } = fixture;
    replies.dataIssues = ({ reserve }: { reserve?: string }) =>
      reserve ? denied("offline") : { ...denied("rate_limited"), retryAfterMs: 700000 };
    for (const b of org.bindings.values()) b.delta = 0;
    await vi.advanceTimersByTimeAsync(1000);
    expect(org.retry).toBe(Date.now() + 700000);
    await call(
      "linearDataChanged",
      { feedEpoch: epoch, seq: 2, changes: [{ ...scope, entity: "Issue", id: taskId }] },
      "linear-agent",
    );
    calls.length = 0;
    await vi.advanceTimersByTimeAsync(59000);
    expect(calls.filter((c) => c.method === "dataIssues")).toEqual([]);
    await vi.advanceTimersByTimeAsync(241000);
    const tries = calls.filter((c) => c.method === "dataIssues").length;
    expect(tries).toBeGreaterThan(1);
    expect(tries).toBeLessThanOrEqual(9);
  });
});

test("while refreshes are refused, repeated reads of the same tasks reuse one live read", async () => {
  const { org, call, calls, client, replies } = await warmPair();
  let title = "first";
  replies.dataIssues = ({ background, reserve }: { background?: boolean; reserve?: string }) =>
    background || reserve === "refresh"
      ? { ...denied("rate_limited"), retryAfterMs: 1000 }
      : ok(page([{ ...issue, title }]));
  let seq = 0;
  const event = (id: string) =>
    call(
      "linearDataChanged",
      { feedEpoch: epoch, seq: ++seq, changes: [{ ...scope, entity: "Issue", id }] },
      "linear-agent",
    );
  const reads = () => {
    const live = (c: (typeof calls)[number]) =>
      c.method === "dataIssues" && !c.input.background && !c.input.reserve;
    const count = calls.filter(live).length;
    calls.length = 0;
    return count;
  };
  const expectRead = (input: Input<"listTasks">, row: object) =>
    client
      .listTasks(input)
      .then((r) => expect(r).toMatchObject({ items: [row], snapshot: { freshness: "current" } }));
  seq++; // A gap leaves every row in doubt.
  await event(taskId);
  await vi.advanceTimersByTimeAsync(2000);
  expect(org.throttled).toBe(true);
  reads();

  const readAt = new Date().toISOString();
  for (let n = 0; n < 50; n++) {
    await expectRead(byIds, { title });
    await vi.advanceTimersByTimeAsync(1000);
  }
  expect(reads()).toBe(1);
  expect(await client.listTasks(byIds)).toMatchObject({ snapshot: { asOf: readAt } });

  // An unrelated change keeps the row; its own change, a write or a gap does not.
  await event(crypto.randomUUID());
  await expectRead(byIds, { title });
  expect(reads()).toBe(0);
  title = "second";
  await event(taskId);
  await expectRead(byIds, { title });
  await expectRead(byIds, { title });
  expect(reads()).toBe(1);
  await client.createComment(sample("createComment"));
  await expectRead(byIds, { title });
  expect(reads()).toBe(1);
  seq++;
  title = "third";
  await event(crypto.randomUUID());
  await expectRead(byIds, { title });
  expect(reads()).toBe(1);

  // A write that may have landed leaves nothing to reuse either.
  const update = replies.dataIssueUpdate;
  replies.dataIssueUpdate = denied("unknown_outcome");
  expect(
    await client.updateTask(sample("updateTask", { expectedStateId: issue.state.id })),
  ).toMatchObject({ error: { outcome: "unknown" } });
  replies.dataIssueUpdate = update;
  await expectRead(byIds, { title });
  expect(reads()).toBe(1);

  // Only the issues not yet read are asked for, and a missing one stays missing.
  const second = crypto.randomUUID();
  const both = sample("listTasks", {
    filter: { kind: "ids", taskIds: [taskId, second], statuses: [issue.state.status] },
  });
  await expectRead(both, { title });
  expect(calls.map((c) => c.input.ids)).toEqual([[second]]);
  await expectRead(both, { title });
  expect(reads()).toBe(1);

  // An outage leaves the feed unknown, and a read is never reused past a minute.
  org.bindings.get(teamId)!.stale = true;
  await expectRead(byIds, { title });
  await expectRead(byIds, { title });
  expect(reads()).toBe(2);
  org.bindings.get(teamId)!.stale = false;
  await vi.advanceTimersByTimeAsync(61000);
  reads();
  await expectRead(byIds, { title });
  expect(reads()).toBe(1);
});

test("repeated child lists reuse one live read until anything in the team changes", async () => {
  const { org, call, calls, client, replies } = await warmPair();
  const child = { ...issue, id: crypto.randomUUID(), parent: { id: taskId } };
  replies.dataIssues = ok(page([child]));
  const change = (seq: number) =>
    call(
      "linearDataChanged",
      { feedEpoch: epoch, seq, changes: [{ ...scope, entity: "Issue", id: child.id }] },
      "linear-agent",
    );
  await change(1);
  org.refusedAt = Date.now();
  calls.length = 0;
  for (let n = 0; n < 5; n++)
    expect(await client.listTasks(children)).toMatchObject({ items: [{ id: child.id }] });
  expect(calls.filter((c) => c.method === "dataIssues")).toHaveLength(1);
  await change(2);
  await client.listTasks(children);
  expect(calls.filter((c) => c.method === "dataIssues")).toHaveLength(2);
});

test("writes still go through once reads have used up the hour and the bucket", async () => {
  const fixture = await warmPair();
  const { client } = fixture;
  const linear = rateGated(fixture);
  linear.useUpHour();
  const readTask = () => client.getTask(sample("getTask", { consistency: "fresh" }));
  expect(await readTask()).toMatchObject({ error: { code: "rate_limited" } });
  for (let n = 0; n < BURST; n++) linear.gate.take(organizationId, Date.now(), {}, 4);
  expect(await client.createTask(sample("createTask"))).toMatchObject({ ok: true });
  expect(
    await client.updateTask(sample("updateTask", { expectedStateId: issue.state.id })),
  ).toMatchObject({ ok: true });
  expect(await client.createComment(sample("createComment"))).toMatchObject({ ok: true });
  expect(await readTask()).toMatchObject({ error: { code: "rate_limited" } });
});

describe("a reused live read never hides a later change", () => {
  /** A cache left in doubt whose refreshes are refused, so targeted lists are read live and reused. */
  async function inDoubt() {
    const fixture = await warmPair();
    const linear = { title: "first", ids: undefined as string[] | undefined };
    type Query = { background?: boolean; reserve?: string; ids?: string[]; parentId?: string };
    const answer = (input: Query) => {
      if (input.background || input.reserve === "refresh")
        return { ...denied("rate_limited"), retryAfterMs: 1000 };
      const ids = linear.ids ?? input.ids ?? [taskId];
      const parent = input.parentId ? { id: input.parentId } : null;
      return ok(page(ids.map((id) => ({ ...issue, id, parent, title: linear.title }))));
    };
    fixture.replies.dataIssues = answer;
    let seq = 1;
    const event = (id: string, team: string = teamId) =>
      fixture.call(
        "linearDataChanged",
        {
          feedEpoch: epoch,
          seq: ++seq,
          changes: [{ organizationId, teamId: team, entity: "Issue", id }],
        },
        "linear-agent",
      );
    await event(taskId);
    await vi.advanceTimersByTimeAsync(2000);
    expect(fixture.org.throttled).toBe(true);
    return { ...fixture, linear, answer, event };
  }

  test.each(["ids", "children"] as const)(
    "an issue the cache never held moves to another team (%s)",
    async (kind) => {
      const { client, event, linear } = await inDoubt();
      const moved = crypto.randomUUID();
      linear.ids = [moved];
      const input =
        kind === "children"
          ? children
          : sample("listTasks", {
              filter: { kind, taskIds: [moved], statuses: [issue.state.status] },
            });
      expect(await client.listTasks(input)).toMatchObject({ items: [{ id: moved }] });
      linear.ids = [];
      // The event names only the team it moved to.
      await event(moved, crypto.randomUUID());
      expect(await client.listTasks(input)).toMatchObject({
        items: [],
        snapshot: { freshness: "current" },
      });
    },
  );

  test("a read that was running during a write with an unknown outcome", async () => {
    const { client, replies, linear, answer } = await inDoubt();
    const gate = deferred();
    replies.dataIssues = async (input: { background?: boolean; reserve?: string }) => {
      const before = answer(input);
      if (!input.background && !input.reserve) await gate.promise;
      return before;
    };
    const running = client.listTasks(byIds);
    await vi.advanceTimersByTimeAsync(0);
    replies.dataIssueUpdate = denied("unknown_outcome");
    await client.updateTask(sample("updateTask", { expectedStateId: issue.state.id }));
    linear.title = "second";
    gate.resolve();
    await running;
    replies.dataIssues = answer;
    expect(await client.listTasks(byIds)).toMatchObject({
      items: [{ title: "second" }],
      snapshot: { freshness: "current" },
    });
  });

  /** Holds foreground lists until released; `asked` counts them. */
  function held({ replies, answer }: Awaited<ReturnType<typeof inDoubt>>) {
    const gate = deferred();
    const reads = { asked: 0, release: () => gate.resolve() };
    replies.dataIssues = async (input: { background?: boolean; reserve?: string }) => {
      const before = answer(input);
      if (input.background || input.reserve) return before;
      reads.asked++;
      await gate.promise;
      return before;
    };
    return reads;
  }

  test.each([
    ["ids", byIds],
    ["children", children],
  ])("callers asking for the same %s at once share one read", async (_, input) => {
    const fixture = await inDoubt();
    const { client } = fixture;
    const reads = held(fixture);
    const leaves = new AbortController();
    const first = client.listTasks(input, leaves.signal);
    const others = Array.from({ length: 9 }, () => client.listTasks(input));
    await vi.advanceTimersByTimeAsync(0);
    leaves.abort();
    expect(await first).toMatchObject({ error: { code: "aborted" } });
    const askedAt = new Date().toISOString();
    await vi.advanceTimersByTimeAsync(5000);
    reads.release();
    for (const result of await Promise.all(others))
      expect(result).toMatchObject({
        items: [{ title: "first" }],
        snapshot: { freshness: "current", asOf: askedAt },
      });
    expect(reads.asked).toBe(1);
  });

  test.each([
    ["ids", byIds],
    ["children", children],
  ])("a change during a shared read of %s reaches every caller", async (_, input) => {
    const fixture = await inDoubt();
    const { client, event, linear } = fixture;
    const reads = held(fixture);
    const before = Array.from({ length: 5 }, () => client.listTasks(input));
    await vi.advanceTimersByTimeAsync(0);
    linear.title = "second";
    await event(taskId);
    const after = Array.from({ length: 5 }, () => client.listTasks(input));
    await vi.advanceTimersByTimeAsync(0);
    expect(reads.asked).toBe(2);
    reads.release();
    for (const result of await Promise.all([...before, ...after]))
      expect(result).toMatchObject({
        items: [{ title: "second" }],
        snapshot: { freshness: "current" },
      });
    expect(reads.asked).toBe(2);
  });

  test("a refused shared read is refused to all who wait and asked again by the next", async () => {
    const { client, replies, answer } = await inDoubt();
    const gate = deferred();
    let asked = 0;
    replies.dataIssues = async (input: { background?: boolean; reserve?: string }) => {
      if (input.background || input.reserve) return answer(input);
      asked++;
      await gate.promise;
      return { ...denied("rate_limited"), retryAfterMs: 1000 };
    };
    const waiting = Array.from({ length: 5 }, () => client.listTasks(byIds));
    await vi.advanceTimersByTimeAsync(0);
    gate.resolve();
    for (const result of await Promise.all(waiting))
      expect(result).toMatchObject({ error: { code: "rate_limited" } });
    expect(asked).toBe(1);
    replies.dataIssues = answer;
    expect(await client.listTasks(byIds)).toMatchObject({ items: [{ title: "first" }] });
  });

  test("live reads are kept for a minute, and for as many issues as a team's cache holds", () => {
    vi.useFakeTimers();
    const b = new Binding(scope, new AbortController().signal);
    const uses = (query: LiveQuery) => !b.recallLive(query).missing;
    const kept = () => {
      const { liveIssues, liveChildren } = b as unknown as Record<string, Map<string, unknown>>;
      return [liveIssues.size, liveChildren.size];
    };
    for (let n = 0; n < 3000; n++) {
      b.rememberLive({ ids: [`${n}`] }, [], Date.now());
      b.rememberLive({ parentId: `${n}` }, [issue, issue], Date.now());
    }
    expect(kept()).toEqual([2000, 1000]);
    expect([uses({ ids: ["999"] }), uses({ ids: ["1000"] })]).toEqual([false, true]);
    expect([uses({ parentId: "1999" }), uses({ parentId: "2000" })]).toEqual([false, true]);
    vi.advanceTimersByTime(60000);
    b.rememberLive({ ids: ["new"] }, [], Date.now());
    expect(kept()).toEqual([1, 0]);
  });

  test("a missed event is seen within a minute, sooner than by a warm cache", async () => {
    const { client, linear } = await inDoubt();
    await client.listTasks(byIds);
    linear.title = "second";
    await vi.advanceTimersByTimeAsync(60000);
    expect(await client.listTasks(byIds)).toMatchObject({ items: [{ title: "second" }] });
  });

  test("a warm cache sees a missed event at its next safety scan, up to five minutes later", async () => {
    const { client, replies } = await warmPair();
    replies.dataIssues = ok(page([{ ...issue, title: "second" }]));
    await vi.advanceTimersByTimeAsync(240000);
    expect(await client.listTasks(byIds)).toMatchObject({
      items: [{ title: issue.title }],
      snapshot: { freshness: "current" },
    });
    await vi.advanceTimersByTimeAsync(65000);
    expect(await client.listTasks(byIds)).toMatchObject({ items: [{ title: "second" }] });
  });
});
