import {
  memo,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import type { Label, Project, Task, TaskThread } from "../../shared/contract.js";
import { Badge } from "@bb-plugins/ui/badge";
import { CompactButton } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { StatusDot } from "@bb-plugins/ui/status-dot";
import { Checkbox } from "@bb-plugins/ui/checkbox";
import { observeSharedResize } from "@bb-plugins/ui/lib/shared-resize-observer";
import { cn } from "@/lib/utils";
import { PriorityIcon } from "./icons.js";
import {
  activeWorkLabel,
  formatDueDate,
  formatUpdatedAt,
  isTaskOverdue,
  partitionLabels,
  type SubTaskProgress,
} from "./lib.js";
import type { EditFn } from "./property-menus.js";
import {
  isBareKey,
  LabelsEditor,
  PriorityEditor,
  StatusEditor,
  TaskContextMenu,
} from "./property-menus.js";

/**
 * The row's date column shows the due date, or the last update when there is none.
 * A due date carries an icon; a bare date is the last update.
 */
const DATE_KIND_META: Record<
  "due" | "overdue" | "updated",
  { icon: string | null; prefix: string }
> = {
  due: { icon: "Clock", prefix: "Due" },
  overdue: { icon: "AlertCircle", prefix: "Overdue, due" },
  updated: { icon: null, prefix: "Updated" },
};

function TaskDate({ task }: { task: Task }) {
  const date = task.dueDate ?? task.updatedAt;
  const dateLabel = task.dueDate === null ? formatUpdatedAt(date) : formatDueDate(date);
  const dateKind = task.dueDate === null ? "updated" : isTaskOverdue(task) ? "overdue" : "due";
  const dateMeta = DATE_KIND_META[dateKind];
  return (
    <time
      dateTime={date}
      title={`${dateMeta.prefix} ${dateLabel}`}
      className={cn(
        "flex min-h-5 shrink-0 items-center justify-end gap-1 whitespace-nowrap tabular-nums",
        dateKind === "overdue" && "font-medium text-warning-text",
      )}
    >
      {dateMeta.icon ? <Icon name={dateMeta.icon} className="size-3 shrink-0" aria-hidden /> : null}
      <span className="sr-only">{dateMeta.prefix} </span>
      {dateLabel}
    </time>
  );
}

function ActiveChip({ threads }: { threads: readonly TaskThread[] }) {
  if (threads.length === 0) return null;
  return (
    <span
      title={activeWorkLabel(threads)}
      className="relative inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-surface-recessed text-muted-foreground"
    >
      <Icon name="Bot" className="size-3" aria-hidden />
      <StatusDot tone="success" size="sm" className="absolute bottom-0 right-0" />
      <span className="sr-only">Active</span>
    </span>
  );
}

function LabelChip({ label }: { label: Label }) {
  return (
    <Badge variant="outline" size="sm" className="max-w-32 gap-1">
      <StatusDot tone="current" size="sm" style={{ color: label.color }} />
      <span className="truncate">{label.name}</span>
    </Badge>
  );
}

function LabelChipRow({ labels, maxVisible }: { labels: readonly Label[]; maxVisible: number }) {
  const { visible, hidden } = partitionLabels(labels, maxVisible);
  return (
    <>
      {visible.map((label) => (
        <LabelChip key={label.id} label={label} />
      ))}
      {hidden.length > 0 ? (
        <Badge
          variant="outline"
          title={hidden.map((label) => label.name).join(", ")}
          size="sm"
          className="tabular-nums"
        >
          +{hidden.length}
        </Badge>
      ) : null}
    </>
  );
}

/**
 * A chip's place while labels load: a real outline chip, so it has a chip's height, with its text
 * hidden under a skeleton. Width is a typical chip's; the name is not known yet.
 */
function PendingLabelChip() {
  return (
    <Badge variant="outline" size="sm" className="relative w-16 gap-1 overflow-hidden">
      <span className="invisible">Label</span>
      <Skeleton className="absolute inset-0 rounded-none" />
    </Badge>
  );
}

function PendingLabelChipRow({ count, maxVisible }: { count: number; maxVisible: number }) {
  const visible = Math.min(count, maxVisible);
  return (
    <>
      {Array.from({ length: visible }, (_, index) => (
        <PendingLabelChip key={`label-${index + 1}-of-${visible}`} />
      ))}
      {count > maxVisible ? (
        <Badge variant="outline" size="sm" className="invisible tabular-nums">
          +{count - maxVisible}
        </Badge>
      ) : null}
    </>
  );
}

/** The chips' place for a task whose labels have not loaded, laid out as its chips will be. */
function PendingLabelChips({ count }: { count: number }) {
  return (
    <span aria-hidden data-label-chips-pending="" className="contents">
      <span className="hidden items-center gap-1 @xl:flex">
        <PendingLabelChipRow count={count} maxVisible={2} />
      </span>
      <span className="flex items-center gap-1 @xl:hidden">
        <PendingLabelChipRow count={count} maxVisible={1} />
      </span>
    </span>
  );
}

function LabelChips({ task, labelsById }: { task: Task; labelsById: Map<string, Label> }) {
  const labels = task.labelIds.flatMap((id) => labelsById.get(id) ?? []);
  if (labels.length === 0) return null;
  return (
    <>
      <span className="hidden items-center gap-1 @xl:flex">
        <LabelChipRow labels={labels} maxVisible={2} />
      </span>
      <span className="flex items-center gap-1 @xl:hidden">
        <LabelChipRow labels={labels} maxVisible={1} />
      </span>
    </>
  );
}

interface TaskRowProps {
  task: Task;
  child?: boolean;
  muted?: boolean;
  subTasks?: SubTaskProgress;
  subTasksOpen?: boolean;
  subTasksLocked?: boolean;
  onToggleSubTasks?: (taskId: string) => void;
  /** The task's live agent threads, if any. */
  activeThreads: readonly TaskThread[] | undefined;
  project: Project | undefined;
  showProject: boolean;
  labelsById: Map<string, Label>;
  /** Labels have not loaded: a labelled row holds its chips' place. */
  labelsPending?: boolean;
  projectLabels: readonly Label[];
  projects: readonly Project[];
  onEdit: EditFn;
  onMoveToProject: (task: Task, projectId: string) => void;
  onOpen: (taskKey: string) => void;
  selected?: boolean;
  selectionActive?: boolean;
  onToggleSelection?: (taskId: string) => void;
  pending: boolean;
}

const KEY_TYPOGRAPHY = "text-xs tabular-nums";

export function KeyColumnScope({
  keys,
  className,
  children,
}: {
  keys: readonly string[];
  className: string;
  children: ReactNode;
}) {
  const scopeRef = useRef<HTMLDivElement>(null);
  const sizerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const scope = scopeRef.current;
    const sizer = sizerRef.current;
    if (scope === null || sizer === null) return;
    const read = (entry: ResizeObserverEntry | undefined) => {
      const boxWidth = entry?.borderBoxSize?.[0]?.inlineSize ?? entry?.contentRect?.width;
      const width = boxWidth ?? sizer.getBoundingClientRect().width;
      return Math.ceil(width);
    };
    const write = (width: number) => {
      if (width > 0) scope.style.setProperty("--task-key-width", `${width}px`);
    };
    return observeSharedResize(sizer, { read, write });
  }, []);
  return (
    <div ref={scopeRef} className={cn("relative", className)}>
      <div
        ref={sizerRef}
        aria-hidden
        className={cn(
          "pointer-events-none invisible absolute left-0 top-0 flex h-0 w-max flex-col overflow-hidden",
          KEY_TYPOGRAPHY,
        )}
      >
        {keys.map((key) => (
          <span key={key} data-key-sizer={key} className="before:content-[attr(data-key-sizer)]" />
        ))}
      </div>
      {children}
    </div>
  );
}

type RowMenu = "status" | "priority" | "labels";

const ROW_MENU_KEYS: Readonly<Record<string, RowMenu | undefined>> = {
  s: "status",
  p: "priority",
  l: "labels",
};

/** The row's bare-key shortcuts: S, P, and L open its menus, X toggles its selection. */
function handleRowKey(
  event: KeyboardEvent<HTMLDivElement>,
  taskId: string,
  setOpenMenu: (menu: RowMenu) => void,
  onToggleSelection: ((taskId: string) => void) | undefined,
): void {
  // Menus portal out of the row; their events still bubble through React.
  if (
    !event.currentTarget.contains(event.target as Node) ||
    !isBareKey(event) ||
    event.defaultPrevented
  )
    return;
  const key = event.key.toLowerCase();
  const menu = ROW_MENU_KEYS[key];
  if (menu) {
    event.preventDefault();
    setOpenMenu(menu);
  } else if (key === "x" && onToggleSelection) {
    event.preventDefault();
    onToggleSelection(taskId);
  }
}

function RowSelection({
  id,
  taskId,
  taskKey,
  selected,
  selectionActive,
  onToggleSelection,
}: {
  id: string;
  taskId: string;
  taskKey: string;
  selected: boolean;
  selectionActive: boolean;
  onToggleSelection: (taskId: string) => void;
}) {
  return (
    <label
      htmlFor={id}
      className={cn(
        "absolute inset-y-0 left-3 z-20 grid w-11 cursor-pointer place-items-center pointer-fine:@md:left-0 pointer-fine:@md:w-7",
        selectionActive || selected
          ? "bg-background group-hover:bg-state-hover"
          : "pointer-events-none opacity-0 focus-within:pointer-events-auto focus-within:opacity-100 pointer-fine:group-hover:pointer-events-auto pointer-fine:group-hover:opacity-100",
        selected && "bg-surface-selected",
      )}
      title="Select task (X)"
    >
      <Checkbox
        id={id}
        checked={selected}
        aria-label={`Select ${taskKey}`}
        aria-keyshortcuts="X"
        onCheckedChange={() => onToggleSelection(taskId)}
      />
    </label>
  );
}

function RowTitle({
  task,
  subTasks,
  subTasksOpen,
  subTasksLocked,
  onToggleSubTasks,
}: {
  task: Task;
  subTasks: SubTaskProgress | undefined;
  subTasksOpen: boolean;
  subTasksLocked: boolean;
  onToggleSubTasks: ((taskId: string) => void) | undefined;
}) {
  return (
    <span
      className={cn(
        "pointer-events-none relative col-start-2 row-start-1 flex min-w-0 items-center gap-1.5 pointer-fine:@md:col-start-4",
        subTasks === undefined ? "pointer-coarse:self-end" : "pointer-coarse:self-center",
      )}
    >
      <span className="min-w-0 truncate text-sm font-semibold pointer-fine:@md:text-[0.9375rem] pointer-fine:@md:font-medium">
        {task.title}
      </span>
      {subTasks !== undefined ? (
        <CompactButton
          type="button"
          variant="outline"
          size="xs"
          aria-expanded={subTasksOpen}
          aria-label={`${subTasksOpen ? "Collapse" : "Expand"} sub-tasks of ${task.key}`}
          disabled={subTasksLocked}
          onClick={() => onToggleSubTasks?.(task.id)}
          className="pointer-events-auto relative z-10 h-5 shrink-0 gap-0.5 px-1.5 text-2xs tabular-nums text-muted-foreground disabled:opacity-70 pointer-coarse:h-11 pointer-coarse:min-w-11"
        >
          <Icon name={subTasksOpen ? "ChevronDown" : "ChevronRight"} className="size-3" />
          {subTasks.done}/{subTasks.total}
        </CompactButton>
      ) : null}
    </span>
  );
}

/** The row's live-agent chip and, in a view across projects, its project swatch. */
function RowMarkers({
  activeThreads,
  project,
}: {
  activeThreads: readonly TaskThread[] | undefined;
  project: Project | undefined;
}) {
  return (
    <span className="flex shrink-0 items-center justify-center gap-1">
      {activeThreads ? <ActiveChip threads={activeThreads} /> : null}
      {project !== undefined ? (
        <span
          aria-hidden
          title={project.name}
          className="size-2.5 shrink-0 rounded-sm"
          style={{ backgroundColor: project.color }}
        />
      ) : null}
    </span>
  );
}

function RowLabels({
  task,
  labelsById,
  labelsPending,
  projectLabels,
  onEdit,
  open,
  onOpenChange,
}: {
  task: Task;
  labelsById: Map<string, Label>;
  labelsPending: boolean;
  projectLabels: readonly Label[];
  onEdit: EditFn;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const chipsPending = labelsPending && task.labelIds.length > 0;
  const hasLabels = chipsPending || task.labelIds.some((id) => labelsById.has(id));
  return (
    // On a phone the chips only show labels, and a bare row shows no tag: a tap opens the task
    // and a long press edits labels, so the second line needs no 44px target.
    <span
      className={cn(
        "min-w-0 overflow-hidden justify-self-end pointer-fine:pointer-events-auto",
        !hasLabels && "pointer-coarse:hidden",
      )}
    >
      <LabelsEditor
        task={task}
        labels={projectLabels}
        onEdit={onEdit}
        open={open}
        onOpenChange={onOpenChange}
      >
        {chipsPending ? <PendingLabelChips count={task.labelIds.length} /> : null}
        {!chipsPending && hasLabels ? <LabelChips task={task} labelsById={labelsById} /> : null}
      </LabelsEditor>
    </span>
  );
}

export const TaskRow = memo(function TaskRow({
  task,
  child = false,
  muted = false,
  subTasks,
  subTasksOpen = false,
  subTasksLocked = false,
  onToggleSubTasks,
  activeThreads,
  project,
  showProject,
  labelsById,
  labelsPending = false,
  projectLabels,
  projects,
  onEdit,
  onMoveToProject,
  onOpen,
  selected = false,
  selectionActive = false,
  onToggleSelection,
  pending,
}: TaskRowProps) {
  const [openMenu, setOpenMenu] = useState<RowMenu | null>(null);
  const selectionId = useId();
  const menu = (name: RowMenu) => ({
    open: openMenu === name,
    onOpenChange: (next: boolean) => setOpenMenu(next ? name : null),
  });
  return (
    <TaskContextMenu
      task={task}
      onEdit={onEdit}
      projectLabels={projectLabels}
      projects={projects}
      onMoveToProject={onMoveToProject}
      selected={selected}
      onToggleSelection={onToggleSelection ? () => onToggleSelection(task.id) : undefined}
    >
      <div
        data-task-key={task.key}
        data-child={child || undefined}
        data-muted={muted || undefined}
        onKeyDown={(event) => handleRowKey(event, task.id, setOpenMenu, onToggleSelection)}
        aria-busy={pending || undefined}
        className={cn(
          "group relative grid min-h-14 w-full grid-cols-[2.75rem_minmax(0,1fr)] grid-rows-[1.75rem_1.75rem] items-center gap-x-2 px-3 text-left hover:bg-state-hover pointer-coarse:grid-rows-[2rem_2.25rem]",
          subTasks !== undefined && "pointer-coarse:grid-rows-[2.75rem_2.75rem]",
          "pointer-fine:@md:h-9 pointer-fine:@md:min-h-9 pointer-fine:@md:grid-cols-[1.25rem_var(--task-key-width,3.7rem)_1.25rem_minmax(0,1fr)_minmax(0,9rem)_2.25rem_4.25rem] pointer-fine:@md:grid-rows-1 pointer-fine:@md:pl-7 pointer-fine:@md:pr-6",
          child && "pl-9 pointer-fine:@md:pl-12",
          selected && "bg-surface-selected",
          pending && "opacity-70",
          muted && "opacity-50",
        )}
      >
        <button
          type="button"
          aria-label={`Open ${task.key}: ${task.title}`}
          aria-keyshortcuts="Enter"
          data-open-task={task.key}
          title="Open task (Enter) · Move (↑/↓ or J/K)"
          onClick={() => onOpen(task.key)}
          className="absolute inset-0 scroll-mt-11 rounded-none focus-visible:bg-state-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary"
        />
        {onToggleSelection ? (
          <RowSelection
            id={selectionId}
            taskId={task.id}
            taskKey={task.key}
            selected={selected}
            selectionActive={selectionActive}
            onToggleSelection={onToggleSelection}
          />
        ) : null}
        <PriorityEditor
          task={task}
          onEdit={onEdit}
          {...menu("priority")}
          className="col-start-1 row-start-1 hidden pointer-fine:@md:inline-flex"
        />
        <span className="pointer-events-none relative col-start-2 row-start-2 flex min-w-0 items-center gap-1 self-center whitespace-nowrap text-2xs tabular-nums text-muted-foreground pointer-fine:@md:row-start-1 pointer-fine:@md:text-xs">
          <PriorityIcon priority={task.priority} className="size-3 pointer-fine:@md:hidden" />
          <span title={task.key} className="truncate">
            {task.key}
          </span>
        </span>
        <StatusEditor
          task={task}
          onEdit={onEdit}
          {...menu("status")}
          className="col-start-1 row-start-1 justify-self-center pointer-coarse:row-span-2 pointer-coarse:size-11 pointer-coarse:self-start pointer-fine:@md:col-start-3"
        />
        <RowTitle
          task={task}
          subTasks={subTasks}
          subTasksOpen={subTasksOpen}
          subTasksLocked={subTasksLocked}
          onToggleSubTasks={onToggleSubTasks}
        />
        <span className="pointer-events-none relative col-start-2 row-start-2 flex max-w-[calc(100%-4.25rem)] min-w-0 items-center gap-1 self-center justify-self-end text-2xs text-muted-foreground pointer-fine:@md:col-span-3 pointer-fine:@md:col-start-5 pointer-fine:@md:row-start-1 pointer-fine:@md:grid pointer-fine:@md:w-full pointer-fine:@md:max-w-none pointer-fine:@md:grid-cols-[minmax(0,1fr)_2.25rem_4.25rem] pointer-fine:@md:self-center">
          <RowLabels
            task={task}
            labelsById={labelsById}
            labelsPending={labelsPending}
            projectLabels={projectLabels}
            onEdit={onEdit}
            {...menu("labels")}
          />
          <RowMarkers activeThreads={activeThreads} project={showProject ? project : undefined} />
          <TaskDate task={task} />
        </span>
      </div>
    </TaskContextMenu>
  );
});
