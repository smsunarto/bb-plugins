// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import {
  loadPluginApp,
  renderSlot,
  type PluginRpcTestHandlers,
} from "@get-bb/plugin-sdk/testing/app";
import { createStore, registerTasksApi } from "../../api";
import { tasksRpcContract, type TasksRpcContract } from "../../shared/contract";

const app = await loadPluginApp(() => import("../../app"));

const disposers: (() => Promise<void>)[] = [];

afterEach(async () => {
  cleanup();
  for (const dispose of disposers.splice(0)) await dispose();
});

type Rpc = PluginRpcTestHandlers<TasksRpcContract>;

function setup(count: number) {
  const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
  disposers.push(() => harness.dispose());
  const store = createStore(bb);
  registerTasksApi(bb, store);
  const project = store.tasks.createProject({ name: "Review", prefix: "REV", color: "blue" });
  for (let number = 1; number <= count; number += 1) {
    store.tasks.createTask({ projectId: project.id, title: `Task ${number}`, status: "todo" });
  }
  const rpc = Object.fromEntries(
    Object.entries(tasksRpcContract).map(([method, contract]) => [
      method,
      async (input: unknown) => contract.output.parse(await harness.callRpc(method, input)),
    ]),
  ) as Rpc;
  const task = (key: string) => store.tasks.listTasks({}).find((task) => task.key === key)!;
  return { rpc, task, store, project, harness };
}

function gate() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}

type Slot = ReturnType<typeof renderSlot>;

async function setPriorityHigh(slot: Slot, key: string) {
  fireEvent.keyDown(await slot.findByRole("button", { name: new RegExp(`Open ${key}`) }), {
    key: "p",
  });
  fireEvent.click(await slot.findByRole("menuitem", { name: /^High/ }));
}

async function setAllDone(slot: Slot) {
  for (const checkbox of slot.getAllByRole("checkbox", { name: /Select REV-/ })) {
    fireEvent.click(checkbox);
  }
  fireEvent.keyDown(slot.getByRole("button", { name: "Set status" }), { key: "ArrowDown" });
  fireEvent.click(await slot.findByRole("menuitem", { name: "Done" }));
}

it("applies a bulk status over an earlier priority edit still in flight", async () => {
  const { rpc, task } = setup(2);
  const priority = gate();
  let prioritySent = false;
  const handlers: Rpc = {
    ...rpc,
    updateTask: async (input) => {
      if (input.priority !== undefined) {
        prioritySent = true;
        await priority.opened;
      }
      return rpc.updateTask(input);
    },
  };
  const slot = renderSlot(app.navPanels[0]!, { subPath: "all" }, { rpc: handlers });
  try {
    await setPriorityHigh(slot, "REV-1");
    await waitFor(() => expect(prioritySent).toBe(true));
    await setAllDone(slot);
    await waitFor(() => expect(task("REV-2").status).toBe("done"));
  } finally {
    priority.open();
  }
  await waitFor(() => expect(task("REV-1")).toMatchObject({ status: "done", priority: "high" }));
  expect(slot.queryByText(/Skipped because/)).toBeNull();
});

it("applies a queued bulk status after an earlier edit settles before its turn", async () => {
  const { rpc, task } = setup(6);
  const priority = gate();
  const batch = gate();
  let prioritySent = false;
  let statusWrites = 0;
  const handlers: Rpc = {
    ...rpc,
    updateTask: async (input) => {
      if (input.priority !== undefined) {
        prioritySent = true;
        await priority.opened;
      }
      if (input.status !== undefined) {
        statusWrites += 1;
        await batch.opened;
      }
      return rpc.updateTask(input);
    },
  };
  const slot = renderSlot(app.navPanels[0]!, { subPath: "all" }, { rpc: handlers });
  try {
    // Rows sort by position, so REV-6 waits behind the first four bulk writes.
    await setPriorityHigh(slot, "REV-6");
    await waitFor(() => expect(prioritySent).toBe(true));
    await setAllDone(slot);
    await waitFor(() => expect(statusWrites).toBe(4));
    priority.open();
    await waitFor(() => expect(task("REV-6").priority).toBe("high"));
    // The confirmed write stamps a new updatedAt before REV-6's turn.
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    priority.open();
    batch.open();
  }
  await waitFor(() => expect(task("REV-6")).toMatchObject({ status: "done", priority: "high" }));
  expect(slot.queryByText(/Skipped because/)).toBeNull();
});

it("skips a queued row whose later individual edit was refused and rolled back", async () => {
  const { rpc, task } = setup(6);
  const batch = gate();
  let statusWrites = 0;
  let refused = false;
  const handlers: Rpc = {
    ...rpc,
    updateTask: async (input) => {
      if (input.status === "in_progress") {
        refused = true;
        throw new Error("Status change refused");
      }
      if (input.status !== undefined) {
        statusWrites += 1;
        await batch.opened;
      }
      return rpc.updateTask(input);
    },
  };
  const slot = renderSlot(app.navPanels[0]!, { subPath: "all" }, { rpc: handlers });
  try {
    await slot.findByRole("button", { name: /Open REV-6/ });
    await setAllDone(slot);
    await waitFor(() => expect(statusWrites).toBe(4));
    // The rollback restores the selected value, so only the edit itself marks the change.
    const edited = slot.getByRole("button", { name: /Open REV-6/ });
    edited.focus();
    fireEvent.keyDown(edited, { key: "s" });
    const inProgress = await slot.findByRole("menuitem", { name: /In Progress/ });
    await act(async () => fireEvent.click(inProgress));
    await waitFor(() => expect(refused).toBe(true));
  } finally {
    batch.open();
  }
  await slot.findByText("REV-6: Skipped because the task changed");
  await waitFor(() => expect(task("REV-5").status).toBe("done"));
  expect(task("REV-6").status).toBe("todo");
});

it("applies a queued bulk status after an earlier label edit settles in server order", async () => {
  const { rpc, task, store, project, harness } = setup(6);
  // Labels sort by id on the server, so adding L1 after L2 confirms as [L1, L2].
  const first = store.tasks.createLabel({ projectId: project.id, name: "L1", color: "#ef4444" });
  const second = store.tasks.createLabel({ projectId: project.id, name: "L2", color: "#3b82f6" });
  await harness.callRpc("updateTask", { taskId: task("REV-6").id, labelIds: [second.id] });
  const labelsOf = async (key: string) =>
    (await rpc.getTask({ taskId: task(key).id })).task?.labelIds;
  const labels = gate();
  const batch = gate();
  let labelsSent = false;
  let statusWrites = 0;
  const handlers: Rpc = {
    ...rpc,
    updateTask: async (input) => {
      if (input.labelIds !== undefined) {
        labelsSent = true;
        await labels.opened;
      }
      if (input.status !== undefined) {
        statusWrites += 1;
        await batch.opened;
      }
      return rpc.updateTask(input);
    },
  };
  const slot = renderSlot(app.navPanels[0]!, { subPath: "all" }, { rpc: handlers });
  try {
    fireEvent.keyDown(await slot.findByRole("button", { name: /Open REV-6/ }), { key: "l" });
    fireEvent.click(await slot.findByRole("menuitemcheckbox", { name: "L1" }));
    await waitFor(() => expect(labelsSent).toBe(true));
    fireEvent.keyDown(await slot.findByRole("menu"), { key: "Escape" });
    await setAllDone(slot);
    await waitFor(() => expect(statusWrites).toBe(4));
    labels.open();
    await waitFor(async () => expect(await labelsOf("REV-6")).toEqual([first.id, second.id]));
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    labels.open();
    batch.open();
  }
  await waitFor(() => expect(task("REV-6").status).toBe("done"));
  expect(await labelsOf("REV-6")).toEqual([first.id, second.id]);
  expect(slot.queryByText(/Skipped because/)).toBeNull();
});

it("applies a queued bulk status after an earlier edit is refused and rolls back", async () => {
  const { rpc, task } = setup(6);
  const priority = gate();
  const batch = gate();
  let prioritySent = false;
  let statusWrites = 0;
  const handlers: Rpc = {
    ...rpc,
    updateTask: async (input) => {
      if (input.priority !== undefined) {
        prioritySent = true;
        await priority.opened;
        throw new Error("Priority change refused");
      }
      if (input.status !== undefined) {
        statusWrites += 1;
        await batch.opened;
      }
      return rpc.updateTask(input);
    },
  };
  const slot = renderSlot(app.navPanels[0]!, { subPath: "all" }, { rpc: handlers });
  try {
    await setPriorityHigh(slot, "REV-6");
    await waitFor(() => expect(prioritySent).toBe(true));
    await setAllDone(slot);
    await waitFor(() => expect(statusWrites).toBe(4));
    priority.open();
    await slot.findByText(/Priority change refused/);
  } finally {
    priority.open();
    batch.open();
  }
  await waitFor(() => expect(task("REV-6")).toMatchObject({ status: "done", priority: "none" }));
  expect(slot.queryByText(/Skipped because/)).toBeNull();
});
