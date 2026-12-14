import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, expect, vi } from "vitest";
import { issuesTables } from "./store/issues.ts";
import { encodeCursor } from "./status.ts";
import { retryReports } from "./reports.ts";
import { captainSession, crewSpawns, deferred, newCaptain } from "../../test/test-host.ts";
import { V2Fake, task, refusal, uuid } from "../../test/tasks-v2-fake.ts";
import { bindings } from "./native-bindings.ts";
import { nativeSnapshots } from "./native-snapshots.ts";
import { selectTasksClient } from "./tasks-v2.ts";
import { linearUrl } from "../contract/task-url.ts";
import { buildReviewLink } from "../contract/ship.ts";

async function setup() {
  const v2 = new V2Fake();
  const { host, captainId, as, rpc, dispatch, run } = await captainSession({ tasksMode: "v2", v2 });
  const client = selectTasksClient(host.bb, "v2");
  const { store, registry } = host.server;
  const scope = { captainId, repo: store.captain(captainId)!.repos[0]! };
  const snapshots = nativeSnapshots(
    client,
    bindings(client, store, registry, () => {}),
  );
  v2.calls = [];
  return { v2, host, captainId, scope, snapshots, store, as, rpc, dispatch, run };
}

test("four readers share a single fill and poll; a last release stops the delayed host", async () => {
  const { v2, host, captainId, rpc } = await setup();
  let finish!: (result: unknown) => void;
  const wait = new Promise((resolve) => {
    finish = resolve;
  });
  v2.overrides.set("v2WatchChanges", () => wait);
  const stops = ["tasks", "activeTasks", "crew", "crewRoster"].map((method) =>
    host.harness.behavior.experimental_watchRpc(method, { input: { captainId } }),
  );
  try {
    await vi.waitFor(() => expect(v2.calls).toContain("v2WatchChanges"));
    await Promise.all(["tasks", "activeTasks", "tasks"].map((m) => rpc(m, { captainId })));
    for (const method of ["v2WatchChanges", "v2ListTasks", "v2ListTeams", "v2GetStateMap"])
      expect(v2.calls.filter((c) => c === method)).toHaveLength(1);
  } finally {
    for (const stop of stops) stop();
    finish({ ...v2.success, kind: "unchanged" });
  }
});

test("a capped team keeps owned rows beyond 2000 available by ID, excluding archived and trashed", async () => {
  const { v2, snapshots, scope, store, captainId, as } = await setup();
  v2.tasks = Array.from({ length: 2003 }, (_, i) => ({
    ...task(i + 3),
    sortOrder: i,
    trashed: i === 2001,
    archivedAt: i === 2002 ? "2026-01-01" : null,
  }));
  for (const row of v2.tasks.slice(2000))
    store.recordTaskOwner({
      captainId,
      taskId: row.id,
      taskKey: row.key,
      source: "created",
      at: 0,
    });
  const page = await snapshots.read(scope);
  expect(page.items).toHaveLength(2000);
  expect(page).toMatchObject({ truncated: true, snapshot: { complete: false } });
  const result = await as(["task", "list", "--json"]);
  expect(JSON.parse(result.stdout).tasks).toMatchObject([
    { key: "BBP-2003", url: v2.tasks[2000]!.url },
  ]);
});

test.each(["offline", "rate_limited", "timeout", "warming", "unavailable"] as const)(
  "one 30s revision probe after %s, then reset and refill",
  async (code) => {
    const { v2, snapshots, scope } = await setup();
    const controller = new AbortController();
    vi.useFakeTimers();
    try {
      const waits: number[] = [];
      const handle = v2.handle.bind(v2);
      v2.handle = (method, input) => {
        if (method !== "v2WatchChanges") return handle(method, input);
        waits.push((input as { waitMs: number }).waitMs);
        return waits.length === 1 ? refusal(code) : { ...v2.success, kind: "reset" };
      };
      snapshots.watch(scope, controller.signal, () => {});
      await vi.advanceTimersByTimeAsync(29999);
      expect(waits).toEqual([7000]);
      expect(snapshots.active(scope)?.peek()?.snapshot.freshness).toBe("stale");
      v2.tasks[0]!.title = "after reset";
      v2.revision++;
      await vi.advanceTimersByTimeAsync(1);
      expect(waits).toEqual([7000, 0]);
      expect(snapshots.active(scope)?.peek()?.items[0]?.title).toBe("after reset");
    } finally {
      controller.abort();
      vi.useRealTimers();
    }
  },
);
test.each(["unauthorized", "scope_mismatch"] as const)(
  "grant loss %s clears cached issues",
  async (code) => {
    const { v2, snapshots, scope } = await setup();
    const stop = new AbortController();
    try {
      v2.overrides.set("v2WatchChanges", () => refusal(code));
      snapshots.watch(scope, stop.signal, () => {});
      await vi.waitFor(() => expect(snapshots.active(scope)?.unavailable()).toBe(true));
      expect(snapshots.active(scope)?.peek()).toBeUndefined();
      await expect(snapshots.read(scope)).rejects.toThrow(/unavailable/u);
    } finally {
      stop.abort();
    }
  },
);

test("renamed issue refreshes by UUID and workflow changes revalidate the map", async () => {
  const { v2, snapshots, scope } = await setup();
  const stop = new AbortController();
  let count = 0;
  v2.overrides.set("v2WatchChanges", () => {
    count++;
    if (count > 2) return { ...v2.success, kind: "unchanged" };
    v2.revision++;
    Object.assign(v2.tasks[0]!, { key: "NEW-3", url: "https://linear.app/work/issue/NEW-3" });
    return { ...v2.success, kind: "changed", issueIds: [uuid(3)], workflowChanged: count === 2 };
  });
  try {
    snapshots.watch(scope, stop.signal, () => {});
    await vi.waitFor(() => expect(v2.calls.filter((c) => c === "v2GetStateMap")).toHaveLength(2));
    expect(snapshots.active(scope)?.peek()?.items[0]?.url).toBe(v2.tasks[0]!.url);
  } finally {
    stop.abort();
  }
});

test("reject unsafe Linear URLs and never fabricate missing native review links", () => {
  const base = { captainId: "thr_c", captainProjectId: null, messageSeq: null, taskKey: "BBP-3" };
  for (const value of [
    "javascript:alert(1)",
    "data:text/plain,hello",
    "http://linear.app/a",
    "https://linear.app",
    "https://linear.app/",
    "https://sub.linear.app/a",
    "https://linear.app.evil/a",
    "https://u:p@linear.app/a",
    "https://linear.app/x y",
    "https://linear.app/a\nb",
    "https://linear.app/" + "x".repeat(2048),
    null,
  ]) {
    expect(linearUrl(value)).toBeNull();
    expect(buildReviewLink({ ...base, taskUrl: value })).toBeNull();
  }
  expect(buildReviewLink({ ...base, taskUrl: task(3).url })).toMatchObject({ href: task(3).url });
});

test("without a Linear attachment the local thread retains its parent, verdict and report times", async () => {
  const { v2, dispatch, as, store, captainId, host } = await setup();
  const thread = await dispatch("BBP-4");
  const read = () => host.server.issues.read([thread], undefined, undefined, captainId);
  const time = Date.UTC(2031, 0, 1);
  const stamp = (n: number) => new Date(time + n).toISOString();
  const link = v2.links.find((row) => row.threadId === thread)!;
  link.liveStatus = "unknown";
  link.updatedAt = stamp(1);
  expect((await read())[0]?.updatedAt).toEqual(stamp(1));
  v2.links = [];
  v2.tasks[0]!.updatedAt = stamp(2);
  expect((await read())[0]?.parentTask?.updatedAt).toEqual(stamp(2));
  const since = async (n: number) =>
    JSON.parse((await as(["status", "--all", "--json", "--since", encodeCursor(time + n)])).stdout)
      .rows;
  expect(await since(1)).toContainEqual(expect.objectContaining({ changedAt: time + 2 }));
  store.putVerdict(
    {
      taskId: uuid(4),
      taskKey: "BBP-4",
      field: "review",
      value: "passed",
      head: null,
      writtenAt: stamp(3),
    },
    time + 3,
  );
  expect(await since(2)).toContainEqual(expect.objectContaining({ changedAt: time + 3 }));
  store.postReport({
    taskId: uuid(4),
    taskKey: "BBP-4",
    threadId: thread,
    commentId: uuid(900),
    firstLine: "progress",
    createdAt: time + 4,
    wake: null,
  });
  expect(await since(3)).toContainEqual(expect.objectContaining({ changedAt: time + 4 }));
});
test("confirmed report retries once to its target with the stored text, milestones never wake", async () => {
  const { dispatch, run, store, host, captainId } = await setup();
  const crew = await dispatch("BBP-3");
  host.sendFails.add(captainId);
  expect((await run(["milestone", "BBP-3", "--body", "progress"], crew)).exitCode).toBe(0);
  expect(store.owesReports()).toBe(false);
  expect((await run(["report", "BBP-3", "--body", "Final: sent"], crew)).exitCode).toBe(0);
  const [pending] = store.dueReports(Number.MAX_SAFE_INTEGER, 10);
  expect(pending?.wakeText).toContain("Final: sent");
  host.sendFails.delete(captainId);
  const retry = () => retryReports({ bb: host.bb, store, now: () => pending!.nextAttemptAt! + 1 });
  await Promise.all([retry(), retry()]);
  expect(
    host.sent.filter((m) => m.threadId === captainId && m.text === pending!.wakeText),
  ).toHaveLength(1);
  expect(store.owesReports()).toBe(false);
});
test("issue and reply files reach the seed and task show once each by UUID", async () => {
  const { v2, dispatch, as, host } = await setup();
  v2.attachments.clear();
  const issue = Buffer.from("task brief\n"),
    reply = Buffer.from([0, 255, 42, 19]);
  const input = join(host.root, "spec.txt");
  writeFileSync(input, issue);
  const files = [v2.add(uuid(3), input, "spec.txt"), v2.add(uuid(7), reply, "proof.png")];
  expect(() => v2.add(uuid(999), input, "missing.txt")).toThrow(/target/u);
  await dispatch("BBP-3");
  expect(v2.calls.filter((c) => c === "v2ListAttachments")).toHaveLength(1);
  for (const file of files)
    expect(crewSpawns(host)[0]?.["prompt"]).toContain("attachment get " + file.id);
  v2.calls = [];
  const json = JSON.parse((await as(["task", "show", "--issue", uuid(3), "--json"])).stdout);
  expect(json.attachments).toMatchObject([files[0]]);
  expect(json.comments[1].attachments).toMatchObject([files[1]]);
  for (const [file, bytes, targetId] of [
    [json.attachments[0], issue, uuid(3)],
    [json.comments[1].attachments[0], reply, uuid(7)],
  ] as const) {
    const out = join(host.root, file.id);
    expect(() => v2.get(file.id, out, uuid(4))).toThrow(/target/u);
    expect(v2.get(file.id, out, targetId)).toEqual({
      taskId: uuid(3),
      commentId: targetId === uuid(3) ? null : targetId,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
    expect(readFileSync(out)).toEqual(bytes);
  }
  expect(() => v2.get(uuid(999), input)).toThrow(/unknown/u);
  expect(v2.calls.filter((c) => c === "v2ListAttachments")).toHaveLength(1);
});
test("legacy delivery must drain before native mode; no legacy carry after drain", async () => {
  const { host } = await captainSession();
  const db = host.bb.storage.database();
  db.prepare(
    "INSERT INTO crew_reports(thread_id,task_id,task_key,comment_id,notify,created_at,delivery_state) VALUES('thr_old','old','OLD-1','comment',1,1,'pending')",
  ).run();
  expect(() => issuesTables(db, true)).toThrow(/Drain pending/u);
  db.prepare("UPDATE crew_reports SET delivery_state='delivered' WHERE comment_id='comment'").run();
  expect(() => issuesTables(db, true)).not.toThrow();
  const session = await setup();
  await session.host.server.issues.carryCrew(["thr_old"], session.captainId);
  expect(session.v2.calls).toEqual([]);
});
test("a stale partial snapshot displays available facts without dropping local bindings", async () => {
  const { host, v2, dispatch, captainId, snapshots, scope } = await setup();
  const thread = await dispatch("BBP-3");
  const before = host.server.store.issueThreadsOf([thread]);
  const snapshot = { ...v2.success.snapshot, complete: false, freshness: "stale" };
  v2.overrides.set("v2CrewSnapshot", () => ({
    ok: true,
    snapshot,
    items: [],
    truncated: true,
    nextCursor: null,
  }));
  v2.overrides.set("v2ListTasks", () => ({
    ok: true,
    snapshot,
    items: [v2.tasks[0]],
    truncated: true,
    nextCursor: null,
  }));
  expect(await snapshots.read(scope)).toMatchObject({
    snapshot,
    truncated: true,
    items: [{ id: uuid(3) }],
  });
  expect(await host.server.issues.read([thread], undefined, undefined, captainId)).toMatchObject([
    { threadId: thread },
  ]);
  expect(host.server.store.issueThreadsOf([thread])).toEqual(before);
});

test("two Captains share one poll and ignore an obsolete reply after both stop", async () => {
  const { host, v2, scope, snapshots } = await setup();
  const captainId = await newCaptain(host, ["--name", "Other", "--repo", "rampage"]);
  const other = { captainId, repo: host.server.store.captain(captainId)!.repos[0]! };
  v2.calls = [];
  const pending = deferred<unknown>();
  v2.overrides.set("v2WatchChanges", () => pending.promise);
  const first = new AbortController(),
    second = new AbortController();
  const notify = vi.fn();
  snapshots.watch(scope, first.signal, notify);
  snapshots.watch(other, second.signal, notify);
  try {
    await vi.waitFor(() => expect(v2.calls).toContain("v2WatchChanges"));
    expect(snapshots.active(scope)).toBe(snapshots.active(other));
    expect(v2.calls.filter((c) => c === "v2ListTasks")).toHaveLength(1);
    first.abort();
    expect(snapshots.active(other)).toBeDefined();
    second.abort();
    notify.mockClear();
    pending.resolve({ ...v2.success, kind: "reset" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(notify).not.toHaveBeenCalled();
    expect(snapshots.active(scope)).toBeUndefined();
  } finally {
    first.abort();
    second.abort();
  }
});

test("a cold wrapper generation renegotiates and refills after a feed gap", async () => {
  const { v2, snapshots, scope } = await setup();
  const controller = new AbortController();
  const second = { ...v2.success.snapshot, generation: "two", revision: "rev2" };
  const original = v2.handle.bind(v2);
  let restarted = false;
  v2.handle = (method, input) => {
    if (method === "v2WatchChanges") {
      restarted = true;
      return { ok: true, snapshot: second, kind: "reset" };
    }
    const reply = original(method, input);
    if (restarted && reply && typeof reply === "object" && "snapshot" in reply)
      return { ...reply, snapshot: second };
    return reply;
  };
  vi.useFakeTimers();
  try {
    snapshots.watch(scope, controller.signal, () => {});
    await vi.advanceTimersByTimeAsync(1);
    expect(snapshots.active(scope)?.peek()?.snapshot.freshness).toBe("stale");
    await vi.advanceTimersByTimeAsync(30000);
    expect(snapshots.active(scope)?.peek()?.snapshot).toMatchObject(second);
    expect(v2.calls.filter((c) => c === "version")).toHaveLength(2);
  } finally {
    controller.abort();
    vi.useRealTimers();
  }
});

test("unchanged ticks on a capped team do not rescan the projection", async () => {
  const { v2, snapshots, scope } = await setup();
  v2.tasks = Array.from({ length: 2001 }, (_, i) => task(i + 3));
  const stop = new AbortController();
  vi.useFakeTimers();
  try {
    snapshots.watch(scope, stop.signal, () => {});
    await vi.advanceTimersByTimeAsync(150);
    expect(snapshots.active(scope)?.peek()?.snapshot.complete).toBe(false);
    expect(v2.calls.filter((m) => m === "v2WatchChanges").length).toBeGreaterThan(2);
    expect(v2.calls.filter((m) => m === "v2ListTasks")).toHaveLength(4);
  } finally {
    stop.abort();
    vi.useRealTimers();
  }
});

test("remaining viewer refreshes after first repo removed", async () => {
  const { host, v2, scope, snapshots } = await setup();
  const captainId = await newCaptain(host, ["--name", "Other", "--repo", "rampage"]);
  const other = { captainId, repo: host.server.store.captain(captainId)!.repos[0]! };
  const pending = deferred<unknown>();
  v2.overrides.set("v2WatchChanges", () => pending.promise);
  const a = new AbortController(),
    b = new AbortController();
  snapshots.watch(scope, a.signal, () => {});
  snapshots.watch(other, b.signal, () => {});
  try {
    await vi.waitFor(() => expect(v2.calls).toContain("v2WatchChanges"));
    a.abort();
    host.server.store.removeRepo(scope.captainId, scope.repo.bbProjectId);
    host.server.registry.setRepos(scope.captainId, []);
    v2.tasks[0]!.title = "new title";
    v2.overrides.delete("v2WatchChanges");
    pending.resolve({ ...v2.success, kind: "reset" });
    await vi.waitFor(() =>
      expect(snapshots.active(other)?.peek()?.items[0]?.title).toBe("new title"),
    );
  } finally {
    a.abort();
    b.abort();
  }
});
test("repeated reads share overflow parent", async () => {
  const { v2, host, captainId, dispatch } = await setup();
  const thread = await dispatch("BBP-4");
  v2.links = [];
  v2.tasks[0]!.sortOrder = 99999;
  v2.tasks.push(...Array.from({ length: 2000 }, (_, i) => task(i + 6)));
  v2.overrides.set("v2WatchChanges", () => new Promise(() => {}));
  const stop = host.harness.behavior.experimental_watchRpc("tasks", { input: { captainId } });
  try {
    await vi.waitFor(() => expect(v2.calls).toContain("v2WatchChanges"));
    v2.calls = [];
    for (let i = 0; i < 3; i++)
      expect(
        (await host.server.issues.read([thread], undefined, undefined, captainId))[0]?.parentTask,
      ).toBeTruthy();
    expect(v2.calls).not.toContain("v2ListTeams");
    expect(v2.calls).not.toContain("v2GetStateMap");
    expect(v2.calls.filter((c) => c === "v2GetTask")).toHaveLength(1);
  } finally {
    stop();
  }
});
test("timeout on one parent should not lose a change", async () => {
  const { v2, as, dispatch } = await setup();
  await dispatch("BBP-4");
  await dispatch("BBP-5");
  v2.links = [];
  const t = Date.UTC(2031, 0, 1);
  v2.tasks[0]!.updatedAt = new Date(t + 2).toISOString();
  v2.tasks[2]!.parentId = null;
  v2.tasks[2]!.updatedAt = new Date(t + 3).toISOString();
  const handle = v2.handle.bind(v2);
  v2.handle = (m, input) =>
    m === "v2GetTask" && (input as { taskId: string }).taskId === uuid(3)
      ? refusal("timeout")
      : handle(m, input);
  const read = (cursor: string) => as(["status", "--all", "--json", "--since", cursor]);
  const result = await read(encodeCursor(t + 1));
  expect(result.exitCode).not.toBe(0);
  v2.handle = handle;
  const control = JSON.parse((await read(encodeCursor(t + 1))).stdout);
  expect(control.rows).toContainEqual(expect.objectContaining({ changedAt: t + 2 }));
});
test("crew recovery invalidates even with stable task revision", async () => {
  const v2 = new V2Fake();
  const { host, captainId, invalidations, dispatch, rpc } = await captainSession({
    tasksMode: "v2",
    v2,
    crewPollMs: 25,
    tasksPollMs: 25,
  });
  await dispatch("BBP-4");
  const stop = host.harness.behavior.experimental_watchRpc("tasks", { input: { captainId } });
  try {
    await vi.waitFor(() => expect(v2.calls).toContain("v2WatchChanges"));
    v2.overrides.set("v2CrewSnapshot", () => refusal("offline"));
    expect(await rpc("tasks", { captainId })).toMatchObject({
      crewError: expect.stringContaining("offline"),
    });
    const before = invalidations().length;
    v2.overrides.delete("v2CrewSnapshot");
    await vi.waitFor(() => expect(invalidations().slice(before)).toContain("crew:" + captainId));
    expect(await rpc("tasks", { captainId })).toMatchObject({ crewError: null });
  } finally {
    stop();
  }
});
test("binding while watched starts a poll", async () => {
  const v2 = new V2Fake();
  const { host, captainId, as, rpc } = await captainSession({
    tasksMode: "v2",
    v2,
    crewPollMs: 25,
    captainArgs: ["--name", "Test", "--repo", "bb-plugins", "--unbound"],
  });
  const stop = host.harness.behavior.experimental_watchRpc("tasks", { input: { captainId } });
  try {
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await as(["repo", "bind", "proj_plugins", "--team", uuid(2)])).exitCode).toBe(0);
    await rpc("tasks", { captainId });
    await vi.waitFor(() => expect(v2.calls).toContain("v2WatchChanges"));
    host.server.registry.setRepos(captainId, []);
    const calls = v2.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(v2.calls.slice(calls)).not.toContain("v2WatchChanges");
  } finally {
    stop();
  }
});
test.each(["reset", "changed"] as const)("delayed %s cannot undo crew grant loss", async (kind) => {
  const { snapshots, scope, v2 } = await setup();
  const watch = deferred<unknown>(),
    fill = deferred<unknown>();
  v2.overrides.set("v2WatchChanges", () => watch.promise);
  const c = new AbortController();
  snapshots.watch(scope, c.signal, () => {});
  try {
    await vi.waitFor(() => expect(v2.calls).toContain("v2WatchChanges"));
    v2.overrides.set("v2ListTasks", () => fill.promise);
    watch.resolve({ ...v2.success, kind, issueIds: [uuid(3)], workflowChanged: false });
    await vi.waitFor(() => expect(v2.calls.filter((m) => m === "v2ListTasks")).toHaveLength(2));
    v2.overrides.set("v2WatchChanges", () => new Promise(() => {}));
    const e = snapshots.active(scope)!;
    await expect(
      e.crew(["thr_a"], async () => {
        throw new Error("denied", { cause: { code: "scope_mismatch" } });
      }),
    ).rejects.toThrow();
    expect(e.unavailable()).toBe(true);
    fill.resolve({
      ...v2.success,
      items: kind === "reset" ? v2.tasks : [v2.tasks[0]],
      nextCursor: null,
      truncated: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(e.peek()).toBeUndefined();
  } finally {
    c.abort();
  }
});
test("single team grant loss replaces previously rendered data", async () => {
  const { v2, host, store, captainId, rpc } = await setup();
  store.recordTaskOwner({ captainId, taskId: uuid(3), taskKey: "BBP-3", source: "created", at: 0 });
  const watch = deferred<unknown>();
  v2.overrides.set("v2WatchChanges", () => watch.promise);
  const stop = host.harness.behavior.experimental_watchRpc("tasks", { input: { captainId } });
  try {
    await vi.waitFor(() => expect(v2.calls).toContain("v2WatchChanges"));
    expect(await rpc("tasks", { captainId })).toMatchObject({ total: 1 });
    watch.resolve(refusal("unauthorized"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await rpc("tasks", { captainId })).toMatchObject({
      tasks: [],
      unavailable: [expect.any(String)],
    });
  } finally {
    stop();
  }
});

test.each(["crew", "crewRoster"])(
  "%s alone recovers when the revision and threads are stable",
  async (method) => {
    const v2 = new V2Fake();
    const { host, captainId, invalidations, dispatch, rpc } = await captainSession({
      tasksMode: "v2",
      v2,
      crewPollMs: 25,
      tasksPollMs: 25,
    });
    await dispatch("BBP-4");
    const stop = host.harness.behavior.experimental_watchRpc(method, { input: { captainId } });
    try {
      await vi.waitFor(() => expect(v2.calls).toContain("v2WatchChanges"));
      v2.overrides.set("v2CrewSnapshot", () => refusal("offline"));
      const roster = () => rpc(method, { captainId });
      const degraded = JSON.stringify(await roster());
      const before = invalidations().length;
      v2.overrides.delete("v2CrewSnapshot");
      await vi.waitFor(() => expect(invalidations().slice(before)).toContain("crew:" + captainId));
      const recovered = JSON.stringify(await roster());
      if (method === "crewRoster") expect(recovered).not.toBe(degraded);
      expect(v2.calls.filter((m) => m === "v2CrewSnapshot")).toHaveLength(2);
    } finally {
      stop();
    }
  },
);
test.each(["tasks", "activeTasks"])(
  "a denial during the crew join clears the current %s listing",
  async (method) => {
    const { v2, host, store, captainId, rpc, dispatch } = await setup();
    await dispatch("BBP-4");
    v2.tasks[0]!.status = "in_progress";
    store.recordTaskOwner({
      captainId,
      taskId: uuid(3),
      taskKey: "BBP-3",
      source: "created",
      at: 0,
    });
    const stop = host.harness.behavior.experimental_watchRpc(method, { input: { captainId } });
    try {
      await vi.waitFor(() => expect(v2.calls).toContain("v2WatchChanges"));
      v2.overrides.set("v2CrewSnapshot", () => refusal("unauthorized"));
      const first = await rpc(method, { captainId });
      const next = await rpc(method, { captainId });
      expect(store.ownedTaskIds(captainId).has(uuid(3))).toBe(true);
      expect(next).toMatchObject({ tasks: [], unavailable: [expect.any(String)] });
      expect(first).toMatchObject({ tasks: [], unavailable: [expect.any(String)] });
    } finally {
      stop();
    }
  },
);
test.each([1, 2])("absent parent with %i bound teams", async (count) => {
  const session = await setup();
  const { v2, host, captainId, as, dispatch } = session;
  const thread = await dispatch("BBP-4");
  v2.links = [];
  v2.tasks[1]!.parentId = uuid(900);
  if (count === 2) await bindRam(session);
  const stop = host.harness.behavior.experimental_watchRpc("tasks", { input: { captainId } });
  try {
    await vi.waitFor(() => expect(v2.calls).toContain("v2WatchChanges"));
    v2.calls = [];
    for (let i = 0; i < 3; i++) {
      const result = await as(["status", "--all", "--json"]);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(thread);
    }
    expect(v2.calls.filter((m) => m === "v2GetTask")).toHaveLength(count);
  } finally {
    stop();
  }
  // With no watch, discovery must distinguish confirmed absence from a
  // moved issue or a transient failure before returning a status cursor.
  const read = () => as(["status", "--all", "--json"]);
  expect((await read()).exitCode).toBe(0);
  const handle = v2.handle.bind(v2);
  for (const code of ["wrong_team", "unauthorized", "scope_mismatch", "timeout"] as const) {
    v2.handle = (method, input) => {
      const args = input as { taskId: string; teamId: string };
      if (method === "v2GetTask" && args.taskId === uuid(900) && args.teamId === uuid(2))
        return refusal(code);
      return handle(method, input);
    };
    expect((await read()).exitCode).not.toBe(0);
  }
});

test("overflow misses expire on a new revision and transient failures can retry immediately", async () => {
  const { v2, scope, snapshots } = await setup();
  const stop = new AbortController();
  const feed = deferred<unknown>();
  v2.overrides.set("v2WatchChanges", () => feed.promise);
  snapshots.watch(scope, stop.signal, () => {});
  try {
    const entry = snapshots.active(scope)!;
    await entry.read();
    v2.overrides.set("v2GetTask", () => refusal("offline"));
    await expect(entry.detail(uuid(900))).rejects.toThrow(/offline/u);
    v2.overrides.delete("v2GetTask");
    expect(await entry.detail(uuid(900))).toBeNull();
    expect(await entry.detail(uuid(900))).toBeNull();
    v2.revision++;
    v2.tasks.push(task(900));
    v2.overrides.delete("v2WatchChanges");
    feed.resolve({ ...v2.success, kind: "changed", issueIds: [uuid(3)], workflowChanged: false });
    await vi.waitFor(() =>
      expect(entry.peek()?.snapshot.revision).toBe(v2.success.snapshot.revision),
    );
    expect(await entry.detail(uuid(900))).toMatchObject({ id: uuid(900) });
    expect(v2.calls.filter((m) => m === "v2GetTask")).toHaveLength(3);
  } finally {
    stop.abort();
  }
});

async function bindRam({ v2, as }: Awaited<ReturnType<typeof setup>>) {
  const other = { teamId: uuid(41), organizationId: uuid(40), key: "RAM", name: "Other" };
  v2.teams.push(other);
  v2.maps.set(other.teamId, structuredClone(v2.maps.get(uuid(2))!));
  v2.projectMaps.set("proj_rampage", null);
  expect((await as(["repo", "add", "rampage", "--unbound"])).exitCode).toBe(0);
  expect((await as(["repo", "bind", "rampage", "--team", other.teamId])).exitCode).toBe(0);
  return other;
}

test.each(["tasks", "activeTasks"])("unwatched %s denies during join", async (method) => {
  const { v2, store, captainId, rpc, dispatch } = await setup();
  await dispatch("BBP-4");
  v2.overrides.set("v2CrewSnapshot", () => refusal("unauthorized"));
  const result = await rpc(method, { captainId });
  expect(store.ownedTaskIds(captainId).has(uuid(4))).toBe(true);
  expect(result).toMatchObject({ tasks: [], unavailable: ["proj_plugins"] });
});
test.each([true, false])(
  "one matching overflow parent across two teams watched=%s",
  async (watched) => {
    const session = await setup();
    const { v2, host, captainId, as, dispatch } = session;
    const thread = await dispatch("BBP-4");
    v2.links = [];
    v2.tasks[1]!.parentId = uuid(900);
    await bindRam(session);
    v2.tasks.push(...Array.from({ length: 2000 }, (_, i) => task(i + 1000)), {
      ...task(900),
      sortOrder: 99999,
      updatedAt: "2031-01-01T00:00:00Z",
    });
    const stop = watched
      ? host.harness.behavior.experimental_watchRpc("tasks", { input: { captainId } })
      : () => {};
    try {
      if (watched)
        await vi.waitFor(() =>
          expect(v2.calls.filter((c) => c === "v2WatchChanges").length).toBeGreaterThanOrEqual(2),
        );
      const result = await as(["status", "--all", "--json"]);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(thread);
      expect(result.stdout).toContain("1924992000000");
    } finally {
      stop();
    }
  },
);

test("unwatched crew scope mismatch hides only the denied team's tasks", async () => {
  const session = await setup();
  const { v2, store, captainId, rpc, dispatch } = session;
  await dispatch("BBP-4");
  const { teamId, organizationId } = await bindRam(session);
  v2.tasks.push({ ...task(42), key: "RAM-42", teamId, organizationId });
  store.recordTaskOwner({
    captainId,
    taskId: uuid(42),
    taskKey: "RAM-42",
    source: "created",
    at: 0,
  });
  const handle = v2.handle.bind(v2);
  v2.handle = (method, input) =>
    method === "v2CrewSnapshot" && (input as { teamId: string }).teamId === uuid(2)
      ? refusal("scope_mismatch")
      : handle(method, input);
  expect(await rpc("tasks", { captainId })).toMatchObject({
    tasks: [{ key: "RAM-42" }],
    unavailable: ["proj_plugins"],
  });
  expect(store.ownedTaskIds(captainId).has(uuid(4))).toBe(true);
});
