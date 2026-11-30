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
import { editTask, tasksCollection } from "../../shell/collections";
import { useTasksUi } from "../../shell/ui-store";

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

async function setPriority(slot: Slot, key: string, priority: RegExp) {
  fireEvent.keyDown(await slot.findByRole("button", { name: new RegExp(`Open ${key}`) }), {
    key: "p",
  });
  fireEvent.click(await slot.findByRole("menuitem", { name: priority }));
}

async function setPriorityHigh(slot: Slot, key: string) {
  await setPriority(slot, key, /^High/);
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
  const status = gate();
  let labelsSent = false;
  let labelsConfirmed = false;
  let statusSent = false;
  const handlers: Rpc = {
    ...rpc,
    updateTask: async (input) => {
      if (input.labelIds !== undefined) {
        labelsSent = true;
        await labels.opened;
        const result = await rpc.updateTask(input);
        labelsConfirmed = true;
        return result;
      }
      if (input.status !== undefined && !statusSent) {
        statusSent = true;
        await status.opened;
        throw new Error("Status change refused");
      }
      return rpc.updateTask(input);
    },
  };
  const slot = renderSlot(app.navPanels[0]!, { subPath: "all" }, { rpc: handlers });
  try {
    const row = await slot.findByRole("button", { name: /Open REV-6/ });
    fireEvent.keyDown(row, { key: "l" });
    fireEvent.click(await slot.findByRole("menuitemcheckbox", { name: "L1" }));
    await waitFor(() => expect(labelsSent).toBe(true));
    fireEvent.keyDown(await slot.findByRole("menu"), { key: "Escape" });
    // A pending Done holds REV-6's turn until it settles. Confirmed writes reach the row only
    // once nothing persists, so the labels confirm first and the refused Done releases both.
    row.focus();
    fireEvent.keyDown(row, { key: "s" });
    const done = await slot.findByRole("menuitem", { name: /Done/ });
    await act(async () => fireEvent.click(done));
    await waitFor(() => expect(statusSent).toBe(true));
    await setAllDone(slot);
    await waitFor(() => expect(task("REV-5").status).toBe("done"));
    labels.open();
    await waitFor(() => expect(labelsConfirmed).toBe(true));
    status.open();
    await waitFor(() =>
      expect(tasksCollection.get(task("REV-6").id)?.labelIds).toEqual([first.id, second.id]),
    );
  } finally {
    labels.open();
    status.open();
  }
  await waitFor(() => expect(task("REV-6").status).toBe("done"));
  expect(await labelsOf("REV-6")).toEqual([first.id, second.id]);
  expect(slot.queryByText(/Skipped because/)).toBeNull();
});

it("applies a queued bulk status when its status edit is refused while a label edit is pending", async () => {
  const { rpc, task, store, project, harness } = setup(6);
  const first = store.tasks.createLabel({ projectId: project.id, name: "L1", color: "#ef4444" });
  const second = store.tasks.createLabel({ projectId: project.id, name: "L2", color: "#3b82f6" });
  await harness.callRpc("updateTask", { taskId: task("REV-6").id, labelIds: [second.id] });
  const labels = gate();
  const status = gate();
  let labelsSent = false;
  let labelsConfirmed = false;
  const statusSent: string[] = [];
  const handlers: Rpc = {
    ...rpc,
    updateTask: async (input) => {
      if (input.labelIds !== undefined) {
        labelsSent = true;
        await labels.opened;
        const result = await rpc.updateTask(input);
        labelsConfirmed = true;
        return result;
      }
      if (input.status !== undefined && input.taskId === task("REV-6").id) {
        statusSent.push(input.status);
        if (statusSent.length === 1) {
          await status.opened;
          throw new Error("Status change refused");
        }
      }
      return rpc.updateTask(input);
    },
  };
  const slot = renderSlot(app.navPanels[0]!, { subPath: "all" }, { rpc: handlers });
  try {
    const row = await slot.findByRole("button", { name: /Open REV-6/ });
    fireEvent.keyDown(row, { key: "l" });
    fireEvent.click(await slot.findByRole("menuitemcheckbox", { name: "L1" }));
    await waitFor(() => expect(labelsSent).toBe(true));
    fireEvent.keyDown(await slot.findByRole("menu"), { key: "Escape" });
    row.focus();
    fireEvent.keyDown(row, { key: "s" });
    const done = await slot.findByRole("menuitem", { name: /Done/ });
    await act(async () => fireEvent.click(done));
    await waitFor(() => expect(statusSent).toEqual(["done"]));
    await setAllDone(slot);
    await waitFor(() => expect(task("REV-5").status).toBe("done"));
    // The user's Done is refused while the label edit is still in flight; the bulk then
    // writes Done itself rather than wait for the labels.
    status.open();
    await waitFor(() => expect(statusSent).toEqual(["done", "done"]));
    expect(labelsConfirmed).toBe(false);
    labels.open();
    await waitFor(() =>
      expect(tasksCollection.get(task("REV-6").id)?.labelIds).toEqual([first.id, second.id]),
    );
  } finally {
    labels.open();
    status.open();
  }
  await waitFor(() => expect(task("REV-6").status).toBe("done"));
  expect((await rpc.getTask({ taskId: task("REV-6").id })).task?.labelIds).toEqual([
    first.id,
    second.id,
  ]);
  expect(slot.queryByText(/Skipped because|Still saving/)).toBeNull();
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

it("applies a queued bulk status when the later of two pending priority edits is refused", async () => {
  const { rpc, task } = setup(6);
  const high = gate();
  const urgent = gate();
  const batch = gate();
  const prioritySent: string[] = [];
  let statusWrites = 0;
  const handlers: Rpc = {
    ...rpc,
    updateTask: async (input) => {
      if (input.priority !== undefined) {
        prioritySent.push(input.priority);
        if (input.priority === "urgent") {
          await urgent.opened;
          throw new Error("Priority change refused");
        }
        await high.opened;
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
    await setPriority(slot, "REV-6", /^High/);
    await setPriority(slot, "REV-6", /^Urgent/);
    await waitFor(() => expect(prioritySent).toEqual(["high", "urgent"]));
    await setAllDone(slot);
    await waitFor(() => expect(statusWrites).toBe(4));
    high.open();
    urgent.open();
    await slot.findByText(/Priority change refused/);
  } finally {
    high.open();
    urgent.open();
    batch.open();
  }
  await waitFor(() => expect(task("REV-6")).toMatchObject({ status: "done", priority: "high" }));
  expect(slot.queryByText(/Skipped because/)).toBeNull();
});

it("applies a queued bulk status when the later of two pending label toggles is refused", async () => {
  const { rpc, task, store, project } = setup(6);
  const first = store.tasks.createLabel({ projectId: project.id, name: "L1", color: "#ef4444" });
  const second = store.tasks.createLabel({ projectId: project.id, name: "L2", color: "#3b82f6" });
  const accepted = gate();
  const refused = gate();
  const batch = gate();
  const labelsSent: string[][] = [];
  let statusWrites = 0;
  const handlers: Rpc = {
    ...rpc,
    updateTask: async (input) => {
      if (input.labelIds !== undefined) {
        labelsSent.push(input.labelIds);
        if (labelsSent.length === 2) {
          await refused.opened;
          throw new Error("Label change refused");
        }
        await accepted.opened;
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
    fireEvent.click(await slot.findByRole("menuitemcheckbox", { name: "L2" }));
    await waitFor(() => expect(labelsSent).toEqual([[first.id], [first.id, second.id]]));
    fireEvent.keyDown(await slot.findByRole("menu"), { key: "Escape" });
    await setAllDone(slot);
    await waitFor(() => expect(statusWrites).toBe(4));
    accepted.open();
    refused.open();
    await slot.findByText(/Label change refused/);
  } finally {
    accepted.open();
    refused.open();
    batch.open();
  }
  await waitFor(() => expect(task("REV-6").status).toBe("done"));
  expect((await rpc.getTask({ taskId: task("REV-6").id })).task?.labelIds).toEqual([first.id]);
  expect(slot.queryByText(/Skipped because/)).toBeNull();
});

it("sets the target on a row whose pending status edit showed it and was then refused", async () => {
  const { rpc, task } = setup(6);
  const individual = gate();
  let individualSent = false;
  const handlers: Rpc = {
    ...rpc,
    updateTask: async (input) => {
      if (input.status !== undefined && !individualSent) {
        individualSent = true;
        await individual.opened;
        throw new Error("Status change refused");
      }
      return rpc.updateTask(input);
    },
  };
  const slot = renderSlot(app.navPanels[0]!, { subPath: "all" }, { rpc: handlers });
  try {
    // REV-2 is among the first four rows, so its turn comes while its own edit is pending.
    const edited = await slot.findByRole("button", { name: /Open REV-2/ });
    edited.focus();
    fireEvent.keyDown(edited, { key: "s" });
    const done = await slot.findByRole("menuitem", { name: /Done/ });
    await act(async () => fireEvent.click(done));
    await waitFor(() => expect(individualSent).toBe(true));
    await setAllDone(slot);
    await waitFor(() => expect(task("REV-6").status).toBe("done"));
    expect(task("REV-2").status).toBe("todo");
    individual.open();
    await slot.findByText(/Status change refused/);
  } finally {
    individual.open();
  }
  await waitFor(() => expect(task("REV-2").status).toBe("done"));
  expect(slot.queryByText(/Skipped because/)).toBeNull();
});

it("sets the target on a row already at it whose pending status edits end elsewhere", async () => {
  // Two rows, so REV-2's turn starts while REV-1's bulk write still persists.
  const { rpc, task, harness } = setup(2);
  await harness.callRpc("updateTask", { taskId: task("REV-2").id, status: "done" });
  const inProgress = gate();
  const refused = gate();
  const batch = gate();
  const sent: string[] = [];
  const handlers: Rpc = {
    ...rpc,
    updateTask: async (input) => {
      if (input.status !== undefined && input.taskId === task("REV-2").id) {
        sent.push(input.status);
        // The user's In Progress confirms; their Done back is refused.
        if (sent.length === 1) await inProgress.opened;
        if (sent.length === 2) {
          await refused.opened;
          throw new Error("Status change refused");
        }
      } else if (input.status !== undefined) {
        await batch.opened;
      }
      return rpc.updateTask(input);
    },
  };
  const slot = renderSlot(app.navPanels[0]!, { subPath: "all" }, { rpc: handlers });
  const id = task("REV-2").id;
  try {
    await slot.findByRole("button", { name: /Open REV-2/ });
    const edits = [
      editTask(id, { status: "in_progress" }).catch(() => {}),
      editTask(id, { status: "done" }).catch(() => {}),
    ];
    await waitFor(() => expect(sent).toEqual(["in_progress", "done"]));
    // Shown and confirmed are both Done, so only the pending status edits keep the row queued.
    await setAllDone(slot);
    inProgress.open();
    refused.open();
    await Promise.all(edits);
    // REV-1's bulk write still persists, so the row shows Done until it ends.
    await waitFor(() => expect(sent).toEqual(["in_progress", "done", "done"]));
  } finally {
    inProgress.open();
    refused.open();
    batch.open();
  }
  await waitFor(() => expect(useTasksUi.getState().bulkStatusPending).toBe(false));
  expect(task("REV-2").status).toBe("done");
  // The In Progress the server confirmed earlier does not replace the bulk's later Done.
  expect(tasksCollection.get(id)?.status).toBe("done");
  expect(slot.queryByText(/Skipped because/)).toBeNull();
});

it("waits only on a row's pending status edit, not its other pending edits", async () => {
  const { rpc, task } = setup(6);
  const title = gate();
  const individual = gate();
  const sent: string[] = [];
  let statusWrites = 0;
  const handlers: Rpc = {
    ...rpc,
    updateTask: async (input) => {
      if (input.status !== undefined && input.taskId === task("REV-2").id) statusWrites += 1;
      if (input.title !== undefined) {
        sent.push("title");
        await title.opened;
      } else if (input.status !== undefined && !sent.includes("status")) {
        sent.push("status");
        await individual.opened;
      }
      return rpc.updateTask(input);
    },
  };
  const slot = renderSlot(app.navPanels[0]!, { subPath: "all" }, { rpc: handlers });
  const id = task("REV-2").id;
  try {
    await slot.findByRole("button", { name: /Open REV-2/ });
    const edits = [
      editTask(id, { title: "Renamed" }).catch(() => {}),
      editTask(id, { status: "done" }).catch(() => {}),
    ];
    await waitFor(() => expect(sent).toEqual(["title", "status"]));
    await setAllDone(slot);
    individual.open();
    // REV-2's turn ends once its Done confirms; the title edit is still in flight.
    await waitFor(() => expect(useTasksUi.getState().bulkStatusPending).toBe(false));
    expect(
      ["REV-1", "REV-2", "REV-3", "REV-4", "REV-5", "REV-6"].map((key) => task(key).status),
    ).toEqual(Array(6).fill("done"));
    // The confirmed Done stands, so the bulk sends REV-2 nothing.
    expect(statusWrites).toBe(1);
    title.open();
    await Promise.all(edits);
  } finally {
    title.open();
    individual.open();
  }
  expect(task("REV-2")).toMatchObject({ status: "done", title: "Renamed" });
  expect(slot.queryByText(/Skipped because/)).toBeNull();
});
