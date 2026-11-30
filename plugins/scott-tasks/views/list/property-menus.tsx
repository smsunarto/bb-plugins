import type { ReactNode } from "react";
import { TASK_STATUSES, type Label, type Project, type Task } from "../../shared/contract.js";
import {
  isBareKey,
  LabelsMenuPicker,
  PRIORITY_MENU_ORDER,
  priorityForShortcut,
  PriorityPicker,
  statusForShortcut,
  StatusPicker,
  toggleLabelId,
} from "../../components/task-property-pickers.js";
import {
  ContextMenu,
  ContextMenuCheckboxItem,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@bb-plugins/ui/context-menu";
import { Button, CompactButton } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { cn } from "@/lib/utils";
import type { TaskEdit } from "../../shell/collections.js";
import { PriorityIcon, StatusIcon } from "./icons.js";
import {
  DUE_DATE_PRESETS,
  formatDueDate,
  localIsoDate,
  PRIORITY_LABELS,
  STATUS_LABELS,
} from "./lib.js";

export { isBareKey, PRIORITY_MENU_ORDER, priorityForShortcut, statusForShortcut };

export type EditFn = (task: Task, patch: TaskEdit) => void;

const TRIGGER_CLASS = "relative z-10 max-md:pointer-coarse:size-11";

export function LabelsEditor({
  task,
  labels,
  onEdit,
  open,
  onOpenChange,
  children,
}: {
  task: Task;
  labels: readonly Label[];
  onEdit: EditFn;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}) {
  return (
    <LabelsMenuPicker
      labels={labels}
      selectedIds={task.labelIds}
      onChange={(labelIds) => onEdit(task, { labelIds })}
      open={open}
      onOpenChange={onOpenChange}
      trigger={
        <Button
          variant="ghost"
          size="sm"
          aria-label="Edit task labels"
          aria-keyshortcuts="L"
          className="relative z-10 min-w-0 gap-1 px-1 pointer-coarse:h-11 pointer-coarse:min-w-11 pointer-coarse:pb-4"
        >
          {children ?? <Icon name="scott-tasks/tag" className="size-3.5 text-subtle-foreground" />}
        </Button>
      }
    />
  );
}

export function StatusEditor({
  task,
  onEdit,
  open,
  onOpenChange,
  className,
}: {
  task: Task;
  onEdit: EditFn;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  className?: string;
}) {
  return (
    <StatusPicker
      value={task.status}
      onChange={(status) => onEdit(task, { status })}
      open={open}
      onOpenChange={onOpenChange}
      heading="Change status…"
      shortcutHint="S"
      showItemShortcuts
      contentClassName="min-w-56"
      trigger={
        <CompactButton
          variant="ghost"
          size="icon-2xs"
          aria-label={`Change status, currently ${STATUS_LABELS[task.status]}`}
          aria-keyshortcuts="S"
          className={cn(TRIGGER_CLASS, className)}
        >
          <StatusIcon status={task.status} />
        </CompactButton>
      }
    />
  );
}

export function PriorityEditor({
  task,
  onEdit,
  open,
  onOpenChange,
  className,
}: {
  task: Task;
  onEdit: EditFn;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  className?: string;
}) {
  return (
    <PriorityPicker
      value={task.priority}
      onChange={(priority) => onEdit(task, { priority })}
      open={open}
      onOpenChange={onOpenChange}
      heading="Set priority to…"
      shortcutHint="P"
      showItemShortcuts
      contentClassName="min-w-52"
      trigger={
        <CompactButton
          variant="ghost"
          size="icon-2xs"
          aria-label={`Set priority, currently ${PRIORITY_LABELS[task.priority]}`}
          aria-keyshortcuts="P"
          className={cn(TRIGGER_CLASS, className)}
        >
          <PriorityIcon priority={task.priority} />
        </CompactButton>
      }
    />
  );
}

export function TaskContextMenu({
  task,
  onEdit,
  projectLabels,
  projects,
  onMoveToProject,
  children,
  selected = false,
  onToggleSelection,
}: {
  task: Task;
  onEdit: EditFn;
  projectLabels: readonly Label[];
  projects: readonly Project[];
  onMoveToProject: (task: Task, projectId: string) => void;
  children: ReactNode;
  selected?: boolean;
  onToggleSelection?: () => void;
}) {
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent className="min-w-44">
        {onToggleSelection ? (
          <>
            <ContextMenuCheckboxItem checked={selected} onCheckedChange={onToggleSelection}>
              Select task
              <ContextMenuShortcut>X</ContextMenuShortcut>
            </ContextMenuCheckboxItem>
            <ContextMenuSeparator />
          </>
        ) : null}
        <ContextMenuSub>
          <ContextMenuSubTrigger>
            <StatusIcon status={task.status} />
            <span>Status</span>
            <ContextMenuShortcut>S</ContextMenuShortcut>
          </ContextMenuSubTrigger>
          <ContextMenuSubContent className="min-w-48">
            {TASK_STATUSES.map((status) => (
              <ContextMenuItem
                key={status}
                aria-current={status === task.status ? "true" : undefined}
                onSelect={() => {
                  if (status !== task.status) onEdit(task, { status });
                }}
              >
                <span className="flex flex-1 items-center gap-2">
                  <StatusIcon status={status} />
                  {STATUS_LABELS[status]}
                  {status === task.status ? <span className="sr-only"> (current)</span> : null}
                </span>
                {status === task.status ? (
                  <Icon name="Check" aria-hidden className="size-3.5" />
                ) : null}
              </ContextMenuItem>
            ))}
          </ContextMenuSubContent>
        </ContextMenuSub>

        <ContextMenuSub>
          <ContextMenuSubTrigger>
            <PriorityIcon priority={task.priority} />
            <span>Priority</span>
            <ContextMenuShortcut>P</ContextMenuShortcut>
          </ContextMenuSubTrigger>
          <ContextMenuSubContent className="min-w-44">
            {PRIORITY_MENU_ORDER.map((priority) => (
              <ContextMenuItem
                key={priority}
                aria-current={priority === task.priority ? "true" : undefined}
                onSelect={() => {
                  if (priority !== task.priority) onEdit(task, { priority });
                }}
              >
                <span className="flex flex-1 items-center gap-2">
                  <PriorityIcon priority={priority} />
                  {PRIORITY_LABELS[priority]}
                  {priority === task.priority ? <span className="sr-only"> (current)</span> : null}
                </span>
                {priority === task.priority ? (
                  <Icon name="Check" aria-hidden className="size-3.5" />
                ) : null}
              </ContextMenuItem>
            ))}
          </ContextMenuSubContent>
        </ContextMenuSub>

        <ContextMenuSub>
          <ContextMenuSubTrigger>
            <Icon name="Clock" className="size-3.5" />
            <span>Due date</span>
          </ContextMenuSubTrigger>
          <ContextMenuSubContent className="min-w-44">
            {DUE_DATE_PRESETS.map(([label, days]) => {
              const value = localIsoDate(days);
              return (
                <ContextMenuItem key={label} onSelect={() => onEdit(task, { dueDate: value })}>
                  <span>{label}</span>
                  <span className="ml-auto text-2xs text-subtle-foreground">
                    {formatDueDate(value)}
                  </span>
                </ContextMenuItem>
              );
            })}
            {task.dueDate !== null ? (
              <>
                <ContextMenuSeparator />
                <ContextMenuItem onSelect={() => onEdit(task, { dueDate: null })}>
                  <Icon name="X" className="size-3.5" />
                  <span>No due date</span>
                </ContextMenuItem>
              </>
            ) : null}
          </ContextMenuSubContent>
        </ContextMenuSub>

        {projectLabels.length > 0 ? (
          <ContextMenuSub>
            <ContextMenuSubTrigger>
              <Icon name="ListTodo" className="size-3.5" />
              <span>Labels</span>
            </ContextMenuSubTrigger>
            <ContextMenuSubContent className="min-w-48">
              {projectLabels.map((label) => (
                <ContextMenuCheckboxItem
                  key={label.id}
                  checked={task.labelIds.includes(label.id)}
                  onSelect={(event) => event.preventDefault()}
                  onCheckedChange={() =>
                    onEdit(task, { labelIds: toggleLabelId(task.labelIds, label.id) })
                  }
                >
                  <span
                    aria-hidden
                    className="mr-2 size-2 rounded-full"
                    style={{ backgroundColor: label.color }}
                  />
                  {label.name}
                </ContextMenuCheckboxItem>
              ))}
            </ContextMenuSubContent>
          </ContextMenuSub>
        ) : null}

        {projects.length > 1 ? (
          <ContextMenuSub>
            <ContextMenuSubTrigger>
              <Icon name="ArrowUpRight" className="size-3.5" />
              <span>Move to project</span>
            </ContextMenuSubTrigger>
            <ContextMenuSubContent className="min-w-48">
              {projects.map((project) => {
                const current = project.id === task.projectId;
                return (
                  <ContextMenuItem
                    key={project.id}
                    aria-current={current ? "true" : undefined}
                    onSelect={() => {
                      if (!current) onMoveToProject(task, project.id);
                    }}
                  >
                    <span className="flex flex-1 items-center gap-2">
                      <span
                        aria-hidden
                        className="size-2.5 shrink-0 rounded-sm"
                        style={{ backgroundColor: project.color }}
                      />
                      {project.name}
                      {current ? <span className="sr-only"> (current)</span> : null}
                    </span>
                    {current ? (
                      <Icon name="Check" aria-hidden className="size-3.5" />
                    ) : (
                      <span className="text-2xs text-muted-foreground">{project.prefix}</span>
                    )}
                  </ContextMenuItem>
                );
              })}
            </ContextMenuSubContent>
          </ContextMenuSub>
        ) : null}
      </ContextMenuContent>
    </ContextMenu>
  );
}
