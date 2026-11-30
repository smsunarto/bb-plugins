import { afterEach, expect, it, vi } from "vitest";
import { createLiveQueryCollection, eq } from "@tanstack/react-db";
import type { Task } from "../../shared/contract.js";
import { makeTask } from "../../test-fixtures.js";
import { editTask, tasksCollection } from "../../shell/collections.js";
import { setTasksRpc, type TasksRpc } from "../../shell/query.js";
import { useTasksUi } from "../../shell/ui-store.js";
import { PENDING_STATUS_WAIT_MS, runBulkStatusUpdate } from "./bulk-status.js";

const PROJECT_ID = "01HZZZZZZZZZZZZZZZZZZZZZP1";

function setTask(number: number, overrides: Partial<Task> = {}): Task {
  return makeTask({
    id: `01HZZZZZZZZZZZZZZZZZZZZZS${number}`,
    projectId: PROJECT_ID,
    number,
    key: `SET-${number}`,
    position: number,
    ...overrides,
  });
}

interface Update {
  input: { taskId: string; status?: string };
  confirm: () => void;
  refuse: () => void;
}

/** Load the tasks through a fake server whose status writes wait until the test answers them. */
async function serve(tasks: Task[]) {
  const updates: Update[] = [];
  setTasksRpc({
    call: async (method: string, input: unknown) => {
      if (method === "listTasks") return { tasks, nextCursor: null };
      if (method !== "updateTask") throw new Error(`unexpected ${method}`);
      return new Promise((resolve) => {
        const edit = input as Update["input"];
        const task = tasks.find(({ id }) => id === edit.taskId)!;
        updates.push({
          input: edit,
          confirm: () => resolve({ ok: true, task: { ...task, ...edit } }),
          refuse: () => resolve({ ok: false, error: { message: "Status change refused" } }),
        });
      });
    },
  } as unknown as TasksRpc);
  const live = createLiveQueryCollection({
    query: (q) =>
      q.from({ task: tasksCollection }).where(({ task }) => eq(task.projectId, PROJECT_ID)),
    startSync: true,
  });
  await live.preload();
  return { updates, live };
}

function startBulkDone(tasks: Task[]) {
  const errors: string[] = [];
  const run = runBulkStatusUpdate(
    tasks,
    "done",
    () => {},
    (message) => errors.push(message),
  );
  return { errors, run };
}

afterEach(() => {
  vi.useRealTimers();
});

it("ends a bulk status whose row has a status edit that never answers, at the bound", async () => {
  const task = setTask(1);
  const { updates, live } = await serve([task]);
  const stuck = editTask(task.id, { status: "done" }).catch(() => {});
  try {
    await expect.poll(() => updates).toHaveLength(1);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { errors, run } = startBulkDone([task]);
    await vi.advanceTimersByTimeAsync(PENDING_STATUS_WAIT_MS - 1);
    expect(useTasksUi.getState().bulkStatusPending).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(useTasksUi.getState().bulkStatusPending).toBe(false);
    await run;
    // The row still shows its own pending Done, so the bulk writes nothing over it and says so.
    expect(updates).toHaveLength(1);
    expect(errors).toEqual(["SET-1: Still saving; status not changed"]);
  } finally {
    vi.useRealTimers();
    for (const update of updates) update.refuse();
    await stuck;
    await live.cleanup();
  }
});

it("reports a row it leaves while the user's status edits are still saving", async () => {
  // The server has Done; the user sets In Progress, then Done, and both answer after the bound.
  const task = setTask(2, { status: "done" });
  const { updates, live } = await serve([task]);
  const edits = [
    editTask(task.id, { status: "in_progress" }).catch(() => {}),
    editTask(task.id, { status: "done" }).catch(() => {}),
  ];
  try {
    await expect.poll(() => updates).toHaveLength(2);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { errors, run } = startBulkDone([task]);
    await vi.advanceTimersByTimeAsync(PENDING_STATUS_WAIT_MS);
    await run;
    expect(errors).toEqual(["SET-2: Still saving; status not changed"]);
    vi.useRealTimers();
    // The server then confirms In Progress and refuses Done, so the row ends In Progress.
    updates[0]!.confirm();
    updates[1]!.refuse();
    await Promise.all(edits);
    await expect.poll(() => tasksCollection.get(task.id)?.status).toBe("in_progress");
    expect(updates).toHaveLength(2);
  } finally {
    vi.useRealTimers();
    for (const update of updates) update.refuse();
    await Promise.all(edits);
    await live.cleanup();
  }
});

it("bounds the wait on stuck status edits once for the whole run, not per row", async () => {
  // More rows than the bulk runs at once, so a per-row bound would wait twice.
  const tasks = [1, 2, 3, 4, 5].map((number) => setTask(number));
  const { updates, live } = await serve(tasks);
  const stuck = tasks.map((task) => editTask(task.id, { status: "done" }).catch(() => {}));
  try {
    await expect.poll(() => updates).toHaveLength(tasks.length);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { errors, run } = startBulkDone(tasks);
    await vi.advanceTimersByTimeAsync(PENDING_STATUS_WAIT_MS - 1);
    expect(useTasksUi.getState().bulkStatusPending).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(useTasksUi.getState().bulkStatusPending).toBe(false);
    await run;
    expect([...errors].sort()).toEqual(
      tasks.map(({ key }) => `${key}: Still saving; status not changed`),
    );
    expect(updates).toHaveLength(tasks.length);
  } finally {
    vi.useRealTimers();
    for (const update of updates) update.refuse();
    await Promise.all(stuck);
    await live.cleanup();
  }
});
