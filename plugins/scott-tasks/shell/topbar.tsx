import { useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { eq, isNull } from "@tanstack/react-db";
import type { Project, Task } from "../shared/contract.js";
import { sortTasks } from "../shared/sort.js";
import { groupTasksByStatus } from "../views/list/lib.js";
import { tasksCollection } from "./collections.js";
import { useSidebarSummary, useTasksLiveQuery } from "./data.js";
import { refreshTasks } from "./sync.js";
import { useTasksUi } from "./ui-store.js";
import type { ResolvedTasksRoute, TaskViewMode, TasksRoute } from "./routes.js";
import { Button, CompactButton } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { cn } from "@/lib/utils";
import { ToggleGroup, ToggleGroupItem } from "@bb-plugins/ui/toggle-group";
import { Hint } from "../components/hint.js";

const REFRESH_TASKS_LABEL = "Refresh tasks";

interface PagerPosition {
  index: number;
  total: number;
  prevKey: string | null;
  nextKey: string | null;
}

export function pagerPosition(tasks: readonly Task[], taskKey: string): PagerPosition | null {
  const ordered = groupTasksByStatus(sortTasks(tasks, "manual")).flatMap((group) =>
    group.tasks.map(({ key }) => key),
  );
  return orderedPagerPosition(ordered, taskKey);
}

function orderedPagerPosition(ordered: readonly string[], taskKey: string): PagerPosition | null {
  const wanted = taskKey.toUpperCase();
  const index = ordered.findIndex((key) => key.toUpperCase() === wanted);
  if (index === -1) return null;
  return {
    index: index + 1,
    total: ordered.length,
    prevKey: ordered[index - 1] ?? null,
    nextKey: ordered[index + 1] ?? null,
  };
}

/**
 * A task page's project, after its key on a wide bar only. Until projects load it holds the
 * project's place; when the read fails or the project is unknown it is gone. It comes after the
 * key, with nothing after it, so neither its arrival nor its absence moves the key.
 */
function TaskProjectCrumb({
  project,
  pending,
  onNavigate,
}: {
  project: Project | null;
  pending: boolean;
  onNavigate: (route: TasksRoute) => void;
}) {
  if (project === null && !pending) return null;
  return (
    <span className="hidden min-w-0 items-center @md:inline-flex">
      {project === null ? (
        <span aria-hidden data-crumb-pending="" className="flex items-center gap-2">
          <Skeleton className="size-3 shrink-0 rounded-sm" />
          <Skeleton className="h-3 w-20" />
        </span>
      ) : (
        <button
          type="button"
          aria-label={`Project: ${project.name}`}
          className="flex min-w-0 items-center gap-2 text-muted-foreground transition-colors hover:text-foreground"
          onClick={() => onNavigate({ kind: "project", projectId: project.id, view: null })}
        >
          <span
            aria-hidden
            className="size-3 shrink-0 rounded-sm"
            style={{ backgroundColor: project.color }}
          />
          <span className="truncate">{project.name}</span>
        </button>
      )}
    </span>
  );
}

function TaskDetailPager({
  taskKey,
  rows,
  scope,
  keyProjectId,
  onNavigate,
}: {
  taskKey: string;
  rows: readonly Pick<Task, "id" | "key">[] | null;
  /** The list the page was opened from, or null when it was opened directly. */
  scope: { projectId: string | null } | null;
  /** The project whose prefix the key carries, once projects load. */
  keyProjectId: string | undefined;
  onNavigate: (route: TasksRoute) => void;
}) {
  // The page's own task read, shared with the detail view: a sub-task has no place among the
  // top-level siblings, so its page shows no pager. Opened directly, the pager steps through the
  // task's own project, known from the task itself rather than the projects list.
  const key = taskKey.trim().toUpperCase();
  const task = useTasksLiveQuery(["task-by-key", key], (q) =>
    q
      .from({ task: tasksCollection })
      .where(({ task }) => eq(task.key, key))
      .findOne(),
  );
  const projectId = scope === null ? (task.data?.projectId ?? keyProjectId) : scope.projectId;
  const siblings = useTasksLiveQuery(["task-pager", rows === null ? projectId : undefined], (q) => {
    if (rows !== null || projectId === undefined) return undefined;
    const topLevel = q
      .from({ task: tasksCollection })
      .where(({ task }) => isNull(task.parentTaskId));
    return projectId === null
      ? topLevel
      : topLevel.where(({ task }) => eq(task.projectId, projectId));
  });
  const position = useMemo(() => {
    if (rows !== null)
      return orderedPagerPosition(
        rows.map(({ key }) => key),
        taskKey,
      );
    return siblings.isReady && siblings.data ? pagerPosition(siblings.data, taskKey) : null;
  }, [siblings.isReady, siblings.data, taskKey, rows]);
  // Hold the pager's place while the order loads, so it does not push the bar in when it lands.
  const pending =
    rows === null &&
    !siblings.isError &&
    !task.isError &&
    (!task.isReady ||
      (task.data?.parentTaskId === null && (projectId === undefined || !siblings.isReady)));
  // The count's slot is sized from the total before the order loads, from the sidebar's count of
  // the same top-level tasks, so "111 / 113" lands in a slot already as wide as it.
  const summaries = useSidebarSummary();
  const expectedTotal =
    rows?.length ??
    position?.total ??
    summaries.data
      ?.filter((summary) => projectId === null || summary.projectId === projectId)
      .reduce((sum, summary) => sum + summary.taskCount, 0);
  if (pending) {
    return <TaskPager position={null} expectedTotal={expectedTotal} onNavigate={onNavigate} />;
  }
  if (!position) return null;
  return <TaskPager position={position} expectedTotal={expectedTotal} onNavigate={onNavigate} />;
}

/**
 * The count's slot width, in `ch`: two counts of the total's digits and " / ", and never under
 * two digits, so a total of 9 and of 10 share a slot. Tabular digits are 1ch each.
 */
export function pagerCountWidth(total: number | undefined): string {
  const digits = Math.max(2, String(Math.max(0, total ?? 0)).length);
  return `${digits * 2 + 3}ch`;
}

/** The pager; with no position it is the same box with its controls disabled. */
function TaskPager({
  position,
  expectedTotal,
  onNavigate,
}: {
  position: PagerPosition | null;
  /** The total the count will show, when known before the position is. */
  expectedTotal: number | undefined;
  onNavigate: (route: TasksRoute) => void;
}) {
  const step = (key: string | null) => {
    if (key !== null) onNavigate({ kind: "task", taskKey: key });
  };
  return (
    <div className="hidden shrink-0 items-center gap-1 text-xs tabular-nums text-muted-foreground @sm:flex">
      {/* A slot as wide as the total's count, counted right to left, so a position landing or
          changing does not move the buttons beside it. */}
      <span
        data-pager-count=""
        className={cn("hidden px-1 text-right @md:inline", !position && "invisible")}
        style={{ minWidth: pagerCountWidth(expectedTotal) }}
      >
        {position ? `${position.index} / ${position.total}` : "0 / 0"}
      </span>
      <Button
        variant="ghost"
        size="icon-xs"
        className="max-md:pointer-coarse:size-11"
        aria-label="Previous task"
        disabled={!position || position.prevKey === null}
        onClick={() => step(position?.prevKey ?? null)}
      >
        <Icon name="ChevronUp" className="size-3.5" />
      </Button>
      <Button
        variant="ghost"
        size="icon-xs"
        className="max-md:pointer-coarse:size-11"
        aria-label="Next task"
        disabled={!position || position.nextKey === null}
        onClick={() => step(position?.nextKey ?? null)}
      >
        <Icon name="ChevronDown" className="size-3.5" />
      </Button>
    </div>
  );
}

function ViewToggle({
  view,
  onChange,
}: {
  view: TaskViewMode;
  onChange: (view: TaskViewMode) => void;
}) {
  return (
    <ToggleGroup
      type="single"
      size="sm"
      aria-label="View"
      value={view}
      onValueChange={(next) => {
        // Pressing the current view emits "", which still pins that view as before.
        onChange(next === "list" || next === "board" ? next : view);
      }}
      className="gap-0.5"
    >
      <ToggleGroupItem
        value="list"
        aria-label="List"
        title="List view"
        className="h-7 gap-1.5 px-2 text-xs text-muted-foreground max-md:pointer-coarse:size-11"
      >
        <Icon name="ListView" className="size-4 shrink-0" />
        <span className="hidden @md:inline max-md:pointer-coarse:hidden">List</span>
      </ToggleGroupItem>
      <ToggleGroupItem
        value="board"
        aria-label="Board"
        title="Board view"
        className="h-7 gap-1.5 px-2 text-xs text-muted-foreground max-md:pointer-coarse:size-11"
      >
        <Icon name="Columns2" className="size-4 shrink-0" />
        <span className="hidden @md:inline max-md:pointer-coarse:hidden">Board</span>
      </ToggleGroupItem>
    </ToggleGroup>
  );
}

/**
 * Whether a finger is pressing the element, from the touch lifecycle itself. A phone does not
 * reliably select :active for a tap, so the press shows from pointerdown, follows the finger out
 * of the box and back, and ends on release or cancel. Mouse presses keep the hover and :active.
 */
function useTouchPress() {
  const [pressed, setPressed] = useState(false);
  const boxRef = useRef<DOMRect | null>(null);
  const end = () => {
    boxRef.current = null;
    setPressed(false);
  };
  return {
    pressed,
    handlers: {
      onPointerDown: (event: ReactPointerEvent<HTMLElement>) => {
        if (event.pointerType === "mouse" || !event.isPrimary) return;
        boxRef.current = event.currentTarget.getBoundingClientRect();
        setPressed(true);
      },
      // A touch stays captured by the button, so it gets no pointerleave on a slide-off.
      onPointerMove: (event: ReactPointerEvent<HTMLElement>) => {
        const box = boxRef.current;
        if (!box) return;
        const { clientX: x, clientY: y } = event;
        setPressed(x >= box.left && x <= box.right && y >= box.top && y <= box.bottom);
      },
      onPointerUp: end,
      onPointerCancel: end,
      onLostPointerCapture: end,
    },
  };
}

/**
 * New task: a toolbar button on desktop, a floating action button on a phone. The phone button
 * is recoloured to --primary, so it paints the kit's filled press for that fill itself.
 */
function NewTaskButton({ onNewTask }: { onNewTask: () => void }) {
  const press = useTouchPress();
  return (
    <Hint label="New task (C)" side="bottom">
      <Button
        size="sm"
        variant="ghost"
        data-pressed={press.pressed || undefined}
        {...press.handlers}
        className="h-7 gap-1 px-2 text-xs max-md:pointer-coarse:absolute max-md:pointer-coarse:bottom-[calc(1rem+var(--plugin-page-bottom-inset,0px))] max-md:pointer-coarse:right-4 max-md:pointer-coarse:z-30 max-md:pointer-coarse:h-12 max-md:pointer-coarse:rounded-full max-md:pointer-coarse:bg-primary max-md:pointer-coarse:px-4 max-md:pointer-coarse:text-sm max-md:pointer-coarse:text-primary-foreground max-md:pointer-coarse:shadow-md max-md:pointer-coarse:[--filled-press-base:var(--primary)] max-md:pointer-coarse:data-pressed:bg-(--filled-press) max-md:pointer-coarse:data-pressed:duration-0"
        aria-label="New task"
        aria-keyshortcuts="C"
        onClick={onNewTask}
      >
        <Icon name="Plus" className="size-3.5" />
        New task
      </Button>
    </Hint>
  );
}

function RefreshTasksButton() {
  const isRefreshing = useTasksUi((state) => state.refreshing);

  return (
    <Hint label={REFRESH_TASKS_LABEL} side="bottom">
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="size-7 shrink-0 text-muted-foreground hover:text-foreground active:bg-state-active active:text-foreground max-md:pointer-coarse:size-11"
        aria-label={REFRESH_TASKS_LABEL}
        aria-busy={isRefreshing}
        disabled={isRefreshing}
        onClick={refreshTasks}
      >
        <Icon
          name="RotateCcw"
          className={cn("size-3.5", isRefreshing && "animate-spin motion-reduce:animate-none")}
        />
      </Button>
    </Hint>
  );
}

const BROWSE_TABS = [
  { id: "all", label: "All", icon: "ListView" },
  { id: "active", label: "Active", icon: "Zap" },
  { id: "backlog", label: "Backlog", icon: "Circle" },
] as const;

function TaskViewTabs({
  route,
  onNavigate,
}: {
  route: Extract<ResolvedTasksRoute, { kind: "all" | "active" | "backlog" | "project" }>;
  onNavigate: (route: TasksRoute) => void;
}) {
  const current = route.kind === "project" ? (route.scope ?? "all") : route.kind;
  return (
    <nav aria-label="Task views" className="flex min-w-0 items-center gap-1">
      {BROWSE_TABS.map(({ id, label, icon }) => (
        <Button
          key={id}
          variant="ghost"
          size="sm"
          aria-current={id === current ? "page" : undefined}
          className={cn(
            "h-7 gap-1.5 px-2 text-xs max-md:pointer-coarse:h-11",
            id === current
              ? "bg-state-active font-semibold text-foreground"
              : "text-muted-foreground",
          )}
          onClick={() => {
            if (route.kind !== "project") {
              onNavigate({ kind: id });
              return;
            }
            onNavigate({
              kind: "project",
              projectId: route.projectId,
              view: id === "all" ? null : "list",
              ...(id === "all" ? {} : { scope: id }),
            });
          }}
        >
          <Icon name={icon} className="size-3.5" />
          {label}
        </Button>
      ))}
    </nav>
  );
}

/**
 * On a phone the selected tab already names All, Active, or Backlog, so those views drop
 * the title and the tabs share its row with the actions. A project keeps its name above.
 */
const PHONE_TABS_ONLY = {
  header:
    "max-md:pointer-coarse:grid max-md:pointer-coarse:grid-cols-[minmax(0,1fr)_auto] max-md:pointer-coarse:items-center",
  titleRow: "max-md:pointer-coarse:contents",
  title: "max-md:pointer-coarse:hidden",
  // Over the tabs row's right end, so its hairline runs under it. A grid item takes z-index
  // unpositioned; positioning it would anchor the phone's New task button here.
  actions:
    "max-md:pointer-coarse:z-10 max-md:pointer-coarse:col-start-2 max-md:pointer-coarse:row-start-1",
  tabs: "max-md:pointer-coarse:col-span-2 max-md:pointer-coarse:col-start-1 max-md:pointer-coarse:row-start-1",
};
const PHONE_TITLED: typeof PHONE_TABS_ONLY = {
  header: "",
  titleRow: "",
  title: "",
  actions: "",
  tabs: "",
};

interface TasksTopbarProps {
  route: ResolvedTasksRoute;
  projects: Project[] | undefined;
  /** The projects read failed: a task page drops its project crumb instead of holding it. */
  projectsFailed?: boolean;
  pagerScope: { projectId: string | null } | null;
  pagerRows: readonly Pick<Task, "id" | "key">[] | null;
  onNavigate: (route: TasksRoute) => void;
  onNewTask: () => void;
  onBack: () => void;
}

export function TasksTopbar({
  route,
  projects,
  projectsFailed = false,
  pagerScope,
  pagerRows,
  onNavigate,
  onNewTask,
  onBack,
}: TasksTopbarProps) {
  const project = useMemo(() => {
    if (route.kind === "project") {
      return (projects ?? []).find((p) => p.id === route.projectId) ?? null;
    }
    if (route.kind === "task") {
      const prefix = route.taskKey.split("-", 1)[0] ?? "";
      return (projects ?? []).find((p) => p.prefix === prefix) ?? null;
    }
    return null;
  }, [route, projects]);

  const browsing =
    route.kind === "all" ||
    route.kind === "active" ||
    route.kind === "backlog" ||
    route.kind === "project";
  const phone = browsing && route.kind !== "project" ? PHONE_TABS_ONLY : PHONE_TITLED;
  const breadcrumb = (() => {
    switch (route.kind) {
      case "all":
        return <span className="whitespace-nowrap font-semibold">All tasks</span>;
      case "active":
        return <span className="font-semibold">Active tasks</span>;
      case "backlog":
        return <span className="font-semibold">Backlog</span>;
      case "manage":
        return (
          <span className="flex items-center gap-2">
            <span className="whitespace-nowrap font-semibold">Manage</span>
            <span className="hidden text-xs font-normal text-muted-foreground @md:inline">
              labels, presets, folders
            </span>
          </span>
        );
      case "project":
        return (
          <span className="flex min-w-0 items-center gap-2">
            {/* The swatch's slot and gap are there from the first render, so the title does
                not move when the project's colour arrives. */}
            {project ? (
              <span
                aria-hidden
                data-project-swatch=""
                className="size-3 shrink-0 rounded-sm"
                style={{ backgroundColor: project.color }}
              />
            ) : (
              <Skeleton aria-hidden data-project-swatch="" className="size-3 shrink-0 rounded-sm" />
            )}
            <span className="truncate font-semibold">{project?.name ?? "Project"}</span>
            <Icon
              name="ChevronRight"
              className="size-3 shrink-0 text-muted-foreground max-md:pointer-coarse:hidden"
            />
            <span className="text-xs font-normal text-muted-foreground max-md:pointer-coarse:hidden">
              {route.scope === "active"
                ? "Active"
                : route.scope === "backlog"
                  ? "Backlog"
                  : "Tasks"}
            </span>
          </span>
        );
      case "task":
        return (
          <span className="flex min-w-0 items-center gap-2">
            <CompactButton
              variant="ghost"
              size="icon-sm"
              className="shrink-0 max-md:pointer-coarse:size-11"
              aria-label="Back (Esc)"
              onClick={onBack}
            >
              <Icon name="ChevronLeft" className="size-4" />
            </CompactButton>
            {/* The key is the route's own, so it draws at once and first: the project after
                it may arrive late or not at all without moving it. */}
            <span className="flex min-w-0 items-center gap-3">
              <span
                aria-current="page"
                data-task-key-crumb=""
                className="shrink-0 font-medium text-muted-foreground"
              >
                {route.taskKey}
              </span>
              <TaskProjectCrumb
                project={project}
                pending={projects === undefined && !projectsFailed}
                onNavigate={onNavigate}
              />
            </span>
          </span>
        );
    }
  })();

  return (
    <header
      className={cn(
        "shrink-0 bg-background px-3 @md:px-6",
        phone.header,
        // The title's column is as wide as its cap, not its text, so the view tabs beside it
        // keep their place as the title loads and from one page to the next.
        browsing &&
          "@3xl:grid @3xl:min-h-12 @3xl:grid-cols-[16rem_minmax(0,1fr)_auto] @3xl:items-center @3xl:gap-4",
      )}
    >
      <div
        className={cn(
          "flex min-h-11 items-center gap-2 text-sm",
          browsing
            ? "max-md:pointer-coarse:min-h-15 @3xl:contents"
            : "max-md:pointer-coarse:min-h-12",
          phone.titleRow,
        )}
      >
        <div
          className={cn(
            "min-w-0 flex-1 overflow-hidden",
            browsing &&
              "max-md:pointer-coarse:text-2xl max-md:pointer-coarse:tracking-tight @3xl:col-start-1 @3xl:row-start-1 @3xl:max-w-64",
            phone.title,
          )}
        >
          {breadcrumb}
        </div>
        <div
          className={cn(
            "flex shrink-0 items-center gap-2 @3xl:col-start-3 @3xl:row-start-1",
            phone.actions,
          )}
        >
          {route.kind === "task" && (
            <TaskDetailPager
              taskKey={route.taskKey}
              rows={pagerRows}
              scope={pagerScope}
              keyProjectId={project?.id}
              onNavigate={onNavigate}
            />
          )}
          <RefreshTasksButton />
          {/* A task needs a project; first run offers New project instead. */}
          {browsing && projects?.length !== 0 ? <NewTaskButton onNewTask={onNewTask} /> : null}
        </div>
      </div>
      {browsing ? (
        <div
          className={cn(
            "flex min-h-9 items-center justify-between gap-2 border-b border-border-hairline max-md:pointer-coarse:py-1 @3xl:col-start-2 @3xl:row-start-1 @3xl:border-b-0",
            phone.tabs,
          )}
        >
          <TaskViewTabs route={route} onNavigate={onNavigate} />
          {route.kind === "project" ? (
            <ViewToggle
              view={route.view}
              onChange={(view) =>
                onNavigate({
                  kind: "project",
                  projectId: route.projectId,
                  view,
                  ...(view === "list" && route.scope !== undefined ? { scope: route.scope } : {}),
                })
              }
            />
          ) : null}
        </div>
      ) : null}
    </header>
  );
}
