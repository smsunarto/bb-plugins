// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/tasksWindow.test.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Model } from "../../shared/model";
import { groups } from "../../shared/tasksModel";
import type { Task } from "../../shared/types";
import { useModel } from "./data";
import { offsetsOf, tailGap, windowRuns } from "./windowRuns";
import { DEFAULT_PREFS, getUI, setUI, useUI } from "./store";
import { TasksView } from "./TasksView";

const drawn = vi.hoisted(() => ({ status: 0 }));

vi.mock("./actions", () => ({
  DATE_FILTERS: [],
  TAG_COLORS: [],
  pickedRows: () => ({ tasks: [], subs: [] }),
  ...Object.fromEntries(
    [
      "clearPicks",
      "rangePick",
      "togglePick",
      "clickTask",
      "delSel",
      "loadOwners",
      "moveToGroup",
      "openDisplay",
      "openFilters",
      "openMenu",
      "openQuick",
      "pick",
      "pickSubtaskDate",
      "pickSubtaskOwner",
      "pickSubtaskStatus",
      "recolorProject",
      "reorder",
      "setProjectIcon",
      "toggleDone",
    ].map((name) => [name, vi.fn()]),
  ),
}));
// Workspace: the connection state lives in data.ts (yoji read it from integrationsData).
vi.mock("./data", () => ({
  act: vi.fn(),
  getModel: vi.fn(),
  useModel: vi.fn(),
  useConn: () => ({ ready: true, error: null }),
}));
vi.mock("./motion", () => ({ useFlip: vi.fn() }));
vi.mock("./store", async (original) => ({
  ...(await original<typeof import("./store")>()),
  useUI: vi.fn(),
}));
vi.mock("./icons", async (original) => {
  const real = await original<typeof import("./icons")>();
  return {
    ...real,
    StatusIcon: (p: Parameters<typeof real.StatusIcon>[0]) => (drawn.status++, real.StatusIcon(p)),
  };
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const ROW = 33,
  SCREEN = 600;
const T = (i: number, f: Partial<Task> = {}): Task => ({
  _id: "t" + i,
  _creationTime: 1,
  num: i,
  title: "Task " + i,
  notes: "",
  status: "todo",
  priority: 0,
  tags: [],
  length: 30,
  link: "",
  checklist: [],
  createdAt: i,
  updatedAt: i,
  rank: i * 1024,
  ...f,
});
const tasks = Array.from({ length: 600 }, (_, i) =>
  T(
    i,
    i % 4
      ? {}
      : {
          checklist: [
            { text: "Mara Quinn reviews", done: false },
            { text: "Ada Example signs off", done: true },
          ],
        },
  ),
);

let host: HTMLDivElement, root: ReturnType<typeof createRoot>;
const tl = () => host.querySelector<HTMLElement>(".tl")!;
const ids = () =>
  [...host.querySelectorAll<HTMLElement>(".row[data-task]")].map((r) => r.dataset.task!);
const order = (m: Model) => groups(m, getUI())[0]!.items.map((t) => t._id);

function draw(m: Model) {
  vi.mocked(useModel).mockReturnValue(m);
  vi.mocked(useUI).mockReturnValue(getUI());
  act(() => root.render(createElement(TasksView)));
}

beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get() {
      return (this as HTMLElement).classList.contains("tl") ? SCREEN : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get() {
      return (this as HTMLElement).classList.contains("row") ? ROW : 0;
    },
  });
});
afterAll(() => {
  delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
  delete (HTMLElement.prototype as { offsetHeight?: number }).offsetHeight;
});

beforeEach(() => {
  setUI({
    ...DEFAULT_PREFS,
    order: "manual",
    density: "compact",
    folded: {},
    picked: [],
    project: null,
    tag: null,
    page: "tasks",
    sel: null,
    editing: null,
    collapsed: {},
  });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  drawn.status = 0;
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("which rows a long list draws", () => {
  const offsets = offsetsOf([10, 10, 10, 10, 10, 10]);

  it("draws the rows overlapping the window, with the space of the rest before and after", () => {
    const runs = windowRuns(offsets, 15, 35);
    expect(runs).toEqual([{ start: 1, end: 4, gap: 10 }]);
    expect(tailGap(offsets, runs)).toBe(20);
  });

  it("adds pinned rows outside the window as runs of their own, each after its gap", () => {
    const runs = windowRuns(offsets, 0, 15, [5, 1]);
    expect(runs).toEqual([
      { start: 0, end: 2, gap: 0 },
      { start: 5, end: 6, gap: 30 },
    ]);
    expect(tailGap(offsets, runs)).toBe(0);
  });

  it("draws nothing for an empty window, and the whole list stays one gap", () => {
    expect(windowRuns(offsets, 40, 40)).toEqual([]);
    expect(tailGap(offsets, [])).toBe(60);
  });
});

describe("the Tasks list with hundreds of tasks", () => {
  const m = new Model({ tasks, sessions: [], tags: [], nextNum: 600 });

  it("draws only the rows about a screen around the view, with spacers keeping the list its full height", () => {
    draw(m);
    const shown = ids();
    expect(shown.length).toBeGreaterThan(20);
    expect(shown.length).toBeLessThan(80);
    expect(shown).toEqual(order(m).slice(0, shown.length));
    const inner = host.querySelector<HTMLElement>(".rows > div")!;
    const height = [...inner.children].reduce(
      (h, n) =>
        h +
        ((n as HTMLElement).classList.contains("row")
          ? ROW
          : parseFloat((n as HTMLElement).style.height)),
      0,
    );
    expect(height).toBe((600 + 150 * 2) * ROW);
  });

  it("draws the rows where the list is scrolled to", () => {
    draw(m);
    Object.defineProperty(tl(), "scrollTop", { configurable: true, value: 500 * ROW });
    tl().getBoundingClientRect = () => ({ top: 500 * ROW }) as DOMRect;
    act(() => void tl().dispatchEvent(new Event("scroll")));
    const shown = ids(),
      at = order(m);
    expect(shown).not.toContain(at[0]);
    expect(shown.length).toBeLessThan(80);
    expect(
      shown.map((id) => at.indexOf(id)).filter((i) => i > 300 && i < 360).length,
    ).toBeGreaterThan(10);
  });

  it("draws a selected row far off screen in its place, so moving the selection there can scroll it into view", () => {
    draw(m);
    const target = order(m)[590]!;
    expect(ids()).not.toContain(target);
    setUI({ sel: { kind: "task", id: target } });
    draw(m);
    const row = host.querySelector<HTMLElement>(`.row[data-task="${target}"]`)!;
    expect(row).not.toBeNull();
    const before = [...row.parentElement!.children].slice(
      0,
      [...row.parentElement!.children].indexOf(row),
    );
    const top = before.reduce(
      (h, n) =>
        h +
        ((n as HTMLElement).classList.contains("row")
          ? ROW
          : parseFloat((n as HTMLElement).style.height)),
      0,
    );
    const lines = tasks
      .filter((t) => order(m).indexOf(t._id) < 590)
      .reduce((n, t) => n + 1 + t.checklist.length, 0);
    expect(top).toBe(lines * ROW);
  });

  it("reuses offscreen subtasks on selection but updates the pinned row's position after folding", () => {
    const read = vi.fn(() => [{ id: "s", text: "Offscreen", done: false }]);
    const tasks = Array.from({ length: 500 }, (_, i) => T(i));
    Object.defineProperty(tasks[300], "checklist", { get: read });
    const model = new Model({ tasks, sessions: [], tags: [], nextNum: 501 });
    draw(model);
    expect(read).toHaveBeenCalled();
    read.mockClear();
    setUI({ sel: { kind: "task", id: "t499" } });
    draw(model);
    const gap = () => {
      const pinned = host.querySelector<HTMLElement>('.row[data-task="t499"]')!;
      const spacer = pinned.previousElementSibling;
      if (!(spacer instanceof HTMLElement)) throw new Error("Missing spacer");
      return parseFloat(spacer.style.height);
    };
    const before = gap();
    expect(before).toBeGreaterThan(300 * ROW);
    expect(read).not.toHaveBeenCalled();
    setUI({ folded: { t300: true } });
    draw(model);
    expect(gap()).toBe(before - ROW);
    expect(ids().at(-1)).toBe("t499");
  });

  // Workspace: quick add scrolls to the task it made, so that row is drawn wherever it sorts (no fill, a688).
  it("draws a just-created row far off screen, so quick add can scroll to it", () => {
    draw(m);
    const target = order(m)[590]!;
    expect(ids()).not.toContain(target);
    setUI({ reveal: target });
    draw(m);
    const row = host.querySelector<HTMLElement>(`.row[data-task="${target}"]`)!;
    expect(row).not.toBeNull();
    expect(row.className).not.toContain("flash");
  });

  it("redraws no row when only the clock ticks or something outside the list changes", () => {
    draw(m);
    drawn.status = 0;
    setUI((s) => ({ tick: s.tick + 1, toasts: [] }));
    draw(m);
    expect(drawn.status).toBeLessThanOrEqual(1);
  });

  it("redraws no row when a fresh snapshot brings the same tasks", () => {
    draw(m);
    drawn.status = 0;
    draw(new Model({ tasks: structuredClone(tasks), sessions: [], tags: [], nextNum: 600 }));
    expect(drawn.status).toBeLessThanOrEqual(1);
  });

  it("redraws only the rows a selection or a status change touches, and the group headers", () => {
    draw(m);
    const at = order(m);
    drawn.status = 0;
    setUI({ sel: { kind: "task", id: at[3]! } });
    draw(m);
    expect(drawn.status).toBeLessThanOrEqual(2);
    drawn.status = 0;
    draw(
      new Model({
        tasks: tasks.map((t) => (t._id === at[5] ? { ...t, status: "progress" } : t)),
        sessions: [],
        tags: [],
        nextNum: 600,
      }),
    );
    expect(drawn.status).toBeLessThanOrEqual(8);
  });
});
