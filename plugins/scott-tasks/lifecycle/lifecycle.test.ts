import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, vi } from "vite-plus/test";
import { createStore } from "../api";
import type { TaskThreadLiveStatus } from "../db";
import { registerLifecycle, THREAD_STATUS_RECONCILE_INTERVAL_MS } from ".";

interface TrackedThreadFixture {
  bb: ReturnType<typeof createFakePluginHost>["bb"];
  harness: ReturnType<typeof createFakePluginHost>["harness"];
  store: ReturnType<typeof createStore>;
  taskId: string;
  taskThreadId: string;
}

function trackedThreadFixture(
  liveStatus: TaskThreadLiveStatus,
  sdkStatus: "idle" | "starting" | "active" | "stopping" | "error",
): TrackedThreadFixture {
  const host = createFakePluginHost({
    pluginId: "tasks",
    sdk: {
      threads: {
        get: async () =>
          makeThreadResponse({
            id: "thr_worker",
            title: "Lifecycle worker",
            status: sdkStatus,
          }),
      },
    },
  });
  const store = createStore(host.bb);
  const project = store.tasks.createProject({
    name: "Tasks plugin",
    prefix: "TASK",
    color: "blue",
  });
  const task = store.tasks.createTask({
    projectId: project.id,
    title: "Track lifecycle",
  });
  const taskThread = store.tasks.upsertTaskThread({
    taskId: task.id,
    threadId: "thr_worker",
    presetName: "GPT-5.6 · high",
    title: "Lifecycle worker",
    liveStatus,
  });

  return {
    ...host,
    store,
    taskId: task.id,
    taskThreadId: taskThread.id,
  };
}

describe("task thread lifecycle", () => {
  it("finishes plugin load while bb's thread reads hang", async () => {
    const { default: plugin } = await import("../server");
    const host = createFakePluginHost({
      pluginId: "tasks",
      sdk: { threads: { get: () => new Promise(() => {}) } },
    });
    const store = createStore(host.bb);
    const project = store.tasks.createProject({ name: "Hang", prefix: "HANG", color: "blue" });
    const task = store.tasks.createTask({ projectId: project.id, title: "Slow host" });
    store.tasks.upsertTaskThread({
      taskId: task.id,
      threadId: "thr_hanging",
      presetName: "Default",
      title: "Hanging worker",
      liveStatus: "working",
    });

    await plugin(host.bb);
    expect(host.harness.sdk.callsTo("threads.get")).toEqual([]);
    await expect(host.harness.callRpc("ping", null)).resolves.toMatchObject({ ok: true });

    const service = host.harness.runService("thread-status-reconcile");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(host.harness.sdk.callsTo("threads.get")).toEqual([[{ threadId: "thr_hanging" }]]);
    service.controller.abort();
    await host.harness.dispose();
  });

  it("moves a working thread to completed, comments, and publishes", async () => {
    const fixture = trackedThreadFixture("working", "active");
    registerLifecycle(fixture.bb, fixture.store);

    await fixture.harness.emitThreadEvent("thread.deleted", {
      thread: makeThreadResponse({
        id: "thr_worker",
        title: "Lifecycle worker",
        deletedAt: Date.now(),
      }),
    });

    expect(fixture.store.tasks.getTaskThread(fixture.taskThreadId)?.liveStatus).toBe("completed");
    expect(fixture.store.tasks.listComments(fixture.taskId)).toContainEqual(
      expect.objectContaining({
        source: {
          kind: "system",
          origin: { presetName: "GPT-5.6 · high", threadId: "thr_worker" },
        },
        authorName: "Tasks",
        body: 'Thread "Lifecycle worker" completed — final message posted · thr_worker',
      }),
    );
    expect(fixture.harness.realtimeSignals).toEqual([
      { channel: "threads:changed", payload: { taskId: fixture.taskId } },
      { channel: "comments:changed", payload: { taskId: fixture.taskId } },
    ]);

    await fixture.harness.dispose();
  });

  it("sweeps active threads every five minutes as a missed-event safety net", async () => {
    vi.useFakeTimers();
    let reads = 0;
    const host = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        threads: {
          get: async () => {
            reads += 1;
            return makeThreadResponse({
              id: "thr_safety_net",
              status: reads === 1 ? "starting" : "active",
            });
          },
        },
      },
    });
    const store = createStore(host.bb);
    const project = store.tasks.createProject({
      name: "Safety net lifecycle",
      prefix: "SAFE",
      color: "blue",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Recover a missed event",
    });
    const tracked = store.tasks.upsertTaskThread({
      taskId: task.id,
      threadId: "thr_safety_net",
      presetName: "Default",
      title: "Safety net worker",
      liveStatus: "starting",
    });

    try {
      registerLifecycle(host.bb, store);
      const service = host.harness.runService("thread-status-reconcile");

      await vi.advanceTimersByTimeAsync(THREAD_STATUS_RECONCILE_INTERVAL_MS - 1);
      expect(store.tasks.getTaskThread(tracked.id)?.liveStatus).toBe("starting");

      await vi.advanceTimersByTimeAsync(1);
      expect(store.tasks.getTaskThread(tracked.id)?.liveStatus).toBe("working");
      expect(host.harness.sdk.callsTo("subscribe")).toEqual([]);
      service.controller.abort();
      await service.done;
    } finally {
      vi.useRealTimers();
      await host.harness.dispose();
    }
  });
});
