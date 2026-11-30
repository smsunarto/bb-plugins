import { useState, type ReactNode } from "react";
import {
  TASK_STATUSES,
  type Label,
  type TaskPriority,
  type TaskStatus,
} from "../shared/contract.js";
import { errorMessage } from "../shared/errors.js";
import { useTasksRpc } from "../shell/data.js";
import { CreateLabelItem } from "./create-label-item.js";
import { PriorityIcon, StatusIcon } from "../views/list/icons.js";
import {
  DUE_DATE_PRESETS,
  formatDueDate,
  localIsoDate,
  PRIORITY_LABELS,
  STATUS_LABELS,
} from "../views/list/lib.js";
import { DEFAULT_ACCENT_COLOR } from "../shared/colors.js";
import { Button } from "@bb-plugins/ui/button";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@bb-plugins/ui/command";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@bb-plugins/ui/dropdown-menu";
import { Icon } from "@bb-plugins/ui/icon";
import { Input } from "@bb-plugins/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@bb-plugins/ui/popover";

export const PRIORITY_MENU_ORDER: readonly TaskPriority[] = [
  "none",
  "urgent",
  "high",
  "medium",
  "low",
];

export function statusForShortcut(key: string): TaskStatus | null {
  if (!/^[0-9]$/.test(key)) return null;
  const index = Number(key) - 1;
  return index >= 0 && index < TASK_STATUSES.length ? (TASK_STATUSES[index] ?? null) : null;
}

export function priorityForShortcut(key: string): TaskPriority | null {
  if (!/^[0-9]$/.test(key)) return null;
  const index = Number(key);
  return index >= 0 && index < PRIORITY_MENU_ORDER.length
    ? (PRIORITY_MENU_ORDER[index] ?? null)
    : null;
}

export function isBareKey(event: {
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}): boolean {
  return !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
}

export function toggleLabelId(labelIds: readonly string[], labelId: string): string[] {
  return labelIds.includes(labelId)
    ? labelIds.filter((id) => id !== labelId)
    : [...labelIds, labelId];
}

function MenuHeading({ label, shortcut }: { label: string; shortcut?: string }) {
  if (!shortcut) return <DropdownMenuLabel>{label}</DropdownMenuLabel>;
  return (
    <DropdownMenuLabel className="flex items-center gap-2">
      <span className="flex-1">{label}</span>
      <DropdownMenuShortcut className="w-3 text-right tabular-nums">
        {shortcut}
      </DropdownMenuShortcut>
    </DropdownMenuLabel>
  );
}

function PickerOption({
  icon,
  label,
  active,
  shortcut,
}: {
  icon: ReactNode;
  label: string;
  active: boolean;
  shortcut?: number;
}) {
  return (
    <>
      <span className="flex flex-1 items-center gap-2">
        {icon}
        {label}
        {active ? <span className="sr-only"> (current)</span> : null}
      </span>
      <span aria-hidden className="flex w-4 items-center justify-center text-subtle-foreground">
        {active ? <Icon name="Check" className="size-3.5" /> : null}
      </span>
      {shortcut !== undefined ? (
        <DropdownMenuShortcut aria-hidden className="w-3 text-right tabular-nums">
          {shortcut}
        </DropdownMenuShortcut>
      ) : null}
    </>
  );
}

function useControlledOpen(open?: boolean, onOpenChange?: (open: boolean) => void) {
  const [internalOpen, setInternalOpen] = useState(false);
  const resolvedOpen = open ?? internalOpen;
  const setOpen = (next: boolean) => {
    if (open === undefined) setInternalOpen(next);
    onOpenChange?.(next);
  };
  return [resolvedOpen, setOpen] as const;
}

export interface StatusPickerProps {
  value: TaskStatus;
  onChange: (status: TaskStatus) => void;
  trigger: ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  heading?: string;
  shortcutHint?: string;
  showItemShortcuts?: boolean;
  enableShortcuts?: boolean;
  align?: "start" | "end";
  contentClassName?: string;
}

export function StatusPicker({
  value,
  onChange,
  trigger,
  open,
  onOpenChange,
  heading = "Change status…",
  shortcutHint,
  showItemShortcuts = false,
  enableShortcuts = true,
  align = "start",
  contentClassName,
}: StatusPickerProps) {
  const [resolvedOpen, setOpen] = useControlledOpen(open, onOpenChange);
  const select = (status: TaskStatus) => {
    if (status !== value) onChange(status);
  };
  return (
    <DropdownMenu open={resolvedOpen} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
      <DropdownMenuContent
        align={align}
        className={contentClassName}
        mobileTitle="Change status"
        onKeyDown={
          enableShortcuts
            ? (event) => {
                const status = statusForShortcut(event.key);
                if (status === null || !isBareKey(event)) return;
                event.preventDefault();
                select(status);
                setOpen(false);
              }
            : undefined
        }
      >
        <MenuHeading label={heading} shortcut={shortcutHint} />
        {TASK_STATUSES.map((status, index) => (
          <DropdownMenuItem
            key={status}
            aria-current={status === value ? "true" : undefined}
            onSelect={() => select(status)}
          >
            <PickerOption
              icon={<StatusIcon status={status} />}
              label={STATUS_LABELS[status]}
              active={status === value}
              shortcut={showItemShortcuts ? index + 1 : undefined}
            />
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export interface PriorityPickerProps {
  value: TaskPriority;
  onChange: (priority: TaskPriority) => void;
  trigger: ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  heading?: string;
  shortcutHint?: string;
  showItemShortcuts?: boolean;
  enableShortcuts?: boolean;
  order?: readonly TaskPriority[];
  align?: "start" | "end";
  contentClassName?: string;
}

export function PriorityPicker({
  value,
  onChange,
  trigger,
  open,
  onOpenChange,
  heading = "Set priority to…",
  shortcutHint,
  showItemShortcuts = false,
  enableShortcuts = true,
  order = PRIORITY_MENU_ORDER,
  align = "start",
  contentClassName,
}: PriorityPickerProps) {
  const [resolvedOpen, setOpen] = useControlledOpen(open, onOpenChange);
  const select = (priority: TaskPriority) => {
    if (priority !== value) onChange(priority);
  };
  return (
    <DropdownMenu open={resolvedOpen} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
      <DropdownMenuContent
        align={align}
        className={contentClassName}
        mobileTitle="Set priority"
        onKeyDown={
          enableShortcuts
            ? (event) => {
                const priority = priorityForShortcut(event.key);
                if (priority === null || !isBareKey(event)) return;
                event.preventDefault();
                select(priority);
                setOpen(false);
              }
            : undefined
        }
      >
        <MenuHeading label={heading} shortcut={shortcutHint} />
        {order.map((priority, index) => (
          <DropdownMenuItem
            key={priority}
            aria-current={priority === value ? "true" : undefined}
            onSelect={() => select(priority)}
          >
            <PickerOption
              icon={<PriorityIcon priority={priority} />}
              label={PRIORITY_LABELS[priority]}
              active={priority === value}
              shortcut={showItemShortcuts ? index : undefined}
            />
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export interface DueDatePickerProps {
  value: string | null;
  onChange: (dueDate: string | null) => void;
  trigger: ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  align?: "start" | "end";
}

export function DueDatePicker({
  value,
  onChange,
  trigger,
  open,
  onOpenChange,
  align = "start",
}: DueDatePickerProps) {
  const [resolvedOpen, setOpen] = useControlledOpen(open, onOpenChange);
  const pick = (dueDate: string | null) => {
    onChange(dueDate);
    setOpen(false);
  };
  return (
    <Popover open={resolvedOpen} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent align={align} className="w-52 p-2">
        <div className="flex flex-col">
          {DUE_DATE_PRESETS.map(([label, days]) => {
            const iso = localIsoDate(days);
            return (
              <Button
                key={label}
                variant="ghost"
                size="sm"
                className="justify-between px-2 text-sm font-normal"
                onClick={() => pick(iso)}
              >
                {label}
                <span className="text-xs text-muted-foreground">{formatDueDate(iso)}</span>
              </Button>
            );
          })}
          <Input
            type="date"
            aria-label="Due date"
            className="mt-1 h-7 px-2"
            value={value ?? ""}
            onChange={(event) => {
              if (event.target.value) pick(event.target.value);
            }}
          />
          {value ? (
            <Button
              variant="ghost"
              size="sm"
              className="mt-1 justify-start px-2 text-sm font-normal text-muted-foreground"
              onClick={() => pick(null)}
            >
              <Icon name="X" className="size-3.5" />
              Remove due date
            </Button>
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  );
}

export interface LabelsPickerProps {
  projectId: string | null;
  labels: readonly Label[] | undefined;
  selectedIds: readonly string[];
  onChange: (labelIds: string[]) => void;
  onLabelCreated?: (label: Label) => void;
  onError?: (message: string) => void;
  trigger: ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  align?: "start" | "end";
  searchPlaceholder?: string;
  showEmptyCreateHint?: boolean;
}

export function LabelsPicker({
  projectId,
  labels,
  selectedIds,
  onChange,
  onLabelCreated,
  onError,
  trigger,
  open,
  onOpenChange,
  align = "start",
  searchPlaceholder = "Add labels…",
  showEmptyCreateHint = false,
}: LabelsPickerProps) {
  const rpc = useTasksRpc();
  const [resolvedOpen, setOpen] = useControlledOpen(open, onOpenChange);
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState(false);

  const labelList = labels ?? [];
  const trimmed = query.trim();

  const createLabel = async (name: string) => {
    if (!name || projectId === null || creating) return;
    setCreating(true);
    try {
      const { label } = await rpc.call("createLabel", {
        projectId,
        name,
        color: DEFAULT_ACCENT_COLOR,
      });
      onLabelCreated?.(label);
      onChange([...selectedIds, label.id]);
      setQuery("");
    } catch (createError) {
      onError?.(errorMessage(createError));
    } finally {
      setCreating(false);
    }
  };

  return (
    <Popover
      open={resolvedOpen}
      onOpenChange={(next) => {
        if (!next) setQuery("");
        setOpen(next);
      }}
    >
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent className="w-56 p-0" align={align}>
        <Command>
          <CommandInput placeholder={searchPlaceholder} value={query} onValueChange={setQuery} />
          <CommandList>
            {trimmed === "" ? <CommandEmpty>No labels in this project.</CommandEmpty> : null}
            <CreateLabelItem
              name={trimmed}
              disabled={creating}
              onCreate={() => void createLabel(trimmed)}
            />
            {showEmptyCreateHint &&
            labels !== undefined &&
            labelList.length === 0 &&
            trimmed === "" ? (
              <CommandGroup>
                <CommandItem
                  disabled={creating}
                  onSelect={() => {
                    if (trimmed) void createLabel(trimmed);
                  }}
                >
                  <Icon name="Plus" className="size-3.5" />
                  New label…
                </CommandItem>
              </CommandGroup>
            ) : null}
            {labelList.length > 0 ? (
              <CommandGroup>
                {labelList.map((label) => (
                  <CommandItem
                    key={label.id}
                    value={label.name}
                    onSelect={() => onChange(toggleLabelId(selectedIds, label.id))}
                  >
                    <span
                      aria-hidden
                      className="size-2.5 rounded-full"
                      style={{ backgroundColor: label.color }}
                    />
                    <span className="flex-1">{label.name}</span>
                    {selectedIds.includes(label.id) ? (
                      <Icon name="Check" className="size-3.5" />
                    ) : null}
                  </CommandItem>
                ))}
              </CommandGroup>
            ) : null}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

export interface LabelsMenuPickerProps {
  labels: readonly Label[];
  selectedIds: readonly string[];
  onChange: (labelIds: string[]) => void;
  trigger: ReactNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  align?: "start" | "end";
}

export function LabelsMenuPicker({
  labels,
  selectedIds,
  onChange,
  trigger,
  open,
  onOpenChange,
  align = "end",
}: LabelsMenuPickerProps) {
  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
      <DropdownMenuContent align={align} className="min-w-44" mobileTitle="Edit labels">
        <MenuHeading label="Labels" shortcut="L" />
        {labels.length === 0 ? (
          <DropdownMenuItem disabled>No project labels</DropdownMenuItem>
        ) : null}
        {open &&
          labels.map((label) => (
            <DropdownMenuCheckboxItem
              key={label.id}
              checked={selectedIds.includes(label.id)}
              onSelect={(event) => event.preventDefault()}
              onCheckedChange={() => onChange(toggleLabelId(selectedIds, label.id))}
            >
              <span
                aria-hidden
                className="size-2 rounded-full"
                style={{ backgroundColor: label.color }}
              />
              {label.name}
            </DropdownMenuCheckboxItem>
          ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
