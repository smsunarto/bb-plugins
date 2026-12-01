// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/shared/tasksOverview.test.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Unchanged apart from this header and formatting.
import { describe, expect, it } from "vitest";
import { Model } from "./model";
import type { Project, Status, Task } from "./types";
import {
  flatRows,
  groups,
  groupShut,
  hiddenStatuses,
  projectTabs,
  sectioned,
  visibleTasks,
} from "./tasksModel";

const T = (num: number, f: Partial<Task> = {}): Task => ({
  _id: "t" + num,
  _creationTime: 0,
  num,
  title: "Task " + num,
  notes: "",
  status: "todo",
  priority: 0,
  tags: [],
  length: 60,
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
const m = new Model({
  tasks: [
    T(1, { project: "fc", status: "backlog" }),
    T(2, { project: "fc", status: "todo" }),
    T(3, { project: "fc", status: "progress" }),
    T(4, { project: "fc", status: "review" }),
    T(5, { project: "home", status: "progress" }),
    T(6, { project: "orbit", status: "backlog" }),
    T(7, { status: "backlog" }),
    T(8, { project: "fc", status: "done", completedAt: 1 }),
    T(9, { project: "gone", status: "todo" }),
  ],
  sessions: [],
  tags: [],
  nextNum: 10,
  projects: [
    P("fc", "Firecrawl", 0),
    P("home", "Home", 1),
    P("orbit", "Orbit", 2),
    P("empty", "Writing", 3),
  ],
});
const ui = {
  tag: null,
  group: "status" as const,
  order: "manual" as const,
  hidden: ["canceled"] as Status[],
  showEmpty: false,
  layout: "list" as const,
  pjTab: null as string | null,
  project: null as string | null,
};
const keys = (v: Parameters<typeof groups>[1]) =>
  groups(m, v).map((g) => `${g.key} ${g.items.map((t) => t.num).join(",")}`);

describe("the Tasks overview by project", () => {
  it("lists each project in order, its statuses In Progress first and Backlog last, then No project, then Done", () => {
    expect(keys(ui)).toEqual([
      "pj-fc:s-progress 3",
      "pj-fc:s-review 4",
      "pj-fc:s-todo 2",
      "pj-fc:s-backlog 1",
      "pj-home:s-progress 5",
      "pj-orbit:s-backlog 6",
      "pj-none:s-todo 9",
      "pj-none:s-backlog 7",
      "done 8",
    ]);
    expect(groups(m, ui)[0].section).toEqual({ key: "pj-fc", project: "fc" });
  });

  it("folds every Backlog until you open it, and a folded project hides all its rows", () => {
    const gs = groups(m, ui);
    expect(gs.filter((g) => g.shut).map((g) => g.key)).toEqual([
      "pj-fc:s-backlog",
      "pj-orbit:s-backlog",
      "pj-none:s-backlog",
    ]);
    expect(flatRows(m, { ...ui, collapsed: { done: true } })).toEqual([
      "t3",
      "t4",
      "t2",
      "t5",
      "t9",
    ]);
    expect(flatRows(m, { ...ui, collapsed: { done: true, "pj-fc:s-backlog": false } })).toEqual([
      "t3",
      "t4",
      "t2",
      "t1",
      "t5",
      "t9",
    ]);
    expect(flatRows(m, { ...ui, collapsed: { done: true, "pj-fc": true } })).toEqual(["t5", "t9"]);
    expect(groupShut({ "pj-home": true }, gs[4])).toBe(true);
    expect(groupShut({}, gs[0])).toBe(false);
  });

  it("lists All, then each project in order, without task counts", () => {
    expect(projectTabs(m)).toEqual([
      { id: null, name: "All" },
      { id: "fc", name: "Firecrawl" },
      { id: "home", name: "Home" },
      { id: "orbit", name: "Orbit" },
      { id: "empty", name: "Writing" },
    ]);
  });

  it("shows a picked project as its own view does, and falls back to All once that project is gone", () => {
    const fc = { ...ui, pjTab: "fc" };
    expect(sectioned(m, fc)).toBe(false);
    expect(keys(fc)).toEqual(["s-backlog 1", "s-todo 2", "s-progress 3", "s-review 4", "s-done 8"]);
    expect(keys(fc)).toEqual(keys({ ...ui, project: "fc" }));
    expect(visibleTasks(m, fc).map((t) => t.num)).toEqual([1, 2, 3, 4, 8]);
    expect(hiddenStatuses(m, { ...fc, hidden: ["backlog"] })).toEqual([
      { status: "backlog", name: "Backlog", n: 1 },
    ]);
    expect(keys({ ...ui, pjTab: "deleted" })).toEqual(keys(ui));
  });

  it("keeps the flat status groups in a project view, on the board, under other groupings and on the phone", () => {
    const flat = ["s-backlog", "s-todo", "s-progress", "s-review", "s-done"];
    expect(groups(m, { ...ui, project: "fc", pjTab: "home" }).map((g) => g.key)).toEqual(flat);
    expect(sectioned(m, { ...ui, layout: "board" })).toBe(false);
    expect(groups(m, { ...ui, layout: "board" }).some((g) => g.section)).toBe(false);
    expect(sectioned(m, { ...ui, group: "priority" })).toBe(false);
    const { pjTab: _tab, layout: _layout, ...phone } = ui;
    expect(groups(m, phone).some((g) => g.section)).toBe(false);
  });
});
