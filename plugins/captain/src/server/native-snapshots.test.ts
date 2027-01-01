import { run } from "../../test/run.ts";
import { expect, test, vi } from "vite-plus/test";
import { seedIssueThread } from "../../test/test-host.ts";
import { refusal, task, uuid, v2Session } from "../../test/tasks-v2-fake.ts";
import { encodeCursor } from "./status.ts";

const setup = (opts = {}) => v2Session({ clearCalls: true, ...opts });

test("a team Tasks is still loading is read again in seconds, tells viewers nothing until it is in, and in the end counts as failed", async () => {
  const { v2, snapshots, scope } = await setup();
  const stop = new AbortController();
  const notify = vi.fn();
  v2.fail("v2ListTasks", "warming");
  vi.useFakeTimers();
  try {
    snapshots.watch(scope, stop.signal, notify);
    await expect(snapshots.read(scope)).rejects.toMatchObject({ cause: { code: "warming" } });
    await vi.advanceTimersByTimeAsync(10_000);
    // Read again five times, from Tasks' memory: no other call, and no crew read by id.
    expect(v2.callsOf("v2ListTasks")).toHaveLength(6);
    expect(new Set(v2.calls)).toEqual(
      new Set(["version", "v2ListTeams", "v2GetStateMap", "v2ListTasks"]),
    );
    expect(notify).not.toHaveBeenCalled();
    // After a minute it is an outage: told once, and back to one probe every 30 s.
    await vi.advanceTimersByTimeAsync(52_000);
    expect(notify).toHaveBeenCalledTimes(1);
    const probes = v2.callsOf("v2ListTasks").length;
    await vi.advanceTimersByTimeAsync(27_000);
    expect(v2.callsOf("v2ListTasks")).toHaveLength(probes);

    v2.overrides.delete("v2ListTasks");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(notify).toHaveBeenCalledTimes(2);
    expect((await snapshots.read(scope)).snapshot.freshness).toBe("current");
  } finally {
    stop.abort();
    vi.useRealTimers();
  }
});

test("Adopt options answer loading for tasks and then for crew, and read no crew before the tasks are in", async () => {
  const { v2, host, captainId, dispatch } = await setup();
  await dispatch("BBP-4");
  host.addThread({ id: "thr_side", status: "idle", title: "Side" });
  const options = () => host.callRpc("adoptOptions", { threadId: "thr_side", open: 1 });
  v2.calls = [];
  v2.fail("v2ListTasks", "warming");
  expect(await options()).toMatchObject({ loading: true, tasksError: null });
  expect(v2.callsOf("v2CrewSnapshot")).toHaveLength(0);
  v2.overrides.delete("v2ListTasks");
  v2.fail("v2CrewSnapshot", "warming");
  expect(await options()).toMatchObject({ loading: true, tasksError: null });
  // Once a list has failed, the crew gets no minute of its own.
  v2.fail("v2ListTasks", "offline");
  const away = await options();
  expect(away).toMatchObject({ tasksError: expect.stringContaining("offline") });
  expect(away).not.toHaveProperty("loading");
  v2.overrides.delete("v2ListTasks");
  v2.fail("v2CrewSnapshot", "offline");
  const failed = await options();
  expect(failed).toMatchObject({ tasksError: expect.stringContaining("offline") });
  expect(failed).not.toHaveProperty("loading");
  v2.overrides.delete("v2CrewSnapshot");
  const settled = await options();
  expect(settled).not.toHaveProperty("loading");
  expect(settled).toMatchObject({ captains: [{ id: captainId, tasks: [{}, {}, {}] }] });
});

test.each(["unauthorized", "scope_mismatch"] as const)(
  "cold %s pauses the binding",
  async (code) => {
    const { v2, snapshots, scope, watchSnap } = await setup();
    v2.fail("v2ListTasks", code);
    await watchSnap(async () => {
      await vi.advanceTimersByTimeAsync(1);
      expect(snapshots.active(scope)?.unavailable()).toBe(true);
      await expect(snapshots.read(scope)).rejects.toMatchObject({
        message: "Paused: binding unavailable",
        cause: { code },
      });
    }, true);
  },
);

test.each(["offline", "rate_limited", "timeout", "warming", "unavailable"] as const)(
  "one 30s revision probe after %s, then reset and refill",
  async (code) => {
    const { v2, snapshots, scope, watchSnap } = await setup();
    const waits: number[] = [];
    v2.intercept((method, input, next) => {
      if (method !== "v2WatchChanges") return next();
      waits.push((input as { waitMs: number }).waitMs);
      return waits.length === 1 ? refusal(code) : { ...v2.success, kind: "reset" };
    });
    await watchSnap(async () => {
      await vi.advanceTimersByTimeAsync(29999);
      expect(waits).toEqual([7000]);
      expect(snapshots.active(scope)?.peek()?.snapshot.freshness).toBe("stale");
      v2.tasks[0]!.title = "after reset";
      v2.revision++;
      await vi.advanceTimersByTimeAsync(1);
      expect(waits).toEqual([7000, 0]);
      expect(snapshots.active(scope)?.peek()?.items[0]?.title).toBe("after reset");
    }, true);
  },
);

test.each(["unauthorized", "scope_mismatch"] as const)(
  "grant loss %s clears cached issues",
  async (code) => {
    const { v2, snapshots, scope, watchSnap } = await setup();
    v2.fail("v2WatchChanges", code);
    await watchSnap(async () => {
      await vi.waitFor(() => expect(snapshots.active(scope)?.unavailable()).toBe(true));
      expect(snapshots.active(scope)?.peek()).toBeUndefined();
      await expect(snapshots.read(scope)).rejects.toThrow(/unavailable/u);
    });
  },
);

test("without a Linear attachment the local thread retains its parent, verdict and report times", async () => {
  const { v2, dispatch, ok, store, captainId, host } = await setup();
  const thread = await dispatch("BBP-4");
  const read = () => run(host.server.issues.read([thread], captainId));
  const time = Date.UTC(2031, 0, 1);
  const stamp = (n: number) => new Date(time + n).toISOString();
  Object.assign(
    v2.links.find((row) => row.threadId === thread)!,
    { liveStatus: "unknown", updatedAt: stamp(1) },
  );
  expect((await read())[0]?.updatedAt).toEqual(stamp(1));
  v2.links = [];
  v2.tasks[0]!.updatedAt = stamp(2);
  expect((await read())[0]?.parentTask?.updatedAt).toEqual(stamp(2));
  const since = async (n: number) =>
    JSON.parse((await ok(`status --all --json --since ${encodeCursor(time + n)}`)).stdout).rows;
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
  store.postReport(
    Object.assign(
      { taskId: uuid(4), taskKey: "BBP-4", threadId: thread, commentId: uuid(900) },
      { firstLine: "progress", createdAt: time + 4, wake: null },
    ),
  );
  expect(await since(3)).toContainEqual(expect.objectContaining({ changedAt: time + 4 }));
});

test("repeated reads share overflow parent", async () => {
  const { v2, host, captainId, dispatch, watchRpc } = await setup();
  const thread = await dispatch("BBP-4");
  v2.links = [];
  v2.tasks[0]!.sortOrder = 99999;
  v2.tasks.push(...Array.from({ length: 2000 }, (_, i) => task(i + 6)));
  v2.hang("v2WatchChanges");
  await watchRpc(async () => {
    v2.calls = [];
    for (let i = 0; i < 3; i++)
      expect((await run(host.server.issues.read([thread], captainId)))[0]?.parentTask).toBeTruthy();
    expect(v2.calls).not.toContain("v2ListTeams");
    expect(v2.calls).not.toContain("v2GetStateMap");
    expect(v2.callsOf("v2GetTask")).toHaveLength(1);
  });
});

test("a delayed detail preserves the transient watch failure that invalidated it", async () => {
  const { snapshots, scope, v2, watchSnap } = await setup();
  const watch = v2.defer("v2WatchChanges");
  const detail = v2.defer("v2GetTask");
  await watchSnap(async () => {
    await vi.advanceTimersByTimeAsync(1);
    const entry = snapshots.active(scope)!;
    const pending = entry.detail(uuid(900));
    await vi.advanceTimersByTimeAsync(1);
    expect(v2.callsOf("v2GetTask")).toHaveLength(1);
    watch.resolve(refusal("offline"));
    await vi.advanceTimersByTimeAsync(1);
    expect(entry.peek()?.snapshot.freshness).toBe("stale");
    detail.resolve(refusal("not_found"));
    await expect(pending).rejects.toMatchObject({ cause: { code: "offline" } });
  }, true);
});

test.each([1, 2])("absent parent with %i bound teams", async (count) => {
  const { v2, ok, fail, dispatch, bindRam, watchRpc } = await setup();
  const thread = await dispatch("BBP-4");
  v2.links = [];
  v2.tasks[1]!.parentId = uuid(900);
  if (count === 2) await bindRam();
  await watchRpc(async () => {
    v2.calls = [];
    for (let i = 0; i < 3; i++) expect((await ok("status --all --json")).stdout).toContain(thread);
    expect(v2.callsOf("v2GetTask")).toHaveLength(count);
  });
  // With no watch, discovery must distinguish confirmed absence from a
  // moved issue or a transient failure before returning a status cursor.
  await ok("status --all --json");
  for (const code of ["wrong_team", "unauthorized", "scope_mismatch", "timeout"] as const) {
    const restore = v2.intercept((method, input, next) => {
      const a = input as { taskId: string; teamId: string };
      return method === "v2GetTask" && a.taskId === uuid(900) && a.teamId === uuid(2)
        ? refusal(code)
        : next();
    });
    await fail("status --all --json");
    restore();
  }
});

test("overflow misses expire on a new revision and transient failures can retry immediately", async () => {
  const { v2, scope, snapshots, watchSnap } = await setup();
  const feed = v2.defer("v2WatchChanges");
  await watchSnap(async () => {
    const entry = snapshots.active(scope)!;
    await entry.read();
    v2.fail("v2GetTask", "offline");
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
    expect(v2.callsOf("v2GetTask")).toHaveLength(3);
  });
});

test("unwatched crew scope mismatch hides only the denied team's tasks", async () => {
  const { v2, store, captainId, capRpc, dispatch, own, bindRam } = await setup();
  await dispatch("BBP-4");
  const { teamId, organizationId } = await bindRam();
  v2.tasks.push({ ...task(42), key: "RAM-42", teamId, organizationId });
  own(uuid(42), "RAM-42");
  v2.intercept((method, input, next) =>
    method === "v2CrewSnapshot" && (input as { teamId: string }).teamId === uuid(2)
      ? refusal("scope_mismatch")
      : next(),
  );
  expect(await capRpc()).toMatchObject({
    tasks: [{ key: "RAM-42" }],
    unavailable: ["proj_plugins"],
  });
  expect(store.ownedTaskIds(captainId).has(uuid(4))).toBe(true);
});

test("unwatched issues.read batches missing bindings in chunks of 50 without getTask fan-out and handles warming", async () => {
  const { v2, host, store, captainId } = await setup();
  const threadIds: string[] = [];
  for (let i = 0; i < 60; i++) {
    const n = 200 + i;
    const row = task(n);
    v2.tasks.push(row);
    const threadId = `thr_batch_${i}`;
    threadIds.push(threadId);
    seedIssueThread(store, captainId, {
      threadId,
      taskId: row.id,
      taskKey: row.key,
      presetName: "Implement",
      liveStatus: "idle",
      attachedAt: 1,
      updatedAt: 1,
    });
  }
  v2.links = [];
  v2.calls = [];
  const rows = await run(host.server.issues.read(threadIds, captainId));
  expect(rows).toHaveLength(60);
  expect(v2.callsOf("v2GetTask")).toHaveLength(0);
  expect(v2.callsOf("v2ListTasks")).toHaveLength(2);

  // Warming degrades cleanly without hammering v2GetTask.
  v2.calls = [];
  v2.fail("v2ListTasks", "warming");
  const warmingRows = await run(host.server.issues.read(threadIds, captainId));
  expect(warmingRows).toEqual([]);
  expect(v2.callsOf("v2GetTask")).toHaveLength(0);
});
