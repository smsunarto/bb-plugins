// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, expect, it, vi } from "vitest";
import type { DisplayComment, Task } from "../../shared/contract.js";
import { makeTask } from "../../test-fixtures.js";
import { TasksDataRoot } from "../../shell/data-root.js";
import { resetPendingActivityForTest } from "../../shell/pending-activity.js";

// BBP-246 review: after a status pick, the server's activity row landed above the composer a
// round trip later and moved it. The row now shows with the edit, and the server's takes its place.
vi.mock("../../shell/routes.js", () => ({ useTasksNavigation: () => ({ go() {} }) }));
vi.mock("../../editor/tasks-editor.js", () => ({ TasksEditor: () => null }));
vi.mock("../detail/threads.js", () => ({ ThreadsSection: () => null }));
vi.mock("../detail/rail.js", () => ({
  PropertiesRail: ({ task, onUpdate }: { task: Task; onUpdate(input: object): void }) => (
    <button onClick={() => onUpdate({ status: "done" })}>{task.status}</button>
  ),
}));
const { DetailView } = await import("../detail/index.js");

const task = makeTask({ key: "TSK-1", title: "Pick a status", status: "todo" });
const DONE_LINE = "Status changed to Done by You";

function systemRow(id: string, body: string): DisplayComment {
  return {
    id,
    taskId: task.id,
    source: { kind: "system", origin: null },
    authorName: "You",
    body,
    notifiedCount: 0,
    createdAt: "2026-07-16T00:00:00.000Z",
    attachments: [],
  };
}

let comments: DisplayComment[] = [];

function mount(update: () => Promise<unknown>) {
  return renderSlot(
    {
      component: () => (
        <TasksDataRoot>
          <DetailView taskKey={task.key} />
        </TasksDataRoot>
      ),
    },
    {},
    {
      rpc: {
        getTaskByKey: () => ({ task }),
        listProjects: () => ({ projects: [] }),
        listTasks: () => ({ tasks: [] }),
        listLabels: () => ({ labels: [] }),
        listAttachments: () => ({ attachments: [] }),
        listTaskThreads: () => ({ taskThreads: [] }),
        listPresets: () => ({ presets: [] }),
        listComments: () => ({ comments }),
        updateTask: update,
      } as never,
    },
  );
}

function deferred() {
  let settle!: (result: unknown) => void;
  let fail!: (error: Error) => void;
  const promise = new Promise((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });
  return { update: () => promise, settle, fail };
}

afterEach(() => {
  cleanup();
  comments = [];
  resetPendingActivityForTest();
});

function lines(slot: ReturnType<typeof mount>) {
  return [...slot.container.querySelectorAll("[data-activity-line]")].map(
    (line) => line.textContent ?? "",
  );
}

it("shows an edit's activity line with the edit, and the server's row takes its place", async () => {
  comments = [systemRow("01HZZZZZZZZZZZZZZZZZZZZZC1", "Status changed to Todo by You")];
  const write = deferred();
  const slot = mount(write.update);
  await waitFor(() => expect(lines(slot)).toHaveLength(1));
  fireEvent.click(await slot.findByRole("button", { name: "todo" }));
  // On screen at once, while the write is still on its way.
  await waitFor(() => expect(lines(slot)).toHaveLength(2));
  expect(lines(slot)[1]).toContain(DONE_LINE);

  await act(async () =>
    write.settle({
      ok: true,
      task: { ...task, status: "done", updatedAt: "2026-07-16T00:00:01.000Z" },
    }),
  );
  expect(lines(slot)).toHaveLength(2);
  comments = [...comments, systemRow("01HZZZZZZZZZZZZZZZZZZZZZC2", DONE_LINE)];
  await slot.emitRealtime("comments:changed", { taskId: task.id });
  await waitFor(() => expect(slot.container.querySelector("[data-pending-activity]")).toBeNull());
  // The server's row stands where the edit's did: one line, not two.
  expect(lines(slot)).toHaveLength(2);
  expect(lines(slot)[1]).toContain(DONE_LINE);
});

it("drops the line when the server refuses the edit", async () => {
  const write = deferred();
  const slot = mount(write.update);
  fireEvent.click(await slot.findByRole("button", { name: "todo" }));
  await waitFor(() =>
    expect(slot.container.querySelector("[data-pending-activity]")).not.toBeNull(),
  );
  await act(async () => write.fail(new Error("offline")));
  await waitFor(() => expect(slot.container.querySelector("[data-pending-activity]")).toBeNull());
});
