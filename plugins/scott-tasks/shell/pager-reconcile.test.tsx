// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import {
  loadPluginApp,
  renderSlot,
  type PluginRpcTestHandlers,
} from "@get-bb/plugin-sdk/testing/app";
import { createStore, registerTasksApi } from "../api";
import { tasksRpcContract, type TasksRpcContract } from "../shared/contract";

const app = await loadPluginApp(() => import("../app"));
const Panel = app.navPanels[0]!.component;

const disposers: (() => Promise<void>)[] = [];

afterEach(async () => {
  cleanup();
  for (const dispose of disposers.splice(0)) await dispose();
});

type Rpc = PluginRpcTestHandlers<TasksRpcContract>;

/** The real Tasks API over a fake host, with two tasks in REV and one in OTH. */
function setup() {
  const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
  disposers.push(() => harness.dispose());
  const store = createStore(bb);
  registerTasksApi(bb, store);
  const project = store.tasks.createProject({ name: "Review", prefix: "REV", color: "blue" });
  const other = store.tasks.createProject({ name: "Other", prefix: "OTH", color: "green" });
  const first = store.tasks.createTask({ projectId: project.id, title: "First", status: "todo" });
  const second = store.tasks.createTask({ projectId: project.id, title: "Second", status: "todo" });
  const third = store.tasks.createTask({ projectId: other.id, title: "Third", status: "todo" });
  const rpc = Object.fromEntries(
    Object.entries(tasksRpcContract).map(([method, contract]) => [
      method,
      async (input: unknown) => contract.output.parse(await harness.callRpc(method, input)),
    ]),
  ) as Rpc;
  return { harness, store, project, other, first, second, third, rpc };
}

/** Open REV-1 from All tasks so the pager remembers the list's three rows. */
async function openFirst(rpc: Rpc) {
  const slot = renderSlot(app.navPanels[0]!, { subPath: "all" }, { rpc });
  await slot.behavior.setRealtimeConnectionState("connected");
  fireEvent.click(await slot.findByRole("button", { name: /Open REV-1/ }));
  slot.lifecycle.rerender(<Panel subPath="task/REV-1" />);
  await slot.findByText("1 / 3");
  return slot;
}

function nextButton(slot: Awaited<ReturnType<typeof openFirst>>) {
  return slot.getByRole("button", { name: "Next task" }) as HTMLButtonElement;
}

/** Calls that read remembered rows back by id, as the pager's reconcile does. */
function countIdReads(rpc: Rpc) {
  const reads: unknown[] = [];
  const wrapped: Rpc = {
    ...rpc,
    listTasks: async (input) => {
      if (input.taskIds !== undefined) reads.push(input.taskIds);
      return rpc.listTasks(input);
    },
  };
  return { reads, rpc: wrapped };
}

it("drops a sibling deleted while disconnected once the connection recovers", async () => {
  const { harness, rpc, second } = setup();
  const slot = await openFirst(rpc);
  await slot.behavior.setRealtimeConnectionState("reconnecting");
  // No signal reaches the panel while it is disconnected.
  await harness.callRpc("deleteTask", { taskId: second.id });
  await slot.behavior.setRealtimeConnectionState("connected");
  await slot.findByText("1 / 2");
  fireEvent.click(nextButton(slot));
  expect(slot.navigateCalls.at(-1)).toMatchObject({ options: { subPath: "task/OTH-1" } });
});

it("drops a sibling deleted without a signal when the user refreshes", async () => {
  const { harness, rpc, second } = setup();
  const slot = await openFirst(rpc);
  await harness.callRpc("deleteTask", { taskId: second.id });
  fireEvent.click(slot.getByRole("button", { name: "Refresh tasks" }));
  await slot.findByText("1 / 2");
});

it("drops the rows of a force-deleted project", async () => {
  const { harness, rpc, other } = setup();
  const slot = await openFirst(rpc);
  await harness.callRpc("deleteProject", { projectId: other.id, force: true });
  for (const signal of harness.realtimeSignals) {
    await slot.emitRealtime(signal.channel, signal.payload);
  }
  await slot.findByText("1 / 2");
  fireEvent.click(nextButton(slot));
  slot.lifecycle.rerender(<Panel subPath="task/REV-2" />);
  await slot.findByText("2 / 2");
  expect(nextButton(slot).disabled).toBe(true);
});

it("follows a sibling's new key after a project-wide change", async () => {
  const { harness, rpc, other, second } = setup();
  const slot = await openFirst(rpc);
  await harness.callRpc("moveTaskToProject", { taskId: second.id, projectId: other.id });
  // Only the project-wide signal, so the new key can come from the reconcile alone.
  await slot.emitRealtime("projects:changed", { projectId: other.id, taskKeysChanged: true });
  await waitFor(() => {
    fireEvent.click(nextButton(slot));
    expect(slot.navigateCalls.at(-1)).toMatchObject({ options: { subPath: "task/OTH-2" } });
  });
});

it("reads remembered rows only for changes that may delete or re-key tasks", async () => {
  const { harness, store, project, other, second, rpc: base } = setup();
  const counted = countIdReads(base);
  const { reads } = counted;
  let patched = 0;
  let projectReads = 0;
  const rpc: Rpc = {
    ...counted.rpc,
    getTask: async (input) => {
      patched += 1;
      return counted.rpc.getTask(input);
    },
    listProjects: async (input) => {
      projectReads += 1;
      return counted.rpc.listProjects(input);
    },
  };
  const label = store.tasks.createLabel({ projectId: project.id, name: "L1", color: "#ef4444" });
  const slot = await openFirst(rpc);
  let replayed = harness.realtimeSignals.length;
  const replay = async () => {
    for (const signal of harness.realtimeSignals.slice(replayed)) {
      await slot.emitRealtime(signal.channel, signal.payload);
    }
    replayed = harness.realtimeSignals.length;
  };
  await slot.emitRealtime("tasks:changed", { taskId: second.id, projectId: project.id });
  await waitFor(() => expect(patched).toBe(1));
  // Label and colour edits rename nothing, so the project re-read is the only read.
  const before = projectReads;
  await harness.callRpc("updateLabel", { labelId: label.id, color: "#3b82f6" });
  await harness.callRpc("updateProject", { projectId: project.id, color: "red" });
  await replay();
  await waitFor(() => expect(projectReads).toBeGreaterThan(before));
  expect(reads).toEqual([]);
  await harness.callRpc("deleteProject", { projectId: other.id, force: true });
  await replay();
  await slot.findByText("1 / 2");
  expect(reads).toHaveLength(1);
  expect(reads[0]).toHaveLength(3);
});

it("keeps a newer key written while the reconcile read was in flight", async () => {
  const { harness, rpc, project, other, second } = setup();
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let idReads = 0;
  const holding: Rpc = {
    ...rpc,
    listTasks: async (input) => {
      if (input.taskIds === undefined) return rpc.listTasks(input);
      idReads += 1;
      // Answer as of the call, then hold the answer.
      const page = await rpc.listTasks(input);
      await held;
      return page;
    },
  };
  const slot = await openFirst(holding);
  const refresh = () => slot.getByRole("button", { name: "Refresh tasks" });
  try {
    await harness.callRpc("moveTaskToProject", { taskId: second.id, projectId: other.id });
    fireEvent.click(refresh());
    await waitFor(() => expect(idReads).toBe(1));
    // The read now holds OTH-2; a later move back lands first, as a named signal.
    const movedAt = Date.parse((await rpc.getTask({ taskId: second.id })).task!.updatedAt);
    await waitFor(() => expect(Date.now()).toBeGreaterThan(movedAt));
    await harness.callRpc("moveTaskToProject", { taskId: second.id, projectId: project.id });
    await slot.emitRealtime("tasks:changed", { taskId: second.id, projectId: project.id });
    await waitFor(() => {
      fireEvent.click(nextButton(slot));
      expect(slot.navigateCalls.at(-1)).toMatchObject({ options: { subPath: "task/REV-3" } });
    });
  } finally {
    release();
  }
  // Refresh stays busy until the reconcile has applied its read.
  await waitFor(() => expect(refresh().getAttribute("aria-busy")).toBe("false"));
  expect(idReads).toBe(1);
  fireEvent.click(nextButton(slot));
  expect(slot.navigateCalls.at(-1)).toMatchObject({ options: { subPath: "task/REV-3" } });
});

it("keeps the pager when the reconcile read fails and reconciles on the next refresh", async () => {
  const { harness, rpc, second } = setup();
  let idReads = 0;
  let failReads = true;
  const failing: Rpc = {
    ...rpc,
    listTasks: async (input) => {
      if (input.taskIds !== undefined) {
        idReads += 1;
        if (failReads) throw new Error("Tasks are temporarily unavailable");
      }
      return rpc.listTasks(input);
    },
  };
  const slot = await openFirst(failing);
  const refresh = () => slot.getByRole("button", { name: "Refresh tasks" });
  await harness.callRpc("deleteTask", { taskId: second.id });
  fireEvent.click(refresh());
  await waitFor(() => expect(idReads).toBe(1));
  await waitFor(() => expect(refresh().getAttribute("aria-busy")).toBe("false"));
  // The failed read leaves the remembered rows, deleted sibling included.
  expect(slot.getByText("1 / 3")).toBeDefined();
  failReads = false;
  fireEvent.click(refresh());
  await slot.findByText("1 / 2");
  expect(idReads).toBe(2);
});

it("keeps Refresh busy until a reconcile queued behind another read finishes", async () => {
  const { harness, rpc, other, second } = setup();
  const releases: (() => void)[] = [];
  let idReads = 0;
  const holding: Rpc = {
    ...rpc,
    listTasks: async (input) => {
      if (input.taskIds === undefined) return rpc.listTasks(input);
      idReads += 1;
      // Answer as of the call, then hold the answer.
      const page = await rpc.listTasks(input);
      await new Promise<void>((resolve) => releases.push(resolve));
      return page;
    },
  };
  const slot = await openFirst(holding);
  const refresh = () => slot.getByRole("button", { name: "Refresh tasks" });
  try {
    await slot.emitRealtime("projects:changed", { projectId: other.id, taskKeysChanged: true });
    await waitFor(() => expect(idReads).toBe(1));
    // Deleted after the first read began, with no signal: only a second read sees it.
    await harness.callRpc("deleteTask", { taskId: second.id });
    fireEvent.click(refresh());
    await act(async () => releases.shift()!());
    await waitFor(() => expect(idReads).toBe(2));
    expect(refresh().getAttribute("aria-busy")).toBe("true");
    expect(slot.getByText("1 / 3")).toBeDefined();
    await act(async () => releases.shift()!());
    await waitFor(() => expect(refresh().getAttribute("aria-busy")).toBe("false"));
    expect(slot.getByText("1 / 2")).toBeDefined();
  } finally {
    for (const release of releases.splice(0)) release();
  }
});

it("pages at once while the reconcile read is in flight", async () => {
  const { rpc } = setup();
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let idReads = 0;
  const holding: Rpc = {
    ...rpc,
    listTasks: async (input) => {
      if (input.taskIds !== undefined) {
        idReads += 1;
        await held;
      }
      return rpc.listTasks(input);
    },
  };
  const slot = await openFirst(holding);
  try {
    fireEvent.click(slot.getByRole("button", { name: "Refresh tasks" }));
    await waitFor(() => expect(idReads).toBe(1));
    fireEvent.click(nextButton(slot));
    expect(slot.navigateCalls.at(-1)).toMatchObject({ options: { subPath: "task/REV-2" } });
  } finally {
    release();
  }
});

it("keeps a re-keying flag when a plain signal for the same project lands in its batch", async () => {
  const { rpc: base, other } = setup();
  const { reads, rpc } = countIdReads(base);
  const slot = await openFirst(rpc);
  expect(reads).toEqual([]);
  // Fired together, so both coalesce into one batch; the later, unflagged one must not clear it.
  await Promise.all([
    slot.emitRealtime("projects:changed", { projectId: other.id, taskKeysChanged: true }),
    slot.emitRealtime("projects:changed", { projectId: other.id }),
  ]);
  await waitFor(() => expect(reads).toHaveLength(1));
});
