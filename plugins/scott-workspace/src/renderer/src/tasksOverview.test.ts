// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/tasksOverview.test.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Model } from "../../shared/model";
import type { Project, Task } from "../../shared/types";
import { useModel } from "./data";
import { DEFAULT_PREFS, getUI, setUI, useUI } from "./store";
import { TasksView } from "./TasksView";

const saved = vi.hoisted(() => {
  const saved = new Map<string, string>();
  globalThis.localStorage = {
    getItem: (k: string) => saved.get(k) ?? null,
    setItem: (k: string, v: string) => void saved.set(k, v),
  } as Storage;
  return saved;
});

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
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return {
    ...react,
    useSyncExternalStore: (subscribe: () => () => void, get: () => unknown) =>
      react.useSyncExternalStore(subscribe, get, get),
  };
});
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

const T = (num: number, f: Partial<Task>): Task => ({
  _id: "t" + num,
  _creationTime: 1,
  num,
  title: "Task " + num,
  notes: "",
  status: "todo",
  priority: 0,
  tags: [],
  length: 30,
  link: "",
  checklist: [],
  createdAt: num,
  updatedAt: num,
  ...f,
});
const P = (id: string, name: string, order: number): Project => ({
  _id: id,
  _creationTime: 0,
  name,
  color: "oklch(70% .14 50)",
  order,
  createdAt: 0,
});
const model = new Model({
  tasks: [
    T(1, { project: "fc", status: "backlog" }),
    T(2, { project: "fc" }),
    T(3, { project: "fc", status: "progress" }),
    T(4, { project: "home", status: "progress" }),
    T(5, { project: "orbit", status: "backlog" }),
  ],
  sessions: [],
  tags: [],
  nextNum: 6,
  projects: [P("fc", "Firecrawl", 0), P("home", "Home", 1), P("orbit", "Orbit", 2)],
});

function render() {
  vi.mocked(useModel).mockReturnValue(model);
  vi.mocked(useUI).mockReturnValue(getUI());
  return renderToStaticMarkup(createElement(TasksView));
}
const tabs = (html: string) =>
  [...html.matchAll(/<button role="tab" aria-selected="(true|false)"[^>]*>(.*?)<\/button>/g)].map(
    ([, on, inner]) =>
      (on === "true" ? "*" : "") +
      inner
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim(),
  );
const folded = (html: string) =>
  [...html.matchAll(/<div class="grp collapsed"><div class="gh">.*?<span>([^<]+)<\/span>/g)].map(
    ([, name]) => name,
  );
const shown = (html: string) => [...html.matchAll(/data-task="(t\d)"/g)].map(([, id]) => id);

beforeEach(() =>
  setUI({
    ...DEFAULT_PREFS,
    order: "manual",
    picked: [],
    project: null,
    tag: null,
    page: "tasks",
    collapsed: { done: true },
  }),
);

describe("the Tasks overview tab bar", () => {
  it("names All and each project from the data, without task counts", () => {
    expect(tabs(render())).toEqual(["*All", "Firecrawl", "Home", "Orbit"]);
  });

  it("groups All by project, In Progress first, with Backlog folded and no project pill", () => {
    const html = render();
    expect(
      [...html.matchAll(/<div class="pgh">.*?<span class="pgname"[^>]*>([^<]+)<\/span>/g)].map(
        ([, name]) => name,
      ),
    ).toEqual(["Firecrawl", "Home", "Orbit"]);
    expect(shown(html)).toEqual(["t3", "t2", "t1", "t4", "t5"]);
    expect(folded(html)).toEqual(["Backlog", "Backlog"]);
    expect(html).not.toContain('class="pj"');
  });

  it("shows a picked project as its own view does and keeps the pick across launches", async () => {
    setUI({ pjTab: "fc" });
    const html = render();
    expect(tabs(html)[1]).toBe("*Firecrawl");
    expect(html).not.toContain('class="psec');
    expect(shown(html)).toEqual(["t1", "t2", "t3"]);
    expect(JSON.parse(saved.get("scott-workspace.display") ?? "{}").pjTab).toBe("fc");
    vi.resetModules();
    const relaunched = await vi.importActual<typeof import("./store")>("./store");
    expect(relaunched.getUI().pjTab).toBe("fc");
  });

  it("opens a Backlog you unfold, and leaves the bar out of a project page", () => {
    setUI({ collapsed: { done: true, "pj-fc:s-backlog": false } });
    expect(folded(render())).toEqual(["Backlog"]);
    setUI({ project: "home" });
    expect(render()).not.toContain('role="tablist"');
  });
});
