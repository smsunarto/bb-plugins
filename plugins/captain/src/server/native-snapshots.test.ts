import { run } from "../../test/run.ts";
import { expect, test, vi } from "vite-plus/test";
import { task, uuid, v2Session } from "../../test/tasks-v2-fake.ts";
import { encodeCursor } from "./status.ts";

const setup = (opts = {}) => v2Session({ clearCalls: true, ...opts });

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
