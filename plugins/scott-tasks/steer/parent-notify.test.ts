import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createComment, createStore } from "../api";
import { deliverParentNotification, registerParentNotifyRedelivery } from ".";

type Thread = ReturnType<typeof makeThreadResponse>;

const CREW = makeThreadResponse({ id: "thr_crew", parentThreadId: "thr_captain" });
const CAPTAIN = makeThreadResponse({ id: "thr_captain", status: "idle" });

function notFound(threadId: string): Error {
  return Object.assign(new Error(`thread not found: ${threadId}`), { code: "thread_not_found" });
}

interface SetupOptions {
  threads?: Thread[];
  send?: (args: { senderThreadId?: string }) => Promise<void>;
  /** Threads whose read fails with a server error. */
  unreadable?: string[];
}

function setup(options: SetupOptions = {}) {
  vi.useFakeTimers({ now: new Date("2026-11-16T10:00:00.000Z") });
  const threads = new Map(
    (options.threads ?? [CREW, CAPTAIN]).map((thread) => [thread.id, thread]),
  );
  const sends: string[] = [];
  const host = createFakePluginHost({
    pluginId: "scott-tasks",
    sdk: {
      threads: {
        get: async ({ threadId }) => {
          if (options.unreadable?.includes(threadId)) {
            throw Object.assign(new Error("HTTP 503: unavailable"), { code: "unavailable" });
          }
          const thread = threads.get(threadId);
          // bb answers 404 for a deleted thread, as for one that never existed.
          if (!thread || thread.deletedAt !== null) throw notFound(threadId);
          return thread;
        },
        send: async (args) => {
          sends.push(new Date().toISOString());
          // bb refuses a missing or deleted sender before it sends anything.
          const sender = args.senderThreadId;
          if (sender !== undefined && sender !== args.threadId) {
            const thread = threads.get(sender);
            if (thread === undefined || thread.deletedAt !== null) {
              throw Object.assign(new Error("Sender thread is invalid"), {
                code: "parent_thread_invalid",
              });
            }
          }
          await options.send?.(args);
        },
      },
    },
  });
  const store = createStore(host.bb);
  registerParentNotifyRedelivery(host.bb, store.tasks);
  const project = store.tasks.createProject({ name: "Plugins", prefix: "PLUG", color: "blue" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Unity check" });
  store.tasks.upsertTaskThread({
    taskId: task.id,
    threadId: "thr_crew",
    presetName: "Implement",
    title: "Unity check",
    liveStatus: "working",
  });
  const report = (body: string, threadId = "thr_crew") =>
    createComment(host.bb, store, {
      taskId: task.id,
      source: { kind: "agent", threadId },
      authorName: threadId,
      body,
      notify: false,
      awaitDelivery: true,
      notifyParent: true,
    });
  return { ...host, store, task, sends, report };
}

function failingSend(): Promise<void> {
  return Promise.reject(new Error("server busy"));
}

afterEach(() => {
  vi.useRealTimers();
});

describe("parent wake lines", () => {
  it("retries a failed send on the 1, 2, 5, 15 minute backoff and gives up after six attempts", async () => {
    const { harness, store, sends, report } = setup({ send: failingSend });
    const { comment, parentNotification } = await report("Final: done");
    expect(parentNotification).toEqual({
      state: "pending",
      targetThreadId: "thr_captain",
      attempts: 1,
      nextAttemptAt: "2026-11-16T10:01:00.000Z",
      lastError: "server busy",
    });

    const service = harness.runService("parent-notify-redelivery");
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(sends).toEqual([
      "2026-11-16T10:00:00.000Z",
      "2026-11-16T10:01:00.000Z",
      "2026-11-16T10:03:00.000Z",
      "2026-11-16T10:08:00.000Z",
      "2026-11-16T10:23:00.000Z",
      "2026-11-16T10:38:00.000Z",
    ]);
    expect(store.tasks.getParentNotification(comment.id)).toEqual({
      state: "undeliverable",
      targetThreadId: "thr_captain",
      attempts: 6,
      reason: "gave up after 6 attempts: server busy",
    });

    service.controller.abort();
    await service.done;
    await harness.dispose();
  });

  it("marks a wake undeliverable at once when the parent is archived, deleted or missing", async () => {
    const { harness, store, sends, report } = setup({
      threads: [
        makeThreadResponse({ id: "thr_crew", parentThreadId: "thr_captain" }),
        makeThreadResponse({ id: "thr_captain", archivedAt: Date.now() }),
        makeThreadResponse({ id: "thr_deleted_parent", parentThreadId: "thr_gone" }),
        makeThreadResponse({ id: "thr_orphan", parentThreadId: null }),
      ],
    });

    const archived = await report("Final: done");
    const deleted = await report("Final: done", "thr_deleted_parent");
    const orphan = await report("Final: done", "thr_orphan");

    expect([archived, deleted, orphan].map((posted) => posted.parentNotification)).toEqual([
      {
        state: "undeliverable",
        targetThreadId: "thr_captain",
        attempts: 1,
        reason: "parent thread thr_captain is archived",
      },
      {
        state: "undeliverable",
        targetThreadId: "thr_gone",
        attempts: 1,
        reason: "thread thr_gone was not found",
      },
      {
        state: "undeliverable",
        targetThreadId: null,
        attempts: 1,
        reason: "thread thr_orphan has no parent thread",
      },
    ]);
    expect(sends).toEqual([]);
    expect(store.tasks.listDueParentNotifications(10)).toEqual([]);
    await harness.dispose();
  });
});

describe("expired wake attempts", () => {
  // Review's deterministic repro for BBP-13: the first attempt's thread lookup
  // stalls past its deadline, a retry delivers, then the stalled lookup resumes.
  it("does not send after a retry delivered when an expired lookup resumes", async () => {
    vi.useFakeTimers({ now: new Date("2026-11-18T10:00:00Z") });
    let release!: (thread: unknown) => void;
    const blocked = new Promise((resolve) => {
      release = resolve;
    });
    let gets = 0;
    const sends: unknown[] = [];
    let row = {
      state: "pending",
      targetThreadId: null as string | null,
      attempts: 0,
      nextAttemptAt: new Date().toISOString(),
      lastError: null as string | null,
    };
    const store = {
      getParentNotification: () => row,
      claimParentNotificationAttempt: (_id: string, attempts: number, next: string) => {
        if (row.attempts !== attempts) return false;
        row = { ...row, attempts: attempts + 1, nextAttemptAt: next };
        return true;
      },
      getComment: () => ({
        id: "comment",
        taskId: "task",
        source: { kind: "agent", threadId: "thr_crew" },
        body: "Final: done",
      }),
      getTask: () => ({ id: "task", key: "T-1" }),
      setParentNotificationTarget: (_id: string, target: string) => {
        row.targetThreadId = target;
      },
      getTaskThreadByThreadId: () => ({ presetName: "Crew" }),
      listAttachmentsForComment: () => [],
      recordParentNotificationFailure: (_id: string, error: string) =>
        (row = { ...row, lastError: error }),
      recordParentNotificationDelivered: (_id: string, target: string) =>
        (row = { ...row, state: "delivered", targetThreadId: target }),
    };
    const bb = {
      log: { warn: () => {} },
      sdk: {
        threads: {
          get: async () => {
            gets += 1;
            if (gets === 1) return blocked;
            return { parentThreadId: "thr_parent", archivedAt: null, deletedAt: null };
          },
          send: async (input: unknown) => {
            sends.push(input);
          },
        },
      },
    };
    const deliver = () =>
      deliverParentNotification(
        bb as unknown as Parameters<typeof deliverParentNotification>[0],
        store as unknown as Parameters<typeof deliverParentNotification>[1],
        "comment",
      );

    const first = deliver();
    await vi.advanceTimersByTimeAsync(30_000);
    await first;
    expect(sends).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(30_000);
    await deliver();
    expect(sends).toHaveLength(1);
    expect(row.state).toBe("delivered");

    release({ parentThreadId: "thr_parent", archivedAt: null, deletedAt: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(sends).toHaveLength(1);
  });
});
