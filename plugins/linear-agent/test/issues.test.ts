/**
 * The task API (src/server/issues) as Captain calls it, and `bb linear issue`,
 * over data methods that answer from fixtures. issues-plugin.test.ts runs both
 * in the whole plugin.
 */
import { defineCli } from "@get-bb/plugin-sdk";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { test, expect, onTestFinished, vi } from "vite-plus/test";
import { selectTasksClient, collectEvidence } from "../../captain/src/server/tasks-v2.ts";
import { dataContract } from "../src/server/data-contract.ts";
import type { FeedNotice } from "../src/server/data-feed.ts";
import { applyLinks, budget, Binding } from "../src/server/issues/cache.ts";
import { issueCommands } from "../src/server/issues/cli.ts";
import { contract, wireName, type Method, type Input } from "../src/server/issues/contract.ts";
import { type DataCall } from "../src/server/issues/data.ts";
import { registerIssues } from "../src/server/issues/rpc.ts";
import { stateMap } from "../src/server/state-map.ts";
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
  type Key,
} from "./issues/fixtures.ts";
function setup() {
  const { replies, links } = fixtures();
  const calls: { method: string; input: Record<string, unknown> }[] = [];
  const errors: unknown[] = [];
  const data: DataCall = async (method, input) => {
    const key: Key = method;
    if (replies[key] instanceof Error) throw replies[key];
    const schema = dataContract[key];
    try {
      const args = schema.input.parse(input);
      calls.push({ method, input: args });
      const reply = replies[key] ?? ok(page("teamIds" in args ? links : [file, ...links]));
      return schema.output.parse(typeof reply === "function" ? await reply(args) : reply);
    } catch (e) {
      errors.push(e);
      throw e;
    }
  };
  /** One life of the plugin: its host and its cache, over the same Linear. */
  function start() {
    const linear = createFakePluginHost({
      pluginId: "linear-agent",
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
          callRpc: async ({ pluginId }) => {
            // Its own data methods are called in process, so only this one is reached through bb.
            expect(pluginId).toBe("source-control");
            throw Error();
          },
        },
      },
    });
    const cache = registerIssues(linear.bb, data);
    linear.bb.cli.register(
      defineCli({ name: "linear", summary: "Linear", commands: issueCommands(cache) }),
    );
    return { linear, cache };
  }
  let life = start();
  const reload = async () => {
    await life.linear.harness.lifecycle.dispose();
    life = start();
  };
  const call = (method: string, input: unknown, pluginId = "captain") =>
    life.linear.harness.callRpc(method, input, {
      experimental_caller: { kind: "plugin", pluginId },
    });
  const announce = async (notice: FeedNotice) => life.cache.notify(notice);
  const wire: string[] = [];
  const overrides = new Map<string, () => unknown>();
  const captain = createFakePluginHost({
    pluginId: "captain",
    sdk: {
      plugins: {
        callRpc: async ({ pluginId, method, input, outputSchema }) => {
          expect(pluginId).toBe("linear-agent");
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
    await life.linear.harness.lifecycle.dispose();
    expect(errors).toEqual([]);
  });
  const client = selectTasksClient(captain.bb as Parameters<typeof selectTasksClient>[0], "v2");
  const warm = async () => {
    await client.getStateMap(sample("getStateMap"));
    await new Promise((resolve) => setTimeout(resolve, 5));
  };
  return {
    linear: life.linear,
    cache: life.cache,
    data,
    client,
    replies,
    links,
    calls,
    reload,
    call,
    announce,
    wire,
    overrides,
    warm,
  };
}

test("all registered RPCs via Captain", async () => {
  const { client, wire, warm, calls } = setup();
  expect(await client.version({})).toMatchObject({ major: 2 });
  await warm();
  for (const method of Object.keys(contract) as Method[]) {
    const input =
      method === "listTeams"
        ? list
        : method === "watchChanges"
          ? watch
          : method === "updateTask"
            ? sample(method, { expectedStateId: states[1]!.id })
            : sample(method);
    const result = await client[method](input as never);
    expect(result, method).toMatchObject({ ok: true });
    expect(wire).toContain(wireName(method));
  }
  expect(calls.find((c) => c.method === "dataSubscribe")?.input.background).toBe(false);
  expect(calls.find((c) => c.method === "dataIssueCreate")?.input).toMatchObject({
    id: taskId,
    fields: { stateId: states[1]!.id },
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
  const { client, warm, announce, cache, reload } = setup();
  await warm();
  const send = (seq: number, feedEpoch = epoch) =>
    announce({ feedEpoch, seq, changes: [{ ...scope, entity: "Issue", id: taskId }] });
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
  const org = cache.orgs.get(organizationId);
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
  await reload();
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
  rows[1]!.id = "ffffffff-ffff-4fff-8fff-ffffffffffff";
  rows[2000]!.id = "00000000-0000-4000-8000-000000000010";
  replies.dataIssues = ({ after = "0" }: { after?: string }) =>
    ok(page(rows.slice(+after, +after + 100), +after < 2000 ? String(+after + 100) : null));
  await warm();
  const byIds = (taskIds: string[], limit = 10) =>
    sample("listTasks", { limit, filter: { kind: "ids", taskIds, statuses: ["todo"] } });
  return { ...host, rows, byIds };
}
test("truncated team resolves only missing IDs and pages the merged active tasks", async () => {
  const { client, rows, replies, calls, byIds } = await truncatedTeam();
  const cached = rows[1]!;
  const overflow = { ...rows[2000]!, sortOrder: cached.sortOrder };
  const archived = { ...issue, id: crypto.randomUUID(), archivedAt: stamps.updatedAt };
  const trashed = { ...issue, id: crypto.randomUUID(), trashed: true };
  const backlog = { ...issue, id: crypto.randomUUID(), state: states[0]! };
  const missing = [overflow.id, archived.id, trashed.id, backlog.id];
  const args = byIds([cached.id, ...missing, rows[0]!.id], 2);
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
    items: [{ id: rows[0]!.id }, { id: overflow.id }],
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
test("children and status/ID intersections, parent join and B7", async () => {
  const { client, warm, replies } = setup();
  const parent = { ...issue, id: crypto.randomUUID(), state: states[0]! };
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
test("Linear classification, lowest position and ambiguous review refusal", async () => {
  const { client, replies } = setup();
  const rows = states.map((s, i) => ({
    ...s,
    type: ["backlog", "unstarted", "started", "started", "completed", "canceled"][i]!,
    name: i === 3 ? "In Review" : s.name,
  }));
  const triage = {
    ...rows[0]!,
    type: "triage",
    name: "Triage",
    position: -1,
    id: crypto.randomUUID(),
  };
  const review = { ...rows[3]!, id: crypto.randomUUID() };
  const read = async (input: Parameters<typeof stateMap>[1]) => {
    const value = stateMap(teamId, input, "");
    replies.dataStateMap = value ? ok(value) : denied("invalid_state_map");
    return client.getStateMap(sample("getStateMap"));
  };
  expect(await read([...rows, triage])).toMatchObject({ destinations: { backlog: triage.id } });
  expect(await read([...rows, review])).toMatchObject({ error: { code: "invalid_state_map" } });
  expect(await read(rows.filter((r) => r !== rows[3]!))).toMatchObject({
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
  await attach(issue, links[1]!.id);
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
test("overlapping refetch respects the window", async () => {
  vi.useFakeTimers();
  const { client, announce, calls, replies } = setup();
  await client.watchChanges(watch);
  await vi.advanceTimersByTimeAsync(10);
  const notify = (seq: number) =>
    announce({ feedEpoch: epoch, seq, changes: [{ ...scope, entity: "Issue", id: taskId }] });
  await notify(1);
  let seq = 1;
  replies.dataIssues = async () => {
    await notify(++seq);
    return ok(page([issue]));
  };
  await vi.advanceTimersByTimeAsync(34000);
  expect(calls.filter((c) => c.method === "dataIssues" && c.input.ids)).toHaveLength(1);
});
test("unresolved teamless events coalesce", async () => {
  vi.useFakeTimers();
  const { client, announce, calls } = setup();
  await client.watchChanges(watch);
  await vi.advanceTimersByTimeAsync(10);
  for (let seq = 1; seq <= 3; seq++) {
    await announce({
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
    });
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
test("an older link scan cannot overwrite a newer confirmed upsert", async () => {
  const { client, warm, replies, links } = setup();
  await warm();
  const latest = {
    ...links[1]!,
    updatedAt: "2026-02-02T00:00:00Z",
    metadata: { ...links[1]!.metadata, bbPresetName: "review" },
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
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
test("fresh attachment changes survive a stale scan and leave other issues alone", async () => {
  vi.useFakeTimers();
  const { client, replies, links, announce } = setup();
  const otherId = crypto.randomUUID();
  const other = { ...link("thr_b"), issue: { ...issue, id: otherId } };
  replies.dataIssues = ok(page([issue, other.issue]));
  replies.dataAttachments = ok(page([...links, other]));
  await client.watchChanges(watch);
  await vi.advanceTimersByTimeAsync(10);
  await announce({
    feedEpoch: epoch,
    seq: 1,
    changes: [{ ...scope, entity: "Attachment", id: links[1]!.id, issueId: taskId }],
  });
  const gate = deferred();
  const changed = { ...links[1]!, metadata: { ...links[1]!.metadata, bbPresetName: "changed" } };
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
  const fixture = setup();
  const { linear } = fixture;
  const run = (...args: string[]) =>
    linear.harness.runCli(["issue", ...args, "--json"], {
      projectId: "p",
      threadId: "thr_a",
      cwd: "/work",
    });
  async function pass(...args: string[]) {
    const result = await run(...args);
    expect(result.exitCode, result.stderr).toBe(0);
    return JSON.parse(result.stdout!);
  }
  return { ...fixture, run, pass };
}
test("the commands read and write Linear", async () => {
  const { pass, run, calls, replies, linear, links } = native();
  replies.dataAttachments = ok(page([file, ...links]));
  expect(await pass("team", "list")).toMatchObject({ projectMap: { kind: "mapped", teamId } });
  expect(await pass("team", "show", "ops")).toMatchObject({ project: { teamId } });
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
        stateId: states[1]!.id,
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
    const expected = { threadId: "thr_a", attachmentId: links[1]!.id };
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
      url: links[1]!.url,
      metadata: { bbKind: "thread", bbThreadId: "thr_a" },
    };
    expect(recorded("dataAttachmentUpsert")).toMatchObject([upsert, upsert]);
    expect(recorded("dataAttachmentDelete")).toMatchObject([
      { ...target, id: links[1]!.id, url: links[1]!.url },
    ]);
  }
  const spawn = [{ projectId: "p", providerId: "codex", model: "m", title: "OPS-1 task" }];
  expect(linear.harness.sdk.callsTo("threads.spawn")).toMatchObject([spawn, spawn]);
  replies.dataIssue = ok({ ...issue, identifier: "OPS-2" });
  expect((await run("show", "OPS-1")).exitCode).toBe(1);
  expect((await run("show", "01ARZ3NDEKTSV4RRFFQ69G5FAV")).exitCode).toBe(1);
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
test("downloads verify before client write and remove only unlinks", async () => {
  const { pass, run, linear, calls, replies } = native();
  const args = ["attachment", "get", file.id, "--out", "out"];
  replies.dataDownload = ok("YWJj");
  for (const metadata of [{ size: 1 }, { sha256: "bad" }]) {
    replies.dataAttachment = ok({ ...file, url: assetUrl, metadata });
    expect((await run(...args)).stderr).toContain("mismatch");
  }
  replies.dataAttachment = ok(file);
  expect((await run(...args)).exitCode).toBe(1);
  expect(linear.harness.sdk.callsTo("files.write")).toHaveLength(0);
  replies.dataAttachment = ok({ ...file, url: assetUrl, metadata: integrity });
  await pass(...args);
  expect(linear.harness.sdk.callsTo("files.write")).toMatchObject([
    [{ hostId: "host", path: "/work/out", content: "YWJj" }],
  ]);
  await pass("attachment", "remove", file.id);
  expect(calls.find((c) => c.method === "dataAttachmentDelete")?.input).toMatchObject({
    issueId: taskId,
    id: file.id,
    url: assetUrl,
  });
});

test("list forwards priority, resumes within a batch, and stops after five pages", async () => {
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
test("pages reach the 501st row and detach reads one issue without thread hydration", async () => {
  const { pass, calls, replies, linear } = native();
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
  expect(linear.harness.sdk.callsTo("threads.get")).toHaveLength(0);
  expect(calls.filter((c) => c.method === "dataAttachments")).toHaveLength(6);
  expect(calls.find((c) => c.method === "dataAttachmentDelete")?.input).toMatchObject({
    id: links[500]!.id,
    url: links[500]!.url,
  });
  for (const [command, field] of [
    ["show", "comments"],
    ["threads", "taskThreads"],
    ["attachment list", "attachments"],
  ] as const) {
    if (field === "attachments") replies.dataAttachments = pages(files);
    const args = [...command.split(" "), "OPS-1"];
    const first = await pass(...args);
    expect(first[field]).toHaveLength(500);
    expect(await pass(...args, "--cursor", first.nextCursor)).toMatchObject({
      [field]: [{ id: links[500]!.id }],
      nextCursor: null,
    });
  }
});
test("thirteen teams warm within thirteen ticks and a write echo reconciles on the next tick", async () => {
  vi.useFakeTimers();
  const { client, replies, calls, announce, cache } = setup();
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
  await announce({
    feedEpoch: epoch,
    seq: 1,
    changes: [{ ...scope, entity: "Issue", id: taskId }],
  });
  const b = cache.orgs.get(organizationId)?.bindings.get(teamId);
  expect(b?.dirty.has(taskId)).toBe(true);
  await vi.advanceTimersByTimeAsync(1000);
  expect(b?.dirty.has(taskId)).toBe(false);
  expect([...calls].reverse().find((c) => c.method === "dataIssues")?.input.ids).toEqual([taskId]);
});
test("a healthy refresh clears sustained degradation after five minutes", async () => {
  vi.useFakeTimers();
  const { client, replies, cache } = setup();
  await client.watchChanges(watch);
  await vi.advanceTimersByTimeAsync(10);
  replies.dataSubscribe = denied("rate_limited");
  await vi.advanceTimersByTimeAsync(391000);
  const org = cache.orgs.get(organizationId);
  expect(org?.level).toBe(4);
  replies.dataSubscribe = ok({ feedEpoch: epoch });
  await vi.advanceTimersByTimeAsync(331000);
  expect(org?.level).toBe(0);
});

test("a link scan started before a sequence gap cannot certify the index", async () => {
  vi.useFakeTimers();
  const { client, announce, call, replies, cache, links } = setup();
  const send = (seq: number) =>
    announce({ feedEpoch: epoch, seq, changes: [{ ...scope, entity: "Issue", id: taskId }] });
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
  const org = cache.orgs.get(organizationId);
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

test.each(["cold", "repeat"])("a %s gap during an issue read cannot hide a child", async (mode) => {
  vi.useFakeTimers();
  const { client, announce, replies, cache } = setup();
  const other = crypto.randomUUID();
  const notify = (seq: number) =>
    announce({
      feedEpoch: epoch,
      seq,
      changes: [{ organizationId, teamId: other, entity: "Issue", id: crypto.randomUUID() }],
    });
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
  const binding = cache.orgs.get(organizationId)?.bindings.get(teamId);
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
  const { client, replies, cache } = fixture;
  const other = { ...team, id: crypto.randomUUID(), key: "NEW" };
  replies.dataTeams = ok(page([team, other]));
  replies.dataIssues = ({ teamId: id }: { teamId: string }) =>
    ok(page(id === teamId ? [issue] : []));
  await client.watchChanges(watch);
  await client.watchChanges(sample("watchChanges", { ...watch, teamId: other.id }));
  await vi.advanceTimersByTimeAsync(2000);
  const org = cache.orgs.get(organizationId);
  if (!org) throw Error();
  expect(org.bindings.size).toBe(2);
  for (const b of org.bindings.values()) {
    expect(b.full).toBeGreaterThan(0);
    expect(b.linkFull).toBeGreaterThan(0);
  }
  const { announce, links } = fixture;
  const attachment = (seq: number) =>
    announce({
      feedEpoch: epoch,
      seq,
      changes: [
        {
          ...scope,
          teamId: crypto.randomUUID(),
          entity: "Attachment",
          id: links[0]!.id,
          issueId: crypto.randomUUID(),
        },
      ],
    });
  return { ...fixture, org, other, attachment };
}

test("entity grant misses share a 30 second team check without resetting watches", async () => {
  const { call, client, org, calls, replies, links } = await warmPair();
  replies.dataAttachments = ok(page(links));
  const before = [...org.bindings.values()].map(({ scope, revision }) =>
    Object.assign({ since: revision }, scope),
  );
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
  await miss("updateTask", "dataIssueUpdate", { expectedStateId: states[1]!.id });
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

test.each([true, false])(
  "long provider backoff depends on remaining cold bindings (%s)",
  async (cold) => {
    const { org, replies, linear, links } = await warmPair();
    if (cold) for (const b of org.bindings.values()) b.linkFull = 0;
    org.links = 0;
    replies.dataAttachments = { ...denied("rate_limited"), retryAfterMs: 3000000 };
    await vi.advanceTimersByTimeAsync(1000);
    const delay = cold ? 120000 : 3000000;
    expect(org.retry).toBe(Date.now() + delay);
    expect(linear.harness.logEntries).toContainEqual({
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
test("an ID list is stale only for its own pending changes", async () => {
  const { org, announce, calls, client, replies } = await warmPair();
  const b = org.bindings.get(teamId)!;
  const reads = () => calls.filter((c) => c.method === "dataIssues").length;
  const changed = (seq: number, id: string) =>
    announce({ feedEpoch: epoch, seq, changes: [{ ...scope, entity: "Issue", id }] });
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

test("while refreshes are refused, repeated reads of the same tasks reuse one live read", async () => {
  const { org, announce, calls, client, replies } = await warmPair();
  let title = "first";
  replies.dataIssues = ({ background, reserve }: { background?: boolean; reserve?: string }) =>
    background || reserve === "refresh"
      ? { ...denied("rate_limited"), retryAfterMs: 1000 }
      : ok(page([{ ...issue, title }]));
  let seq = 0;
  const event = (id: string) =>
    announce({ feedEpoch: epoch, seq: ++seq, changes: [{ ...scope, entity: "Issue", id }] });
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
  const { org, announce, calls, client, replies } = await warmPair();
  const child = { ...issue, id: crypto.randomUUID(), parent: { id: taskId } };
  replies.dataIssues = ok(page([child]));
  const change = (seq: number) =>
    announce({ feedEpoch: epoch, seq, changes: [{ ...scope, entity: "Issue", id: child.id }] });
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
