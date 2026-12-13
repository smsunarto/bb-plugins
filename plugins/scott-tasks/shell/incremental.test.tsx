// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { makeTask, rpcInput } from "../test-fixtures.js";
import type { Task } from "../shared/contract.js";
import * as filterBar from "../views/list/filter-bar.js";
import * as menus from "../views/list/property-menus.js";

if (!window.matchMedia) {
  window.matchMedia = (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  });
}

const app = await loadPluginApp(() => import("../app"));

const PROJECT_ID = "01HZZZZZZZZZZZZZZZZZZZZZP1";

const project = {
  id: PROJECT_ID,
  name: "Tasks Plugin",
  prefix: "TSK",
  nextTaskNumber: 5,
  color: "blue",
  folderId: null,
  linkedBbProjectId: null,
  createdAt: "2026-07-15T00:00:00.000Z",
};

function task(key: string, status: Task["status"], position: number) {
  return makeTask({
    id: `01HZZZZZZZZZZZZZZZZZZZZ${key.replace("-", "")}`,
    projectId: PROJECT_ID,
    number: position,
    key,
    title: `${key} title`,
    status,
    position,
    description: "",
    labelIds: [],
  });
}

interface Counters {
  listTasks: number;
  getTask: string[];
  countTaskAttachments: string[];
}

function trackedRpc(store: Map<string, Task>, counters: Counters, batchGate?: Promise<void>) {
  const handlers = {
    listProjects: () => ({ projects: [project] }),
    listFolders: () => ({ folders: [] }),
    listPresets: () => ({ presets: [] }),
    sidebarSummary: () => ({
      projects: [{ projectId: PROJECT_ID, taskCount: store.size, activeAgentCount: 0 }],
    }),
    listLabels: () => ({ labels: [] }),
    listComments: () => ({ comments: [] }),
    listTaskThreads: () => ({ taskThreads: [] }),
    listActiveTaskThreads: () => ({ taskThreads: [] }),
    getTaskByKey: () => ({ task: null }),
    listTasks: (input: { statuses?: string[]; taskIds?: string[] }) => {
      counters.listTasks += 1;
      if (input.taskIds) {
        const tasks = input.taskIds.flatMap((id) => store.get(id) ?? []);
        return batchGate ? batchGate.then(() => ({ tasks })) : { tasks };
      }
      return {
        tasks: [...store.values()].filter(
          (entry) =>
            input.statuses === undefined ||
            input.statuses.length === 0 ||
            input.statuses.includes(entry.status),
        ),
      };
    },
    getTask: (input: { taskId: string }) => {
      counters.getTask.push(input.taskId);
      return { task: store.get(input.taskId) ?? null };
    },
    countTaskAttachments: (input: { taskIds: string[] }) => {
      counters.countTaskAttachments.push(...input.taskIds);
      return { counts: input.taskIds.map((taskId) => ({ taskId, count: 0 })) };
    },
  };
  return handlers as never;
}

function seed(...tasks: Task[]) {
  return new Map(tasks.map((entry) => [entry.id, entry]));
}

function counters(): Counters {
  return { listTasks: 0, getTask: [], countTaskAttachments: [] };
}

beforeEach(() => window.localStorage.clear());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("incremental task list updates", () => {
  it("skips the healthy list on comments and only redraws a row when its progress changes", async () => {
    const parent = { ...task("TSK-1", "todo", 1), title: "Parent" };
    const child = { ...task("TSK-2", "todo", 2), parentTaskId: parent.id };
    const store = seed(parent, child);
    const bar = vi.spyOn(filterBar, "ListFilterBar");
    // Each row renders its own context menu, inside the row's memo boundary.
    const row = vi.spyOn(menus, "TaskContextMenu");
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "all" },
      { rpc: trackedRpc(store, counters()) },
    );
    await slot.findByText("0/1");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await flushBatch();
    bar.mockClear();
    row.mockClear();
    await slot.emitRealtime("comments:changed", { taskId: parent.id });
    await flushBatch();
    expect(bar).not.toHaveBeenCalled();

    const search = slot.getByLabelText("Search tasks");
    for (const value of ["P", "  PAre "]) {
      fireEvent.change(search, { target: { value } });
      expect(slot.getByText("Parent")).toBeTruthy();
      expect(slot.getByText("1 task")).toBeTruthy();
    }
    expect(bar).toHaveBeenCalled();
    expect(row).not.toHaveBeenCalled();
    store.set(child.id, { ...child, status: "done" });
    await slot.emitRealtime("tasks:changed", { taskId: child.id });
    await flushBatch();
    vi.useRealTimers();
    await slot.findByText("1/1");
    expect(row).toHaveBeenCalled();
  });

  it("reads a burst by ID, handles deletion and follows up only the task changed mid-read", async () => {
    const first = task("TSK-1", "todo", 1);
    const second = task("TSK-2", "todo", 2);
    const third = task("TSK-3", "todo", 3);
    const store = seed(first, second, third);
    const gate = readGate();
    const calls = counters();
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "all" },
      { rpc: trackedRpc(store, calls, gate.promise) },
    );
    await slot.findByText(second.title);
    const baseline = calls.listTasks;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    store.delete(second.id);
    await slot.emitRealtime("tasks:changed", { taskId: first.id });
    await slot.emitRealtime("tasks:changed", { taskId: second.id });
    await flushBatch();
    expect(calls.getTask).toEqual([]);
    expect(calls.listTasks).toBe(baseline + 1);
    expect(slot.inspection.rpcCalls).toContainEqual({
      method: "listTasks",
      input: expect.objectContaining({ taskIds: [first.id, second.id] }),
    });
    store.set(first.id, { ...first, title: "Latest" });
    await slot.emitRealtime("tasks:changed", { taskId: first.id });
    await flushBatch();
    expect(calls.getTask).toEqual([]);
    gate.resolve();
    await flushBatch();
    vi.useRealTimers();
    await slot.findByText("Latest");
    expect(slot.queryByText(second.title)).toBeNull();
    expect(slot.getByText(third.title)).toBeTruthy();
    expect(calls.getTask).toEqual([first.id]);
    expect(calls.listTasks).toBe(baseline + 1);
  });

  it("patches one row per burst instead of refetching the list", async () => {
    const first = task("TSK-1", "todo", 1);
    const second = task("TSK-2", "in_progress", 2);
    const store = seed(first, second);
    const calls = counters();
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "all" },
      { rpc: trackedRpc(store, calls) },
    );
    await slot.findByText("TSK-1 title");
    await waitFor(() => expect(calls.listTasks).toBeGreaterThan(0));
    const settled = calls.listTasks;

    store.set(first.id, { ...first, title: "TSK-1 renamed" });
    for (let index = 0; index < 5; index += 1) {
      await slot.emitRealtime("tasks:changed", {
        taskId: first.id,
        projectId: PROJECT_ID,
      });
    }
    await slot.findByText("TSK-1 renamed");
    expect(calls.getTask).toEqual([first.id]);
    expect(calls.listTasks).toBe(settled);
    expect(slot.getByText("TSK-2 title")).toBeDefined();
  });

  it("drops a deleted task without a refetch", async () => {
    const first = task("TSK-1", "todo", 1);
    const second = task("TSK-2", "todo", 2);
    const store = seed(first, second);
    const calls = counters();
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "all" },
      { rpc: trackedRpc(store, calls) },
    );
    await slot.findByText("TSK-2 title");
    await waitFor(() => expect(calls.listTasks).toBeGreaterThan(0));
    const settled = calls.listTasks;

    store.delete(second.id);
    await slot.emitRealtime("tasks:changed", {
      taskId: second.id,
      projectId: PROJECT_ID,
    });
    await waitFor(() => expect(slot.queryByText("TSK-2 title")).toBeNull());
    expect(calls.listTasks).toBe(settled);
  });

  it("falls back to a full refetch when a signal names no task", async () => {
    const first = task("TSK-1", "todo", 1);
    const store = seed(first);
    const calls = counters();
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "all" },
      { rpc: trackedRpc(store, calls) },
    );
    await slot.findByText("TSK-1 title");
    await waitFor(() => expect(calls.listTasks).toBeGreaterThan(0));
    const settled = calls.listTasks;

    store.set(first.id, { ...first, title: "TSK-1 resynced" });
    await slot.emitRealtime("tasks:changed", { projectId: PROJECT_ID });
    await slot.findByText("TSK-1 resynced");
    expect(calls.listTasks).toBeGreaterThan(settled);
    expect(calls.getTask).toEqual([]);
  });
});

describe("task list split load", () => {
  it("paints open tasks while closed tasks are still arriving", async () => {
    const open = task("TSK-1", "todo", 1);
    const closed = task("TSK-2", "done", 2);
    const store = seed(open, closed);
    const rpc = trackedRpc(store, counters()) as Record<string, (input: never) => unknown>;
    const listTasks = rpc.listTasks!;
    let releaseClosed = () => {};
    const closedReleased = new Promise<void>((resolve) => {
      releaseClosed = resolve;
    });
    rpc.listTasks = async (input: { statuses?: string[] }) => {
      if (input.statuses?.includes("done")) await closedReleased;
      return listTasks(input as never);
    };
    const slot = renderSlot(app.navPanels[0]!, { subPath: "all" }, { rpc: rpc as never });
    await slot.findByText("TSK-1 title");
    expect(slot.queryByText("TSK-2 title")).toBeNull();

    releaseClosed();
    await slot.findByText("TSK-2 title");
    expect(slot.getByText("TSK-1 title")).toBeDefined();
  });
});

describe("task list load failures", () => {
  it("keeps the error when open tasks arrive after closed tasks failed", async () => {
    const open = task("TSK-1", "todo", 1);
    const store = seed(open);
    const rpc = trackedRpc(store, counters()) as Record<string, (input: never) => unknown>;
    const listTasks = rpc.listTasks!;
    rpc.listTasks = async (input: { statuses?: string[] }) => {
      if (input.statuses?.includes("done")) throw new Error("closed tasks unavailable");
      await new Promise((resolve) => setTimeout(resolve, 50));
      return listTasks(input as never);
    };
    const slot = renderSlot(app.navPanels[0]!, { subPath: "all" }, { rpc: rpc as never });
    await slot.findByText("closed tasks unavailable");
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(slot.getByText("closed tasks unavailable")).toBeDefined();
    expect(slot.queryByText("TSK-1 title")).toBeNull();
  });

  it("refetches on a task signal after the initial load failed", async () => {
    const first = task("TSK-1", "todo", 1);
    const store = seed(first);
    const rpc = trackedRpc(store, counters()) as Record<string, (input: never) => unknown>;
    const listTasks = rpc.listTasks!;
    let healthy = false;
    rpc.listTasks = (input) => {
      if (!healthy) throw new Error("tasks unavailable");
      return listTasks(input);
    };
    const slot = renderSlot(app.navPanels[0]!, { subPath: "all" }, { rpc: rpc as never });
    await slot.findByText("tasks unavailable");

    healthy = true;
    await slot.emitRealtime("tasks:changed", {
      taskId: first.id,
      projectId: PROJECT_ID,
    });
    await slot.findByText("TSK-1 title");
  });
});

describe("incremental board updates", () => {
  it("re-reads only the changed card", async () => {
    const first = task("TSK-1", "todo", 1);
    const second = task("TSK-2", "done", 2);
    const store = seed(first, second);
    const calls = counters();
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: `${PROJECT_ID}?view=board` },
      { rpc: trackedRpc(store, calls) },
    );
    await slot.findByText("TSK-2 title");
    const settledList = calls.listTasks;
    const settledAttachments = calls.countTaskAttachments.length;

    store.set(first.id, {
      ...first,
      status: "in_review",
      title: "TSK-1 moved",
    });
    await slot.emitRealtime("tasks:changed", {
      taskId: first.id,
      projectId: PROJECT_ID,
    });
    await slot.findByText("TSK-1 moved");
    expect(calls.getTask).toEqual([first.id]);
    expect(calls.countTaskAttachments.slice(settledAttachments)).toEqual([first.id]);
    expect(calls.listTasks).toBe(settledList);
  });

  it("counts a card's attachments again on its next signal after the count failed", async () => {
    const first = task("TSK-1", "todo", 1);
    const store = seed(first);
    const calls = counters();
    const rpc = trackedRpc(store, calls) as Record<string, (input: never) => unknown>;
    const countTaskAttachments = rpc.countTaskAttachments!;
    let countsUp = false;
    rpc.countTaskAttachments = (input) => {
      if (!countsUp) throw new Error("attachments offline");
      return countTaskAttachments(input);
    };
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: `${PROJECT_ID}?view=board` },
      { rpc: rpc as never },
    );
    await slot.findByText("TSK-1 title");
    await waitFor(() =>
      expect(slot.rpcCalls.some((call) => call.method === "countTaskAttachments")).toBe(true),
    );

    countsUp = true;
    await slot.emitRealtime("tasks:changed", { taskId: first.id, projectId: PROJECT_ID });
    await waitFor(() => expect(calls.countTaskAttachments).toEqual([first.id]));
  });

  it("ignores thread signals for tasks outside the board", async () => {
    const first = task("TSK-1", "todo", 1);
    const store = seed(first);
    const calls = counters();
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: `${PROJECT_ID}?view=board` },
      { rpc: trackedRpc(store, calls) },
    );
    await slot.findByText("TSK-1 title");
    const settledList = calls.listTasks;

    await slot.emitRealtime("threads:changed", {
      taskId: "01HZZZZZZZZZZZZZZZZZZZZOTHER",
      projectId: "01HZZZZZZZZZZZZZZZZZZZZZP9",
    });
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(calls.listTasks).toBe(settledList);
    expect(calls.getTask).toEqual([]);
  });

  it("scopes threads:changed invalidation to affected task thread queries", async () => {
    const taskA = task("TSK-1", "todo", 1);
    const taskB = task("TSK-2", "todo", 2);
    const listTaskThreadsCalls: string[] = [];
    const listTaskThreadsByThreadCalls: string[] = [];
    const linkA = {
      id: "01HZZZZZZZZZZZZZZZZZZZZZH1",
      taskId: taskA.id,
      threadId: "thr_for_a",
      presetName: "Default",
      title: "Worker A",
      liveStatus: "working" as const,
      attachedAt: "2026-07-15T00:00:00.000Z",
      updatedAt: "2026-07-15T00:00:00.000Z",
    };
    const linkB = {
      id: "01HZZZZZZZZZZZZZZZZZZZZZH2",
      taskId: taskB.id,
      threadId: "thr_for_b",
      presetName: "Default",
      title: "Worker B",
      liveStatus: "working" as const,
      attachedAt: "2026-07-15T00:00:00.000Z",
      updatedAt: "2026-07-15T00:00:00.000Z",
    };

    const headerSlot = app.threadHeaderRows.find((entry) => entry.id === "linked-task")!;
    const rpc = {
      listTasks: () => ({ tasks: [taskA, taskB] }),
      listTaskThreads: (input: unknown) => {
        const { taskId } = rpcInput(input);
        listTaskThreadsCalls.push(String(taskId));
        return { taskThreads: taskId === taskA.id ? [linkA] : [linkB] };
      },
      listTaskThreadsByThread: (input: unknown) => {
        const { threadId } = rpcInput(input);
        listTaskThreadsByThreadCalls.push(String(threadId));
        return { taskThreads: threadId === "thr_for_a" ? [linkA] : [linkB] };
      },
      sidebarSummary: () => ({ projects: [] }),
    };

    const slotA = renderSlot(
      headerSlot,
      { threadId: "thr_for_a", projectId: "proj_1", environment: null },
      { rpc },
    );
    const slotB = renderSlot(
      headerSlot,
      { threadId: "thr_for_b", projectId: "proj_1", environment: null },
      { rpc },
    );

    await waitFor(() => {
      expect(listTaskThreadsCalls).toContain(taskA.id);
      expect(listTaskThreadsCalls).toContain(taskB.id);
    });
    listTaskThreadsCalls.length = 0;
    listTaskThreadsByThreadCalls.length = 0;

    await slotA.emitRealtime("threads:changed", { taskId: taskA.id });

    await waitFor(() => {
      expect(listTaskThreadsCalls).toEqual([taskA.id]);
      expect(listTaskThreadsByThreadCalls).toEqual(["thr_for_a"]);
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(listTaskThreadsCalls).toEqual([taskA.id]);
    expect(listTaskThreadsByThreadCalls).toEqual(["thr_for_a"]);

    slotA.unmount();
    slotB.unmount();
  });
});

function readGate() {
  let resolve!: () => void;
  const promise = new Promise<void>((release) => {
    resolve = release;
  });
  return { promise, resolve };
}

async function flushBatch() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(50);
  });
}

describe("overlapping task read recovery", () => {
  it.each([
    "single failure",
    "overlap success",
    "overlap failure",
    "continuous updates",
    "reconnect",
  ])("renders current data after %s", async (mode) => {
    const first = task("TSK-1", "todo", 1);
    const latest = { ...first, title: "Current title", updatedAt: "2027-01-01T00:00:00.000Z" };
    const store = seed(first);
    const calls = counters();
    const rpc = trackedRpc(store, calls) as Record<string, (input: never) => unknown>;
    const gates = Array.from({ length: 4 }, readGate);
    let reads = 0;
    rpc.getTask = async () => {
      const index = reads++;
      if (mode === "single failure") throw new Error("read failed");
      if (index === 0 || (mode === "continuous updates" && index < 4)) {
        await gates[index]!.promise;
        return { task: first };
      }
      if (mode === "overlap failure") throw new Error("trailing read failed");
      return { task: store.get(first.id) };
    };
    const slot = renderSlot(app.navPanels[0]!, { subPath: "all" }, { rpc: rpc as never });
    await slot.findByText(first.title);
    const baseline = calls.listTasks;
    // Only control the batching clock after the initial collection has loaded.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const signal = async () => {
      await slot.emitRealtime("tasks:changed", { taskId: first.id, projectId: PROJECT_ID });
      await flushBatch();
    };
    store.set(first.id, latest);
    await signal();
    expect(reads).toBe(1);
    if (mode !== "single failure") {
      if (mode === "reconnect") {
        await slot.behavior.setRealtimeConnectionState("reconnecting");
        await slot.behavior.setRealtimeConnectionState("connected");
        await flushBatch();
      } else {
        await signal();
      }
      const rounds = mode === "continuous updates" ? 4 : 1;
      for (let index = 0; index < rounds; index++) {
        if (index > 0) await signal();
        await act(async () => {
          gates[index]!.resolve();
          await vi.advanceTimersByTimeAsync(50);
        });
      }
      expect(reads).toBe(mode === "reconnect" ? 1 : rounds + 1);
    }
    vi.useRealTimers();
    await slot.findByText(latest.title);
    expect(slot.queryByText(first.title)).toBeNull();
    if (mode.includes("failure") || mode === "reconnect") {
      expect(calls.listTasks).toBeGreaterThan(baseline);
    } else {
      expect(calls.listTasks).toBe(baseline);
    }
  });
});
