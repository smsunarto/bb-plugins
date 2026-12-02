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
// Round 2: lines were staged only with the feed loaded, matched by their words, and dropped by a
// timer. Each line now carries the id the server gives its row, whatever the feed is doing.
vi.mock("../../shell/routes.js", () => ({ useTasksNavigation: () => ({ go() {} }) }));
vi.mock("../../editor/tasks-editor.js", () => ({ TasksEditor: () => null }));
vi.mock("../detail/threads.js", () => ({ ThreadsSection: () => null }));
vi.mock("../detail/rail.js", () => ({
  PropertiesRail: ({ task, onUpdate }: { task: Task; onUpdate(input: object): void }) => (
    <button onClick={() => onUpdate({ status: task.status === "done" ? "todo" : "done" })}>
      {task.status}
    </button>
  ),
}));
const { DetailView } = await import("../detail/index.js");

const task = makeTask({ key: "TSK-1", title: "Pick a status", status: "todo" });
const DONE_LINE = "Status changed to Done by You";
const TODO_LINE = "Status changed to Todo by You";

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

interface Write {
  input: { status: Task["status"]; activityIds?: string[] };
  settle(): void;
  fail(error: Error): void;
}

/** A server that answers each write when told to, writing its line under the id it was given. */
function fakeServer() {
  const writes: Write[] = [];
  let current: Task = task;
  const update = (input: Write["input"]) =>
    new Promise((resolve, reject) => {
      writes.push({
        input,
        settle() {
          current = { ...current, status: input.status, updatedAt: new Date().toISOString() };
          resolve({ ok: true, task: current, activityIds: input.activityIds ?? [] });
        },
        fail: reject,
      });
    });
  return { writes, update };
}

let comments: DisplayComment[] | Promise<{ comments: DisplayComment[] }> = [];

function mount(update: (input: never) => Promise<unknown>) {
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
        listComments: () => (Array.isArray(comments) ? { comments } : comments),
        updateTask: update,
      } as never,
    },
  );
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

function pending(slot: ReturnType<typeof mount>) {
  return slot.container.querySelectorAll("[data-pending-activity]").length;
}

it("shows an edit's line at once, and the server's row takes its place as the same element", async () => {
  comments = [systemRow("01HZZZZZZZZZZZZZZZZZZZZZC1", TODO_LINE)];
  const server = fakeServer();
  const slot = mount(server.update as never);
  await waitFor(() => expect(lines(slot)).toHaveLength(1));
  fireEvent.click(await slot.findByRole("button", { name: "todo" }));
  // On screen at once, while the write is still on its way.
  await waitFor(() => expect(lines(slot)).toHaveLength(2));
  expect(lines(slot)[1]).toContain(DONE_LINE);
  const line = slot.container.querySelector("[data-pending-activity]")!;

  const [write] = server.writes;
  expect(write?.input.activityIds).toHaveLength(1);
  await act(async () => write!.settle());
  expect(lines(slot)).toHaveLength(2);
  comments = [...comments, systemRow(write!.input.activityIds![0]!, DONE_LINE)];
  await slot.emitRealtime("comments:changed", { taskId: task.id });
  await waitFor(() => expect(pending(slot)).toBe(0));
  // The server's row stands where the edit's did: one line, the same element.
  expect(lines(slot)).toHaveLength(2);
  expect(slot.container.querySelectorAll("[data-activity-line]")[1]).toBe(line);
});

it("shows the line while the activity is still loading, and keeps it until its row arrives", async () => {
  let answerFeed: (read: { comments: DisplayComment[] }) => void = () => {};
  comments = new Promise((resolve) => (answerFeed = resolve));
  const server = fakeServer();
  const slot = mount(server.update as never);
  fireEvent.click(await slot.findByRole("button", { name: "todo" }));
  await waitFor(() => expect(lines(slot)).toEqual([expect.stringContaining(DONE_LINE)]));
  await act(async () => server.writes[0]!.settle());
  // Confirmed, the feed still outstanding: the line stays.
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(pending(slot)).toBe(1);

  const id = server.writes[0]!.input.activityIds![0]!;
  await act(async () => answerFeed({ comments: [systemRow(id, DONE_LINE)] }));
  await waitFor(() => expect(pending(slot)).toBe(0));
  expect(lines(slot)).toEqual([expect.stringContaining(DONE_LINE)]);
});

it("reconciles Done → Todo → Done one write at a time, though two lines say the same", async () => {
  comments = [];
  const server = fakeServer();
  const slot = mount(server.update as never);
  const toggle = async (name: string) => {
    fireEvent.click(await slot.findByRole("button", { name }));
    await waitFor(() => expect(server.writes.length).toBeGreaterThan(0));
  };
  await toggle("todo");
  await act(async () => server.writes[0]!.settle());
  await toggle("done");
  await waitFor(() => expect(server.writes).toHaveLength(2));
  await act(async () => server.writes[1]!.settle());
  await toggle("todo");
  await waitFor(() => expect(server.writes).toHaveLength(3));
  await act(async () => server.writes[2]!.settle());
  await waitFor(() => expect(lines(slot)).toHaveLength(3));
  const ids = server.writes.map((write) => write.input.activityIds![0]!);
  expect(new Set(ids).size).toBe(3);

  // Only the first Done's row is in: the second Done still stands, as do the other two.
  comments = [systemRow(ids[0]!, DONE_LINE)];
  await slot.emitRealtime("comments:changed", { taskId: task.id });
  await waitFor(() => expect(pending(slot)).toBe(2));
  expect(lines(slot)).toHaveLength(3);

  comments = [
    systemRow(ids[0]!, DONE_LINE),
    systemRow(ids[1]!, TODO_LINE),
    systemRow(ids[2]!, DONE_LINE),
  ];
  await slot.emitRealtime("comments:changed", { taskId: task.id });
  await waitFor(() => expect(pending(slot)).toBe(0));
  expect(lines(slot)).toHaveLength(3);
});

it("drops the line when the server refuses the edit", async () => {
  const server = fakeServer();
  const slot = mount(server.update as never);
  fireEvent.click(await slot.findByRole("button", { name: "todo" }));
  await waitFor(() => expect(pending(slot)).toBe(1));
  await act(async () => server.writes[0]!.fail(new Error("offline")));
  await waitFor(() => expect(pending(slot)).toBe(0));
});
