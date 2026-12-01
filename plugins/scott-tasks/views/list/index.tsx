import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import type { Label, Project, Task, TaskStatus, TaskThread } from "../../shared/contract.js";
import { errorMessage } from "../../shared/errors.js";
import { editTask, hasPendingWrites, type TaskEdit } from "../../shell/collections.js";
import { useActiveThreads, useLabels, useProjects, useTasksRpc } from "../../shell/data.js";
import type { TaskScope } from "../../shell/routes.js";
import { useTasksUi } from "../../shell/ui-store.js";
import { ViewEmptyState } from "../../components/empty-state.js";
import { Badge } from "@bb-plugins/ui/badge";
import { Button, CompactButton } from "@bb-plugins/ui/button";
import { DelayedLoading } from "@bb-plugins/ui/delayed-loading";
import { Icon } from "@bb-plugins/ui/icon";
import { Item, ItemGroup } from "@bb-plugins/ui/item";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { useListTasks, type ListTasksResult } from "./data.js";
import {
  EMPTY_FILTERS,
  hasActiveFilters,
  ListFilterBar,
  type ListFilterState,
} from "./filter-bar.js";
import {
  listPreferenceScope,
  loadListPreference,
  storeListPreference,
  type ListPreference,
} from "./list-preference.js";
import { sortTasks } from "../../shared/sort.js";
import type { TaskSort } from "../../shared/pagination.js";
import { StatusIcon } from "./icons.js";
import {
  captureListAnchor,
  listScrollScopeKey,
  resolveListAnchor,
  useListScrollRestoration,
  type CollapsedGroups,
  type ListScrollAnchor,
} from "./scroll-restoration.js";
import {
  childrenByParent,
  childrenForList,
  displayRows,
  groupTasksByStatus,
  labelFilterOptions,
  listTaskCount,
  parentIsForcedOpen,
  selectedLabelIds,
  STATUS_LABELS,
  taskMatches,
  widestKeysByPrefix,
  type TaskMatchCriteria,
} from "./lib.js";
import { KeyColumnScope, TaskRow } from "./row.js";
import { rowWindows, useRowWindowViewport } from "./row-window.js";
import { BulkSelectionBar, runBulkStatusUpdate } from "./bulk-status.js";
import { readRow, useListKeyboardNavigation, type PendingFocus } from "./keyboard.js";

const NO_LABELS: readonly Label[] = [];
const NO_TASKS: readonly Task[] = [];
const NO_PROJECTS: readonly Project[] = [];
const EMPTY_STATUSES: readonly TaskStatus[] = [];

export interface ListResume {
  scopeKey: string;
  collapsed: CollapsedGroups;
  selection: ReadonlySet<string>;
  orderedRows: readonly Pick<Task, "id" | "key">[];
  openedId: string;
  anchor: ListScrollAnchor | null;
}

interface ListViewProps {
  projectId: string | null;
  scope?: TaskScope;
  resume: ListResume | null;
  onOpenTask: (taskKey: string, resume: ListResume) => void;
  onError: (message: string) => void;
}

interface FlatRow {
  task: Task;
  child: boolean;
  open: boolean;
  locked: boolean;
}

interface StatusGroup {
  status: TaskStatus;
  count: number;
  rows: FlatRow[];
}

function LoadingRows() {
  return (
    <DelayedLoading>
      <div className="px-4 pt-3">
        <Skeleton className="mb-3 h-4 w-28" />
        <ItemGroup variant="flush" role="none">
          {Array.from({ length: 7 }, (_, index) => (
            <Item key={index} size="row" className="h-9">
              <Skeleton className="size-3.5 rounded-full" />
              <Skeleton className="h-3 w-12" />
              <Skeleton className="size-3.5 rounded-full" />
              <Skeleton className="h-3 w-3/5" />
            </Item>
          ))}
        </ItemGroup>
      </div>
    </DelayedLoading>
  );
}

function buildStatusGroups(
  displayTasks: readonly Task[],
  sort: TaskSort,
  expanded: readonly string[],
  matchCriteria: TaskMatchCriteria,
  visibleChildren: ReadonlyMap<string, Task[]>,
): StatusGroup[] {
  return groupTasksByStatus(sortTasks(displayTasks, sort)).map((group) => {
    const rows: FlatRow[] = [];
    for (const task of group.tasks) {
      const locked = parentIsForcedOpen(task.id, matchCriteria, visibleChildren);
      const open = locked || expanded.includes(task.id);
      rows.push({ task, child: false, open, locked });
      if (!open) continue;
      for (const child of visibleChildren.get(task.id) ?? []) {
        rows.push({ task: child, child: true, open: false, locked: false });
      }
    }
    return { status: group.status, count: group.tasks.length, rows };
  });
}

function groupLabelsByProject(labels: readonly Label[] | undefined): Map<string, Label[]> {
  const map = new Map<string, Label[]>();
  for (const label of labels ?? []) {
    const bucket = map.get(label.projectId);
    if (bucket) bucket.push(label);
    else map.set(label.projectId, [label]);
  }
  return map;
}

function ListEmptyState({
  filtered,
  activeOnly,
  backlogOnly,
  projectId,
  onClearFilters,
  onOpenNewTask,
}: {
  filtered: boolean;
  activeOnly: boolean;
  backlogOnly: boolean;
  projectId: string | null;
  onClearFilters: () => void;
  onOpenNewTask: (options: { projectId: string | null; status?: TaskStatus }) => void;
}) {
  if (filtered) {
    return (
      <ViewEmptyState
        icon="Search"
        heading="No tasks match these filters"
        action={
          <Button variant="outline" size="sm" onClick={onClearFilters}>
            Clear filters
          </Button>
        }
      />
    );
  }
  if (activeOnly) {
    return (
      <ViewEmptyState
        icon="Zap"
        heading="No agents working right now"
        description="Dispatch a task to an agent preset and it will show up here while it runs."
      />
    );
  }
  return (
    <ViewEmptyState
      icon="ListTodo"
      heading="No tasks yet"
      description="Create the first task to start tracking work."
      action={
        <Button
          size="sm"
          onClick={() => onOpenNewTask({ projectId, status: backlogOnly ? "backlog" : undefined })}
        >
          <Icon name="Plus" className="size-3.5" />
          New task
        </Button>
      }
    />
  );
}

interface ListStatusSectionProps {
  group: StatusGroup;
  range: readonly [number, number];
  rowHeight: number;
  groupId: string;
  isCollapsed: boolean;
  onToggleCollapse: (status: TaskStatus) => void;
  onNewTask: (status: TaskStatus) => void;
  matchCriteria: TaskMatchCriteria;
  childTotals: ReadonlyMap<string, { total: number; done: number }>;
  onToggleSubTasks: (taskId: string) => void;
  activeThreads: ReadonlyMap<string, readonly TaskThread[]>;
  projectsById: ReadonlyMap<string, Project>;
  showProject: boolean;
  labelsById: Map<string, Label>;
  labelsByProject: ReadonlyMap<string, readonly Label[]>;
  projectList: readonly Project[];
  onMoveToProject: (task: Task, projectId: string) => void;
  onEdit: (task: Task, patch: TaskEdit) => void;
  onOpen: (taskKey: string) => void;
  selection: ReadonlySet<string>;
  selectionActive: boolean;
  onToggleSelection: (taskId: string) => void;
}

function ListStatusSection({
  group,
  range,
  rowHeight,
  groupId,
  isCollapsed,
  onToggleCollapse,
  onNewTask,
  matchCriteria,
  childTotals,
  onToggleSubTasks,
  activeThreads,
  projectsById,
  showProject,
  labelsById,
  labelsByProject,
  projectList,
  onMoveToProject,
  onEdit,
  onOpen,
  selection,
  selectionActive,
  onToggleSelection,
}: ListStatusSectionProps) {
  const [start, end] = range;
  const listId = `${groupId}-${group.status}`;
  const hiddenAbove = start * rowHeight;
  const hiddenBelow = (group.rows.length - end) * rowHeight;
  return (
    <section>
      <div
        data-status-group-header={group.status}
        className="group sticky top-0 z-20 isolate flex h-8 items-center justify-between bg-surface-recessed-solid px-3 text-xs @md:px-6 max-md:pointer-coarse:h-11"
      >
        {/* Plain, not ghost: a ghost fills while aria-expanded, which read as a stuck selection. */}
        <Button
          type="button"
          variant="plain"
          size="sm"
          aria-expanded={!isCollapsed}
          aria-controls={listId}
          className="h-full gap-2 px-1 text-xs font-medium"
          onClick={() => onToggleCollapse(group.status)}
        >
          <Icon
            name={isCollapsed ? "ChevronRight" : "ChevronDown"}
            className="size-3 text-muted-foreground"
          />
          <StatusIcon status={group.status} />
          {STATUS_LABELS[group.status]}
          <Badge variant="count">{group.count}</Badge>
        </Button>
        <CompactButton
          type="button"
          variant="ghost"
          tone="muted"
          size="icon-sm"
          className="opacity-0 focus-visible:opacity-100 group-hover:opacity-100 max-md:pointer-coarse:size-11 max-md:pointer-coarse:opacity-100"
          aria-label={`New ${STATUS_LABELS[group.status]} task`}
          onClick={() => onNewTask(group.status)}
        >
          <Icon name="Plus" className="size-3.5" />
        </CompactButton>
      </div>
      <div id={listId} hidden={isCollapsed}>
        {!isCollapsed ? (
          <>
            {hiddenAbove > 0 ? <div aria-hidden style={{ height: hiddenAbove }} /> : null}
            {group.rows.slice(start, end).map(({ task, child, open, locked }) => (
              <TaskRow
                key={task.id}
                task={task}
                child={child}
                muted={!taskMatches(task, matchCriteria)}
                subTasks={child ? undefined : childTotals.get(task.id)}
                subTasksOpen={open}
                subTasksLocked={locked}
                onToggleSubTasks={child ? undefined : onToggleSubTasks}
                activeThreads={activeThreads.get(task.id)}
                project={projectsById.get(task.projectId)}
                showProject={showProject}
                labelsById={labelsById}
                projectLabels={labelsByProject.get(task.projectId) ?? NO_LABELS}
                projects={projectList}
                onMoveToProject={onMoveToProject}
                onEdit={onEdit}
                onOpen={onOpen}
                selected={selection.has(task.id)}
                selectionActive={selectionActive}
                onToggleSelection={onToggleSelection}
                pending={hasPendingWrites(task)}
              />
            ))}
            {hiddenBelow > 0 ? <div aria-hidden style={{ height: hiddenBelow }} /> : null}
          </>
        ) : null}
      </div>
    </section>
  );
}

interface ListBodyProps extends Omit<
  ListStatusSectionProps,
  "group" | "range" | "isCollapsed" | "onToggleCollapse" | "onNewTask"
> {
  tasksQuery: ListTasksResult;
  emptyWhilePending: boolean;
  /** Rows wait for labels they show, so chips do not widen rows that are already drawn. */
  labelsPending: boolean;
  displayCount: number;
  filtered: boolean;
  activeOnly: boolean;
  backlogOnly: boolean;
  projectId: string | null;
  groups: readonly StatusGroup[];
  ranges: readonly (readonly [number, number])[];
  collapsed: CollapsedGroups;
  onToggleCollapse: (status: TaskStatus) => void;
  onClearFilters: () => void;
  onOpenNewTask: (options: { projectId: string | null; status?: TaskStatus }) => void;
}

function ListBody({
  tasksQuery,
  emptyWhilePending,
  labelsPending,
  displayCount,
  filtered,
  activeOnly,
  backlogOnly,
  projectId,
  groups,
  ranges,
  collapsed,
  onToggleCollapse,
  onClearFilters,
  onOpenNewTask,
  ...sectionProps
}: ListBodyProps) {
  if (tasksQuery.phase === "failed") {
    return (
      <ViewEmptyState
        icon="AlertCircle"
        heading="Couldn't load tasks"
        description={tasksQuery.error}
      />
    );
  }
  if (tasksQuery.phase === "loading" || emptyWhilePending || labelsPending) return <LoadingRows />;
  if (displayCount === 0) {
    return (
      <ListEmptyState
        filtered={filtered}
        activeOnly={activeOnly}
        backlogOnly={backlogOnly}
        projectId={projectId}
        onClearFilters={onClearFilters}
        onOpenNewTask={onOpenNewTask}
      />
    );
  }
  return groups.map((group, groupIndex) => (
    <ListStatusSection
      key={group.status}
      group={group}
      range={ranges[groupIndex] ?? [0, group.rows.length]}
      isCollapsed={collapsed[group.status] === true}
      onToggleCollapse={onToggleCollapse}
      onNewTask={(status) => onOpenNewTask({ projectId, status })}
      {...sectionProps}
    />
  ));
}

function useMoveToProject(push: (message: string) => void) {
  const rpc = useTasksRpc();
  const rpcRef = useRef(rpc);
  useEffect(() => {
    rpcRef.current = rpc;
  });
  // Stable so memoized rows skip re-rendering; the moved task's new key arrives through sync.
  return useCallback(
    (task: Task, targetProjectId: string) => {
      void (async () => {
        try {
          const result = await rpcRef.current.call("moveTaskToProject", {
            taskId: task.id,
            projectId: targetProjectId,
          });
          if (!result.ok) push(result.error.message);
        } catch (error) {
          push(errorMessage(error));
        }
      })();
    },
    [push],
  );
}

function useListScopedPreferences(projectId: string | null, scope: TaskScope | undefined) {
  const preferenceScope = listPreferenceScope(projectId, scope);
  const [stored, setStored] = useState(() => ({
    scope: preferenceScope,
    preference: loadListPreference(preferenceScope),
  }));
  const scopeReset = stored.scope !== preferenceScope;
  if (scopeReset) {
    setStored({ scope: preferenceScope, preference: loadListPreference(preferenceScope) });
  }
  const updatePreference = useCallback(
    (update: (current: ListPreference) => ListPreference) => {
      setStored((current) => {
        const updated = update(current.preference);
        storeListPreference(preferenceScope, updated);
        return { scope: current.scope, preference: updated };
      });
    },
    [preferenceScope],
  );
  return { preference: stored.preference, scopeReset, updatePreference };
}

function useListLabelsAndProjects(projectId: string | null, labelNames: readonly string[]) {
  const projects = useProjects();
  const allLabels = useLabels();
  const labels = useMemo(
    () =>
      allLabels.data === undefined || projectId === null
        ? allLabels.data
        : allLabels.data.filter((label) => label.projectId === projectId),
    [allLabels.data, projectId],
  );
  const labelOptions = useMemo(() => labelFilterOptions(labels ?? []), [labels]);
  const labelIds = useMemo(
    () =>
      labelNames.length === 0 || labels === undefined
        ? null
        : selectedLabelIds(labelOptions, labelNames),
    [labelNames, labelOptions, labels],
  );
  const labelsById = useMemo(
    () => new Map((labels ?? []).map((label) => [label.id, label])),
    [labels],
  );
  const labelsByProject = useMemo(() => groupLabelsByProject(labels), [labels]);
  const projectList = projects.data ?? NO_PROJECTS;
  const projectsById = useMemo(
    () => new Map(projectList.map((project) => [project.id, project])),
    [projectList],
  );
  const labelsPending = allLabels.data === undefined && allLabels.error === null;
  return {
    labelOptions,
    labelIds,
    labelsById,
    labelsByProject,
    labelsPending,
    projectList,
    projectsById,
  };
}

function useListTaskGroups(options: {
  tasksQuery: ListTasksResult;
  backlogOnly: boolean;
  filters: ListFilterState;
  labelIds: readonly string[] | null;
  search: string;
  sort: TaskSort;
  expanded: readonly string[];
  collapsed: CollapsedGroups;
}) {
  const { tasksQuery, backlogOnly, filters, labelIds, search, sort, expanded, collapsed } = options;
  const loadedTasks = tasksQuery.phase === "ready" ? tasksQuery.tasks : NO_TASKS;
  const activeIds = tasksQuery.phase === "ready" ? tasksQuery.activeIds : null;
  const topLevelTasks = useMemo(
    () =>
      loadedTasks.filter(
        (task) => task.parentTaskId === null && (!backlogOnly || task.status === "backlog"),
      ),
    [loadedTasks, backlogOnly],
  );
  const allChildrenByParent = useMemo(() => childrenByParent(loadedTasks), [loadedTasks]);
  const matchCriteria = useMemo(
    (): TaskMatchCriteria => ({
      statuses: backlogOnly ? EMPTY_STATUSES : filters.statuses,
      priorities: filters.priorities,
      labelIds,
      search,
      activeIds,
    }),
    [backlogOnly, filters.statuses, filters.priorities, labelIds, search, activeIds],
  );
  const { visible: visibleChildren, totals: childTotals } = useMemo(
    () => childrenForList(allChildrenByParent, matchCriteria, sort),
    [allChildrenByParent, matchCriteria, sort],
  );
  const displayTasks = useMemo(
    () => displayRows(topLevelTasks, matchCriteria, visibleChildren),
    [topLevelTasks, matchCriteria, visibleChildren],
  );
  const emptyWhilePending =
    tasksQuery.phase === "ready" && displayTasks.length === 0 && tasksQuery.closedPending;
  const taskCount = useMemo(
    () =>
      tasksQuery.phase === "ready" && !emptyWhilePending
        ? listTaskCount(displayTasks, matchCriteria, visibleChildren)
        : undefined,
    [tasksQuery.phase, emptyWhilePending, displayTasks, matchCriteria, visibleChildren],
  );
  const widestKeys = useMemo(() => widestKeysByPrefix(loadedTasks), [loadedTasks]);
  const groups = useMemo(
    () => buildStatusGroups(displayTasks, sort, expanded, matchCriteria, visibleChildren),
    [displayTasks, sort, expanded, matchCriteria, visibleChildren],
  );
  const orderedTasks = useMemo(
    () => groups.flatMap(({ status, rows }) => (collapsed[status] ? [] : rows.map((r) => r.task))),
    [collapsed, groups],
  );
  return {
    matchCriteria,
    childTotals,
    displayTasks,
    emptyWhilePending,
    taskCount,
    widestKeys,
    groups,
    orderedTasks,
  };
}

function restoreSavedResume(
  saved: ListResume,
  scopeKey: string,
  container: HTMLElement,
  orderedTasks: readonly Task[],
  anchorLayout: Parameters<typeof resolveListAnchor>[0],
  setPendingFocus: (next: PendingFocus | null) => void,
): void {
  if (saved.scopeKey !== scopeKey) return;
  const target =
    saved.anchor &&
    resolveListAnchor(
      anchorLayout,
      saved.anchor,
      saved.orderedRows.map(({ id }) => id),
    );
  if (target !== null) container.scrollTop = target;
  const opened = orderedTasks.find(({ id }) => id === saved.openedId);
  if (opened) setPendingFocus({ key: opened.key, reveal: false });
  container.focus({ preventScroll: true });
}

function flushPendingFocusRow(
  container: HTMLElement,
  pending: PendingFocus | null,
  clearPendingFocus: () => void,
): void {
  if (pending === null) return;
  const row = readRow(container, pending.key);
  if (!row) return;
  clearPendingFocus();
  if (!pending.reveal && document.activeElement !== container) return;
  row.focus({ preventScroll: true });
  if (pending.reveal) row.scrollIntoView?.({ block: "nearest" });
}

function useListResumeAndFocus(options: {
  scrollRef: RefObject<HTMLDivElement | null>;
  resume: ListResume | null;
  scopeKey: string;
  loading: boolean;
  orderedTasks: readonly Task[];
  groups: readonly StatusGroup[];
  collapsed: CollapsedGroups;
  selection: ReadonlySet<string>;
  viewport: { rowHeight: number; headerHeight: number };
  onOpenTask: (taskKey: string, resume: ListResume) => void;
}) {
  const {
    scrollRef,
    resume,
    scopeKey,
    loading,
    orderedTasks,
    groups,
    collapsed,
    selection,
    viewport,
    onOpenTask,
  } = options;
  const pendingFocusRef = useRef<PendingFocus | null>(null);
  const pendingResumeRef = useRef(resume);
  const openTaskRef = useRef<(taskKey: string) => void>(() => {});
  const openTask = useCallback((taskKey: string) => openTaskRef.current(taskKey), []);
  const getPendingFocus = useCallback(() => pendingFocusRef.current, []);
  const setPendingFocus = useCallback((next: PendingFocus | null) => {
    pendingFocusRef.current = next;
  }, []);

  const anchorGroups = useMemo(
    () =>
      groups.map((group) => ({
        status: group.status,
        tasks: group.rows.map((row) => row.task),
      })),
    [groups],
  );

  useLayoutEffect(() => {
    const container = scrollRef.current;
    const anchorLayout = {
      groups: anchorGroups,
      collapsed,
      rowHeight: viewport.rowHeight,
      headerHeight: viewport.headerHeight,
    };
    openTaskRef.current = (taskKey) => {
      const task = orderedTasks.find(({ key }) => key === taskKey);
      if (!task || !container) return;
      onOpenTask(taskKey, {
        scopeKey,
        collapsed,
        selection,
        orderedRows: orderedTasks.map(({ id, key }) => ({ id, key })),
        openedId: task.id,
        anchor: captureListAnchor(anchorLayout, container.scrollTop),
      });
    };
    if (!container) return;
    const saved = pendingResumeRef.current;
    const resumeReady =
      saved !== null &&
      !loading &&
      (viewport.rowHeight > 0 || orderedTasks.length === 0 || saved.anchor === null);
    if (resumeReady) {
      pendingResumeRef.current = null;
      restoreSavedResume(saved, scopeKey, container, orderedTasks, anchorLayout, setPendingFocus);
    }
    flushPendingFocusRow(container, pendingFocusRef.current, () => setPendingFocus(null));
  });

  return { openTask, getPendingFocus, setPendingFocus };
}

function useListSelection(options: {
  resume: ListResume | null;
  scopeKey: string;
  scopeReset: boolean;
}) {
  const { resume, scopeKey, scopeReset } = options;
  const [selection, setSelection] = useState<ReadonlySet<string>>(() =>
    resume?.scopeKey === scopeKey ? resume.selection : new Set(),
  );
  if (scopeReset && selection.size > 0) setSelection(new Set());
  const clearSelection = useCallback(() => setSelection(new Set()), []);
  const toggleSelection = useCallback((taskId: string) => {
    setSelection((current) => {
      const next = new Set(current);
      if (next.has(taskId)) next.delete(taskId);
      else next.add(taskId);
      return next;
    });
  }, []);
  return { selection, setSelection, clearSelection, toggleSelection };
}

function useListControls(options: {
  projectId: string | null;
  scope: TaskScope | undefined;
  resume: ListResume | null;
}) {
  const { projectId, scope, resume } = options;
  const activeOnly = scope === "active";
  const backlogOnly = scope === "backlog";
  const { preference, scopeReset, updatePreference } = useListScopedPreferences(projectId, scope);
  const [search, setSearch] = useState("");
  const { filters, sort, expandedTaskIds: expanded } = preference;
  const statuses = useMemo(
    () => (backlogOnly ? (["backlog"] as TaskStatus[]) : filters.statuses),
    [backlogOnly, filters.statuses],
  );
  const scopeKey = listScrollScopeKey({
    projectId,
    activeOnly,
    backlogOnly,
    filters: { ...filters, statuses },
    sort,
    search,
  });
  const [collapsed, setCollapsed] = useState<CollapsedGroups>(() => resume?.collapsed ?? {});
  if (scopeReset) {
    setSearch("");
    setCollapsed({});
  }
  const { selection, setSelection, clearSelection, toggleSelection } = useListSelection({
    resume,
    scopeKey,
    scopeReset,
  });

  const setFilters = (next: ListFilterState) => {
    clearSelection();
    updatePreference((current) => ({
      ...current,
      filters: backlogOnly ? { ...next, statuses: current.filters.statuses } : next,
    }));
  };
  const handleSearchChange = useCallback(
    (next: string) => {
      clearSelection();
      setSearch(next);
    },
    [clearSelection],
  );
  const toggleSubTasks = useCallback(
    (taskId: string) =>
      updatePreference((current) => ({
        ...current,
        expandedTaskIds: current.expandedTaskIds.includes(taskId)
          ? current.expandedTaskIds.filter((id) => id !== taskId)
          : [...current.expandedTaskIds, taskId],
      })),
    [updatePreference],
  );
  const handleSortChange = (next: TaskSort) => {
    updatePreference((current) => ({ ...current, sort: next }));
  };
  const handleToggleCollapse = (status: TaskStatus) => {
    setCollapsed((state) => ({ ...state, [status]: state[status] !== true }));
  };
  const handleClearFilters = () => {
    setFilters(EMPTY_FILTERS);
    setSearch("");
  };

  return {
    activeOnly,
    backlogOnly,
    filters,
    visibleFilters: backlogOnly ? { ...filters, statuses: [] } : filters,
    sort,
    expanded,
    search,
    scopeKey,
    collapsed,
    selection,
    setSelection,
    clearSelection,
    toggleSelection,
    setFilters,
    handleSearchChange,
    toggleSubTasks,
    handleSortChange,
    handleToggleCollapse,
    handleClearFilters,
  };
}

function useSettledSelection(options: {
  tasksQuery: ListTasksResult;
  scopeKey: string;
  orderedTasks: readonly Task[];
  selection: ReadonlySet<string>;
  setSelection: (next: ReadonlySet<string>) => void;
}) {
  const { tasksQuery, scopeKey, orderedTasks, selection, setSelection } = options;
  const selectedTasks = useMemo(
    () => orderedTasks.filter((task) => selection.has(task.id)),
    [selection, orderedTasks],
  );
  const loading =
    tasksQuery.phase === "loading" || (tasksQuery.phase === "ready" && tasksQuery.closedPending);
  const [settledScope, setSettledScope] = useState(scopeKey);
  if (!loading && settledScope !== scopeKey) setSettledScope(scopeKey);
  const scopeChanged = settledScope !== scopeKey;
  const shouldPruneSelection =
    !loading &&
    !scopeChanged &&
    tasksQuery.phase === "ready" &&
    selectedTasks.length < selection.size;
  if (shouldPruneSelection) {
    // A remotely deleted or moved task must not silently rejoin selection later.
    setSelection(new Set(selectedTasks.map(({ id }) => id)));
  }
  return { selectedTasks, loading, scopeChanged };
}

export function ListView({ projectId, scope, resume, onOpenTask, onError: push }: ListViewProps) {
  const controls = useListControls({ projectId, scope, resume });
  const onEdit = useCallback(
    (task: Task, patch: TaskEdit) => {
      editTask(task.id, patch).catch((error: unknown) => push(errorMessage(error)));
    },
    [push],
  );
  const openNewTask = useTasksUi((state) => state.openNewTask);
  const bulkStatusPending = useTasksUi((state) => state.bulkStatusPending);
  const moveToProject = useMoveToProject(push);
  const activeThreads = useActiveThreads();
  const tasksQuery = useListTasks(projectId, controls.activeOnly);
  const {
    labelOptions,
    labelIds,
    labelsById,
    labelsByProject,
    labelsPending,
    projectList,
    projectsById,
  } = useListLabelsAndProjects(projectId, controls.filters.labelNames);
  const {
    matchCriteria,
    childTotals,
    displayTasks,
    emptyWhilePending,
    taskCount,
    widestKeys,
    groups,
    orderedTasks,
  } = useListTaskGroups({
    tasksQuery,
    backlogOnly: controls.backlogOnly,
    filters: controls.filters,
    labelIds,
    search: controls.search,
    sort: controls.sort,
    expanded: controls.expanded,
    collapsed: controls.collapsed,
  });

  const groupId = useId();
  const { selectedTasks, loading, scopeChanged } = useSettledSelection({
    tasksQuery,
    scopeKey: controls.scopeKey,
    orderedTasks,
    selection: controls.selection,
    setSelection: controls.setSelection,
  });

  const listRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  useListScrollRestoration(scrollRef, controls.scopeKey, {
    contentReady: orderedTasks.length > 0,
    loading: loading || scopeChanged,
    revision: orderedTasks.length,
  });
  const viewport = useRowWindowViewport(scrollRef, groups);
  const ranges = rowWindows({
    counts: groups.map((group) => (controls.collapsed[group.status] ? 0 : group.rows.length)),
    headerHeight: viewport.headerHeight,
    rowHeight: viewport.rowHeight,
    scrollTop: viewport.scrollTop,
    viewportHeight: viewport.height,
  });
  const { openTask, getPendingFocus, setPendingFocus } = useListResumeAndFocus({
    scrollRef,
    resume,
    scopeKey: controls.scopeKey,
    loading,
    orderedTasks,
    groups,
    collapsed: controls.collapsed,
    selection: controls.selection,
    viewport,
    onOpenTask,
  });
  useListKeyboardNavigation({
    listRef,
    scrollRef,
    getPendingFocus,
    setPendingFocus,
    orderedTasks,
    groups,
    viewport,
    selectedCount: selectedTasks.length,
    onClearSelection: controls.clearSelection,
  });

  const handleBulkStatus = (status: TaskStatus) => {
    void runBulkStatusUpdate(selectedTasks, status, controls.clearSelection, push);
  };
  const filtered = hasActiveFilters(controls.visibleFilters) || controls.search.trim() !== "";

  return (
    <div ref={listRef} className="flex h-full min-h-0 flex-col">
      <ListFilterBar
        filters={controls.visibleFilters}
        onChange={controls.setFilters}
        search={controls.search}
        onSearchChange={controls.handleSearchChange}
        sort={controls.sort}
        onSortChange={controls.handleSortChange}
        labelOptions={labelOptions}
        taskCount={taskCount}
        fixedStatus={controls.backlogOnly}
      />
      <BulkSelectionBar
        selectedCount={selectedTasks.length}
        disabled={bulkStatusPending}
        onSetStatus={handleBulkStatus}
        onClear={controls.clearSelection}
      />
      <div
        ref={scrollRef}
        role="region"
        aria-label="Task list"
        tabIndex={-1}
        aria-keyshortcuts="J K ArrowUp ArrowDown"
        className="min-h-0 flex-1 overflow-y-auto focus-visible:outline-none"
      >
        <KeyColumnScope
          keys={widestKeys}
          className="@container flex min-h-full flex-col pb-[var(--plugin-page-bottom-inset,0px)] max-md:pointer-coarse:pb-[calc(5.5rem+var(--plugin-page-bottom-inset,0px))]"
        >
          <ListBody
            tasksQuery={tasksQuery}
            emptyWhilePending={emptyWhilePending}
            labelsPending={labelsPending && displayTasks.some((task) => task.labelIds.length > 0)}
            displayCount={displayTasks.length}
            filtered={filtered}
            activeOnly={controls.activeOnly}
            backlogOnly={controls.backlogOnly}
            projectId={projectId}
            groups={groups}
            ranges={ranges}
            rowHeight={viewport.rowHeight}
            groupId={groupId}
            collapsed={controls.collapsed}
            onToggleCollapse={controls.handleToggleCollapse}
            onClearFilters={controls.handleClearFilters}
            onOpenNewTask={openNewTask}
            matchCriteria={matchCriteria}
            childTotals={childTotals}
            onToggleSubTasks={controls.toggleSubTasks}
            activeThreads={activeThreads}
            projectsById={projectsById}
            showProject={projectId === null}
            labelsById={labelsById}
            labelsByProject={labelsByProject}
            projectList={projectList}
            onMoveToProject={moveToProject}
            onEdit={onEdit}
            onOpen={openTask}
            selection={controls.selection}
            selectionActive={selectedTasks.length > 0}
            onToggleSelection={controls.toggleSelection}
          />
        </KeyColumnScope>
      </div>
    </div>
  );
}
