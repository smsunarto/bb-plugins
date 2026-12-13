// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/shared/tasksModel.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// The Tasks view's grouping, ordering and filters, shared by the list and the board on desktop and mobile.
import { byCreation } from "./order";
export { movedSubtask } from "./ops";
import { subKey } from "./selection";
import type { Model } from "./model";
import { addDays, fromKey, todayKey } from "./time";
import { lang, locale, t } from "./i18n";
import { PRIO_KEY, STATUS_KEY, type ChecklistItem, type Status, type Task } from "./types";

export type Layout = "list" | "board";
export type Grouping = "status" | "when" | "priority" | "tag" | "project" | "none";
export type Ordering = "manual" | "when" | "priority" | "created" | "updated" | "title";
export type DateFilter = "overdue" | "today" | "week" | "none";
export interface Filters {
  status: Status[];
  prio: number[];
  tags: string[];
  projects: string[];
  date: DateFilter[];
}
export const NO_FILTERS: Filters = { status: [], prio: [], tags: [], projects: [], date: [] };

/** The view settings the grouping reads: Display options, the filter bar, and the tag or project being shown. */
export interface TaskView {
  tag: string | null;
  project: string | null;
  group: Grouping;
  order: Ordering;
  showEmpty: boolean;
  /** Statuses kept out of the groups; they wait in the Hidden tray at the end of the view. */
  hidden: Status[];
  filters: Filters;
  collapsed: Record<string, boolean>;
  layout: Layout;
  /** The project tab the Mac's Tasks overview shows (null for All); absent where there's no tab bar. */
  pjTab?: string | null;
}

export type GroupIcon =
  | { status: Status }
  | { prio: number }
  | { tag: string | null }
  | { project: string | null }
  | { kind: "over" | "today" | "up" | "all" };

/** What dropping a task into a group changes. */
export type GroupTarget =
  | { status: Status }
  | { priority: number }
  | { tag: string | null }
  | { project: string | null };

export interface Group {
  key: string;
  name: string;
  icon: GroupIcon;
  items: Task[];
  /** New tasks added from this group's + button get this status. */
  status?: Status;
  target?: GroupTarget;
  /** The one status this group holds, so it can be hidden. */
  hides?: Status;
  /** Folded until you open it (Backlog under a project on the overview's All tab). */
  shut?: true;
  /** The project section it sits in on the overview's All tab, which folds with it. */
  section?: { key: string; project: string | null };
}

type View = Pick<TaskView, "tag" | "group" | "order" | "showEmpty" | "hidden"> &
  Partial<Pick<TaskView, "filters" | "project" | "pjTab" | "layout">>;

/** What counts as open in the tab bar, the project sections and the sidebar: Backlog and closed tasks don't. */
export const OPEN_STATUSES: Status[] = ["todo", "progress", "review", "blocked"];

/** The project the overview's tab bar narrows to: the picked one while it still exists, never inside a project view. */
export const overviewTab = (
  m: Model,
  ui: Partial<Pick<TaskView, "project" | "pjTab">>,
): string | null => (!ui.project && ui.pjTab && m.project(ui.pjTab) ? ui.pjTab : null);

/** The overview's All tab lists by project, then status, when the Mac's list is grouped by status. */
export const sectioned = (
  m: Model,
  ui: Partial<Pick<TaskView, "project" | "pjTab" | "layout" | "group">>,
): boolean =>
  ui.pjTab !== undefined &&
  !ui.project &&
  !overviewTab(m, ui) &&
  ui.group === "status" &&
  ui.layout !== "board";

/** The tab bar: All, then each project. */
export function projectTabs(m: Model): { id: string | null; name: string }[] {
  return [
    { id: null, name: t("tasks.tabAll") },
    ...m.projects.map((p) => ({ id: p._id as string | null, name: p.name })),
  ];
}

/** Whether a group is folded by its own toggle, or by default while it's `shut`. */
export const groupFolded = (
  collapsed: Record<string, boolean>,
  g: Pick<Group, "key" | "shut">,
): boolean => collapsed[g.key] ?? !!g.shut;

/** Whether a group's rows are out of sight: it's folded, or the project section it sits in is. */
export const groupShut = (
  collapsed: Record<string, boolean>,
  g: Pick<Group, "key" | "shut" | "section">,
): boolean => !!(g.section && collapsed[g.section.key]) || groupFolded(collapsed, g);

/** Whether a task passes the filter bar. Values within one filter are OR'd; filters are AND'd. */
export function passes(m: Model, t: Task, f: Filters | undefined, today = todayKey()): boolean {
  if (!f) return true;
  if (f.status.length && !f.status.includes(t.status)) return false;
  if (f.prio.length && !f.prio.includes(t.priority || 0)) return false;
  if (f.tags.length && !f.tags.some((x) => t.tags.includes(x))) return false;
  if (f.projects?.length && !f.projects.includes(m.project(t.project) ? t.project! : ""))
    return false;
  if (f.date.length) {
    const d = m.whenDay(t),
      week = addDays(fromKey(today), 7);
    const hit = f.date.some((k) =>
      k === "overdue"
        ? m.overdue(t)
        : k === "today"
          ? d === today
          : k === "week"
            ? !!d && d >= today && fromKey(d) < week
            : !d,
    );
    if (!hit) return false;
  }
  return true;
}

export const filterCount = (f: Filters): number =>
  f.status.length + f.prio.length + f.tags.length + (f.projects?.length ?? 0) + f.date.length;

/** Manual position: tasks never dragged keep their creation order. */
export const rankOf = (t: Task): number => t.rank ?? t.num * 1024;

/** Tasks in the current tag, project and filters, whatever their status. */
function inView(
  m: Model,
  ui: Pick<TaskView, "tag"> & Partial<Pick<TaskView, "filters" | "project" | "pjTab">>,
): Task[] {
  const project = ui.project || overviewTab(m, ui);
  const today = todayKey();
  return m.tasks.filter(
    (t) =>
      (!ui.tag || t.tags.includes(ui.tag)) &&
      (!project || t.project === project) &&
      passes(m, t, ui.filters, today),
  );
}

export function visibleTasks(
  m: Model,
  ui: Pick<TaskView, "tag" | "hidden"> & Partial<Pick<TaskView, "filters" | "project" | "pjTab">>,
): Task[] {
  return inView(m, ui).filter((t) => !ui.hidden.includes(t.status));
}

/** The Hidden tray: each hidden status that holds tasks in this view, with how many. */
export function hiddenStatuses(
  m: Model,
  ui: Pick<TaskView, "tag" | "hidden"> & Partial<Pick<TaskView, "filters" | "project" | "pjTab">>,
): { status: Status; name: string; n: number }[] {
  const ts = inView(m, ui);
  return STATUS_ORDER.filter((s) => ui.hidden.includes(s))
    .map((status) => ({
      status,
      name: t(STATUS_KEY[status]),
      n: ts.filter((x) => x.status === status).length,
    }))
    .filter((h) => h.n);
}

/** Every task in this view sits in a hidden status, so nothing would show but the Hidden tray. */
export function allHidden(
  m: Model,
  ui: Pick<TaskView, "tag" | "hidden"> & Partial<Pick<TaskView, "filters" | "project" | "pjTab">>,
): boolean {
  return !visibleTasks(m, ui).length && hiddenStatuses(m, ui).length > 0;
}

export function orderBy(m: Model, order: Ordering): (a: Task, b: Task) => number {
  const by = orderWithoutTies(m, order);
  // Workspace: ties fall back to creation time then id, so every window lists them the same way (shared/order.ts).
  return (a, b) => by(a, b) || byCreation(a, b);
}

function orderWithoutTies(m: Model, order: Ordering): (a: Task, b: Task) => number {
  const prio = (t: Task) => t.priority || 9;
  switch (order) {
    case "priority":
      return (a, b) => prio(a) - prio(b) || m.whenSort(a) - m.whenSort(b) || a.num - b.num;
    case "created":
      return (a, b) => b.createdAt - a.createdAt;
    case "updated":
      return (a, b) => b.updatedAt - a.updatedAt;
    case "manual":
      return (a, b) => rankOf(a) - rankOf(b);
    case "title":
      return (a, b) => a.title.localeCompare(b.title) || a.num - b.num;
    default:
      return (a, b) => m.whenSort(a) - m.whenSort(b) || prio(a) - prio(b) || a.num - b.num;
  }
}

const STATUS_ORDER: Status[] = [
  "backlog",
  "todo",
  "progress",
  "review",
  "blocked",
  "done",
  "canceled",
];

const isClosed = (t: Task) => t.status === "done" || t.status === "canceled";

/** A project section's statuses on the overview's All tab: what's moving first, Backlog last. */
const SECTION_ORDER: Status[] = ["progress", "review", "blocked", "todo", "backlog"];

function build(m: Model, ui: View): Group[] {
  const all = visibleTasks(m, ui);
  const by = orderBy(m, ui.order);
  const recent =
    ui.order === "when"
      ? (a: Task, b: Task) =>
          (b.completedAt ?? b.updatedAt) - (a.completedAt ?? a.updatedAt) || byCreation(a, b)
      : by;
  const closed: Group[] = [
    {
      key: "done",
      name: t(STATUS_KEY.done),
      icon: { status: "done" },
      target: { status: "done" },
      hides: "done",
      items: all.filter((t) => t.status === "done").sort(recent),
    },
    {
      key: "canceled",
      name: t(STATUS_KEY.canceled),
      icon: { status: "canceled" },
      target: { status: "canceled" },
      hides: "canceled",
      items: all.filter((t) => t.status === "canceled").sort(by),
    },
  ];
  if (sectioned(m, ui))
    return [
      ...[...m.projects.map((p) => p._id), null].flatMap((project) => {
        const section = { key: "pj-" + (project ?? "none"), project };
        const mine = all.filter((t) => (project ? t.project === project : !m.project(t.project)));
        return SECTION_ORDER.map((s): Group => ({
          key: section.key + ":s-" + s,
          hides: s,
          status: s,
          target: { status: s },
          name: t(STATUS_KEY[s]),
          icon: { status: s },
          items: mine.filter((t) => t.status === s).sort(by),
          section,
          ...(s === "backlog" ? { shut: true as const } : {}),
        }));
      }),
      ...closed,
    ];
  if (ui.group === "status")
    return STATUS_ORDER.map((s) => ({
      key: "s-" + s,
      hides: s,
      status: s === "done" || s === "canceled" ? undefined : s,
      target: { status: s },
      name: t(STATUS_KEY[s]),
      icon: { status: s },
      items: all.filter((t) => t.status === s).sort(s === "done" ? recent : by),
    }));
  const vis = all.filter((t) => !isClosed(t));
  if (ui.group === "priority")
    return [
      ...[1, 2, 3, 4, 0].map((p) => ({
        key: "p-" + p,
        target: { priority: p },
        name: t(PRIO_KEY[p]),
        icon: { prio: p },
        items: vis.filter((t) => (t.priority || 0) === p).sort(by),
      })),
      ...closed,
    ];
  if (ui.group === "tag")
    return [
      ...[...m.tagNames, null].map((tag) => ({
        key: "t-" + (tag ?? "none"),
        target: { tag },
        name: tag ?? t("tasks.noTag"),
        icon: { tag },
        items: vis.filter((t) => (tag ? t.tags[0] === tag : !t.tags.length)).sort(by),
      })),
      ...closed,
    ];
  if (ui.group === "project")
    return [
      ...[...m.projects.map((p) => p._id), null].map((project) => ({
        key: "pj-" + (project ?? "none"),
        target: { project },
        name: project ? m.project(project)!.name : t("tasks.noProject"),
        icon: { project },
        items: vis
          .filter((t) => (project ? t.project === project : !m.project(t.project)))
          .sort(by),
      })),
      ...closed,
    ];
  if (ui.group === "none")
    return [
      {
        key: "all",
        name: t("tasks.group.all"),
        icon: { kind: "all" },
        items: [...vis].sort(by),
        status: "todo",
      },
      ...closed,
    ];
  const g: Record<"over" | "today" | "up" | "un" | "review" | "blocked" | "backlog", Task[]> = {
    over: [],
    today: [],
    up: [],
    un: [],
    review: [],
    blocked: [],
    backlog: [],
  };
  const tk = todayKey();
  for (const t of vis) {
    if (t.status === "backlog" || t.status === "review" || t.status === "blocked")
      g[t.status].push(t);
    else if (m.overdue(t)) g.over.push(t);
    else {
      const d = m.whenDay(t);
      if (!d) g.un.push(t);
      else if (d === tk) g.today.push(t);
      else g.up.push(t);
    }
  }
  return [
    { key: "over", name: t("tasks.group.overdue"), icon: { kind: "over" }, items: g.over.sort(by) },
    { key: "today", name: t("time.today"), icon: { kind: "today" }, items: g.today.sort(by) },
    { key: "up", name: t("tasks.group.upcoming"), icon: { kind: "up" }, items: g.up.sort(by) },
    {
      key: "un",
      name: t("tasks.group.unscheduled"),
      icon: { status: "todo" },
      items: g.un.sort(by),
      status: "todo",
    },
    {
      key: "review",
      name: t(STATUS_KEY.review),
      icon: { status: "review" },
      items: g.review.sort(by),
      status: "review",
      hides: "review",
    },
    {
      key: "blocked",
      name: t(STATUS_KEY.blocked),
      icon: { status: "blocked" },
      items: g.blocked.sort(by),
      status: "blocked",
      hides: "blocked",
    },
    {
      key: "backlog",
      name: t(STATUS_KEY.backlog),
      icon: { status: "backlog" },
      items: g.backlog.sort(by),
      status: "backlog",
      hides: "backlog",
    },
    ...closed,
  ];
}

// Keyboard actions and rendering share one order per snapshot. Keep only grouping inputs, never the whole UI
// (which can retain editors and menus). The store replaces filter and hidden arrays on change.
const grouped = new WeakMap<Model, { inputs: unknown[]; result: Group[] }>();

/** Groups for the current view, minus hidden statuses. Treat the returned groups and their items as read-only. */
export function groups(m: Model, ui: View): Group[] {
  const inputs = [
    ui.tag,
    ui.project,
    ui.pjTab,
    ui.group,
    ui.order,
    ui.showEmpty,
    ui.hidden,
    ui.filters,
    ui.layout,
    todayKey(),
    lang(),
    locale(),
  ];
  const prev = grouped.get(m);
  if (prev && inputs.every((v, i) => v === prev.inputs[i])) return prev.result;
  const result = build(m, ui).filter(
    (g) => !(g.hides && ui.hidden.includes(g.hides)) && (ui.showEmpty || g.items.length),
  );
  grouped.set(m, { inputs, result });
  return result;
}

/** The status a subtask shows: Todo or Done from `done`, unless it has one of the other statuses. */
export const subtaskStatus = (it: Pick<ChecklistItem, "done" | "status">): Status =>
  it.status === "canceled"
    ? "canceled"
    : it.done
      ? "done"
      : it.status && it.status !== "done"
        ? it.status
        : "todo";

/** A subtask set to status `s`: Done and Canceled count as finished. */
export function withSubtaskStatus(it: ChecklistItem, s: Status): ChecklistItem {
  const next: ChecklistItem = { ...it, done: s === "done" || s === "canceled" };
  if (s === "todo" || s === "done") delete next.status;
  else next.status = s;
  return next;
}

/** Ticks a subtask off, or reopens it as Todo. */
export const toggledSubtask = (it: ChecklistItem): ChecklistItem =>
  withSubtaskStatus(it, it.done ? "todo" : "done");

/** How far through its subtasks a task is; `ratio` is 0 when there are none. */
export function subtaskProgress(items: readonly { done: boolean }[]): {
  done: number;
  total: number;
  ratio: number;
} {
  const done = items.filter((x) => x.done).length,
    total = items.length;
  return { done, total, ratio: total ? done / total : 0 };
}

const navigation = new WeakMap<Group[], { collapsed: TaskView["collapsed"]; ids: string[] }>();

/** Task ids in display order, skipping collapsed groups (for J/K). */
export function flatRows(
  m: Model,
  ui: View & Pick<TaskView, "collapsed" | "layout">,
): readonly string[] {
  const gs = groups(m, ui);
  const prev = navigation.get(gs);
  if (prev && prev.collapsed === ui.collapsed) return prev.ids;
  const ids = gs
    .filter((g) => ui.layout === "board" || !groupShut(ui.collapsed, g))
    .flatMap((g) => g.items.map((t) => t._id));
  navigation.set(gs, { collapsed: ui.collapsed, ids });
  return ids;
}

/** The list's rows in the order shown: each task, then its subtask rows (as "<task id>:<index>") while subtasks show and it isn't folded. */
export function listRows(
  m: Model,
  ui: View &
    Pick<TaskView, "collapsed" | "layout"> & {
      showSubtasks: boolean;
      folded: Record<string, boolean>;
    },
): string[] {
  return groups(m, ui)
    .filter((g) => ui.layout === "board" || !groupShut(ui.collapsed, g))
    .flatMap((g) =>
      g.items.flatMap((t) => [
        t._id,
        ...(ui.layout === "list" && ui.showSubtasks && !ui.folded[t._id]
          ? t.checklist.map((x, i) => subKey(t._id, x.id, i))
          : []),
      ]),
    );
}
