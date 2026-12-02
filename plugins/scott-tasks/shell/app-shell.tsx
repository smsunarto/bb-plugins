import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PluginNavPanelProps } from "@get-bb/plugin-sdk/app";
import { useProjects } from "./data.js";
import { rememberTaskRecords, subscribeToTaskRecords } from "./collections.js";
import {
  parseTasksRoute,
  tasksRouteToSubPath,
  useTasksNavigation,
  type ResolvedTasksRoute,
  type TasksNavigation,
  type TasksRoute,
} from "./routes.js";
import { loadViewMode, storeViewMode } from "./view-preference.js";
import { TasksTopbar } from "./topbar.js";
import { ListView, type ListResume } from "../views/list/index.js";
import { showTaskError } from "../views/detail/toast.js";
import { BoardView } from "../views/board/index.js";
import { DetailView } from "../views/detail/index.js";
import { NewTaskDialog } from "../views/manage/new-task-dialog.js";
import { NewProjectDialog } from "../views/manage/new-project-dialog.js";
import { ManagePanel } from "../views/manage/manage-panel.js";
import { ViewEmptyState } from "../components/empty-state.js";
import { Button } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { isNonImeKey } from "@bb-plugins/ui/lib/ime-keyboard";
import { TasksDataRoot } from "./data-root.js";
import { useTasksPageFrame } from "./page-frame.js";
import { useTasksUi } from "./ui-store.js";
import { hasOpenOverlay } from "./keyboard.js";

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target.isContentEditable
  );
}

function RouteOutlet({
  route,
  onOpenTask,
  resume,
  onError,
}: {
  route: ResolvedTasksRoute;
  onOpenTask: (taskKey: string, resume: ListResume) => void;
  resume: ListResume | null;
  onError: (message: string) => void;
}) {
  const listProps = { onOpenTask, resume, onError };
  switch (route.kind) {
    case "all":
      return <ListView projectId={null} {...listProps} />;
    case "active":
    case "backlog":
      return <ListView projectId={null} scope={route.kind} {...listProps} />;
    case "manage":
      return <ManagePanel />;
    case "task":
      return <DetailView taskKey={route.taskKey} />;
    case "project":
      return route.view === "board" ? (
        <BoardView projectId={route.projectId} onError={onError} />
      ) : (
        <ListView projectId={route.projectId} scope={route.scope} {...listProps} />
      );
  }
}

function resolveRoute(route: TasksRoute): ResolvedTasksRoute {
  if (route.kind !== "project") return route;
  return { ...route, view: route.scope ? "list" : (route.view ?? loadViewMode(route.projectId)) };
}

/** Navigation that also remembers the view (list or board) chosen for each project. */
function useShellNavigation(): TasksNavigation {
  const tasksNavigation = useTasksNavigation();
  return useMemo<TasksNavigation>(
    () => ({
      go: (target, options) => {
        if (target.kind === "project" && target.view !== null && target.scope === undefined) {
          storeViewMode(target.projectId, target.view);
        }
        tasksNavigation.go(target, options);
      },
    }),
    [tasksNavigation],
  );
}

/**
 * The list the user last browsed: where Back returns, the rows the task pager steps through,
 * and the list state a return restores.
 */
function useBrowseMemory(subPath: string, route: ResolvedTasksRoute, navigation: TasksNavigation) {
  const lastBrowseRouteRef = useRef<TasksRoute | null>(null);
  const listResume = useRef<ListResume | null>(null);
  const [pagerRows, setPagerRows] = useState<ListResume["orderedRows"] | null>(null);
  const pagerRowsRef = useRef(pagerRows);
  pagerRowsRef.current = pagerRows;
  const openListTask = useCallback(
    (taskKey: string, resume: ListResume) => {
      // Retain what the user was browsing across detail-to-detail navigation.
      listResume.current = resume;
      setPagerRows(resume.orderedRows);
      navigation.go({ kind: "task", taskKey });
    },
    [navigation],
  );
  useEffect(
    () =>
      subscribeToTaskRecords((id, key) => {
        if (!listResume.current) return;
        setPagerRows((rows) => {
          const row = rows?.find((row) => row.id === id);
          if (!rows || !row || row.key === key) return rows;
          if (key === null) return rows.filter((row) => row.id !== id);
          return rows.map((row) => (row.id === id ? { id, key } : row));
        });
      }),
    [],
  );
  // Refreshes and project-wide changes reconcile these, since no query reports them.
  useEffect(
    () =>
      rememberTaskRecords(() => (listResume.current === null ? [] : (pagerRowsRef.current ?? []))),
    [],
  );
  useEffect(() => {
    if (route.kind !== "task") {
      lastBrowseRouteRef.current = route;
      listResume.current = null;
    }
    // oxlint-disable-next-line react/exhaustive-deps
  }, [subPath]);
  const back = useCallback(
    () => navigation.go(lastBrowseRouteRef.current ?? { kind: "all" }),
    [navigation],
  );
  const lastBrowseRoute = lastBrowseRouteRef.current;
  const resume =
    lastBrowseRoute && tasksRouteToSubPath(lastBrowseRoute) === tasksRouteToSubPath(route)
      ? listResume.current
      : null;
  const pagerScope =
    lastBrowseRoute === null
      ? null
      : { projectId: lastBrowseRoute.kind === "project" ? lastBrowseRoute.projectId : null };
  return {
    openListTask,
    back,
    resume,
    pagerRows: listResume.current === null ? null : pagerRows,
    pagerScope,
  };
}

/** Escape on a task page goes back, unless an editor or an open overlay takes the key. */
function useEscapeBack(active: boolean, back: () => void) {
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isNonImeKey(event, "Escape") || event.defaultPrevented) return;
      if (isEditableTarget(event.target)) return;
      if (hasOpenOverlay()) return;
      back();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, back]);
}

interface NewTaskDefaults {
  projectId: string | null;
  status: "backlog" | undefined;
}

/** The project and status a new task starts with from the current view. */
function newTaskDefaults(route: ResolvedTasksRoute): NewTaskDefaults {
  const projectId = route.kind === "project" ? route.projectId : null;
  const backlog =
    route.kind === "backlog" || (route.kind === "project" && route.scope === "backlog");
  return { projectId, status: backlog ? "backlog" : undefined };
}

/** C opens New task with the current view's defaults, unless an editor or overlay takes it. */
function useNewTaskShortcut({ projectId, status }: NewTaskDefaults) {
  const openNewTask = useTasksUi((state) => state.openNewTask);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "c" || event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.defaultPrevented || event.repeat) return;
      if (isEditableTarget(event.target)) return;
      if (hasOpenOverlay()) return;
      event.preventDefault();
      openNewTask({ projectId, status });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [openNewTask, projectId, status]);
}

function TasksAppShellContent({ subPath }: PluginNavPanelProps) {
  const pageRef = useRef<HTMLDivElement | null>(null);
  useTasksPageFrame(pageRef);
  const route = resolveRoute(parseTasksRoute(subPath));
  const navigation = useShellNavigation();
  const newTask = useTasksUi((state) => state.newTask);
  const openNewTask = useTasksUi((state) => state.openNewTask);
  const closeNewTask = useTasksUi((state) => state.closeNewTask);
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const projects = useProjects();
  const browse = useBrowseMemory(subPath, route, navigation);
  useEscapeBack(route.kind === "task", browse.back);
  const defaults = newTaskDefaults(route);
  useNewTaskShortcut(defaults);
  const noProjects = projects.data !== undefined && projects.data.length === 0;

  return (
    <div
      ref={pageRef}
      data-bb-plugin="scott-tasks"
      data-scott-tasks-page=""
      // On a phone, bb Monokai publishes the home indicator's strip as --plugin-page-bottom-inset:
      // the page runs under it and each scroller pads its own end by it.
      className="relative flex h-[calc(100%+var(--plugin-page-bottom-inset,0px))] min-h-0 mb-[calc(-1*var(--plugin-page-bottom-inset,0px))] bg-background text-foreground"
    >
      <main className="@container flex min-w-0 flex-1 flex-col">
        <TasksTopbar
          route={route}
          projects={projects.data}
          projectsFailed={projects.data === undefined && projects.error !== null}
          pagerRows={browse.pagerRows}
          pagerScope={browse.pagerScope}
          onNavigate={navigation.go}
          onNewTask={() => openNewTask(defaults)}
          onBack={browse.back}
        />
        <div
          className={
            route.kind === "project" && route.view === "board"
              ? "min-h-0 flex-1 overflow-hidden"
              : "min-h-0 flex-1 overflow-auto"
          }
        >
          {noProjects && route.kind !== "task" && route.kind !== "manage" ? (
            <ViewEmptyState
              icon="ListTodo"
              heading="No projects yet"
              description="Create a project to start tracking tasks and dispatching work to agents."
              action={
                <Button size="sm" onClick={() => setNewProjectOpen(true)}>
                  <Icon name="Plus" className="size-3.5" />
                  New project
                </Button>
              }
            />
          ) : (
            <RouteOutlet
              route={route}
              onOpenTask={browse.openListTask}
              resume={browse.resume}
              onError={showTaskError}
            />
          )}
        </div>
      </main>
      <NewTaskDialog
        open={newTask !== null}
        onOpenChange={(open) => {
          if (!open) closeNewTask();
        }}
        projectId={newTask?.projectId ?? null}
        defaultStatus={newTask?.status}
      />
      <NewProjectDialog open={newProjectOpen} onOpenChange={setNewProjectOpen} />
    </div>
  );
}

export function TasksAppShell(props: PluginNavPanelProps) {
  return (
    <TasksDataRoot>
      <TasksAppShellContent {...props} />
    </TasksDataRoot>
  );
}
