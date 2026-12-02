// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/Tabs.tsx.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// yoji kept a row of tabs, each on a route (Tasks, a project, a task, Calendar…). Workspace is one bb page, and bb's
// own history is its tabs: a route is the page's sub-path, `tasks` at the root and `task/<id>` for a task page.
// The page (app.tsx) hands its navigator to `bindNavigation`; until then a route change only updates the UI state.
import { afterRender } from "./actions";
import { liveQuery } from "./splitBridge";
import { getUI, setUI } from "./store";

export type Route =
  | { kind: "tasks" }
  | { kind: "project"; id: string }
  | { kind: "task"; id: string };

let navigate: ((subPath: string, replace: boolean) => void) | null = null;
let back: (() => void) | null = null;
/** The route path bb shows, or is about to show after a navigation this module asked for. */
let at = "";
/** Whether a list entry sits under the task page in bb's history, pushed by this page, so bb's Back returns to it. */
let pushedTask = false;

/** The page's bb navigation: `to` opens a sub-path (replacing the entry when asked), `goBackTo` is bb's Back. */
export function bindNavigation(
  to: (subPath: string, replace: boolean) => void,
  goBackTo: () => void,
): () => void {
  navigate = to;
  back = goBackTo;
  return () => {
    if (navigate === to) navigate = back = null;
  };
}

/** Moves bb to `path` unless it's already there or on its way. */
function go(path: string, replace: boolean): void {
  if (path === at) return;
  const task = path.startsWith("task/");
  if (!replace) pushedTask = task && (pushedTask || !at.startsWith("task/"));
  at = path;
  navigate?.(path, replace);
}

/** A sub-path bb navigated to (a link, bb's Back, or the echo of `go`): the UI moves to its route. */
export function showUrl(subPath: string): void {
  const r = parseRoute(subPath);
  const path = routePath(r);
  if (path !== at) pushedTask = false;
  at = path;
  showRoute(r);
}

/** The sub-path that shows a route. */
export const routePath = (r: Route): string =>
  r.kind === "task" ? `task/${r.id}` : r.kind === "project" ? `project/${r.id}` : "";

/** The route a sub-path shows; anything unknown is the task list. */
export function parseRoute(subPath: string): Route {
  const [kind, id] = subPath.split("/").map(decodeURIComponent);
  if (kind === "task" && id) return { kind: "task", id };
  if (kind === "project" && id) return { kind: "project", id };
  return { kind: "tasks" };
}

/** Puts the UI on a route (from a URL or an action) without touching bb's history, as yoji's tab switch did. */
export function showRoute(r: Route): void {
  const prev = getUI();
  if (r.kind === "task") {
    if (!(prev.page === "task" && prev.detail === r.id))
      setUI({
        page: "task",
        detail: r.id,
        sel: { kind: "task", id: r.id },
        picked: [],
        editing: null,
        peek: null,
      });
    return;
  }
  const project = r.kind === "project" ? r.id : null;
  if (prev.page === "tasks" && prev.project === project) return;
  const was = prev.page === "task" ? prev.detail : null;
  setUI({ page: "tasks", detail: null, project });
  if (was)
    afterRender(() => liveQuery(`.row[data-task="${was}"]`)?.scrollIntoView({ block: "center" }));
}

export function openTab(r: Route): void {
  go(routePath(r), false);
  showRoute(r);
}

/** A task's page, in bb's history so Back returns to the list. */
export function openTask(id: string): void {
  openTab({ kind: "task", id });
}

/** Back from a task page: bb's Back when this page pushed the task over the list, else the list in its place. */
export function goBack(): void {
  const project = getUI().project;
  const list: Route = project ? { kind: "project", id: project } : { kind: "tasks" };
  if (pushedTask && back) {
    pushedTask = false;
    at = routePath(list);
    back();
  } else go(routePath(list), true);
  showRoute(list);
}

/**
 * Brings bb's URL to the route the UI shows after an action changed the UI without navigating: deleting the open task
 * goes back, an undo that restored it under a new id swaps the entry, and opening a project or task pushes one. This is
 * yoji's App effect on `ui.detail`; the page runs it after every UI change, and it does nothing when the two agree.
 */
export function syncRoute(): void {
  const ui = getUI();
  if (ui.page === "task" && !ui.detail) return goBack();
  const want: Route =
    ui.page === "task" && ui.detail
      ? { kind: "task", id: ui.detail }
      : ui.project
        ? { kind: "project", id: ui.project }
        : { kind: "tasks" };
  const path = routePath(want);
  if (path !== at) go(path, want.kind === "task" && at.startsWith("task/"));
}
