import { getEventListeners } from "node:events";
import { captainHost, newCaptain } from "../../test/test-host.ts";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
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
import { contract, type Input } from "./tasks-v2-contract.ts";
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
  contract[k].input.parse(raw) as Input<K>;
const unwrap = <T extends { ok: boolean; error?: { message: string } }>(
  res: T,
): Extract<T, { ok: true }> => {
  if (!res.ok) throw new Error(res.error?.message ?? "expected ok");
  return res as Extract<T, { ok: true }>;
};
const unwrapErr = <T extends { ok: boolean }>(res: T): Extract<T, { ok: false }> => {
  if (res.ok) throw new Error("expected error");
  return res as Extract<T, { ok: false }>;
};
const errOf = (code: string, outcome?: string) => ({
  error: outcome ? { code, outcome } : { code },
});
const match = async (p: Promise<unknown>, shape: object) => expect(await p).toMatchObject(shape);
const eq = async (p: Promise<unknown>, val: unknown) => expect(await p).toEqual(val);
const err = (p: Promise<unknown>, code: string, outcome?: string) => match(p, errOf(code, outcome));
const over = (method: string, fn: () => unknown) => fake.overrides.set(method, fn);
const throwMissing = (method: string) =>
  over(method, () => {
    throw new Error("method missing");
  });
const pages = <A extends { cursor?: string }>(fn: (a: A) => Promise<any>, args: A) =>
  collectEvidence((cursor) => fn({ ...args, cursor }));

const get = parse("getTask", fresh);
const onePage = { ...get, limit: 1 };
const { consistency: _, ...scope } = get;
const stateMapInput = parse("getStateMap", { ...bound, consistency: "fresh" });
const readMap = () => client.getStateMap(stateMapInput);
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
const updateOf = (status: string, mapRevision = initialRevision) =>
  parse("updateTask", { ...target, status, expectedStateId: uuid(101), mapRevision });
const listTasks = (filter: unknown, limit = 10) =>
  client.listTasks(parse("listTasks", { ...bound, limit, filter }));
const crewOf = (...threadIds: string[]) =>
  client.crewSnapshot(parse("crewSnapshot", { ...bound, threadIds, limit: 1 }));
const attach = (taskId: string, threadId: string, presetName: string | null = "review") =>
  client.taskThreadsAttach(parse("taskThreadsAttach", { ...bound, taskId, threadId, presetName }));
const detach = (a: Pick<Input<"taskThreadsDetach">, "threadId" | "attachmentId">) =>
  client.taskThreadsDetach({ ...scope, threadId: a.threadId, attachmentId: a.attachmentId });

test("version first, cached until reconnect", async () => {
  await eq(client.version({}), version);
  await match(client.getTask(get), { ok: true, task: { id: get.taskId, statusChangedAt: null } });
  client.invalidate();
  await client.getTask(get);
  expect(fake.calls).toEqual(["version", "v2GetTask", "version", "v2GetTask"]);
});
test.each([
  { ...version, major: 1 },
  { ...version, capabilities: version.capabilities.slice(1) },
])("bridge or missing capability blocks writes %j", async (incompatible) => {
  over("version", () => incompatible);
  await match(client.createTask(create), { ok: false, ...errOf("incompatible", "no_write") });
  expect(fake.calls).toEqual(["version"]);
});
test("missing RPC never falls back", async () => {
  throwMissing("version");
  await err(client.getTask(get), "unavailable");
  expect(fake.calls).toEqual(["version"]);
});
test("changed generation invalidates in-flight results and requires a new handshake", async () => {
  await client.getTask(get);
  fake.hang("v2ListTeams");
  const pending = client.listTeams(teams);
  over("v2GetTask", () => ({
    ok: true,
    task: fake.tasks[0],
    snapshot: { ...stamp, generation: "two" },
  }));
  await err(client.getTask(get), "incompatible");
  await err(pending, "aborted");
  await match(client.getTask(get), { ok: true });
  expect(fake.calls.slice(-2)).toEqual(["version", "v2GetTask"]);
});
test("10 s deadline even if the transport ignores abort", async () => {
  vi.useFakeTimers();
  fake.hang("v2CreateTask");
  let settled = false;
  const pending = client.createTask(create).finally(() => void (settled = true));
  await vi.advanceTimersByTimeAsync(9999);
  expect(settled).toBe(false);
  expect(fake.lastSignal?.aborted).toBe(false);
  expect(fake.calls).toEqual(["version", "v2CreateTask"]);
  await vi.advanceTimersByTimeAsync(1);
  expect(fake.lastSignal?.aborted).toBe(true);
  await match(pending, { ...errOf("timeout", "unknown"), cause: { timedOut: true } });
});
test.each(["warming", "offline", "unavailable"] as const)(
  "fast %s reads retry once for standard delays",
  async (code) => {
    vi.useFakeTimers();
    for (const delay of [2000, 3000]) {
      fake.calls.length = 0;
      over("v2GetTask", () => {
        fake.overrides.delete("v2GetTask");
        return refusal(code, delay);
      });
      const pending = client.getTask(get);
      await vi.advanceTimersByTimeAsync(delay);
      expect(fake.callsOf("v2GetTask")).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(150);
      await match(pending, { ok: true, task: { id: get.taskId } });
      expect(fake.callsOf("v2GetTask")).toHaveLength(2);
      fake.fail("v2CreateTask", code, delay);
      await eq(client.createTask(create), refusal(code, delay));
      expect(fake.callsOf("v2CreateTask")).toHaveLength(1);
    }
  },
);

test("8 s warming with retry budget beyond deadline", async () => {
  vi.useFakeTimers();
  over("v2GetTask", () => new Promise((r) => setTimeout(() => r(refusal("warming", 3000)), 8000)));
  const pending = client.getTask(get);
  await vi.advanceTimersByTimeAsync(8000);
  await eq(pending, refusal("warming", 3000));
});
test("wrong_team pauses, absence and denial remain distinct", async () => {
  const moved = unwrapErr(await client.getTask(parse("getTask", { ...get, teamId: uuid(90) })));
  expect(recoveryFor(moved.error)).toBe("pause");
  await eq(client.getTask(parse("getTask", { ...get, taskId: uuid(99) })), refusal("not_found"));
  fake.fail("v2GetTask", "unauthorized");
  await eq(client.getTask(get), refusal("unauthorized"));
});
test("malformed, partial and mismatched fresh evidence fails closed", async () => {
  for (const task of [null, {}, fake.tasks[1]]) {
    over("v2GetTask", () => ({ ok: true, snapshot: stamp, task }));
    await err(client.getTask(get), "invalid_response", "no_write");
  }
  over("v2GetTask", () => ({
    ok: true,
    snapshot: { ...stamp, complete: false },
    task: fake.tasks[0],
  }));
  await err(client.getTask(get), "invalid_response");
  await match(client.getTask({ ...get, consistency: "snapshot" }), {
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
    await match(client.listTeams(teams), {
      ok: true,
      projectMap,
      items: [{ ...bound, key: "BBP" }],
    });
  }
});
test("getStateMap uses lowest position and rejects missing or multiple review states", async () => {
  await match(readMap(), {
    ok: true,
    states: expect.arrayContaining([
      expect.objectContaining({ name: "Triage", status: "backlog" }),
      expect.objectContaining({ name: "Duplicate", status: "canceled" }),
    ]),
    destinations: { backlog: uuid(101), in_review: uuid(105), canceled: uuid(107) },
  });
  const rows = fake.maps.get(bound.teamId);
  rows?.push(["started", "Review again", 9]);
  await eq(readMap(), refusal("invalid_state_map"));
  fake.maps.set(bound.teamId, rows?.filter(([type]) => type !== "started") ?? []);
  await eq(readMap(), refusal("invalid_state_map"));
});
test("watchChanges resets on initial read or feed gap", async () => {
  for (const since of [null, "gap", "rev1"])
    await match(client.watchChanges(parse("watchChanges", { ...bound, since, waitMs: 7000 })), {
      kind: since === "rev1" ? "unchanged" : "reset",
    });
});
test("getTaskByKey rejects former and nonnative identifiers", async () => {
  const lookup = parse("getTaskByKey", { ...bound, consistency: "fresh", taskKey: "BBP-3" });
  await match(client.getTaskByKey(lookup), { task: { id: get.taskId } });
  await eq(
    client.getTaskByKey({ ...lookup, taskKey: "OLD-3" as typeof lookup.taskKey }),
    refusal("not_found"),
  );
  over("v2GetTaskByKey", () => ({ ok: true, snapshot: stamp, task: fake.tasks[1] }));
  await err(client.getTaskByKey(lookup), "invalid_response");
  for (const taskKey of ["BBP-03", "TOOLONGX-1", "bbp-3"])
    expect(contract.getTaskByKey.input.safeParse({ ...lookup, taskKey }).success).toBe(false);
});
test("listTasks intersects team/ids with status and pages children", async () => {
  for (const filter of [
    { kind: "team", statuses: ["done"] },
    { kind: "ids", taskIds: [get.taskId], statuses: ["done"] },
  ])
    await match(listTasks(filter, 1), { ok: true, items: [] });
  const children = parse("listTasks", {
    ...bound,
    limit: 1,
    filter: { kind: "children", parentTaskId: get.taskId },
  });
  await match(pages(client.listTasks, children), { items: [{ id: uuid(4) }, { id: uuid(5) }] });
});
test("listAttachments and listComments page direct files, reply files and replies", async () => {
  await match(pages(client.listAttachments, onePage), {
    items: [{ commentId: null }, { commentId: uuid(7) }],
  });
  await match(pages(client.listComments, onePage), {
    items: [
      { id: uuid(6) },
      { parentId: uuid(6), id: uuid(7), source: { kind: "external", threadId: null } },
    ],
  });
});
test("structured stale_cursor discards accumulated pages and restarts only once", async () => {
  let gaps = 0;
  const read = () =>
    collectEvidence((cursor) => {
      if (cursor && gaps++ < 1) fake.cursors.clear();
      return client.listComments({ ...onePage, cursor });
    });
  await match(read(), { items: [{ id: uuid(6) }, { id: uuid(7) }] });
  expect(fake.callsOf("v2ListComments")).toHaveLength(4);
  fake.fail("v2ListComments", "stale_cursor");
  await err(read(), "stale_cursor");
  expect(fake.callsOf("v2ListComments")).toHaveLength(6);
});
test("listTaskThreads, crewSnapshot and listTaskPullRequests retain unavailable evidence", async () => {
  await match(client.listTaskThreads({ ...get, limit: 10 }), {
    items: [{ liveStatus: "unknown", presetName: null }],
  });
  await match(crewOf("thr_a"), {
    items: [{ lastNotifyingComment: null, parentTask: null, task: { id: get.taskId } }],
  });
  await match(client.listTaskPullRequests(get), {
    pullRequests: [{ threadIds: ["thr_a"] }],
    unavailableThreadIds: ["thr_b"],
  });
});
test("createTask and updateTask retain the mutation envelope and conflict", async () => {
  await match(client.createTask(create), { ok: true, task: { id: create.id, title: "New" } });
  const update = updateOf("done");
  await match(client.updateTask(update), {
    ok: true,
    task: { status: "done", stateId: uuid(106) },
  });
  await eq(client.updateTask(update), refusal("conflict"));
});
test("taskThreadsAttach and taskThreadsDetach round-trip the link ID", async () => {
  const a = unwrap(await attach(target.taskId, "thr_b", null));
  await eq(detach(a), { ok: true, threadId: "thr_b" });
  expect(fake.links.map((l) => l.threadId)).toEqual(["thr_a"]);
});
test("createComment and getComment use native IDs", async () => {
  await match(client.createComment(post), { ok: true, comment: { id: post.id, body: post.body } });
  await match(client.getComment({ ...get, commentId: post.id }), {
    ok: true,
    comment: { id: post.id, taskId: get.taskId },
  });
});
test("lost replies reconcile by UUID without replay", async () => {
  fake.loseReply = true;
  for (const write of [() => client.createTask(create), () => client.createComment(post)]) {
    client.invalidate();
    expect(recoveryFor(unwrapErr(await write()).error)).toBe("reconcile");
  }
  await match(client.getTask({ ...get, taskId: create.id }), { task: { id: create.id } });
  await match(client.getComment({ ...get, commentId: post.id }), { comment: { id: post.id } });
  expect(fake.calls.filter((m) => m.startsWith("v2Create"))).toHaveLength(2);
});
test("malformed write reply is uncertain, pre-submission cancellation is safe", async () => {
  over("v2CreateTask", () => ({ ok: true }));
  await err(client.createTask(create), "invalid_response", "unknown");
  await err(client.createTask(create, AbortSignal.abort()), "aborted", "no_write");
});
test("one budgeted retry honors retryAfterMs, writes never retry", async () => {
  vi.useFakeTimers();
  fake.fail("v2GetTask", "warming", 100);
  const pending = client.getTask(get);
  await vi.advanceTimersByTimeAsync(100);
  expect(fake.calls).toEqual(["version", "v2GetTask"]);
  await vi.advanceTimersByTimeAsync(200);
  await eq(pending, refusal("warming", 100));
  fake.fail("v2CreateTask", "warming", 100);
  await eq(client.createTask(create), refusal("warming", 100));
  expect(fake.calls).toEqual(["version", "v2GetTask", "v2GetTask", "v2CreateTask"]);
});
test("cancel after submission requires reconciliation", async () => {
  await client.version({});
  const controller = new AbortController();
  fake.hang("v2CreateComment");
  const pending = client.createComment(post, controller.signal);
  controller.abort();
  await err(pending, "aborted", "unknown");
});
test("scope has no installationId and invalid inputs never reach the bridge", async () => {
  const invalid = { ...get, installationId: get.organizationId };
  await err(client.getTask(invalid), "invalid_input");
  await err(client.listComments({ ...get, limit: 501 }), "invalid_input");
  expect(fake.calls).toEqual([]);
});
test("partial snapshot pages are display-only", async () => {
  over("v2ListComments", () =>
    fake.pageOf([], { snapshot: { ...stamp, complete: false }, truncated: true }),
  );
  const args = { ...get, consistency: "snapshot" as const, limit: 1 };
  await match(client.listComments(args), { ok: true, truncated: true });
  await err(pages(client.listComments, args), "invalid_response");
});
test("a missing required RPC keeps writes closed until explicit recovery", async () => {
  throwMissing("v2GetTask");
  await err(client.getTask(get), "unavailable");
  await eq(client.version({}), version);
  await err(client.createComment(post), "incompatible", "no_write");
  expect(fake.calls).not.toContain("v2CreateComment");
  fake.overrides.delete("v2GetTask");
  client.invalidate();
  await match(client.createComment(post), { ok: true });
  expect(fake.calls.slice(-2)).toEqual(["version", "v2CreateComment"]);
});
test("unknown_outcome contradicting no_write requires reconciliation", async () => {
  fake.fail("v2CreateComment", "unknown_outcome");
  const result = unwrapErr(await client.createComment(post));
  expect(result.error.outcome).toBe("unknown");
  expect(recoveryFor(result.error)).toBe("reconcile");
});
test("both writes require a valid current workflow and use its destinations", async () => {
  const initial = unwrap(await readMap());
  const update = updateOf("todo", initial.mapRevision);
  fake.maps.get(bound.teamId)?.push(["unstarted", "Next", 0]);
  const current = unwrap(await readMap());
  expect(current.mapRevision).not.toBe(initial.mapRevision);
  await eq(client.createTask({ ...create, mapRevision: initial.mapRevision }), refusal("conflict"));
  await eq(client.updateTask(update), refusal("conflict"));
  const { mapRevision } = current;
  await match(client.createTask({ ...create, mapRevision }), { task: { stateId: uuid(100) } });
  await match(client.updateTask({ ...update, mapRevision }), { task: { stateId: uuid(100) } });
  fake.maps.set(bound.teamId, []);
  await eq(client.createTask(create), refusal("invalid_state_map"));
  await eq(client.updateTask(update), refusal("invalid_state_map"));
});
test("comment continuations expire on membership and revision changes", async () => {
  const first = unwrap(await client.listComments(onePage));
  if (!first.nextCursor) throw new Error("missing first page");
  const more = () => client.listComments({ ...onePage, cursor: first.nextCursor ?? undefined });
  fake.comments.reverse();
  await eq(more(), refusal("stale_cursor"));
  fake.comments.reverse();
  await match(client.createComment(post), { ok: true });
  await eq(more(), refusal("stale_cursor"));
  fake.comments.pop();
  await eq(more(), refusal("stale_cursor"));
  expect(unwrap(await client.listComments(onePage)).snapshot.revision).not.toBe(
    first.snapshot.revision,
  );
});
test("crew filters before paging and link upsert and detach are per issue", async () => {
  await match(crewOf("thr_b"), { items: [], nextCursor: null });
  await match(attach(get.taskId, "thr_a"), { attachmentId: uuid(12) });
  await match(crewOf("thr_a"), { items: [{ presetName: "review" }], nextCursor: null });
  const child = parse("getTask", { ...get, taskId: uuid(4) });
  const second = unwrap(await attach(child.taskId, "thr_a"));
  expect(second.attachmentId).not.toBe(uuid(12));
  await attach(child.taskId, "thr_b");
  await match(crewOf("thr_b"), {
    items: [{ threadId: "thr_b", task: { id: child.taskId }, parentTask: { id: get.taskId } }],
    nextCursor: null,
  });
  await match(detach(second), { ok: false });
  await match(client.listTaskThreads({ ...child, limit: 10 }), {
    items: [{ threadId: "thr_a" }, { threadId: "thr_b" }],
  });
  await match(client.listTaskThreads({ ...get, limit: 10 }), { items: [{ id: uuid(12) }] });
});
test("concurrent cold calls share negotiation with independent cancellation", async () => {
  const gate = fake.defer("version");
  const controller = new AbortController();
  const canceled = client.getTask(get, controller.signal);
  const pending = Promise.all(Array.from({ length: 20 }, () => client.getTask(get)));
  controller.abort();
  await err(canceled, "aborted", "no_write");
  expect(fake.calls).toEqual(["version"]);
  gate.resolve(version);
  expect((await pending).every((r) => r.ok)).toBe(true);
  expect(fake.callsOf("v2GetTask")).toHaveLength(20);
});
test("backlog team and ID filters select different nonempty sets", async () => {
  const statuses = ["backlog"];
  await match(listTasks({ kind: "team", statuses }), {
    items: [{ id: uuid(3) }, { id: uuid(4) }, { id: uuid(5) }],
  });
  await match(listTasks({ kind: "ids", statuses, taskIds: [uuid(4), uuid(5)] }), {
    items: [{ id: uuid(4) }, { id: uuid(5) }],
  });
});
test("upserting a seed link leaves a second fake unchanged", async () => {
  const other = new V2Fake();
  await match(attach(target.taskId, "thr_a"), { attachmentId: uuid(12) });
  await match(client.listTaskThreads(onePage), { items: [{ presetName: "review" }] });
  expect(other.handle("v2ListTaskThreads", onePage)).toMatchObject({
    items: [{ id: uuid(12), presetName: null }],
  });
});

test("optional capabilities share negotiation and refresh on invalidate", async () => {
  const supports = () => client.supports("delegate-app");
  expect(await Promise.all([supports(), supports()])).toEqual([true, true]);
  fake.capabilities = fake.capabilities.filter((c) => c !== "delegate-app");
  expect(await supports()).toBe(true);
  expect(fake.calls).toEqual(["version"]);
  client.invalidate();
  expect(await supports()).toBe(false);
  expect(fake.calls).toEqual(["version", "version"]);
  client.invalidate();
  throwMissing("version");
  expect(await supports()).toBe(false);
});
test("delegate-only update ignores an explicitly undefined status", async () => {
  unwrap(await client.updateTask({ ...scope, status: undefined, delegate: "app" }));
  expect(fake.tasks[0]?.delegate).toBe("app");
});

const lookupByKey = parse("getTaskByKey", { ...bound, consistency: "fresh", taskKey: "BBP-3" });
const byKey = () => client.getTaskByKey(lookupByKey);

test.each(["unavailable", "invalid_response"] as const)(
  "wire %s leaves concurrent reads and writes alone",
  async (code) => {
    await eq(client.version({}), version);
    const read = fake.defer("v2GetTask");
    const pending = client.getTask(get);
    fake.fail("v2GetTaskByKey", code);
    await err(byKey(), code);
    read.resolve({ ok: true, task: fake.tasks[0], snapshot: stamp });
    await match(pending, { ok: true });
    await match(client.createComment(post), { ok: true });
    await match(client.createTask(create), { ok: true });
    expect(fake.calls.filter((m) => m === "version")).toHaveLength(1);
  },
);

test.each(["HTTP 503: plugin_not_running", "fetch failed"])(
  "%s requires negotiation but allows writes",
  async (message) => {
    over("v2GetTaskByKey", () => {
      throw new Error(message);
    });
    await err(byKey(), "unavailable");
    await match(client.createComment(post), { ok: true });
    expect(fake.calls).toEqual(["version", "v2GetTaskByKey", "version", "v2CreateComment"]);
  },
);

test("404 keeps writes closed until a read observes a new generation", async () => {
  await match(client.getTask(get), { ok: true });
  over("v2GetTaskByKey", () => {
    throw new Error("HTTP 404: not found");
  });
  await err(byKey(), "unavailable");
  await err(client.createComment(post), "incompatible");
  over("v2GetTask", () => ({
    ok: true,
    task: fake.tasks[0],
    snapshot: { ...stamp, generation: "two" },
  }));
  await match(client.getTask(get), { ok: true });
  await match(client.createComment(post), { ok: true });
});

test.each(["plugin_not_found", "plugin_not_running"])(
  "a write bb refuses with %s was not made, and the next call negotiates again",
  async (code) => {
    await match(client.getTask(get), { ok: true });
    over("v2CreateComment", () => {
      throw Object.assign(new Error("HTTP 503"), { code });
    });
    await err(client.createComment(post), "unavailable", "no_write");
    fake.overrides.delete("v2CreateComment");
    fake.calls = [];
    await match(client.createComment(post), { ok: true });
    expect(fake.calls).toEqual(["version", "v2CreateComment"]);
  },
);

test("only the missing method's success reopens writes in the same generation", async () => {
  await match(client.getTask(get), { ok: true });
  throwMissing("v2GetTaskByKey");
  await err(byKey(), "unavailable");
  await match(client.getTask(get), { ok: true });
  await err(client.createComment(post), "incompatible");
  fake.overrides.delete("v2GetTaskByKey");
  await match(byKey(), { ok: true });
  await match(client.createComment(post), { ok: true });
});

test("settled calls release abort listeners and stale SDK access leaves no rejected race", async () => {
  const rejected = vi.fn();
  process.on("unhandledRejection", rejected);
  try {
    for (let i = 0; i < 3; i++) {
      await match(byKey(), { ok: true });
      expect(getEventListeners(fake.lastSignal!, "abort")).toHaveLength(0);
    }
    const stale = selectTasksClient(
      {
        get sdk(): typeof host.bb.sdk {
          throw new Error("PluginContextStaleError");
        },
      },
      "v2",
    );
    await err(stale.version({}), "unavailable");
    stale.invalidate();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(rejected).not.toHaveBeenCalled();
  } finally {
    process.off("unhandledRejection", rejected);
  }
});

test("disposing Captain aborts an in-flight Tasks negotiation", async () => {
  const plugin = await captainHost({ v2: fake });
  fake.hang("version");
  const pending = newCaptain(plugin).catch((error: unknown) => error);
  await vi.waitFor(() => expect(fake.calls).toContain("version"));
  const [request] = plugin.harness.inspection.sdk.callsTo("plugins.callRpc").at(-1)!;
  await plugin.harness.lifecycle.dispose();
  expect((request as { signal: AbortSignal }).signal.aborted).toBe(true);
  expect(await pending).toBeInstanceOf(Error);
});

test.each([100, 2000])("rate limited reads return without waiting %i ms", async (delay) => {
  vi.useFakeTimers();
  fake.fail("v2GetTask", "rate_limited", delay);
  await eq(client.getTask(get), refusal("rate_limited", delay));
  expect(fake.callsOf("v2GetTask")).toHaveLength(1);
});
