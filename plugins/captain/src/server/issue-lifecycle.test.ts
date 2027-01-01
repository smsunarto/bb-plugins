import { run } from "../../test/run.ts";
import { describe, expect, test } from "vite-plus/test";
import { captainSession, expectCliOk, seedIssueThread } from "../../test/test-host.ts";
import { uuid, V2Fake } from "../../test/tasks-v2-fake.ts";
import { liveStatusFromThread } from "./issues.ts";

describe("issue thread lifecycle", () => {
  async function setup() {
    const { host, captainId, as } = await captainSession({ v2: new V2Fake() });
    const { store, check } = host.server;
    const task = host.addTask("TEST-1", { id: uuid(3) });
    function bind(threadId: string, liveStatus: string | null) {
      seedIssueThread(store, captainId, {
        threadId,
        taskId: task.id,
        taskKey: task.key,
        liveStatus,
        role: null,
        rung: null,
        presetName: null,
        attachedAt: 1,
        updatedAt: 1,
      });
    }
    return { host, captainId, as, store, check, bind };
  }
  async function archivedChild() {
    const session = await setup();
    const { host, captainId, store, bind } = session;
    const id = "thr_old";
    host.addThread({ id, parentThreadId: captainId, archivedAt: 5, status: "idle" });
    bind(id, "idle");
    const read = () => store.issueThreadsOf([id])[0]!;
    const unarchive = async () => {
      host.updateThread(id, { archivedAt: null, status: "active" });
      await host.emitThread("thread.unarchived", { id, archivedAt: null, status: "active" });
      expect(read().liveStatus).toBe("working");
    };
    return { ...session, id, read, unarchive };
  }

  test("unarchive wins over a same-millisecond archived thread lookup", async () => {
    const { host, check, id, read, unarchive } = await archivedChild();
    let captured = false;
    host.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
      const snapshot = host.threads.get(threadId);
      if (threadId === id && !captured) {
        captured = true;
        await unarchive();
      }
      return snapshot as never;
    });
    await run(check.pass);
    expect(captured).toBe(true);
    expect(read().liveStatus).toBe("working");
    await run(check.pass);
    expect(read().liveStatus).toBe("working");
  });

  test("lifecycle updates continue during freeze and preserve detached links", async () => {
    const { host, as, store, bind } = await setup();
    bind("thr_link", null);
    const thread = { id: "thr_link", status: "active" as const };
    const read = () => store.issueThreadsOf([thread.id])[0]!.liveStatus;
    expectCliOk(await as(["maintenance", "on"]));
    for (const [name, status] of [
      ["thread.archived", "archived"],
      ["thread.unarchived", "working"],
      ["thread.idle", "idle"],
      ["thread.active", "working"],
      ["thread.failed", "failed"],
      ["thread.deleted", "completed"],
    ] as const) {
      await host.emitThread(name, thread, { lastAssistantText: null, error: null });
      expect(read()).toBe(status);
      expect(store.setIssueThreadLiveStatus(thread.id, status, 99)).toBe(0);
    }
    expect(store.activeIssueThreadIds()).toEqual([]);
    store.setIssueThreadLiveStatus(thread.id, "detached", 100);
    await host.emitThread("thread.active", thread);
    expect(read()).toBe("detached");
  });
  test("first pass repairs stale links without roles under an archived Captain", async () => {
    const { host, captainId, store, check, bind } = await setup();
    store.archiveCaptain(captainId, 10);
    host.addThread({ id: "thr_old", parentThreadId: captainId, archivedAt: 5 });
    bind("thr_old", "idle");
    bind("thr_missing", null);
    await run(check.pass);
    expect(
      store.issueThreadsOf(["thr_old", "thr_missing"]).map((r) => [r.threadId, r.liveStatus]),
    ).toEqual([
      ["thr_missing", "completed"],
      ["thr_old", "archived"],
    ]);
    expect(store.activeIssueThreadIds()).toEqual([]);
  });
});
test("thread timestamps take precedence over run state", () => {
  expect(liveStatusFromThread({ status: "active", deletedAt: 1 })).toBe("completed");
  expect(liveStatusFromThread({ status: "error", archivedAt: 0, deletedAt: 1 })).toBe("archived");
  expect(
    ["error", "stopping", "pending", "starting", "idle"].map((status) =>
      liveStatusFromThread({ status }),
    ),
  ).toEqual(["failed", "working", "starting", "starting", "idle"]);
});
