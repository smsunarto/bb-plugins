// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { makeTask, rpcInput } from "../test-fixtures.js";
import type { Task } from "../shared/contract.js";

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
const { parseTasksRoute, tasksRouteToSubPath } = await import("./routes.js");
const { pagerCountWidth, pagerPosition } = await import("./topbar.js");
const { loadViewMode } = await import("./view-preference.js");
const { LIST_PREFERENCE_STORAGE_KEY } = await import("../views/list/list-preference.js");
const { querySnapshotStorageKey, resetQuerySnapshotStateForTest } =
  await import("./query-snapshot.js");

const tasksRegistration = app.navPanels[0]!;
const navigationRegistration = {
  ...tasksRegistration,
  component: tasksRegistration.experimental_sidebar!,
};

beforeEach(() => window.localStorage.clear());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const PROJECT_ID = "01HZZZZZZZZZZZZZZZZZZZZZP1";
const OTHER_PROJECT_ID = "01HZZZZZZZZZZZZZZZZZZZZZP2";
const FOLDER_ID = "01HZZZZZZZZZZZZZZZZZZZZZF1";

const project = {
  id: PROJECT_ID,
  name: "Tasks Plugin",
  prefix: "TSK",
  nextTaskNumber: 5,
  color: "blue",
  folderId: FOLDER_ID,
  linkedBbProjectId: null,
  createdAt: "2026-07-15T00:00:00.000Z",
};

const folder = {
  id: FOLDER_ID,
  name: "bb",
  parentFolderId: null,
  createdAt: "2026-07-15T00:00:00.000Z",
};

function seededRpc(overrides: Record<string, unknown> = {}) {
  return {
    listProjects: () => ({ projects: [project] }),
    listFolders: () => ({ folders: [folder] }),
    listPresets: () => ({ presets: [] }),
    sidebarSummary: () => ({
      projects: [{ projectId: PROJECT_ID, taskCount: 3, activeAgentCount: 1 }],
    }),
    listTasks: () => ({ tasks: [] }),
    listActiveTaskThreads: () => ({ taskThreads: [] }),
    getTaskByKey: () => ({ task: null }),
    ...overrides,
  };
}

const emptyRpc = seededRpc({
  listProjects: () => ({ projects: [] }),
  listFolders: () => ({ folders: [] }),
  sidebarSummary: () => ({ projects: [] }),
});

describe("tasks route grammar", () => {
  it("round-trips every route kind and decodes host-encoded subPaths", () => {
    const routes = [
      { kind: "all" },
      { kind: "active" },
      { kind: "manage" },
      { kind: "task", taskKey: "TSK-4" },
      { kind: "project", projectId: PROJECT_ID, view: "list" },
      { kind: "project", projectId: PROJECT_ID, view: "board" },
      { kind: "project", projectId: PROJECT_ID, view: null },
    ] as const;
    for (const route of routes) {
      expect(parseTasksRoute(tasksRouteToSubPath(route))).toEqual(route);
    }
    expect(parseTasksRoute(`${PROJECT_ID}%3Fview%3Dboard`)).toEqual({
      kind: "project",
      projectId: PROJECT_ID,
      view: "board",
    });
    expect(parseTasksRoute("")).toEqual({ kind: "all" });
    expect(parseTasksRoute(`${PROJECT_ID}?view=kanban`)).toEqual({
      kind: "project",
      projectId: PROJECT_ID,
      view: null,
    });
  });
});

describe("project view preference", () => {
  const openProject = (subPath: string) =>
    renderSlot(
      app.navPanels[0]!,
      { subPath },
      { rpc: seededRpc({ listLabels: () => ({ labels: [] }) }) },
    );

  it("restores the remembered view when the URL names none", async () => {
    const listed = openProject(`${PROJECT_ID}?view=list`);
    fireEvent.click(await listed.findByRole("radio", { name: "Board" }));
    expect(listed.navigateCalls).toContainEqual({
      method: "toPluginPanel",
      path: "tasks",
      options: { subPath: `${PROJECT_ID}?view=board` },
    });
    listed.lifecycle.unmount();

    const reopened = openProject(PROJECT_ID);
    const boardSegment = await reopened.findByRole("radio", { name: "Board" });
    expect(boardSegment.getAttribute("aria-checked")).toBe("true");
    await reopened.findByText("In Review");
  });

  it("keeps per-project choices apart and defaults unseen projects to the last one used", async () => {
    const slot = openProject(`${PROJECT_ID}?view=list`);
    fireEvent.click(await slot.findByRole("radio", { name: "Board" }));
    slot.lifecycle.unmount();

    expect(loadViewMode(PROJECT_ID)).toBe("board");
    expect(loadViewMode(OTHER_PROJECT_ID)).toBe("board");

    const other = renderSlot(
      app.navPanels[0]!,
      { subPath: `${OTHER_PROJECT_ID}?view=list` },
      { rpc: seededRpc() },
    );
    fireEvent.click(await other.findByRole("radio", { name: "List" }));
    expect(loadViewMode(OTHER_PROJECT_ID)).toBe("list");
    expect(loadViewMode(PROJECT_ID)).toBe("board");
  });

  it("still toggles when client storage rejects writes", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Storage is disabled", "SecurityError");
    });
    const slot = openProject(`${PROJECT_ID}?view=list`);
    fireEvent.click(await slot.findByRole("radio", { name: "Board" }));
    expect(slot.navigateCalls).toContainEqual({
      method: "toPluginPanel",
      path: "tasks",
      options: { subPath: `${PROJECT_ID}?view=board` },
    });
  });
});

function pagerTask(key: string, status: Task["status"], position: number) {
  return makeTask({
    id: `01HZZZZZZZZZZZZZZZZZZZZ${key.replace("-", "")}`,
    projectId: PROJECT_ID,
    number: position,
    key,
    title: key,
    status,
    position,
  });
}

describe("phone New task press", () => {
  it("shows the press from the touch itself, follows the finger off and back, and ends on release", async () => {
    if (typeof window.PointerEvent === "undefined") {
      onTestFinished(() => {
        delete (window as { PointerEvent?: unknown }).PointerEvent;
      });
      class TouchPointerEvent extends MouseEvent {
        pointerId: number;
        pointerType: string;
        isPrimary: boolean;
        constructor(type: string, init: PointerEventInit = {}) {
          super(type, init);
          this.pointerId = init.pointerId ?? 0;
          this.pointerType = init.pointerType ?? "mouse";
          this.isPrimary = init.isPrimary ?? true;
        }
      }
      window.PointerEvent = TouchPointerEvent as unknown as typeof PointerEvent;
    }
    const slot = renderSlot(app.navPanels[0]!, { subPath: "all" }, { rpc: seededRpc({}) });
    const button = await slot.findByRole("button", { name: "New task" });
    vi.spyOn(button, "getBoundingClientRect").mockReturnValue(new DOMRect(250, 740, 120, 48));
    const pointer = (type: string, init: PointerEventInit) =>
      act(() => {
        button.dispatchEvent(
          new window.PointerEvent(type, { bubbles: true, isPrimary: true, pointerId: 1, ...init }),
        );
      });

    pointer("pointerdown", { pointerType: "touch", clientX: 300, clientY: 760 });
    expect(button.hasAttribute("data-pressed")).toBe(true);
    pointer("pointermove", { pointerType: "touch", clientX: 300, clientY: 700 });
    expect(button.hasAttribute("data-pressed")).toBe(false);
    pointer("pointermove", { pointerType: "touch", clientX: 310, clientY: 765 });
    expect(button.hasAttribute("data-pressed")).toBe(true);
    pointer("pointerup", { pointerType: "touch", clientX: 310, clientY: 765 });
    expect(button.hasAttribute("data-pressed")).toBe(false);

    pointer("pointerdown", { pointerType: "touch", clientX: 300, clientY: 760 });
    pointer("pointercancel", { pointerType: "touch" });
    expect(button.hasAttribute("data-pressed")).toBe(false);

    // A mouse keeps the button's own hover and :active.
    pointer("pointerdown", { pointerType: "mouse", clientX: 300, clientY: 760 });
    expect(button.hasAttribute("data-pressed")).toBe(false);
  });
});

describe("task pager", () => {
  it("pages from loaded list records without rereading them and survives a failed realtime read", async () => {
    const current = pagerTask("TSK-13", "todo", 1);
    const next = pagerTask("TSK-14", "todo", 2);
    const byId = vi.fn(() => Promise.reject(new Error("Unexpected sibling reread")));
    const getTask = vi.fn(() => Promise.reject(new Error("Update is temporarily unavailable")));
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "all" },
      {
        rpc: seededRpc({
          listTasks: (input: unknown) => {
            const { taskIds, parentTaskId } = rpcInput(input);
            if (taskIds) return byId();
            return { tasks: parentTaskId ? [] : [current, next] };
          },
          getTaskByKey: () => ({ task: current }),
          getTask,
          listLabels: () => ({ labels: [] }),
          listAttachments: () => ({ attachments: [] }),
          listTaskThreads: () => ({ taskThreads: [] }),
          listComments: () => ({ comments: [] }),
        }),
      },
    );
    fireEvent.click(await slot.findByRole("button", { name: /Open TSK-13/ }));
    const Panel = app.navPanels[0]!.component;
    slot.lifecycle.rerender(<Panel subPath="task/TSK-13" />);
    expect(slot.getByText("1 / 2")).toBeDefined();
    await slot.emitRealtime("tasks:changed", { taskId: next.id, projectId: PROJECT_ID });
    await waitFor(() => expect(getTask).toHaveBeenCalled());
    fireEvent.click(slot.getByRole("button", { name: "Next task" }));
    expect(slot.navigateCalls.at(-1)).toMatchObject({ options: { subPath: "task/TSK-14" } });
    expect(byId).not.toHaveBeenCalled();
  });

  // The pager drew from nothing once the sibling order landed and pushed the bar 100px (BBP-246).
  it("holds the pager's place on a cold task page while the order loads", async () => {
    const current = pagerTask("TSK-20", "todo", 1);
    const child = { ...pagerTask("TSK-21", "todo", 2), parentTaskId: current.id };
    let answerSiblings: (page: unknown) => void = () => {};
    const siblings = new Promise((resolve) => (answerSiblings = resolve));
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "task/TSK-20" },
      {
        rpc: seededRpc({
          listTasks: (input: unknown) =>
            rpcInput(input).parentTaskId === null ? siblings : { tasks: [] },
          getTaskByKey: (input: unknown) => ({
            task: rpcInput(input).taskKey === "TSK-21" ? child : current,
          }),
          listLabels: () => ({ labels: [] }),
          listAttachments: () => ({ attachments: [] }),
          listTaskThreads: () => ({ taskThreads: [] }),
          listComments: () => ({ comments: [] }),
        }),
      },
    );
    const previous = slot.getByRole("button", { name: "Previous task" }) as HTMLButtonElement;
    expect(previous.disabled).toBe(true);
    expect(slot.queryByText("1 / 1")).toBeNull();
    answerSiblings({ tasks: [current], nextCursor: null });
    await slot.findByText("1 / 1");

    // A sub-task has no place among the top-level siblings, so its page has no pager.
    const Panel = app.navPanels[0]!.component;
    slot.lifecycle.rerender(<Panel subPath="task/TSK-21" />);
    await waitFor(() => expect(slot.queryByRole("button", { name: "Previous task" })).toBeNull());
  });

  // BBP-246 review: the counter keeps one slot whatever it says, so "11 / 13" landing over the
  // placeholder does not move the buttons. Round 2: a 7ch slot did not hold "111 / 113"; the slot
  // is sized from the sidebar's count of the same top-level tasks before the order loads.
  it.each([
    { total: 13, index: 11, width: "7ch" },
    { total: 113, index: 111, width: "9ch" },
  ])(
    "keeps the pager's counter in one slot through $index / $total",
    async ({ total, index, width }) => {
      const tasks = Array.from({ length: total }, (_, position) =>
        pagerTask(`TSK-${position + 200}`, "todo", position + 1),
      );
      const current = tasks[index - 1]!;
      let answerSiblings: (page: unknown) => void = () => {};
      const siblings = new Promise((resolve) => (answerSiblings = resolve));
      const slot = renderSlot(
        app.navPanels[0]!,
        { subPath: `task/${current.key}` },
        {
          rpc: seededRpc({
            sidebarSummary: () => ({
              projects: [{ projectId: PROJECT_ID, taskCount: total, activeAgentCount: 0 }],
            }),
            listTasks: (input: unknown) =>
              rpcInput(input).parentTaskId === null ? siblings : { tasks: [] },
            getTaskByKey: () => ({ task: current }),
            listLabels: () => ({ labels: [] }),
            listAttachments: () => ({ attachments: [] }),
            listTaskThreads: () => ({ taskThreads: [] }),
            listComments: () => ({ comments: [] }),
          }),
        },
      );
      await slot.findByRole("button", { name: "Previous task" });
      const held = slot.container.querySelector<HTMLElement>("[data-pager-count]")!;
      await waitFor(() => expect(held.style.minWidth).toBe(width));
      expect(held.className).toContain("invisible");
      answerSiblings({ tasks, nextCursor: null });
      await slot.findByText(`${index} / ${total}`);
      const shown = slot.container.querySelector<HTMLElement>("[data-pager-count]")!;
      expect(shown).toBe(held);
      expect(shown.style.minWidth).toBe(width);
      expect(shown.className).not.toContain("invisible");
    },
  );

  it("sizes the counter's slot from the total's digits, never under two", () => {
    expect(pagerCountWidth(undefined)).toBe("7ch");
    expect(pagerCountWidth(9)).toBe(pagerCountWidth(10));
    expect(pagerCountWidth(99)).toBe("7ch");
    expect(pagerCountWidth(100)).toBe("9ch");
    expect(pagerCountWidth(1000)).toBe("11ch");
  });

  // BBP-246 review: the key is the route's own and the pager's project is the task's own, so a
  // failed or slow projects read hides neither, and only the project crumb waits or drops.
  it("draws the task key and pager without the projects read, and drops the crumb if it fails", async () => {
    const current = pagerTask("TSK-50", "todo", 1);
    const next = pagerTask("TSK-51", "todo", 2);
    let failProjects: (error: Error) => void = () => {};
    const projectsRead = new Promise((_resolve, reject) => (failProjects = reject));
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "task/TSK-50" },
      {
        rpc: seededRpc({
          listProjects: () => projectsRead,
          listTasks: (input: unknown) =>
            rpcInput(input).parentTaskId === null && rpcInput(input).projectId === PROJECT_ID
              ? { tasks: [current, next], nextCursor: null }
              : { tasks: [] },
          getTaskByKey: () => ({ task: current }),
          listLabels: () => ({ labels: [] }),
          listAttachments: () => ({ attachments: [] }),
          listTaskThreads: () => ({ taskThreads: [] }),
          listComments: () => ({ comments: [] }),
        }),
      },
    );
    // Round 2: the key comes first, so the project after it pending, failing, or landing never
    // moves it: the same node, with nothing before it in its row, in every state.
    const key = slot.container.querySelector("[data-task-key-crumb]")!;
    expect(key.textContent).toBe("TSK-50");
    expect(key.previousElementSibling).toBeNull();
    expect(key.nextElementSibling?.querySelector("[data-crumb-pending]")).not.toBeNull();
    await slot.findByText("1 / 2");
    expect((slot.getByRole("button", { name: "Next task" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
    failProjects(new Error("projects unavailable"));
    await waitFor(() => expect(slot.container.querySelector("[data-crumb-pending]")).toBeNull());
    expect(slot.container.querySelector("[data-task-key-crumb]")).toBe(key);
    expect(key.previousElementSibling).toBeNull();
    expect(key.nextElementSibling).toBeNull();
  });

  it("names the task's project after its key once projects load", async () => {
    const current = pagerTask("TSK-60", "todo", 1);
    let answerProjects: (read: unknown) => void = () => {};
    const projectsRead = new Promise((resolve) => (answerProjects = resolve));
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "task/TSK-60" },
      {
        rpc: seededRpc({
          listProjects: () => projectsRead,
          getTaskByKey: () => ({ task: current }),
          listLabels: () => ({ labels: [] }),
          listAttachments: () => ({ attachments: [] }),
          listTaskThreads: () => ({ taskThreads: [] }),
          listComments: () => ({ comments: [] }),
        }),
      },
    );
    const key = await waitFor(() => slot.container.querySelector("[data-task-key-crumb]")!);
    answerProjects({ projects: [project] });
    await waitFor(() =>
      expect(key.nextElementSibling?.querySelector("button")?.getAttribute("aria-label")).toBe(
        `Project: ${project.name}`,
      ),
    );
    expect(slot.container.querySelector("[data-task-key-crumb]")).toBe(key);
    expect(key.previousElementSibling).toBeNull();
  });

  // BBP-246 review: the task's own read has arrived, so its title and description draw at once.
  // Round 2: its chips draw with it too, from the names the task brought, so nothing waits on the
  // labels read and no placeholder of a guessed width stands in.
  it("draws a labelled task's page and its chips before labels load", async () => {
    const labelId = "01HZZZZZZZZZZZZZZZZZZZZZL1";
    const current = {
      ...pagerTask("TSK-30", "todo", 1),
      labelIds: [labelId],
      labels: [{ id: labelId, name: "bug", color: "red" }],
    };
    let answerLabels: (read: unknown) => void = () => {};
    const labelsRead = new Promise((resolve) => (answerLabels = resolve));
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "task/TSK-30" },
      {
        rpc: seededRpc({
          listTasks: () => ({ tasks: [current] }),
          getTaskByKey: () => ({ task: current }),
          listLabels: () => labelsRead,
          listAttachments: () => ({ attachments: [] }),
          listTaskThreads: () => ({ taskThreads: [] }),
          listComments: () => ({ comments: [] }),
        }),
      },
    );
    await slot.findByRole("textbox", { name: "Task title" });
    const rail = slot.getByRole("button", { name: "Edit labels (L)" }).parentElement!;
    expect(rail.textContent).toContain("bug");
    expect(slot.container.querySelector("[data-label-chip-pending]")).toBeNull();
    answerLabels({
      labels: [{ id: labelId, projectId: PROJECT_ID, name: "bug", color: "red" }],
    });
    await waitFor(() => expect(rail.textContent).toContain("bug"));
  });

  // Round 3: the rail drew chips in id order once names came with the task; it lists them by
  // name, as it did from the labels list.
  it("lists a task's rail chips by name, before and after the labels list loads", async () => {
    const ids = [
      "01HZZZZZZZZZZZZZZZZZZZZZL1",
      "01HZZZZZZZZZZZZZZZZZZZZZL2",
      "01HZZZZZZZZZZZZZZZZZZZZZL3",
    ];
    const names = ["UX", "mobile accessibility", "Platform Engineering"];
    const current = {
      ...pagerTask("TSK-31", "todo", 1),
      labelIds: ids,
      labels: ids.map((id, index) => ({ id, name: names[index]!, color: "red" })),
    };
    let answerLabels: (read: unknown) => void = () => {};
    const labelsRead = new Promise((resolve) => (answerLabels = resolve));
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "task/TSK-31" },
      {
        rpc: seededRpc({
          listTasks: () => ({ tasks: [current] }),
          getTaskByKey: () => ({ task: current }),
          listLabels: () => labelsRead,
          listAttachments: () => ({ attachments: [] }),
          listTaskThreads: () => ({ taskThreads: [] }),
          listComments: () => ({ comments: [] }),
        }),
      },
    );
    await slot.findByRole("textbox", { name: "Task title" });
    const rail = slot.getByRole("button", { name: "Edit labels (L)" }).parentElement!;
    const order = () =>
      [...rail.querySelectorAll('[data-slot="badge"]')].map((chip) => chip.textContent);
    const sorted = ["mobile accessibility", "Platform Engineering", "UX"];
    expect(order()).toEqual(sorted);
    answerLabels({
      labels: ids.map((id, index) => ({
        id,
        projectId: PROJECT_ID,
        name: names[index]!,
        color: "red",
      })),
    });
    await waitFor(() => expect(order()).toEqual(sorted));
  });

  it("skips a task deleted remotely while detail is open", async () => {
    const current = pagerTask("TSK-10", "todo", 1);
    const removed = pagerTask("TSK-11", "todo", 2);
    const remaining = pagerTask("TSK-12", "todo", 3);
    let rows = [current, removed, remaining];
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "all" },
      {
        rpc: seededRpc({
          listTasks: (input: unknown) => ({ tasks: rpcInput(input).parentTaskId ? [] : rows }),
          getTaskByKey: () => ({ task: current }),
          getTask: (input: unknown) => ({
            task: rows.find(({ id }) => id === rpcInput(input).taskId) ?? null,
          }),
          listLabels: () => ({ labels: [] }),
          listAttachments: () => ({ attachments: [] }),
          listTaskThreads: () => ({ taskThreads: [] }),
          listComments: () => ({ comments: [] }),
        }),
      },
    );
    const Panel = app.navPanels[0]!.component;
    fireEvent.click(await slot.findByRole("button", { name: /Open TSK-10/ }));
    slot.lifecycle.rerender(<Panel subPath="task/TSK-10" />);
    await slot.findByText("1 / 3");
    rows = [current, remaining];
    await slot.emitRealtime("tasks:changed", { taskId: removed.id, projectId: PROJECT_ID });
    await slot.findByText("1 / 2");
    fireEvent.click(slot.getByRole("button", { name: "Next task" }));
    expect(slot.navigateCalls.at(-1)).toMatchObject({ options: { subPath: "task/TSK-12" } });
  });

  it("keeps the originating Backlog order and stops at its final result", async () => {
    const backlog = [
      { ...pagerTask("TSK-5", "backlog", 1), priority: "low" },
      { ...pagerTask("TSK-6", "backlog", 2), priority: "urgent" },
    ] satisfies Task[];
    window.localStorage.setItem(
      LIST_PREFERENCE_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        scopes: { [`project:${PROJECT_ID}:backlog`]: { sort: "priority" } },
      }),
    );
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: PROJECT_ID + "?scope=backlog" },
      {
        rpc: seededRpc({
          listTasks: (input: unknown) => ({
            tasks: rpcInput(input).parentTaskId ? [] : [...tasks, ...backlog],
          }),
          getTaskByKey: (input: unknown) => ({
            task: backlog.find((task) => task.key === rpcInput(input).taskKey) ?? null,
          }),
          listLabels: () => ({ labels: [] }),
          listAttachments: () => ({ attachments: [] }),
          listTaskThreads: () => ({ taskThreads: [] }),
          listComments: () => ({ comments: [] }),
        }),
      },
    );
    const Panel = app.navPanels[0]!.component;
    fireEvent.click(await slot.findByRole("button", { name: /Open TSK-6/ }));
    slot.lifecycle.rerender(<Panel subPath="task/TSK-6" />);
    await slot.findByText("1 / 2");
    fireEvent.click(slot.getByRole("button", { name: "Next task" }));
    expect(slot.navigateCalls).toContainEqual({
      method: "toPluginPanel",
      path: "tasks",
      options: { subPath: "task/TSK-5" },
    });
    slot.lifecycle.rerender(<Panel subPath="task/TSK-5" />);
    await slot.findByText("2 / 2");
    expect((slot.getByRole("button", { name: "Next task" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  const tasks = [
    pagerTask("TSK-3", "done", 1),
    pagerTask("TSK-1", "in_progress", 1),
    pagerTask("TSK-2", "todo", 1),
    pagerTask("TSK-4", "todo", 2),
  ];

  it("orders siblings like the list view and exposes neighbors", () => {
    expect(pagerPosition(tasks, "TSK-4")).toEqual({
      index: 2,
      total: 4,
      prevKey: "TSK-2",
      nextKey: "TSK-1",
    });
    expect(pagerPosition(tasks, "tsk-2")).toMatchObject({
      index: 1,
      prevKey: null,
    });
    expect(pagerPosition(tasks, "TSK-3")).toMatchObject({
      index: 4,
      nextKey: null,
    });
  });

  it("has no position for unknown keys", () => {
    expect(pagerPosition(tasks, "TSK-99")).toBeNull();
    expect(pagerPosition([], "TSK-1")).toBeNull();
  });

  it("renders n / m on the task route and steps to the next sibling", async () => {
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "task/TSK-4" },
      {
        rpc: seededRpc({
          listTasks: () => ({ tasks }),
          listLabels: () => ({ labels: [] }),
          listAttachments: () => ({ attachments: [] }),
          listTaskThreads: () => ({ taskThreads: [] }),
          listComments: () => ({ comments: [] }),
        }),
      },
    );
    await slot.findByText("2 / 4");
    fireEvent.click(slot.getByRole("button", { name: "Next task" }));
    expect(slot.navigateCalls).toContainEqual({
      method: "toPluginPanel",
      path: "tasks",
      options: { subPath: "task/TSK-1" },
    });
  });
});

// BBP-246 review, round 4: a control under content of unknown size is anchored by the page's
// structure, not by a guess of that content's height.
describe("anchored controls", () => {
  it("keeps the comment composer out of the feed, as the page's pinned last row", async () => {
    const current = pagerTask("TSK-70", "todo", 1);
    let answerFeed: (read: unknown) => void = () => {};
    const feedRead = new Promise((resolve) => (answerFeed = resolve));
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "task/TSK-70" },
      {
        rpc: seededRpc({
          getTaskByKey: () => ({ task: current }),
          listLabels: () => ({ labels: [] }),
          listAttachments: () => ({ attachments: [] }),
          listTaskThreads: () => ({ taskThreads: [] }),
          listComments: () => feedRead,
        }),
      },
    );
    const composer = await waitFor(() => {
      const found = slot.container.querySelector<HTMLElement>("[data-comment-composer]");
      expect(found).not.toBeNull();
      return found!;
    });
    const article = composer.parentElement!;
    expect(article.tagName).toBe("ARTICLE");
    expect(article.lastElementChild).toBe(composer);
    expect(composer.className).toContain("sticky");
    expect(slot.container.querySelector("[data-task-activity]")).not.toBeNull();
    expect(composer.closest("[data-task-activity]")).toBeNull();
    expect(composer.querySelector('[aria-label="Comment"]')).not.toBeNull();
    // A long draft scrolls inside a body capped against the panel; Send stays outside it.
    const body = composer.querySelector<HTMLElement>("[data-comment-composer-body]")!;
    expect(body.className).toContain("max-h-[calc(var(--tasks-panel-height,100dvh)*0.4)]");
    expect(body.className).toContain("overflow-y-auto");
    expect(body.querySelector('[role="textbox"][aria-label="Comment"]')).not.toBeNull();
    expect(body.querySelector('button[aria-label="Comment"]')).toBeNull();
    expect(composer.querySelector('button[aria-label="Comment"]')).not.toBeNull();

    await act(async () =>
      answerFeed({
        comments: [
          {
            id: "01HZZZZZZZZZZZZZZZZZZZZZC1",
            taskId: current.id,
            source: { kind: "user", origin: null },
            authorName: "You",
            body: "First comment",
            notifiedCount: 0,
            createdAt: "2026-07-16T00:00:00.000Z",
            attachments: [],
          },
        ],
      }),
    );
    await slot.findByText("First comment");
    expect(slot.container.querySelector("[data-comment-composer]")).toBe(composer);
    expect(article.lastElementChild).toBe(composer);
  });

  // Round 4: the linked name is no longer stored with the project. The target's own row says "…"
  // until bb's projects answer, so the name landing changes text and moves nothing.
  it("draws the dispatch target's row before bb's projects answer, and names it in place", async () => {
    const linked = { ...project, linkedBbProjectId: "proj_web" };
    const current = pagerTask("TSK-80", "todo", 1);
    let answerBb: (read: unknown) => void = () => {};
    const bbRead = new Promise((resolve) => (answerBb = resolve));
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "task/TSK-80" },
      {
        rpc: seededRpc({
          listProjects: () => ({ projects: [linked] }),
          listBbProjects: () => bbRead,
          getTaskByKey: () => ({ task: current }),
          listLabels: () => ({ labels: [] }),
          listAttachments: () => ({ attachments: [] }),
          listTaskThreads: () => ({ taskThreads: [] }),
          listComments: () => ({ comments: [] }),
        }),
      },
    );
    const target = await slot.findByRole("button", { name: "Dispatch target: …" });
    const row = target.parentElement!;
    expect(row.className).toContain("basis-full");
    expect(slot.queryByText("proj_web")).toBeNull();
    await act(async () => answerBb({ bbProjects: [{ id: "proj_web", name: "webapp" }] }));
    expect(await slot.findByRole("button", { name: "Dispatch target: webapp" })).toBe(target);
    expect(target.parentElement).toBe(row);
  });

  it("names the dispatch target by its id when bb's projects fail to load", async () => {
    const linked = { ...project, linkedBbProjectId: "proj_web" };
    const current = pagerTask("TSK-81", "todo", 1);
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "task/TSK-81" },
      {
        rpc: seededRpc({
          listProjects: () => ({ projects: [linked] }),
          listBbProjects: () => Promise.reject(new Error("bb unavailable")),
          getTaskByKey: () => ({ task: current }),
          listLabels: () => ({ labels: [] }),
          listAttachments: () => ({ attachments: [] }),
          listTaskThreads: () => ({ taskThreads: [] }),
          listComments: () => ({ comments: [] }),
        }),
      },
    );
    expect(
      await slot.findByRole("button", { name: "Dispatch target: proj_web" }, { timeout: 5000 }),
    ).not.toBeNull();
  });

  it("holds the project title's swatch slot before projects load", async () => {
    let answerProjects: (read: unknown) => void = () => {};
    const projectsRead = new Promise((resolve) => (answerProjects = resolve));
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: tasksRouteToSubPath({ kind: "project", projectId: PROJECT_ID, view: null }) },
      { rpc: seededRpc({ listProjects: () => projectsRead }) },
    );
    const title = await slot.findByText("Project");
    const swatch = title.previousElementSibling;
    expect(swatch?.hasAttribute("data-project-swatch")).toBe(true);
    await act(async () => answerProjects({ projects: [project] }));
    const named = await slot.findByText(project.name, { selector: ".font-semibold" });
    expect(named).toBe(title);
    expect(named.previousElementSibling?.hasAttribute("data-project-swatch")).toBe(true);
  });
});

describe("tasks app shell", () => {
  it("does not treat the first connection as a reconnect", async () => {
    let requests = 0;
    let title = "Initial connection title";
    const task = {
      ...pagerTask("TSK-4", "todo", 1),
      description: "",
      labelIds: [],
    };
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "all" },
      {
        realtimeConnectionState: "connecting",
        rpc: seededRpc({
          listTasks: () => {
            requests += 1;
            return { tasks: [{ ...task, title }] };
          },
          listLabels: () => ({ labels: [] }),
          listAttachments: () => ({ attachments: [] }),
          listTaskThreads: () => ({ taskThreads: [] }),
          listComments: () => ({ comments: [] }),
        }),
      },
    );
    await slot.findByText("Initial connection title");
    const initialRequests = requests;
    expect(initialRequests).toBeGreaterThan(0);

    await slot.behavior.setRealtimeConnectionState("connected");
    expect(requests).toBe(initialRequests);

    title = "Recovered from connecting state";
    await slot.behavior.setRealtimeConnectionState("connecting");
    await slot.behavior.setRealtimeConnectionState("connected");
    await slot.findByText("Recovered from connecting state");
    expect(requests).toBeGreaterThan(initialRequests);
  });

  it("recovers when the shell mounts during an existing outage", async () => {
    let serverAvailable = false;
    const task = {
      ...pagerTask("TSK-4", "todo", 1),
      title: "Loaded after existing outage",
      description: "",
      labelIds: [],
    };
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "all" },
      {
        realtimeConnectionState: "reconnecting",
        rpc: seededRpc({
          listTasks: async () => {
            if (!serverAvailable) throw new Error("server unavailable");
            return { tasks: [task] };
          },
          listLabels: () => ({ labels: [] }),
          listAttachments: () => ({ attachments: [] }),
          listTaskThreads: () => ({ taskThreads: [] }),
          listComments: () => ({ comments: [] }),
        }),
      },
    );
    await waitFor(() =>
      expect(slot.inspection.rpcCalls.some((call) => call.method === "listTasks")).toBe(true),
    );
    expect(slot.queryByText("Loaded after existing outage")).toBeNull();

    serverAvailable = true;
    await slot.behavior.setRealtimeConnectionState("connected");
    await slot.findByText("Loaded after existing outage");
  });

  it("resyncs the task list after reconnect and supports manual refresh", async () => {
    let title = "Stale list title";
    const task = {
      ...pagerTask("TSK-4", "todo", 1),
      title,
      description: "",
      labelIds: [],
    };
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "all" },
      {
        rpc: seededRpc({
          listTasks: () => ({ tasks: [{ ...task, title }] }),
          listLabels: () => ({ labels: [] }),
          listAttachments: () => ({ attachments: [] }),
          listTaskThreads: () => ({ taskThreads: [] }),
          listComments: () => ({ comments: [] }),
        }),
      },
    );
    await slot.findByText("Stale list title");

    title = "Recovered list title";
    await slot.behavior.setRealtimeConnectionState("reconnecting");
    expect(slot.queryByText("Recovered list title")).toBeNull();
    await slot.behavior.setRealtimeConnectionState("connected");
    await slot.findByText("Recovered list title");

    title = "Manually refreshed list title";
    fireEvent.click(slot.getByRole("button", { name: "Refresh tasks" }));
    await slot.findByText("Manually refreshed list title");
  });

  it("shares manual refresh across the page and right-panel queries", async () => {
    let listTaskCalls = 0;
    let listProjectCalls = 0;
    let holdProjects = false;
    let releaseProjects: (() => void) | undefined;
    // Every surface's RPC client reaches the same plugin endpoint.
    const rpc = seededRpc({
      listTasks: () => {
        listTaskCalls += 1;
        return { tasks: [] };
      },
      listProjects: async () => {
        listProjectCalls += 1;
        if (holdProjects) {
          await new Promise<void>((resolve) => {
            releaseProjects = resolve;
          });
        }
        return { projects: [project] };
      },
    });
    const page = renderSlot(app.navPanels[0]!, { subPath: "all" }, { rpc });
    const panel = renderSlot(navigationRegistration, { subPath: "all" }, { rpc });
    await page.findByRole("button", { name: "Refresh tasks" });
    await panel.findByText("Tasks Plugin");
    const initialTaskCalls = listTaskCalls;
    const initialProjectCalls = listProjectCalls;

    holdProjects = true;
    const refresh = page.getByRole("button", {
      name: "Refresh tasks",
    }) as HTMLButtonElement;
    fireEvent.click(refresh);

    await waitFor(() => expect(listTaskCalls).toBeGreaterThan(initialTaskCalls));
    await waitFor(() => expect(listProjectCalls).toBeGreaterThan(initialProjectCalls));
    expect(refresh.disabled).toBe(true);
    const taskCallsWhilePanelPending = listTaskCalls;
    fireEvent.click(refresh);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(listTaskCalls).toBe(taskCallsWhilePanelPending);

    releaseProjects?.();
    await waitFor(() => expect(refresh.disabled).toBe(false));
  });

  it("single-flights manual refresh against deferred RPCs", async () => {
    let listTasksCalls = 0;
    let title = "Flight title A";
    let holdListTasks = false;
    const pendingResolvers: Array<() => void> = [];
    const releaseAllPending = () => {
      const resolvers = pendingResolvers.splice(0, pendingResolvers.length);
      for (const resolve of resolvers) resolve();
    };
    const task = {
      ...pagerTask("TSK-4", "todo", 1),
      title,
      description: "",
      labelIds: [],
    };
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "all" },
      {
        rpc: seededRpc({
          listTasks: () => {
            listTasksCalls += 1;
            if (!holdListTasks) {
              return { tasks: [{ ...task, title }] };
            }
            return new Promise((resolve) => {
              pendingResolvers.push(() => resolve({ tasks: [{ ...task, title }] }));
            });
          },
          listLabels: () => ({ labels: [] }),
          listAttachments: () => ({ attachments: [] }),
          listTaskThreads: () => ({ taskThreads: [] }),
          listComments: () => ({ comments: [] }),
        }),
      },
    );
    await slot.findByText("Flight title A");
    const baselineCalls = listTasksCalls;
    expect(baselineCalls).toBeGreaterThan(0);

    const refresh = slot.getByRole("button", {
      name: "Refresh tasks",
    }) as HTMLButtonElement;
    expect(refresh.getAttribute("aria-busy")).not.toBe("true");
    expect(refresh.disabled).toBe(false);

    fireEvent.pointerMove(refresh);
    fireEvent.focus(refresh);
    expect(refresh.getAttribute("aria-label")).toBe("Refresh tasks");

    holdListTasks = true;
    title = "Flight title B";
    fireEvent.click(refresh);
    await waitFor(() => expect(listTasksCalls).toBeGreaterThan(baselineCalls));
    expect(refresh.disabled).toBe(true);
    expect(refresh.getAttribute("aria-busy")).toBe("true");

    const callsWhilePending = listTasksCalls;
    fireEvent.click(refresh);
    fireEvent.click(refresh);
    refresh.focus();
    fireEvent.click(refresh);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(listTasksCalls).toBe(callsWhilePending);

    releaseAllPending();
    await slot.findByText("Flight title B");
    await waitFor(() => {
      expect(
        (
          slot.getByRole("button", {
            name: "Refresh tasks",
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false);
    });

    title = "Flight title C";
    fireEvent.click(slot.getByRole("button", { name: "Refresh tasks" }));
    await waitFor(() => expect(listTasksCalls).toBeGreaterThan(callsWhilePending));
    releaseAllPending();
    await slot.findByText("Flight title C");
    await waitFor(() => {
      const button = slot.getByRole("button", {
        name: "Refresh tasks",
      }) as HTMLButtonElement;
      expect(button.disabled).toBe(false);
      expect(button.getAttribute("aria-busy")).not.toBe("true");
    });
  });

  it("retains stale list data when a manual refresh fails, then recovers", async () => {
    let shouldFail = false;
    let title = "Stable title";
    const task = {
      ...pagerTask("TSK-4", "todo", 1),
      title,
      description: "",
      labelIds: [],
    };
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "all" },
      {
        rpc: seededRpc({
          listTasks: () => {
            if (shouldFail) throw new Error("refresh failed");
            return { tasks: [{ ...task, title }] };
          },
          listLabels: () => ({ labels: [] }),
          listAttachments: () => ({ attachments: [] }),
          listTaskThreads: () => ({ taskThreads: [] }),
          listComments: () => ({ comments: [] }),
        }),
      },
    );
    await slot.findByText("Stable title");

    shouldFail = true;
    fireEvent.click(slot.getByRole("button", { name: "Refresh tasks" }));
    await waitFor(() => expect(slot.getByText("Stable title")).toBeDefined());
    await waitFor(() => {
      expect(
        (
          slot.getByRole("button", {
            name: "Refresh tasks",
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false);
    });
    expect(slot.getByText("Stable title")).toBeDefined();

    shouldFail = false;
    title = "Recovered after failure";
    fireEvent.click(slot.getByRole("button", { name: "Refresh tasks" }));
    await slot.findByText("Recovered after failure");
  });

  it("resyncs an open task detail after reconnect", async () => {
    let title = "Stale detail title";
    const task = {
      ...pagerTask("TSK-4", "todo", 1),
      title,
      description: "",
      labelIds: [],
    };
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "task/TSK-4" },
      {
        rpc: seededRpc({
          getTaskByKey: () => ({ task: { ...task, title } }),
          listTasks: () => ({ tasks: [{ ...task, title }] }),
          listLabels: () => ({ labels: [] }),
          listAttachments: () => ({ attachments: [] }),
          listTaskThreads: () => ({ taskThreads: [] }),
          listComments: () => ({ comments: [] }),
        }),
      },
    );
    await slot.findByRole("textbox", { name: "Task title" });
    expect(slot.getByRole("textbox", { name: "Task title" }).textContent).toBe(
      "Stale detail title",
    );

    title = "Recovered detail title";
    await slot.behavior.setRealtimeConnectionState("reconnecting");
    expect(slot.getByRole("textbox", { name: "Task title" }).textContent).toBe(
      "Stale detail title",
    );
    await slot.behavior.setRealtimeConnectionState("connected");
    await waitFor(() =>
      expect(slot.getByRole("textbox", { name: "Task title" }).textContent).toBe(
        "Recovered detail title",
      ),
    );
  });

  describe("last-known snapshot", () => {
    const projectsKey = querySnapshotStorageKey("projects");
    const foldersKey = querySnapshotStorageKey("folders");
    const summaryKey = querySnapshotStorageKey("sidebar-summary");
    const summary = {
      projectId: PROJECT_ID,
      taskCount: 3,
      activeAgentCount: 1,
    };
    function deferred<T>() {
      let resolve!: (value: T) => void;
      let reject!: (error: Error) => void;
      const promise = new Promise<T>((r, j) => {
        resolve = r;
        reject = j;
      });
      return { promise, resolve, reject };
    }

    it("never paints the empty state while projects are unknown", async () => {
      const projects = deferred<{ projects: never[] }>();
      const slot = renderSlot(
        app.navPanels[0]!,
        { subPath: "" },
        {
          rpc: seededRpc({
            listProjects: () => projects.promise,
            sidebarSummary: () => ({ projects: [] }),
          }),
        },
      );
      expect(slot.queryByText("No projects yet")).toBeNull();
      projects.resolve({ projects: [] });
      await slot.findByText("No projects yet");
    });

    it("paints the last-known empty state before listProjects resolves", () => {
      window.localStorage.setItem(projectsKey, JSON.stringify([]));
      window.localStorage.setItem(foldersKey, JSON.stringify([]));
      window.localStorage.setItem(summaryKey, JSON.stringify([]));
      const projects = deferred<{ projects: never[] }>();
      const slot = renderSlot(
        app.navPanels[0]!,
        { subPath: "" },
        {
          rpc: seededRpc({
            listProjects: () => projects.promise,
            sidebarSummary: () => ({ projects: [] }),
          }),
        },
      );
      expect(slot.getByText("No projects yet")).toBeTruthy();
    });

    it("paints last-known projects before listProjects resolves and never flashes empty", async () => {
      window.localStorage.setItem(projectsKey, JSON.stringify([project]));
      window.localStorage.setItem(foldersKey, JSON.stringify([folder]));
      window.localStorage.setItem(summaryKey, JSON.stringify([summary]));
      const projects = deferred<{ projects: (typeof project)[] }>();
      const rpc = seededRpc({ listProjects: () => projects.promise });
      const panel = renderSlot(navigationRegistration, { subPath: "" }, { rpc });
      const page = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc });
      expect(panel.getByText(project.name)).toBeTruthy();
      expect(page.queryByText("No projects yet")).toBeNull();
      projects.resolve({ projects: [project] });
      await waitFor(() => expect(panel.getByText(project.name)).toBeTruthy());
      expect(page.queryByText("No projects yet")).toBeNull();
    });

    // Presets drew a read after the projects above them (BBP-246).
    it("paints last-known presets with the projects", () => {
      const preset = {
        id: "01HZZZZZZZZZZZZZZZZZZZZZP9",
        name: "Claude fixer",
        providerId: "claude-code",
        modelId: "claude-sonnet-5-5",
        reasoningLevel: "medium",
        serviceTier: null,
        permissionMode: "auto",
        environmentKind: "project-default",
        baseBranch: null,
        machineId: null,
        instructions: "",
        builtin: false,
        createdAt: "2026-07-15T00:00:00.000Z",
      };
      window.localStorage.setItem(projectsKey, JSON.stringify([project]));
      window.localStorage.setItem(foldersKey, JSON.stringify([folder]));
      window.localStorage.setItem(summaryKey, JSON.stringify([summary]));
      window.localStorage.setItem(querySnapshotStorageKey("presets"), JSON.stringify([preset]));
      const pending = () => new Promise(() => {});
      const rpc = seededRpc({ listProjects: pending, listPresets: pending });
      const panel = renderSlot(navigationRegistration, { subPath: "" }, { rpc });
      expect(panel.getByText(project.name)).toBeTruthy();
      expect(panel.getByText(preset.name)).toBeTruthy();
    });

    it.each(["load", "fail"] as const)(
      "keeps New preset above the presets whether they %s, as the section's first row",
      async (outcome) => {
        // BBP-246 round 3: New preset sat under the presets and dropped as they arrived; a held
        // count could not know how many would. The action now comes first.
        const preset = (index: number) => ({
          id: `01HZZZZZZZZZZZZZZZZZZZZZP${index}`,
          name: `Preset ${index}`,
          providerId: "codex",
          modelId: "gpt-5",
          reasoningLevel: "medium",
          serviceTier: null,
          permissionMode: "auto",
          environmentKind: "project-default",
          baseBranch: null,
          machineId: null,
          instructions: "",
          builtin: false,
          createdAt: "2026-07-15T00:00:00.000Z",
        });
        const presets = deferred<{ presets: ReturnType<typeof preset>[] }>();
        const rpc = seededRpc({ listPresets: () => presets.promise });
        const panel = renderSlot(navigationRegistration, { subPath: "" }, { rpc });
        await panel.findByText(project.name);
        const action = panel.getByRole("button", { name: "New preset" });
        const section = action.parentElement!;
        expect(section.firstElementChild).toBe(action);
        if (outcome === "load") presets.resolve({ presets: [preset(1), preset(2), preset(3)] });
        else presets.reject(new Error("presets unavailable"));
        if (outcome === "load") await panel.findByText("Preset 3");
        await waitFor(() =>
          expect(panel.container.querySelectorAll("[data-sidebar-row-pending]")).toHaveLength(0),
        );
        expect(panel.getByRole("button", { name: "New preset" })).toBe(action);
        expect(section.firstElementChild).toBe(action);
      },
    );

    it("ignores a malformed snapshot and loads normally", async () => {
      window.localStorage.setItem(projectsKey, "{not json");
      window.localStorage.setItem(summaryKey, JSON.stringify([{ projectId: 1 }]));
      const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc: emptyRpc });
      expect(slot.queryByText("No projects yet")).toBeNull();
      await slot.findByText("No projects yet");
    });

    it("prunes snapshots written under an older storage version", async () => {
      resetQuerySnapshotStateForTest();
      window.localStorage.setItem("bb-tasks:query-snapshot:v0:projects", JSON.stringify([]));
      const slot = renderSlot(navigationRegistration, { subPath: "" }, { rpc: seededRpc() });
      await slot.findByText(project.name);
      expect(window.localStorage.getItem("bb-tasks:query-snapshot:v0:projects")).toBeNull();
      expect(window.localStorage.getItem(projectsKey)).not.toBeNull();
    });

    it("records the fetched projects and counts for the next mount", async () => {
      const slot = renderSlot(navigationRegistration, { subPath: "" }, { rpc: seededRpc() });
      await slot.findByText(project.name);
      await waitFor(() => {
        expect(JSON.parse(window.localStorage.getItem(projectsKey) ?? "null")).toEqual([project]);
        expect(JSON.parse(window.localStorage.getItem(foldersKey) ?? "null")).toEqual([folder]);
        expect(JSON.parse(window.localStorage.getItem(summaryKey) ?? "null")).toEqual([summary]);
      });
    });

    it("keeps the newer projects snapshot when an older request resolves later", async () => {
      const olderProject = { ...project, name: "Older truth" };
      const newerProject = { ...project, name: "Newer truth" };
      const older = deferred<{ projects: (typeof project)[] }>();
      let calls = 0;
      const rpc = seededRpc({
        listProjects: () => {
          calls += 1;
          return calls === 1 ? older.promise : { projects: [newerProject] };
        },
      });
      const slot = renderSlot(navigationRegistration, { subPath: "" }, { rpc });
      await waitFor(() => expect(calls).toBe(1));
      // A reconnect re-reads while the first read is still in flight.
      await slot.behavior.setRealtimeConnectionState("reconnecting");
      await slot.behavior.setRealtimeConnectionState("connected");
      await slot.findByText("Newer truth");
      await waitFor(() =>
        expect(JSON.parse(window.localStorage.getItem(projectsKey) ?? "null")).toEqual([
          newerProject,
        ]),
      );
      older.resolve({ projects: [olderProject] });
      await act(async () => {
        await older.promise;
      });
      expect(slot.queryByText("Older truth")).toBeNull();
      expect(JSON.parse(window.localStorage.getItem(projectsKey) ?? "null")).toEqual([
        newerProject,
      ]);
    });

    it.each(["listFolders", "sidebarSummary"])(
      "keeps loaded projects navigable when %s fails",
      async (method) => {
        const slot = renderSlot(
          navigationRegistration,
          { subPath: "all" },
          {
            rpc: seededRpc({
              [method]: () => Promise.reject(new Error("boom")),
            }),
          },
        );
        fireEvent.click(await slot.findByText(project.name));
        expect(slot.navigateCalls).toContainEqual({
          method: "toPluginPanel",
          path: "tasks",
          options: { subPath: PROJECT_ID },
        });
      },
    );
  });

  it("shows the error, not the previous route's rows, when a route change fails", async () => {
    const tasks = [
      {
        ...pagerTask("TSK-4", "todo", 1),
        title: "Scope truth",
        description: "",
        labelIds: [],
      },
    ];
    const rpc = seededRpc({
      listLabels: () => ({ labels: [] }),
      listTasks: () => ({ tasks }),
      listActiveTaskThreads: () => Promise.reject(new Error("active fetch failed")),
    });
    const Panel = app.navPanels[0]!.component;
    const slot = renderSlot(app.navPanels[0]!, { subPath: "all" }, { rpc });
    await slot.findByText("Scope truth");

    slot.lifecycle.rerender(<Panel subPath="active" />);
    await slot.findByText("Couldn't load tasks");
    expect(slot.getByText("active fetch failed")).toBeDefined();
    expect(slot.queryByText("Scope truth")).toBeNull();
    expect(slot.queryByText("No agents working right now")).toBeNull();
  });

  it("shows the empty state and opens the New project dialog", async () => {
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "" },
      {
        rpc: emptyRpc,
      },
    );
    await slot.findByText("No projects yet");
    fireEvent.click(slot.getByRole("button", { name: /New project/ }));
    await slot.findByText("Projects group tasks under a shared key prefix.");
  });

  it("does not paint another scope's empty state while its own rows load", async () => {
    const tasks = [
      {
        ...pagerTask("TSK-4", "todo", 1),
        title: "Scope truth",
        description: "",
        labelIds: [],
      },
    ];
    let deferAll = false;
    const pendingAll: Array<() => void> = [];
    const rpc = seededRpc({
      listLabels: () => ({ labels: [] }),
      listTasks: (input: { statuses?: string[] }) => {
        const matching = tasks.filter(
          (task) => input.statuses === undefined || input.statuses.includes(task.status),
        );
        if (!deferAll) return { tasks: matching };
        return new Promise((resolve) => {
          pendingAll.push(() => resolve({ tasks: matching }));
        });
      },
    });
    const Panel = app.navPanels[0]!.component;
    const slot = renderSlot(app.navPanels[0]!, { subPath: "active" }, { rpc });
    await slot.findByText("No agents working right now");

    deferAll = true;
    slot.lifecycle.rerender(<Panel subPath="all" />);
    await waitFor(() => expect(pendingAll.length).toBeGreaterThan(0));
    expect(slot.queryByText("No tasks yet")).toBeNull();
    expect(slot.queryByText("No agents working right now")).toBeNull();
    act(() => {
      for (const release of pendingAll.splice(0)) release();
    });
    await slot.findByText("Scope truth");
  });

  it("shows active sub-tasks under their parent and matches the sidebar Active count", async () => {
    const activeSolo = makeTask({
      id: "01HZT5ZZZZZZZZZZZZZZZZZZT5",
      projectId: PROJECT_ID,
      key: "TSK-18",
      number: 18,
      status: "in_progress",
      title: "Solo active",
    });
    const idleParent = makeTask({
      id: "01HZT6ZZZZZZZZZZZZZZZZZZT6",
      projectId: PROJECT_ID,
      key: "TSK-16",
      number: 16,
      title: "Idle parent",
    });
    const activeChild = makeTask({
      id: "01HZT7ZZZZZZZZZZZZZZZZZZT7",
      projectId: PROJECT_ID,
      key: "TSK-17",
      number: 17,
      parentTaskId: idleParent.id,
      status: "in_progress",
      title: "Active child",
    });
    const allTasks = [activeSolo, idleParent, activeChild];
    const activeThreads = [activeSolo, activeChild].map((item, idx) => ({
      id: `01HZHZZZZZZZZZZZZZZZZZZZ0${idx}`,
      taskId: item.id,
      threadId: `thr_active_${idx}`,
      presetName: "Sonnet",
      title: "Worker",
      liveStatus: "working" as const,
      attachedAt: "2026-07-15T00:00:00.000Z",
      updatedAt: "2026-07-15T00:00:00.000Z",
    }));
    const rpc = seededRpc({
      listLabels: () => ({ labels: [] }),
      listActiveTaskThreads: () => ({ taskThreads: activeThreads }),
      listTasks: (raw: unknown) => {
        const input = rpcInput(raw);
        let rows = allTasks;
        if (Array.isArray(input.taskIds)) {
          const allowed = new Set(input.taskIds);
          rows = rows.filter((item) => allowed.has(item.id));
        }
        if (Array.isArray(input.statuses)) {
          const allowed = new Set(input.statuses);
          rows = rows.filter((item) => allowed.has(item.status));
        }
        return { tasks: rows };
      },
    });
    const navSlot = renderSlot(navigationRegistration, { subPath: "active" }, { rpc });
    const activeButton = (await navSlot.findByText("Active")).closest("button");
    expect(activeButton).toBeTruthy();
    expect(await within(activeButton!).findByText("2")).toBeTruthy();

    const slot = renderSlot(app.navPanels[0]!, { subPath: "active" }, { rpc });
    expect(await slot.findByText("2 tasks")).toBeTruthy();
    await slot.findByText("TSK-18");
    await slot.findByText("TSK-16");
    await slot.findByText("TSK-17");
  });

  it("loads closed rows once a stored status filter is cleared", async () => {
    window.localStorage.setItem(
      LIST_PREFERENCE_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        scopes: {
          all: { filters: { statuses: ["todo"], priorities: [], labelNames: [] }, sort: "manual" },
        },
      }),
    );
    const open = { ...pagerTask("TSK-1", "todo", 1), title: "Open work" };
    const finished = { ...pagerTask("TSK-2", "done", 2), title: "Finished work" };
    const rpc = seededRpc({
      listLabels: () => ({ labels: [] }),
      listTasks: (input: { statuses?: string[] }) => ({
        tasks: [open, finished].filter(
          (task) => input.statuses === undefined || input.statuses.includes(task.status),
        ),
      }),
    });
    const slot = renderSlot(app.navPanels[0]!, { subPath: "all" }, { rpc });
    await slot.findByText("Open work");
    expect(slot.queryByText("Finished work")).toBeNull();

    fireEvent.keyDown(slot.getByRole("button", { name: /^Status/ }), { key: "Enter" });
    fireEvent.click(await slot.findByRole("menuitemcheckbox", { name: /Todo/ }));
    await slot.findByText("Finished work");
    expect(slot.getByText("Open work")).toBeDefined();
  });

  it("renders board and task subPaths without plugin-owned sidebar chrome", async () => {
    const boardSlot = renderSlot(
      app.navPanels[0]!,
      { subPath: `${PROJECT_ID}?view=board` },
      { rpc: seededRpc() },
    );
    await boardSlot.findByText("Backlog");
    await boardSlot.findByText("In Review");
    expect(boardSlot.getByText("Tasks Plugin")).toBeDefined();
    expect(boardSlot.queryByRole("button", { name: /sidebar/i })).toBeNull();
    cleanup();

    const taskSlot = renderSlot(app.navPanels[0]!, { subPath: "task/TSK-4" }, { rpc: seededRpc() });
    await taskSlot.findByText(/Task TSK-4 was not found/);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(taskSlot.navigateCalls).toContainEqual({
      method: "toPluginPanel",
      path: "tasks",
      options: { subPath: "all" },
    });
  });

  it("renders sidebar navigation and routes through the plugin panel", async () => {
    const slot = renderSlot(
      navigationRegistration,
      { subPath: "all" },
      {
        rpc: seededRpc(),
      },
    );
    await slot.findByText("Tasks Plugin");
    expect(slot.getByRole("button", { name: /^All tasks/ })).toBeDefined();
    expect(slot.getByRole("button", { name: "Manage" })).toBeDefined();

    fireEvent.click(slot.getByTitle("Tasks Plugin"));
    expect(slot.navigateCalls).toContainEqual({
      method: "toPluginPanel",
      path: "tasks",
      options: { subPath: PROJECT_ID },
    });
  });

  it("does not mount New project queries until the dialog opens", async () => {
    let bbProjectCalls = 0;
    const slot = renderSlot(
      navigationRegistration,
      { subPath: "all" },
      {
        rpc: seededRpc({
          listBbProjects: () => {
            bbProjectCalls += 1;
            return { bbProjects: [] };
          },
        }),
      },
    );
    await slot.findByRole("button", { name: "New project" });
    expect(bbProjectCalls).toBe(0);

    fireEvent.click(slot.getByRole("button", { name: "New project" }));

    await slot.findByText("Projects group tasks under a shared key prefix.");
    expect(bbProjectCalls).toBeGreaterThan(0);
  });

  it("routes 'manage' to the manage panel from sidebar navigation", async () => {
    const panel = renderSlot(
      navigationRegistration,
      { subPath: "all" },
      {
        rpc: seededRpc(),
      },
    );
    await panel.findByRole("button", { name: "Manage" });
    fireEvent.click(panel.getByRole("button", { name: "Manage" }));
    expect(panel.navigateCalls).toContainEqual({
      method: "toPluginPanel",
      path: "tasks",
      options: { subPath: "manage" },
    });
    cleanup();

    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "manage" },
      {
        rpc: seededRpc({ listLabels: () => ({ labels: [] }) }),
      },
    );
    await slot.findByText("Labels, agent presets, and folders.");
  });

  it("opens quick-create on bare 'c' but not from editable targets or dialogs", async () => {
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "all" },
      {
        rpc: seededRpc(),
      },
    );
    await slot.findByText("All tasks");
    fireEvent.keyDown(window, { key: "c" });
    await slot.findByRole("dialog");
    fireEvent.keyDown(window, { key: "c" });
    expect(slot.getAllByRole("dialog")).toHaveLength(1);
  });

  it("marks only new-worktree presets with the worktree hint", async () => {
    const basePreset = {
      id: "01HZZZZZZZZZZZZZZZZZZZZZE1",
      name: "Default env",
      providerId: "claude-code",
      modelId: "claude-sonnet-5",
      reasoningLevel: "medium",
      serviceTier: null,
      permissionMode: "accept-edits",
      environmentKind: "project-default",
      baseBranch: null,
      machineId: null,
      instructions: "",
      builtin: false,
      createdAt: "2026-07-15T00:00:00.000Z",
    };
    const slot = renderSlot(
      navigationRegistration,
      { subPath: "all" },
      {
        rpc: seededRpc({
          listPresets: () => ({
            presets: [
              basePreset,
              {
                ...basePreset,
                id: "01HZZZZZZZZZZZZZZZZZZZZZE2",
                name: "Worktree env",
                environmentKind: "new-worktree",
                baseBranch: "main",
              },
            ],
          }),
        }),
      },
    );
    await slot.findByText("Worktree env");
    expect(slot.getByText("Default env")).toBeDefined();
    expect(slot.getAllByLabelText("Spawns a new worktree")).toHaveLength(1);
  });

  it("refetches sidebar data when invalidation channels fire", async () => {
    let projectCalls = 0;
    const slot = renderSlot(
      navigationRegistration,
      { subPath: "all" },
      {
        rpc: seededRpc({
          listProjects: () => {
            projectCalls += 1;
            return { projects: [project] };
          },
        }),
      },
    );
    await slot.findByText("Tasks Plugin");
    const before = projectCalls;
    await slot.emitRealtime("projects:changed", { projectId: null });
    await waitFor(() => expect(projectCalls).toBeGreaterThan(before));
    const settled = projectCalls;
    await slot.emitRealtime("comments:changed", { taskId: "x" });
    expect(projectCalls).toBe(settled);
  });
});
