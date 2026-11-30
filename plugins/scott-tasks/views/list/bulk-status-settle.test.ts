import { afterEach, expect, it, vi } from "vitest";
import { createLiveQueryCollection, eq } from "@tanstack/react-db";
import { makeTask } from "../../test-fixtures.js";
import { editTask, tasksCollection } from "../../shell/collections.js";
import { setTasksRpc, type TasksRpc } from "../../shell/query.js";
import { useTasksUi } from "../../shell/ui-store.js";
import { PENDING_STATUS_WAIT_MS, runBulkStatusUpdate } from "./bulk-status.js";

const TASK = makeTask({ id: "01HZZZZZZZZZZZZZZZZZZZZZS1", key: "SET-1", status: "todo" });

afterEach(() => {
  vi.useRealTimers();
});

it("ends a bulk status whose row has a status edit that never answers, at the bound", async () => {
  let answer = () => {};
  const updates: unknown[] = [];
  setTasksRpc({
    call: async (method: string, input: unknown) => {
      if (method === "getTaskByKey") return { task: TASK };
      if (method !== "updateTask") throw new Error(`unexpected ${method}`);
      updates.push(input);
      // The server never answers until the test is done with the row.
      return new Promise((resolve) => {
        answer = () => resolve({ ok: false, error: { message: "Status change refused" } });
      });
    },
  } as unknown as TasksRpc);
  const live = createLiveQueryCollection({
    query: (q) => q.from({ task: tasksCollection }).where(({ task }) => eq(task.key, TASK.key)),
    startSync: true,
  });
  await live.preload();
  const stuck = editTask(TASK.id, { status: "done" }).catch(() => {});
  try {
    await expect.poll(() => updates).toHaveLength(1);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const errors: string[] = [];
    const run = runBulkStatusUpdate(
      [TASK],
      "done",
      () => {},
      (message) => errors.push(message),
    );
    await vi.advanceTimersByTimeAsync(PENDING_STATUS_WAIT_MS - 1);
    expect(useTasksUi.getState().bulkStatusPending).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(useTasksUi.getState().bulkStatusPending).toBe(false);
    await run;
    // The row still shows its own pending Done, so the bulk writes nothing over it.
    expect(updates).toHaveLength(1);
    expect(errors).toEqual([]);
  } finally {
    vi.useRealTimers();
    answer();
    await stuck;
    await live.cleanup();
  }
});
