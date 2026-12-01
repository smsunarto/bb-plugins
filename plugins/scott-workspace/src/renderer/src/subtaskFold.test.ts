// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/subtaskFold.test.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Unchanged apart from this header and formatting.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Model } from "../../shared/model";
import type { Task } from "../../shared/types";
import { useModel } from "./data";
import { DEFAULT_PREFS, getUI, setUI, useUI } from "./store";
import { TasksView } from "./TasksView";

vi.hoisted(() => {
  const saved = new Map<string, string>();
  globalThis.localStorage = {
    getItem: (k: string) => saved.get(k) ?? null,
    setItem: (k: string, v: string) => void saved.set(k, v),
  } as Storage;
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

const task: Task = {
  _id: "task",
  _creationTime: 1,
  num: 7,
  title: "Ship the fold",
  notes: "",
  status: "todo",
  priority: 0,
  tags: [],
  length: 30,
  link: "",
  checklist: [
    { text: "Mac", done: true },
    { text: "Parity", done: false },
  ],
  createdAt: 1,
  updatedAt: 1,
};

function render() {
  vi.mocked(useModel).mockReturnValue(
    new Model({ tasks: [task], sessions: [], tags: [], nextNum: 8 }),
  );
  vi.mocked(useUI).mockReturnValue(getUI());
  const html = renderToStaticMarkup(createElement(TasksView));
  return {
    html,
    subrows: html.match(/class="row subrow/g)?.length ?? 0,
    pill: html.match(/<(button|span)[^>]*class="subc[^"]*"[^>]*>/)?.[0] ?? "",
  };
}

beforeEach(() =>
  setUI({ ...DEFAULT_PREFS, folded: {}, picked: [], project: null, tag: null, page: "tasks" }),
);

describe("folding a task's subtasks from its pill", () => {
  it("shows the subtask rows under an open pill with a chevron", () => {
    const { subrows, pill, html } = render();
    expect(subrows).toBe(2);
    expect(pill).toMatch(/^<button[^>]*aria-expanded="true"/);
    expect(pill).toContain('title="Hide subtasks"');
    expect(html).toMatch(/1\/2<span class="chev">/);
  });

  it("drops the folded task's subtask rows and turns the chevron", () => {
    setUI({ folded: { task: true } });
    const { subrows, pill } = render();
    expect(subrows).toBe(0);
    expect(pill).toMatch(/aria-expanded="false"/);
    expect(pill).toContain("shut");
  });

  it("keeps the fold as a saved display preference", () => {
    setUI((s) => ({ folded: { ...s.folded, task: true } }));
    expect(JSON.parse(localStorage.getItem("scott-workspace.display") ?? "{}").folded).toEqual({
      task: true,
    });
  });

  it("is a plain count while picking several tasks", () => {
    setUI({ picked: ["task"] });
    const { subrows, pill } = render();
    expect(subrows).toBe(2);
    expect(pill).toMatch(/^<span/);
  });

  it("is a plain count with nothing nested when Show subtasks is off, whatever the fold", () => {
    setUI({ showSubtasks: false, folded: { task: false } });
    const { subrows, pill } = render();
    expect(subrows).toBe(0);
    expect(pill).toMatch(/^<span/);
  });
});
