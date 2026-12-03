import { useEffect, useRef, useState } from "react";
import type {
  BbProjectOption,
  Label,
  LabelSummary,
  Preset,
  Project,
  Task,
  TaskPriority,
  TaskStatus,
  TaskThread,
} from "../../shared/contract.js";
import { TASK_PRIORITIES } from "../../shared/contract.js";
import { errorMessage } from "../../shared/errors.js";
import { useQuery } from "@tanstack/react-query";
import { useTasksRpc } from "../../shell/data.js";
import { bbProjectsQuery } from "../../shell/query.js";
import { labelLookup, taskLabels } from "../../shell/task-labels.js";
import { PriorityIcon, StatusIcon, formatDueDate, isActiveThread } from "./meta.js";
import { activeWorkLabel, isTaskOverdue, PRIORITY_LABELS, STATUS_LABELS } from "../list/lib.js";
import {
  DueDatePicker,
  isBareKey,
  LabelsPicker,
  PriorityPicker,
  StatusPicker,
} from "../../components/task-property-pickers.js";
import { hasOpenOverlay } from "../../shell/keyboard.js";
import { useTasksUi } from "../../shell/ui-store.js";
import { DispatchControl } from "./threads.js";
import { Hint } from "../../components/hint.js";
import { BbProjectLinkPicker } from "../manage/bb-project-link.js";
import { Badge } from "@bb-plugins/ui/badge";
import { Button, CompactButton, type ButtonProps } from "@bb-plugins/ui/button";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@bb-plugins/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@bb-plugins/ui/popover";
import { Icon } from "@bb-plugins/ui/icon";
import { isImeComposing } from "@bb-plugins/ui/lib/ime-keyboard";
import { StatusDot } from "@bb-plugins/ui/status-dot";
import { cn } from "@/lib/utils";

export interface TaskPropertyUpdate {
  status?: TaskStatus;
  priority?: TaskPriority;
  dueDate?: string | null;
  labelIds?: string[];
}

interface TaskPropertiesProps {
  task: Task;
  project: Project | undefined;
  projects: Project[] | undefined;
  labels: Label[] | undefined;
  threads: TaskThread[];
  children?: React.ReactNode;
  onUpdate: (update: TaskPropertyUpdate) => void;
  onMoveToProject: (projectId: string) => void;
}

/** How a property menu's trigger looks: a full-width rail row or an inline chip. */
type PropertyTrigger = Pick<ButtonProps, "variant" | "className">;

const RAIL_TRIGGER: PropertyTrigger = {
  variant: "ghost",
  className:
    "h-8 min-w-0 max-w-full justify-start gap-2 rounded-full bg-surface-recessed-solid px-3 text-xs font-normal @[45rem]:w-full @[45rem]:rounded-md @[45rem]:bg-transparent @[45rem]:px-2 @[45rem]:text-sm max-md:pointer-coarse:h-11",
};

type PropertyMenuState = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

/** Name order, as the server sorts labels: case-insensitive, then by id. */
function byLabelName(left: LabelSummary, right: LabelSummary): number {
  const a = left.name.toLowerCase();
  const b = right.name.toLowerCase();
  if (a !== b) return a < b ? -1 : 1;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

function LabelChip({ label }: { label: LabelSummary }) {
  return (
    <Badge variant="outline" className="gap-1 font-normal text-muted-foreground">
      <span
        aria-hidden
        className="size-1.5 rounded-full"
        style={{ backgroundColor: label.color }}
      />
      {label.name}
    </Badge>
  );
}

function ProjectSwatch({ project }: { project: Project | undefined }) {
  return (
    <span
      aria-hidden
      className="size-3 shrink-0 rounded-sm"
      style={{ backgroundColor: project?.color }}
    />
  );
}

/** Moves the task, with its sub-tasks, to another project. The task gets a new key there. */
function ProjectMenu({
  task,
  project,
  projects,
  onMoveToProject,
  trigger,
}: {
  task: Task;
  project: Project | undefined;
  projects: Project[] | undefined;
  onMoveToProject: (projectId: string) => void;
  trigger: PropertyTrigger;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant={trigger.variant} className={cn("gap-2", trigger.className)}>
          <ProjectSwatch project={project} />
          <span className="sr-only">Project: </span>
          <span className="truncate" title={project?.name}>
            {project?.name ?? "…"}
          </span>
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-56 p-0" align="start">
        <Command>
          <CommandInput placeholder="Move to project…" />
          <CommandList>
            <CommandEmpty>No matching projects.</CommandEmpty>
            <CommandGroup>
              {(projects ?? []).map((candidate) => (
                <CommandItem
                  key={candidate.id}
                  value={`${candidate.name} ${candidate.prefix}`}
                  onSelect={() => {
                    setOpen(false);
                    if (candidate.id !== task.projectId) onMoveToProject(candidate.id);
                  }}
                >
                  <ProjectSwatch project={candidate} />
                  <span className="flex-1 truncate" title={candidate.name}>
                    {candidate.name}
                  </span>
                  {candidate.id === task.projectId ? (
                    <Icon name="Check" className="size-3.5" />
                  ) : (
                    <span className="text-2xs text-muted-foreground">{candidate.prefix}</span>
                  )}
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

function DispatchTargetMenu({
  project,
  bbProjects,
  onError,
  trigger,
}: {
  project: Project;
  /** bb's projects, or undefined while they load. */
  bbProjects: readonly BbProjectOption[] | undefined;
  onError: (message: string) => void;
  trigger: PropertyTrigger;
}) {
  const rpc = useTasksRpc();
  const [open, setOpen] = useState(false);
  const [selection, setSelection] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const linkedBbProjectId = project.linkedBbProjectId;
  // The name comes from bb's own projects read; until it answers the row says "…", which takes the
  // row's own place, so the name landing changes only its text.
  const linkedName =
    bbProjects === undefined
      ? "…"
      : bbProjects.find((candidate) => candidate.id === linkedBbProjectId)?.name;

  const save = async (linkedId: string | null) => {
    if (saving) return;
    setSaving(true);
    try {
      await rpc.call("updateProject", {
        projectId: project.id,
        linkedBbProjectId: linkedId,
      });
      setOpen(false);
    } catch (saveError) {
      onError(errorMessage(saveError));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) setSelection(linkedBbProjectId);
        setOpen(next);
      }}
    >
      <Hint label="Dispatch target: the bb project dispatched agents run in">
        <PopoverTrigger asChild>
          <Button size="sm" {...trigger}>
            <Icon name="ArrowUpRight" className="size-3.5 shrink-0" />
            <span className="sr-only">Dispatch target: </span>
            {linkedBbProjectId !== null ? (
              <span className="truncate" title={linkedName ?? linkedBbProjectId}>
                {linkedName ?? linkedBbProjectId}
              </span>
            ) : (
              <span className="truncate text-muted-foreground">Link a bb project…</span>
            )}
          </Button>
        </PopoverTrigger>
      </Hint>
      <PopoverContent align="start" className="w-64 p-3">
        <BbProjectLinkPicker
          value={selection}
          onChange={setSelection}
          bbProjects={bbProjects ?? []}
          noneLabel={linkedBbProjectId !== null ? "Unlink" : "Not linked"}
        />
        <div className="mt-3 flex items-center justify-between gap-2">
          {linkedBbProjectId !== null ? (
            <CompactButton
              variant="ghost"
              size="sm"
              className="text-muted-foreground"
              disabled={saving}
              onClick={() => void save(null)}
            >
              <Icon name="X" className="size-3.5" />
              Unlink
            </CompactButton>
          ) : (
            <span />
          )}
          <CompactButton size="sm" disabled={saving} onClick={() => void save(selection)}>
            Save
          </CompactButton>
        </div>
      </PopoverContent>
    </Popover>
  );
}

const PROPERTY_KEYS = {
  s: "status",
  p: "priority",
  l: "labels",
  a: "agent",
} as const;
type PropertyMenu = (typeof PROPERTY_KEYS)[keyof typeof PROPERTY_KEYS];

export function PropertiesRail({
  task,
  project,
  projects,
  labels,
  threads,
  presets,
  onUpdate,
  onMoveToProject,
  onError,
  className,
  children,
}: TaskPropertiesProps & {
  presets: Preset[] | undefined;
  onError: (message: string) => void;
  className?: string;
}) {
  // The rail lists a task's labels by name, as the labels list orders them.
  const chips = taskLabels(task, labelLookup(labels)).sort(byLabelName);
  const active = threads.filter(isActiveThread);
  const overdue = isTaskOverdue(task);
  const bbProjects = useQuery(bbProjectsQuery);
  const rail = useRef<HTMLElement>(null);
  const [openMenu, setOpenMenu] = useState<PropertyMenu | null>(null);
  const menu = (property: PropertyMenu): PropertyMenuState => ({
    open: openMenu === property,
    onOpenChange: (open) =>
      setOpenMenu((current) => (open ? property : current === property ? null : current)),
  });

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || isImeComposing(event) || !isBareKey(event))
        return;
      const key = event.key.toLowerCase();
      const property = PROPERTY_KEYS[key as keyof typeof PROPERTY_KEYS];
      if (
        !property ||
        (property === "agent" &&
          (presets === undefined || useTasksUi.getState().dispatchingTaskIds.has(task.id)))
      )
        return;
      const target = event.target;
      const article = rail.current?.closest("article");
      if (!article || !(target instanceof HTMLElement)) return;
      if (target !== document.body && !article.contains(target)) return;
      if (target.isContentEditable || target.closest("input, textarea, select, [role='textbox']"))
        return;
      if (hasOpenOverlay()) return;
      if (rail.current?.getClientRects().length === 0) return;
      event.preventDefault();
      setOpenMenu(property);
    };
    // The Tasks page owns these letters before BB's window-level commands run.
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [presets, task.id]);

  return (
    <aside
      ref={rail}
      className={cn("min-w-0 @[45rem]:border-l @[45rem]:border-border-hairline", className)}
    >
      <div className="@[45rem]:sticky @[45rem]:top-0 @[45rem]:px-4 @[45rem]:py-11">
        <h2 className="sr-only @[45rem]:not-sr-only @[45rem]:mb-3 @[45rem]:px-2 @[45rem]:text-xs @[45rem]:font-semibold @[45rem]:text-muted-foreground">
          Properties
        </h2>
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 @[45rem]:block">
          <StatusPicker
            value={task.status}
            onChange={(status) => onUpdate({ status })}
            heading="Change status (S)"
            {...menu("status")}
            trigger={
              <Button size="sm" {...RAIL_TRIGGER} aria-keyshortcuts="S">
                <StatusIcon status={task.status} />
                <span className="sr-only">Status: </span>
                {STATUS_LABELS[task.status]}
              </Button>
            }
          />
          <PriorityPicker
            value={task.priority}
            onChange={(priority) => onUpdate({ priority })}
            heading="Set priority (P)"
            order={TASK_PRIORITIES}
            {...menu("priority")}
            trigger={
              <Button size="sm" {...RAIL_TRIGGER} aria-keyshortcuts="P">
                <PriorityIcon priority={task.priority} />
                <span className="sr-only">Priority: </span>
                {PRIORITY_LABELS[task.priority]}
              </Button>
            }
          />
          <DueDatePicker
            value={task.dueDate}
            onChange={(dueDate) => onUpdate({ dueDate })}
            trigger={
              <Button
                size="sm"
                {...RAIL_TRIGGER}
                className={cn(RAIL_TRIGGER.className, overdue && "font-medium text-warning-text")}
              >
                <Icon name={overdue ? "AlertCircle" : "Clock"} className="size-3.5 shrink-0" />
                <span className="sr-only">Due date: </span>
                {task.dueDate
                  ? `${overdue ? "Overdue · " : ""}${formatDueDate(task.dueDate)}`
                  : "Set due date"}
              </Button>
            }
          />

          {/* The project has its own row in both layouts: its name lands with the projects read,
              and on a phone a chip of that new width would rewrap the labels after it. */}
          <div className="flex min-w-0 basis-full">
            <ProjectMenu
              task={task}
              project={project}
              projects={projects}
              onMoveToProject={onMoveToProject}
              trigger={RAIL_TRIGGER}
            />
          </div>

          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1 @[45rem]:px-2 @[45rem]:py-1">
            {chips.map((label) => (
              <LabelChip key={label.id} label={label} />
            ))}
            <LabelsPicker
              projectId={task.projectId}
              labels={labels}
              selectedIds={task.labelIds}
              onChange={(labelIds) => onUpdate({ labelIds })}
              searchPlaceholder="Add labels… (L)"
              showEmptyCreateHint
              {...menu("labels")}
              trigger={
                <Button
                  variant="outline"
                  size="icon"
                  aria-label="Edit labels (L)"
                  aria-keyshortcuts="L"
                  className="size-7 text-muted-foreground max-md:pointer-coarse:size-11"
                >
                  <Icon name="scott-tasks/tag" className="size-3.5" />
                </Button>
              }
            />
          </div>

          {/* The dispatch target has its own row in both layouts, drawn as its button from the
              first render, so its name arriving with the projects moves nothing. */}
          <div className="flex min-w-0 basis-full">
            {project !== undefined ? (
              <DispatchTargetMenu
                project={project}
                // Undefined only while bb's projects load; a failed read names the target by id.
                bbProjects={bbProjects.isPending ? undefined : (bbProjects.data ?? [])}
                onError={onError}
                trigger={RAIL_TRIGGER}
              />
            ) : (
              <Button size="sm" {...RAIL_TRIGGER} disabled>
                <Icon name="ArrowUpRight" className="size-3.5 shrink-0" />
                <span className="sr-only">Dispatch target: </span>
                <span className="truncate text-muted-foreground">…</span>
              </Button>
            )}
          </div>

          <div className="mt-1.5 basis-full @[45rem]:mt-3">
            <DispatchControl
              taskId={task.id}
              presets={presets}
              onError={onError}
              align="start"
              className="w-full"
              menu={menu("agent")}
            />
          </div>
        </div>
        {active.length > 0 ? (
          <div className="mt-3 flex flex-col gap-1 text-xs">
            {active.map((thread) => (
              <span key={thread.id} className="flex items-center gap-1 font-medium text-success">
                <StatusDot tone="success" size="sm" pulse />
                <span className="truncate" title={activeWorkLabel([thread])}>
                  {activeWorkLabel([thread])}
                </span>
              </span>
            ))}
          </div>
        ) : null}
        {children}
      </div>
    </aside>
  );
}
