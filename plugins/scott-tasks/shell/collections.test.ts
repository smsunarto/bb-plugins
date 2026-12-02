import { describe, expect, it } from "vitest";
import {
  createLiveQueryCollection,
  eq,
  inArray,
  isNull,
  or,
  type InitialQueryBuilder,
  type QueryBuilder,
  type Context,
} from "@tanstack/react-db";
import { makeTask } from "../test-fixtures.js";
import {
  ACTIVE_THREAD_STATUSES,
  attachmentCountsCollection,
  changedSinceIntent,
  editTask,
  reconcileRememberedTaskRecords,
  rememberTaskRecords,
  settlePendingStatus,
  showsAttachmentCount,
  subscribeToTaskRecords,
  TaskGoneError,
  taskThreadsCollection,
  tasksCollection,
  type TaskIntent,
  writeServerTask,
} from "./collections.js";
import { setTasksRpc, tasksQueryClient, type TasksRpc } from "./query.js";

const PROJECT_ID = "01HZZZZZZZZZZZZZZZZZZZZZP1";
const TASK = makeTask({ id: "01HZZZZZZZZZZZZZZZZZZZZZT1", projectId: PROJECT_ID, key: "TSK-1" });

type Calls = { method: string; input: unknown }[];

function fakeRpc(handlers: Record<string, (input: never) => unknown>): Calls {
  const calls: Calls = [];
  setTasksRpc({
    call: async (method: string, input: unknown) => {
      calls.push({ method, input });
      const handler = handlers[method];
      if (handler === undefined) throw new Error(`unexpected ${method}`);
      return handler(input as never);
    },
  } as unknown as TasksRpc);
  return calls;
}

async function load<TContext extends Context>(
  query: (q: InitialQueryBuilder) => QueryBuilder<TContext>,
) {
  const live = createLiveQueryCollection({ query, startSync: true });
  await live.preload();
  const rows = live.toArray;
  await live.cleanup();
  return rows;
}

describe("tasks collection loads only what a live query names", () => {
  it("pushes project, top-level, status, priority, and label filters into one listTasks read", async () => {
    const match = {
      ...TASK,
      status: "todo" as const,
      priority: "urgent" as const,
      labelIds: ["lbl_2"],
    };
    const calls = fakeRpc({ listTasks: () => ({ tasks: [match], nextCursor: null }) });
    const rows = await load((q) =>
      q
        .from({ task: tasksCollection })
        .where(({ task }) => isNull(task.parentTaskId))
        .where(({ task }) => eq(task.projectId, PROJECT_ID))
        .where(({ task }) => inArray(task.status, ["todo", "in_progress"]))
        .where(({ task }) => inArray(task.priority, ["urgent"]))
        .where(({ task }) => or(inArray("lbl_1", task.labelIds), inArray("lbl_2", task.labelIds))),
    );
    expect(calls).toEqual([
      {
        method: "listTasks",
        input: {
          parentTaskId: null,
          projectId: PROJECT_ID,
          statuses: ["todo", "in_progress"],
          priorities: ["urgent"],
          labelIds: ["lbl_1", "lbl_2"],
          limit: 500,
        },
      },
    ]);
    expect(rows.map((task) => task.id)).toEqual([match.id]);
  });

  it("reads one task by key without listing", async () => {
    const calls = fakeRpc({ getTaskByKey: () => ({ task: TASK }) });
    const rows = await load((q) =>
      q.from({ task: tasksCollection }).where(({ task }) => eq(task.key, "TSK-1")),
    );
    expect(calls).toEqual([
      { method: "getTaskByKey", input: { taskKey: "TSK-1", withRelated: true } },
    ]);
    expect(rows.map((task) => task.title)).toEqual([TASK.title]);
  });

  // BBP-246 review: a card in a message shows one task, so it must not pull a parent's every
  // sub-task and description.
  it("reads a card's task by key alone, without the page's related tasks", async () => {
    const calls = fakeRpc({ getTaskByKey: () => ({ task: TASK, related: [] }) });
    const rows = await load((q) =>
      q.from({ task: tasksCollection }).where(({ task }) => inArray(task.key, ["TSK-1"])),
    );
    expect(calls).toEqual([{ method: "getTaskByKey", input: { taskKey: "TSK-1" } }]);
    expect(rows.map((task) => task.title)).toEqual([TASK.title]);
  });

  it("has a task page's sub-tasks before their own read answers", async () => {
    const parent = makeTask({
      id: "01HZZZZZZZZZZZZZZZZZZZZZR1",
      projectId: PROJECT_ID,
      key: "TSK-9",
    });
    const child = makeTask({
      id: "01HZZZZZZZZZZZZZZZZZZZZZR2",
      projectId: PROJECT_ID,
      key: "TSK-10",
      parentTaskId: parent.id,
    });
    let answerChildren: (page: unknown) => void = () => {};
    const childrenRead = new Promise((resolve) => (answerChildren = resolve));
    fakeRpc({
      getTaskByKey: () => ({ task: parent, related: [child] }),
      listTasks: () => childrenRead,
    });
    const page = createLiveQueryCollection({
      query: (q) => q.from({ task: tasksCollection }).where(({ task }) => eq(task.key, "TSK-9")),
      startSync: true,
    });
    await page.preload();
    const children = createLiveQueryCollection({
      query: (q) =>
        q.from({ task: tasksCollection }).where(({ task }) => eq(task.parentTaskId, parent.id)),
      startSync: true,
    });
    // The sub-task row draws from the task's own read, with the children read still out.
    expect(children.toArray.map((task) => task.key)).toEqual(["TSK-10"]);
    answerChildren({ tasks: [child], nextCursor: null });
    await children.preload();
    expect(children.toArray.map((task) => task.key)).toEqual(["TSK-10"]);
    await children.cleanup();
    await page.cleanup();
  });

  it("needs no read for an empty id set", async () => {
    const calls = fakeRpc({});
    const rows = await load((q) =>
      q.from({ task: tasksCollection }).where(({ task }) => inArray(task.id, [])),
    );
    expect(calls).toEqual([]);
    expect(rows).toEqual([]);
  });

  it("loads children for a set of parentTaskIds without scanning the workspace", async () => {
    const childA = { ...TASK, id: "01HZT_CA", number: 2, key: "TSK-2", parentTaskId: "01HZT_P1" };
    const childB = { ...TASK, id: "01HZT_CB", number: 3, key: "TSK-3", parentTaskId: "01HZT_P2" };
    const calls = fakeRpc({
      listTasks: (input) => {
        const { parentTaskId } = input as { parentTaskId?: string };
        return {
          tasks:
            parentTaskId === "01HZT_P1" ? [childA] : parentTaskId === "01HZT_P2" ? [childB] : [],
          nextCursor: null,
        };
      },
    });
    const rows = await load((q) =>
      q
        .from({ task: tasksCollection })
        .where(({ task }) => inArray(task.parentTaskId, ["01HZT_P1", "01HZT_P2"])),
    );
    expect(calls).toEqual([
      { method: "listTasks", input: { parentTaskId: "01HZT_P1", limit: 500 } },
      { method: "listTasks", input: { parentTaskId: "01HZT_P2", limit: 500 } },
    ]);
    expect(rows.map((row) => row.id)).toEqual([childA.id, childB.id]);
  });

  it("refuses a filter the server cannot apply instead of loading everything", async () => {
    const calls = fakeRpc({ listTasks: () => ({ tasks: [], nextCursor: null }) });
    await expect(
      load((q) => q.from({ task: tasksCollection }).where(({ task }) => eq(task.title, "x"))),
    ).rejects.toThrow(/cannot load/);
    expect(calls).toEqual([]);
  });
});

describe("server task versions", () => {
  it("keeps the newest version when an older read or write response lands late", async () => {
    const original = { ...TASK, title: "Original", updatedAt: "2026-07-15T00:00:00.000Z" };
    fakeRpc({ getTaskByKey: () => ({ task: original }) });
    const live = createLiveQueryCollection({
      query: (q) => q.from({ task: tasksCollection }).where(({ task }) => eq(task.key, "TSK-1")),
      startSync: true,
    });
    await live.preload();

    await writeServerTask({ ...TASK, title: "Second edit", updatedAt: "2026-07-15T00:00:02.000Z" });
    await writeServerTask({ ...TASK, title: "First edit", updatedAt: "2026-07-15T00:00:01.000Z" });
    await writeServerTask({ ...original, title: "Stale read" });
    expect(live.toArray.map((task) => task.title)).toEqual(["Second edit"]);

    // The same version is the same server state, so it still applies.
    await writeServerTask({
      ...TASK,
      title: "Second, reread",
      updatedAt: "2026-07-15T00:00:02.000Z",
    });
    expect(live.toArray.map((task) => task.title)).toEqual(["Second, reread"]);
    await live.cleanup();
  });

  // query-db-collection keeps a direct write over a refetch that started before it.
  it("keeps a confirmed write when a list refetch that started before it lands after it", async () => {
    const before = { ...TASK, title: "Before the edit", updatedAt: "2026-07-15T00:00:00.000Z" };
    let answerRefetch: (() => void) | undefined;
    let reads = 0;
    fakeRpc({
      listTasks: () =>
        answerRefetch === undefined && reads++ === 0
          ? { tasks: [before], nextCursor: null }
          : new Promise((resolve) => {
              answerRefetch = () => resolve({ tasks: [before], nextCursor: null });
            }),
    });
    const live = createLiveQueryCollection({
      query: (q) =>
        q.from({ task: tasksCollection }).where(({ task }) => eq(task.projectId, PROJECT_ID)),
      startSync: true,
    });
    await live.preload();
    expect(live.toArray.map((task) => task.title)).toEqual(["Before the edit"]);

    const refetch = tasksQueryClient.invalidateQueries({ queryKey: ["tasks"] });
    await expect.poll(() => answerRefetch).toBeDefined();
    await writeServerTask({ ...TASK, title: "Edited", updatedAt: "2026-07-16T00:00:00.000Z" });
    answerRefetch!();
    await refetch;
    expect(live.toArray.map((task) => task.title)).toEqual(["Edited"]);
    await live.cleanup();
  });

  it("rejects an edit to a task that is gone instead of throwing", async () => {
    await expect(editTask("01HZZZZZZZZZZZZZZZZZZZZZT9", { title: "x" })).rejects.toBeInstanceOf(
      TaskGoneError,
    );
  });
});

describe("relationship collections", () => {
  it("loads a thread's task links and every live agent link in one read each", async () => {
    const link = {
      id: "01HZZZZZZZZZZZZZZZZZZZZZH1",
      taskId: TASK.id,
      threadId: "thr_worker",
      presetName: "Sonnet",
      title: "Worker",
      liveStatus: "working" as const,
      attachedAt: TASK.createdAt,
      updatedAt: TASK.createdAt,
    };
    const calls = fakeRpc({
      listTaskThreadsByThread: () => ({ taskThreads: [link] }),
      listActiveTaskThreads: () => ({ taskThreads: [link] }),
    });
    await load((q) =>
      q.from({ link: taskThreadsCollection }).where(({ link }) => eq(link.threadId, "thr_worker")),
    );
    await load((q) =>
      q
        .from({ link: taskThreadsCollection })
        .where(({ link }) => inArray(link.liveStatus, [...ACTIVE_THREAD_STATUSES])),
    );
    expect(calls).toEqual([
      { method: "listTaskThreadsByThread", input: { threadId: "thr_worker" } },
      { method: "listActiveTaskThreads", input: undefined },
    ]);
  });

  it("counts attachments for many tasks in one read and tolerates its failure", async () => {
    const calls = fakeRpc({
      countTaskAttachments: () => {
        throw new Error("attachments offline");
      },
    });
    const rows = await load((q) =>
      q
        .from({ count: attachmentCountsCollection })
        .where(({ count }) => inArray(count.taskId, [TASK.id, "01HZZZZZZZZZZZZZZZZZZZZZT2"])),
    );
    expect(calls).toEqual([
      {
        method: "countTaskAttachments",
        input: { taskIds: [TASK.id, "01HZZZZZZZZZZZZZZZZZZZZZT2"] },
      },
    ]);
    expect(rows).toEqual([]);
    // The card still counts as shown, so its next signal counts it again.
    expect(showsAttachmentCount(TASK.id)).toBe(true);
  });

  it("keeps counts already shown when a refetch fails", async () => {
    let up = true;
    fakeRpc({
      countTaskAttachments: () => {
        if (!up) throw new Error("attachments offline");
        return { counts: [{ taskId: TASK.id, count: 2 }] };
      },
    });
    const live = createLiveQueryCollection({
      query: (q) =>
        q
          .from({ count: attachmentCountsCollection })
          .where(({ count }) => inArray(count.taskId, [TASK.id])),
      startSync: true,
    });
    await live.preload();
    expect(live.toArray.map((row) => row.count)).toEqual([2]);
    up = false;
    await tasksQueryClient.invalidateQueries({ queryKey: ["attachmentCounts"] });
    expect(live.toArray.map((row) => row.count)).toEqual([2]);
    await live.cleanup();
  });
});

describe("remembered task records", () => {
  it("reports only deleted and re-keyed rows after one read by id", async () => {
    const kept = makeTask({
      id: "01HZZZZZZZZZZZZZZZZZZZZZT2",
      projectId: PROJECT_ID,
      key: "TSK-2",
    });
    const moved = makeTask({
      id: "01HZZZZZZZZZZZZZZZZZZZZZT3",
      projectId: PROJECT_ID,
      key: "TSK-3",
    });
    const calls = fakeRpc({
      listTasks: () => ({ tasks: [kept, { ...moved, key: "OTH-1" }], nextCursor: null }),
    });
    const heard: [string, string | null][] = [];
    const forget = rememberTaskRecords(() => [
      { id: kept.id, key: kept.key },
      { id: moved.id, key: moved.key },
      { id: TASK.id, key: TASK.key },
    ]);
    const unsubscribe = subscribeToTaskRecords((id, key) => heard.push([id, key]));
    try {
      await reconcileRememberedTaskRecords();
    } finally {
      unsubscribe();
      forget();
    }
    expect(calls.map(({ method }) => method)).toEqual(["listTasks"]);
    expect(heard).toEqual([
      [moved.id, "OTH-1"],
      [TASK.id, null],
    ]);
  });
});

describe("a queued bulk intent", () => {
  // A task this window never edited, so only its fields decide.
  const base = makeTask({ id: "01HZZZZZZZZZZZZZZZZZZZZZT9", labelIds: ["L2"] });
  const shown = { ...base, priority: "urgent" as const, labelIds: ["L2", "L1"] };
  const intent: TaskIntent = {
    shown,
    base,
    pending: [
      { fields: { priority: "high" }, settled: Promise.resolve(), outcome: "confirmed" },
      {
        fields: { priority: "urgent", labelIds: ["L2", "L1"] },
        settled: Promise.resolve(),
        outcome: "confirmed",
      },
    ],
    edits: 0,
  };

  it("counts a remote change to a field that matches neither the shown row nor its base", () => {
    expect(changedSinceIntent(intent, { ...shown, title: "Renamed elsewhere" })).toBe(true);
    expect(changedSinceIntent(intent, { ...base, status: "in_progress" })).toBe(true);
  });

  it("accepts any outcome of the edits pending at the time", () => {
    expect(changedSinceIntent(intent, shown)).toBe(false);
    expect(changedSinceIntent(intent, base)).toBe(false);
    // The first edit confirmed and the later one was refused.
    expect(changedSinceIntent(intent, { ...base, priority: "high" })).toBe(false);
    // The server sorts labels, and stamps a new version and position.
    const confirmed = { ...shown, labelIds: ["L1", "L2"], position: 9, updatedAt: "2026-08-01" };
    expect(changedSinceIntent(intent, confirmed)).toBe(false);
  });
});

describe("settling a row's pending status edits", () => {
  const base = makeTask({ id: "01HZZZZZZZZZZZZZZZZZZZZZT8", status: "todo" });
  const never = new Promise<never>(() => {});
  const refused = Promise.reject(new Error("Status change refused"));
  refused.catch(() => {});
  const expired = Promise.resolve();
  type Pending = TaskIntent["pending"][number];
  const confirmedEdit = (fields: Pending["fields"]): Pending => ({
    fields,
    settled: Promise.resolve(),
    outcome: "confirmed",
  });
  const refusedEdit = (fields: Pending["fields"]): Pending => ({
    fields,
    settled: refused,
    outcome: "refused",
  });
  const stuckEdit = (fields: Pending["fields"]): Pending => ({
    fields,
    settled: never,
    outcome: "pending",
  });
  const intent = (pending: TaskIntent["pending"]): TaskIntent => ({
    shown: { ...base, status: "done" },
    base,
    pending,
    edits: 0,
  });

  it("confirms once every status edit is confirmed, ignoring other edits", async () => {
    const pending = [
      confirmedEdit({ status: "in_progress" }),
      stuckEdit({ title: "Renamed" }),
      confirmedEdit({ status: "done" }),
    ];
    await expect(settlePendingStatus(intent(pending), never)).resolves.toBe("confirmed");
  });

  it("reports a refusal when a status edit was refused, since earlier ones roll back with it", async () => {
    const pending = [refusedEdit({ status: "in_progress" }), refusedEdit({ status: "done" })];
    await expect(settlePendingStatus(intent(pending), never)).resolves.toBe("refused");
  });

  it("reports pending when a status edit is still unanswered at the deadline", async () => {
    const pending = [confirmedEdit({ status: "in_progress" }), stuckEdit({ status: "done" })];
    await expect(settlePendingStatus(intent(pending), expired)).resolves.toBe("pending");
  });

  it("reports edits that settled before an already expired deadline", async () => {
    await expect(
      settlePendingStatus(intent([confirmedEdit({ status: "done" })]), expired),
    ).resolves.toBe("confirmed");
    await expect(
      settlePendingStatus(intent([refusedEdit({ status: "done" })]), expired),
    ).resolves.toBe("refused");
  });

  it("confirms when no status edit is pending", async () => {
    await expect(settlePendingStatus(intent([]), never)).resolves.toBe("confirmed");
  });
});
