import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { expect, test } from "vitest";
import { captainSession } from "../../test/test-host.ts";
import { uuid, V2Fake } from "../../test/tasks-v2-fake.ts";
import { liveStatusFromThread } from "./issues.ts";

for (const tasksMode of ["v1", "v2"] as const) {
  async function setup() {
    const { host, captainId, as } = await captainSession({ tasksMode, v2: new V2Fake() });
    const { store, check } = host.server;
    const task = host.addTask("TEST-1", { id: uuid(3) });
    function bind(threadId: string, liveStatus: string | null) {
      store.bindIssueThread({
        threadId,
        taskId: task.id,
        taskKey: task.key,
        captainId,
        liveStatus,
        role: null,
        rung: null,
        presetName: null,
        source: "dispatch",
        attachedAt: 1,
        updatedAt: 1,
      });
      if (!store.native) host.attach(task.id, threadId, "Implement");
    }
    return { host, captainId, as, store, check, bind };
  }
  test(
    tasksMode + " lifecycle updates continue during freeze and preserve detached links",
    async () => {
      const { host, as, store, bind } = await setup();
      bind("thr_link", null);
      const thread = makeThreadResponse({ id: "thr_link", status: "active" });
      const read = () => store.issueThreadsOf([thread.id])[0]!.liveStatus;
      expect((await as(["maintenance", "on"])).exitCode).toBe(0);
      for (const [name, status] of [
        ["thread.archived", "archived"],
        ["thread.unarchived", "working"],
        ["thread.idle", "idle"],
        ["thread.active", "working"],
        ["thread.failed", "failed"],
        ["thread.deleted", "completed"],
      ] as const) {
        await host.harness.behavior.emitThreadEvent(name, {
          thread,
          lastAssistantText: null,
          error: null,
        });
        expect(read()).toBe(status);
        expect(store.setIssueThreadLiveStatus(thread.id, status, 99)).toBe(0);
      }
      expect(store.activeIssueThreadIds()).toEqual([]);
      store.setIssueThreadLiveStatus(thread.id, "detached", 100);
      await host.harness.behavior.emitThreadEvent("thread.active", { thread });
      expect(read()).toBe("detached");
    },
  );
  test(
    tasksMode + " first pass repairs stale links without roles under an archived Captain",
    async () => {
      const { host, captainId, store, check, bind } = await setup();
      store.archiveCaptain(captainId, 10);
      host.addThread({ id: "thr_old", parentThreadId: captainId, archivedAt: 5 });
      bind("thr_old", "idle");
      bind("thr_missing", null);
      await check.pass();
      expect(
        store.issueThreadsOf(["thr_old", "thr_missing"]).map((r) => [r.threadId, r.liveStatus]),
      ).toEqual([
        ["thr_missing", "completed"],
        ["thr_old", "archived"],
      ]);
      expect(store.activeIssueThreadIds()).toEqual([]);
    },
  );
}
test("thread timestamps take precedence over run state", () => {
  expect(liveStatusFromThread({ status: "active", deletedAt: 1 })).toBe("completed");
  expect(liveStatusFromThread({ status: "error", archivedAt: 0, deletedAt: 1 })).toBe("archived");
  expect(
    ["error", "stopping", "pending", "starting", "idle"].map((status) =>
      liveStatusFromThread({ status }),
    ),
  ).toEqual(["failed", "working", "starting", "starting", "idle"]);
});
