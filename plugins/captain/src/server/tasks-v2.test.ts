import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  bound,
  fresh,
  initialRevision,
  refusal,
  stamp,
  target,
  uuid,
  V2Fake,
  version,
} from "../../test/tasks-v2-fake.ts";
import { isStaleTasksCursor } from "./tasks-client.ts";
import { contract } from "./tasks-v2-contract.ts";
import { collectEvidence, recoveryFor, selectTasksClient, type TasksClientV2 } from "./tasks-v2.ts";

let fake: V2Fake;
let host: ReturnType<V2Fake["host"]>;
let client: TasksClientV2;
beforeEach(() => {
  fake = new V2Fake();
  host = fake.host();
  client = selectTasksClient(host.bb, "v2");
});
afterEach(async () => {
  vi.useRealTimers();
  await host.harness.lifecycle.dispose();
});

const parse = <K extends keyof typeof contract>(k: K, raw: unknown) =>
  contract[k].input.parse(raw) as ReturnType<(typeof contract)[K]["input"]["parse"]>;
const unwrap = <T extends { ok: boolean; error?: { message: string } }>(
  res: T,
): Extract<T, { ok: true }> => {
  if (!res.ok) throw new Error(res.error?.message ?? "expected ok");
  return res as Extract<T, { ok: true }>;
};
const errOf = (code: string, outcome?: string) => ({
  error: outcome ? { code, outcome } : { code },
});

const get = parse("getTask", fresh);
const teams = parse("listTeams", { bbProjectId: "proj_a", limit: 1 });
const create = parse("createTask", {
  ...bound,
  id: uuid(30),
  title: "New",
  description: "",
  priority: "none",
  status: "todo",
  mapRevision: initialRevision,
});
const post = parse("createComment", { ...target, id: uuid(31), body: "Hello" });
const targetInput = () => {
  const { consistency: _, ...scope } = get;
  return scope;
};

test("default stays v1, including the legacy cursor error", async () => {
  const legacy = selectTasksClient(host.bb);
  fake.overrides.set("listTasks", () => {
    throw new Error(
      "HTTP 500: task-list data changed after this cursor was issued; restart pagination without --cursor",
    );
  });
  expect(await legacy.listOpenTasks({ limit: 1 }).catch(isStaleTasksCursor)).toBe(true);
  expect(fake.calls).toEqual(["listTasks"]);
});
test("version first, cached until reconnect", async () => {
  expect(await client.version({})).toEqual(version);
  expect(await client.getTask(get)).toMatchObject({
    ok: true,
    task: { id: get.taskId, statusChangedAt: null },
  });
  client.invalidate();
  await client.getTask(get);
  expect(fake.calls).toEqual(["version", "v2GetTask", "version", "v2GetTask"]);
});
test.each([
  { ...version, major: 1 },
  { ...version, capabilities: version.capabilities.slice(1) },
])("bridge or missing capability blocks writes %j", async (incompatible) => {
  fake.overrides.set("version", () => incompatible);
  expect(await client.createTask(create)).toMatchObject({
    ok: false,
    ...errOf("incompatible", "no_write"),
  });
  expect(fake.calls).toEqual(["version"]);
});
test("missing RPC never falls back", async () => {
  fake.overrides.set("version", () => {
    throw new Error("method missing");
  });
  expect(await client.getTask(get)).toMatchObject(errOf("unavailable"));
  expect(fake.calls).toEqual(["version"]);
});
test("changed generation invalidates in-flight results and requires a new handshake", async () => {
  await client.getTask(get);
  fake.overrides.set("v2ListTeams", () => new Promise(() => {}));
  const pending = client.listTeams(teams);
  fake.overrides.set("v2GetTask", () => ({
    ok: true,
    task: fake.tasks[0],
    snapshot: { ...stamp, generation: "two" },
  }));
  expect(await client.getTask(get)).toMatchObject(errOf("incompatible"));
  expect(await pending).toMatchObject(errOf("aborted"));
  expect(await client.getTask(get)).toMatchObject({ ok: true });
  expect(fake.calls.slice(-2)).toEqual(["version", "v2GetTask"]);
});
test("10 s deadline even if the transport ignores abort", async () => {
  vi.useFakeTimers();
  fake.overrides.set("v2CreateTask", () => new Promise(() => {}));
  let settled = false;
  const pending = client.createTask(create).finally(() => void (settled = true));
  await vi.advanceTimersByTimeAsync(9999);
  expect(settled).toBe(false);
  const signal = fake.lastSignal;
  expect(signal?.aborted).toBe(false);
  expect(fake.calls).toEqual(["version", "v2CreateTask"]);
  await vi.advanceTimersByTimeAsync(1);
  expect(signal?.aborted).toBe(true);
  expect(await pending).toMatchObject({
    ...errOf("timeout", "unknown"),
    cause: { timedOut: true },
  });
});
test("8 s warming with retry budget beyond deadline", async () => {
  vi.useFakeTimers();
  fake.overrides.set(
    "v2GetTask",
    () => new Promise((r) => setTimeout(() => r(refusal("warming", 3000)), 8000)),
  );
  const pending = client.getTask(get);
  await vi.advanceTimersByTimeAsync(8000);
  expect(await pending).toEqual(refusal("warming", 3000));
});
test("wrong_team pauses, absence and denial remain distinct", async () => {
  const moved = await client.getTask(parse("getTask", { ...get, teamId: uuid(90) }));
  if (moved.ok) throw new Error("accepted moved task");
  expect(recoveryFor(moved.error)).toBe("pause");
  expect(await client.getTask(parse("getTask", { ...get, taskId: uuid(99) }))).toEqual(
    refusal("not_found"),
  );
  fake.overrides.set("v2GetTask", () => refusal("unauthorized"));
  expect(await client.getTask(get)).toEqual(refusal("unauthorized"));
});
test("malformed, partial and mismatched fresh evidence fails closed", async () => {
  for (const task of [null, {}, fake.tasks[1]]) {
    fake.overrides.set("v2GetTask", () => ({ ok: true, snapshot: stamp, task }));
    expect(await client.getTask(get)).toMatchObject(errOf("invalid_response", "no_write"));
  }
  fake.overrides.set("v2GetTask", () => ({
    ok: true,
    snapshot: { ...stamp, complete: false },
    task: fake.tasks[0],
  }));
  expect(await client.getTask(get)).toMatchObject(errOf("invalid_response"));
  expect(await client.getTask({ ...get, consistency: "snapshot" })).toMatchObject({
    ok: true,
    snapshot: { complete: false },
  });
});
test("listTeams preserves all B9 projectMap variants", async () => {
  for (const projectMap of [
    null,
    { kind: "mapped", teamId: bound.teamId },
    { kind: "ambiguous", teamIds: [bound.teamId, uuid(9)] },
    { kind: "labelScoped" },
  ]) {
    fake.projectMap = projectMap;
    expect(await client.listTeams(teams)).toMatchObject({
      ok: true,
      projectMap,
      items: [{ ...bound, key: "BBP" }],
    });
  }
});
test("getStateMap uses lowest position and rejects missing or multiple review states", async () => {
  const input = parse("getStateMap", { ...bound, consistency: "fresh" });
  expect(await client.getStateMap(input)).toMatchObject({
    ok: true,
    states: expect.arrayContaining([
      expect.objectContaining({ name: "Triage", status: "backlog" }),
      expect.objectContaining({ name: "Duplicate", status: "canceled" }),
    ]),
    destinations: { backlog: uuid(101), in_review: uuid(105), canceled: uuid(107) },
  });
  const rows = fake.maps.get(bound.teamId);
  rows?.push(["started", "Review again", 9]);
  expect(await client.getStateMap(input)).toEqual(refusal("invalid_state_map"));
  fake.maps.set(bound.teamId, rows?.filter(([type]) => type !== "started") ?? []);
  expect(await client.getStateMap(input)).toEqual(refusal("invalid_state_map"));
});
test("watchChanges resets on initial read or feed gap", async () => {
  for (const since of [null, "gap", "rev1"]) {
    expect(
      await client.watchChanges(parse("watchChanges", { ...bound, since, waitMs: 7000 })),
    ).toMatchObject({
      kind: since === "rev1" ? "unchanged" : "reset",
    });
  }
});
test("getTaskByKey rejects former and nonnative identifiers", async () => {
  const lookup = parse("getTaskByKey", { ...bound, consistency: "fresh", taskKey: "BBP-3" });
  expect(await client.getTaskByKey(lookup)).toMatchObject({ task: { id: get.taskId } });
  expect(
    await client.getTaskByKey({ ...lookup, taskKey: "OLD-3" as typeof lookup.taskKey }),
  ).toEqual(refusal("not_found"));
  fake.overrides.set("v2GetTaskByKey", () => ({ ok: true, snapshot: stamp, task: fake.tasks[1] }));
  expect(await client.getTaskByKey(lookup)).toMatchObject(errOf("invalid_response"));
  for (const taskKey of ["BBP-03", "TOOLONGX-1", "bbp-3"]) {
    expect(contract.getTaskByKey.input.safeParse({ ...lookup, taskKey }).success).toBe(false);
  }
});
test("listTasks intersects team/ids with status and pages children", async () => {
  for (const filter of [
    { kind: "team", statuses: ["done"] },
    { kind: "ids", taskIds: [get.taskId], statuses: ["done"] },
  ]) {
    expect(
      await client.listTasks(parse("listTasks", { ...bound, limit: 1, filter })),
    ).toMatchObject({ ok: true, items: [] });
  }
  const children = parse("listTasks", {
    ...bound,
    limit: 1,
    filter: { kind: "children", parentTaskId: get.taskId },
  });
  expect(
    await collectEvidence((cursor) => client.listTasks({ ...children, cursor })),
  ).toMatchObject({
    items: [{ id: uuid(4) }, { id: uuid(5) }],
  });
});
test("listAttachments and listComments page direct files, reply files and replies", async () => {
  const args = { ...get, limit: 1 };
  expect(
    await collectEvidence((cursor) => client.listAttachments({ ...args, cursor })),
  ).toMatchObject({
    items: [{ commentId: null }, { commentId: uuid(7) }],
  });
  expect(await collectEvidence((cursor) => client.listComments({ ...args, cursor }))).toMatchObject(
    {
      items: [
        { id: uuid(6) },
        { parentId: uuid(6), id: uuid(7), source: { kind: "external", threadId: null } },
      ],
    },
  );
});
test("structured stale_cursor discards accumulated pages and restarts only once", async () => {
  const args = { ...get, limit: 1 };
  let gaps = 0;
  const read = () =>
    collectEvidence((cursor) => {
      if (cursor && gaps++ < 1) fake.cursors.clear();
      return client.listComments({ ...args, cursor });
    });
  expect(await read()).toMatchObject({ items: [{ id: uuid(6) }, { id: uuid(7) }] });
  expect(fake.calls.filter((m) => m === "v2ListComments")).toHaveLength(4);
  fake.overrides.set("v2ListComments", () => refusal("stale_cursor"));
  expect(await read()).toMatchObject(errOf("stale_cursor"));
  expect(fake.calls.filter((m) => m === "v2ListComments")).toHaveLength(6);
});
test("listTaskThreads, crewSnapshot and listTaskPullRequests retain unavailable evidence", async () => {
  expect(await client.listTaskThreads({ ...get, limit: 10 })).toMatchObject({
    items: [{ liveStatus: "unknown", presetName: null }],
  });
  expect(
    await client.crewSnapshot(parse("crewSnapshot", { ...bound, limit: 1, threadIds: ["thr_a"] })),
  ).toMatchObject({
    items: [{ lastNotifyingComment: null, parentTask: null, task: { id: get.taskId } }],
  });
  expect(await client.listTaskPullRequests(get)).toMatchObject({
    pullRequests: [{ threadIds: ["thr_a"] }],
    unavailableThreadIds: ["thr_b"],
  });
});
test("createTask and updateTask retain the mutation envelope and conflict", async () => {
  expect(await client.createTask(create)).toMatchObject({
    ok: true,
    task: { id: create.id, title: "New" },
  });
  const update = parse("updateTask", {
    ...target,
    status: "done",
    expectedStateId: uuid(101),
    mapRevision: initialRevision,
  });
  expect(await client.updateTask(update)).toMatchObject({
    ok: true,
    task: { status: "done", stateId: uuid(106) },
  });
  expect(await client.updateTask(update)).toEqual(refusal("conflict"));
});
test("taskThreadsAttach and taskThreadsDetach round-trip the link ID", async () => {
  const attached = unwrap(
    await client.taskThreadsAttach(
      parse("taskThreadsAttach", { ...target, threadId: "thr_b", presetName: null }),
    ),
  );
  expect(
    await client.taskThreadsDetach({
      ...targetInput(),
      threadId: attached.threadId,
      attachmentId: attached.attachmentId,
    }),
  ).toEqual({ ok: true, threadId: "thr_b" });
  expect(fake.links.map((l) => l.threadId)).toEqual(["thr_a"]);
});
test("createComment and getComment use native IDs", async () => {
  expect(await client.createComment(post)).toMatchObject({
    ok: true,
    comment: { id: post.id, body: post.body },
  });
  expect(await client.getComment({ ...get, commentId: post.id })).toMatchObject({
    ok: true,
    comment: { id: post.id, taskId: get.taskId },
  });
});
test("lost replies reconcile by UUID without replay", async () => {
  fake.loseReply = true;
  for (const write of [() => client.createTask(create), () => client.createComment(post)]) {
    client.invalidate();
    const result = await write();
    if (result.ok) throw new Error("Expected lost reply");
    expect(recoveryFor(result.error)).toBe("reconcile");
  }
  expect(await client.getTask({ ...get, taskId: create.id })).toMatchObject({
    task: { id: create.id },
  });
  expect(await client.getComment({ ...get, commentId: post.id })).toMatchObject({
    comment: { id: post.id },
  });
  expect(fake.calls.filter((m) => m.startsWith("v2Create"))).toHaveLength(2);
});
test("malformed write reply is uncertain, pre-submission cancellation is safe", async () => {
  fake.overrides.set("v2CreateTask", () => ({ ok: true }));
  expect(await client.createTask(create)).toMatchObject(errOf("invalid_response", "unknown"));
  expect(await client.createTask(create, AbortSignal.abort())).toMatchObject(
    errOf("aborted", "no_write"),
  );
});
test("one budgeted retry honors retryAfterMs, writes never retry", async () => {
  vi.useFakeTimers();
  fake.overrides.set("v2GetTask", () => refusal("warming", 100));
  const pending = client.getTask(get);
  await vi.advanceTimersByTimeAsync(100);
  expect(fake.calls).toEqual(["version", "v2GetTask"]);
  await vi.advanceTimersByTimeAsync(200);
  expect(await pending).toEqual(refusal("warming", 100));
  fake.overrides.set("v2CreateTask", () => refusal("warming", 100));
  expect(await client.createTask(create)).toEqual(refusal("warming", 100));
  expect(fake.calls).toEqual(["version", "v2GetTask", "v2GetTask", "v2CreateTask"]);
});
test("cancel after submission requires reconciliation", async () => {
  await client.version({});
  const controller = new AbortController();
  fake.overrides.set("v2CreateComment", () => new Promise(() => {}));
  const pending = client.createComment(post, controller.signal);
  controller.abort();
  expect(await pending).toMatchObject(errOf("aborted", "unknown"));
});
test("scope has no installationId and invalid inputs never reach the bridge", async () => {
  const invalid = { ...get, installationId: get.organizationId };
  expect(await client.getTask(invalid)).toMatchObject(errOf("invalid_input"));
  expect(await client.listComments({ ...get, limit: 501 })).toMatchObject(errOf("invalid_input"));
  expect(fake.calls).toEqual([]);
});
test("partial snapshot pages are display-only", async () => {
  fake.overrides.set("v2ListComments", () => ({
    ok: true,
    snapshot: { ...stamp, complete: false },
    items: [],
    nextCursor: null,
    truncated: true,
  }));
  const args = { ...get, consistency: "snapshot" as const, limit: 1 };
  expect(await client.listComments(args)).toMatchObject({ ok: true, truncated: true });
  expect(await collectEvidence((cursor) => client.listComments({ ...args, cursor }))).toMatchObject(
    errOf("invalid_response"),
  );
});
test("a missing required RPC keeps writes closed until explicit recovery", async () => {
  fake.overrides.set("v2GetTask", () => {
    throw new Error("method missing");
  });
  expect(await client.getTask(get)).toMatchObject(errOf("unavailable"));
  expect(await client.version({})).toEqual(version);
  expect(await client.createComment(post)).toMatchObject(errOf("incompatible", "no_write"));
  expect(fake.calls).not.toContain("v2CreateComment");
  fake.overrides.delete("v2GetTask");
  client.invalidate();
  expect(await client.createComment(post)).toMatchObject({ ok: true });
  expect(fake.calls.slice(-2)).toEqual(["version", "v2CreateComment"]);
});
test("unknown_outcome contradicting no_write requires reconciliation", async () => {
  fake.overrides.set("v2CreateComment", () => refusal("unknown_outcome"));
  const result = await client.createComment(post);
  if (result.ok) throw new Error("accepted malformed write failure");
  expect(result.error.outcome).toBe("unknown");
  expect(recoveryFor(result.error)).toBe("reconcile");
});
test("both writes require a valid current workflow and use its destinations", async () => {
  const readMap = () =>
    client.getStateMap(parse("getStateMap", { ...bound, consistency: "fresh" }));
  const initial = unwrap(await readMap());
  const update = parse("updateTask", {
    ...target,
    status: "todo",
    expectedStateId: uuid(101),
    mapRevision: initial.mapRevision,
  });
  fake.maps.get(bound.teamId)?.push(["unstarted", "Next", 0]);
  const current = unwrap(await readMap());
  expect(current.mapRevision).not.toBe(initial.mapRevision);
  expect(await client.createTask({ ...create, mapRevision: initial.mapRevision })).toEqual(
    refusal("conflict"),
  );
  expect(await client.updateTask(update)).toEqual(refusal("conflict"));
  const mapRevision = current.mapRevision;
  expect(await client.createTask({ ...create, mapRevision })).toMatchObject({
    task: { stateId: uuid(100) },
  });
  expect(await client.updateTask({ ...update, mapRevision })).toMatchObject({
    task: { stateId: uuid(100) },
  });
  fake.maps.set(bound.teamId, []);
  expect(await client.createTask(create)).toEqual(refusal("invalid_state_map"));
  expect(await client.updateTask(update)).toEqual(refusal("invalid_state_map"));
});
test("comment continuations expire on membership and revision changes", async () => {
  const args = { ...get, limit: 1 };
  const first = unwrap(await client.listComments(args));
  if (!first.nextCursor) throw new Error("missing first page");
  const more = () => client.listComments({ ...args, cursor: first.nextCursor ?? undefined });
  fake.comments.reverse();
  expect(await more()).toEqual(refusal("stale_cursor"));
  fake.comments.reverse();
  expect(await client.createComment(post)).toMatchObject({ ok: true });
  expect(await more()).toEqual(refusal("stale_cursor"));
  fake.comments.pop();
  expect(await more()).toEqual(refusal("stale_cursor"));
  expect(unwrap(await client.listComments(args)).snapshot.revision).not.toBe(
    first.snapshot.revision,
  );
});
test("crew filters before paging and link upsert and detach are per issue", async () => {
  const crew = (...threadIds: string[]) =>
    client.crewSnapshot(parse("crewSnapshot", { ...bound, threadIds, limit: 1 }));
  expect(await crew("thr_b")).toMatchObject({ items: [], nextCursor: null });
  const attach = (taskId: string, threadId: string) =>
    client.taskThreadsAttach(
      parse("taskThreadsAttach", { ...bound, taskId, threadId, presetName: "review" }),
    );
  expect(await attach(get.taskId, "thr_a")).toMatchObject({ attachmentId: uuid(12) });
  expect(await crew("thr_a")).toMatchObject({
    items: [{ presetName: "review" }],
    nextCursor: null,
  });
  const child = parse("getTask", { ...get, taskId: uuid(4) });
  const second = unwrap(await attach(child.taskId, "thr_a"));
  expect(second.attachmentId).not.toBe(uuid(12));
  await attach(child.taskId, "thr_b");
  expect(await crew("thr_b")).toMatchObject({
    items: [{ threadId: "thr_b", task: { id: child.taskId }, parentTask: { id: get.taskId } }],
    nextCursor: null,
  });
  expect(
    await client.taskThreadsDetach({
      ...targetInput(),
      threadId: second.threadId,
      attachmentId: second.attachmentId,
    }),
  ).toMatchObject({ ok: false });
  expect(await client.listTaskThreads({ ...child, limit: 10 })).toMatchObject({
    items: [{ threadId: "thr_a" }, { threadId: "thr_b" }],
  });
  expect(await client.listTaskThreads({ ...get, limit: 10 })).toMatchObject({
    items: [{ id: uuid(12) }],
  });
});
test("concurrent cold calls share negotiation with independent cancellation", async () => {
  let resolve!: () => void;
  fake.overrides.set("version", () => new Promise((done) => void (resolve = () => done(version))));
  const controller = new AbortController();
  const canceled = client.getTask(get, controller.signal);
  const pending = Promise.all(Array.from({ length: 20 }, () => client.getTask(get)));
  controller.abort();
  expect(await canceled).toMatchObject(errOf("aborted", "no_write"));
  expect(fake.calls).toEqual(["version"]);
  resolve();
  expect((await pending).every((r) => r.ok)).toBe(true);
  expect(fake.calls.filter((m) => m === "v2GetTask")).toHaveLength(20);
});
test("backlog team and ID filters select different nonempty sets", async () => {
  const list = (filter: unknown) =>
    client.listTasks(parse("listTasks", { ...bound, limit: 10, filter }));
  const statuses = ["backlog"];
  expect(await list({ kind: "team", statuses })).toMatchObject({
    items: [{ id: uuid(3) }, { id: uuid(4) }, { id: uuid(5) }],
  });
  expect(await list({ kind: "ids", statuses, taskIds: [uuid(4), uuid(5)] })).toMatchObject({
    items: [{ id: uuid(4) }, { id: uuid(5) }],
  });
});
test("upserting a seed link leaves a second fake unchanged", async () => {
  const other = new V2Fake();
  expect(
    await client.taskThreadsAttach(
      parse("taskThreadsAttach", { ...target, threadId: "thr_a", presetName: "review" }),
    ),
  ).toMatchObject({ attachmentId: uuid(12) });
  const query = { ...get, limit: 1 };
  expect(await client.listTaskThreads(query)).toMatchObject({ items: [{ presetName: "review" }] });
  expect(other.handle("v2ListTaskThreads", query)).toMatchObject({
    items: [{ id: uuid(12), presetName: null }],
  });
});
