import { surface } from "@bb-plugins/ui/surface";
import {
  experimental_useAppPanel as useAppPanel,
  experimental_usePluginId as usePluginId,
} from "@get-bb/plugin-sdk/app";
import { useCallback, useState, type RefCallback } from "react";
import { DEFAULT_ICON_GLYPH } from "../contract/icon.ts";
import type { CaptainTaskItem } from "../contract/rpc.ts";
import { TAP } from "./banner-tokens.ts";
import { Badge } from "./components/ui/badge.tsx";
import { Button, CompactButton } from "./components/ui/button.tsx";
import { Icon } from "./components/ui/icon.tsx";
import { cn } from "./lib/utils.ts";
import { TaskRow } from "./task-status.tsx";

export const CAPTAIN_OVERVIEW_TAB = {
  id: "overview",
  context: { kind: "thread" },
  availability: "fixed",
} as const;

export type ActiveTasksNotices = {
  refreshError: string | null;
  crewError: string | null;
  unavailable: readonly string[];
  owners: "ready" | "pending" | "failed";
  isFetching: boolean;
  onRetry: () => void;
};

type NoticeItem = { text: string; title: string; retryable: boolean; destructive: boolean };

/** Build concise status notices for incomplete or degraded active-task reads. */
export function activeTaskNoticeItems(notices: ActiveTasksNotices | undefined): NoticeItem[] {
  if (notices === undefined) return [];
  const items: NoticeItem[] = [];
  if (notices.refreshError !== null) {
    items.push({
      text: "Couldn’t refresh tasks",
      title: notices.refreshError,
      retryable: true,
      destructive: true,
    });
  }
  if (notices.crewError !== null) {
    items.push({
      text: "Crew unavailable",
      title: `Crew unavailable · ${notices.crewError}`,
      retryable: true,
      destructive: false,
    });
  }
  if (notices.unavailable.length > 0) {
    const label = `Couldn’t load ${notices.unavailable.join(", ")}`;
    items.push({ text: label, title: label, retryable: true, destructive: false });
  }
  if (notices.owners === "pending") {
    items.push({
      text: "Matching older tasks…",
      title: "Matching older tasks to this Captain · some may be missing",
      retryable: false,
      destructive: false,
    });
  } else if (notices.owners === "failed") {
    items.push({
      text: "Couldn’t match older tasks yet",
      title: "Couldn’t match older tasks to this Captain yet · retrying",
      retryable: true,
      destructive: false,
    });
  }
  return items;
}

/** Shared button opening the Captain Overview tab from banner status rows. */
export function OverviewButton({ className }: { className?: string }) {
  const panel = useAppPanel();
  return (
    <Button
      type="button"
      size="xs"
      variant="ghost"
      tone="muted"
      className={cn(
        TAP,
        surface.bannerHover,
        "h-5 shrink-0 px-1.5 font-normal focus-visible:ring-inset",
        className,
      )}
      onClick={() => panel.openTab({ tab: CAPTAIN_OVERVIEW_TAB })}
    >
      Overview
    </Button>
  );
}

/** Reserved-height loading row shown while active tasks first load so the banner does not jump. */
export function InProgressLoadingRow({ id }: { id: string }) {
  return (
    <div
      aria-busy="true"
      data-testid="captain-tasks-loading"
      className="flex min-h-8 w-full min-w-0 items-center gap-1.5 px-3 py-1.5 text-xs text-foreground pointer-coarse:py-0 max-sm:px-2.5"
    >
      <Icon name={DEFAULT_ICON_GLYPH} aria-hidden className="size-3.5 shrink-0 text-foreground" />
      <span id={id} className="sr-only">
        Loading active tasks
      </span>
      <span aria-hidden className="flex min-w-0 flex-1 items-center">
        <span className="h-3 w-24 animate-pulse rounded bg-muted" />
      </span>
      <OverviewButton className="-mr-1.5" />
    </div>
  );
}

/** Persist whether the banner's In progress list is expanded, per Captain thread. */
function useInProgressOpen(captainId: string): [boolean, () => void] {
  const pluginId = usePluginId();
  const key = `${pluginId}:banner-in-progress:${captainId}`;
  const [state, setState] = useState<{ key: string; open: boolean }>(() => ({
    key,
    open: readInProgressOpen(key),
  }));
  const open = state.key === key ? state.open : readInProgressOpen(key);
  const toggle = useCallback(() => {
    const next = !open;
    setState({ key, open: next });
    try {
      window.localStorage.setItem(key, JSON.stringify({ open: next }));
    } catch {
      // Storage refused: the state still holds for this session.
    }
  }, [key, open]);
  return [open, toggle];
}

function readInProgressOpen(key: string): boolean {
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === null) return true;
    const stored = JSON.parse(raw) as { open?: unknown } | null;
    if (stored !== null && typeof stored === "object" && typeof stored.open === "boolean") {
      return stored.open;
    }
    return true;
  } catch {
    return true;
  }
}

/**
 * Replaces the "All clear" row when the Captain has in-progress or in-review
 * tasks and no open asks. Starts expanded so active work is visible at a glance,
 * and remembers its folded state per Captain thread.
 */
export function InProgressBanner({
  id,
  captainId,
  tasks,
  notices,
  focusReturnRef,
}: {
  id: string;
  captainId: string;
  tasks: readonly CaptainTaskItem[];
  notices?: ActiveTasksNotices;
  focusReturnRef?: RefCallback<HTMLElement>;
}) {
  const [open, toggle] = useInProgressOpen(captainId);
  const listId = `${id}-tasks`;
  return (
    <div data-testid="captain-in-progress" className="flex min-w-0 flex-col">
      <div className="flex min-h-8 w-full min-w-0 items-center text-xs text-foreground">
        <button
          ref={focusReturnRef}
          type="button"
          aria-expanded={open}
          aria-controls={listId}
          className={cn(
            TAP,
            surface.bannerHover,
            "flex min-h-8 min-w-0 flex-1 items-center gap-1.5 px-3 py-1.5 text-start outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring max-sm:px-2.5",
          )}
          onClick={toggle}
        >
          <Icon
            name={DEFAULT_ICON_GLYPH}
            aria-hidden
            className="size-3.5 shrink-0 text-foreground"
          />
          <span id={id} className="truncate font-medium text-foreground">
            In progress
          </span>
          <Badge variant="count" size="sm" className="shrink-0 tabular-nums">
            {tasks.length}
          </Badge>
          <Icon
            name={open ? "ChevronDown" : "ChevronRight"}
            aria-hidden
            className="size-3.5 shrink-0 text-muted-foreground"
          />
        </button>
        <OverviewButton className="me-1.5" />
      </div>
      {open ? (
        <InProgressTaskList id={listId} tasks={tasks} notices={notices} rowRef={focusReturnRef} />
      ) : null}
    </div>
  );
}

/**
 * Compact header button shown while an ask is open so the in-progress task list
 * stays one tap away without adding vertical height above the ask's actions.
 * Keeps a 44px touch target around a compact visual pill on phones so tapping
 * never leaves a full-height slab flush with the card corner.
 */
export function InProgressToggle({
  count,
  open,
  controlsId,
  onToggle,
  buttonRef,
  className,
}: {
  count: number;
  open: boolean;
  controlsId: string;
  onToggle: () => void;
  buttonRef?: RefCallback<HTMLButtonElement>;
  className?: string;
}) {
  return (
    <button
      ref={buttonRef}
      type="button"
      aria-expanded={open}
      aria-controls={controlsId}
      className={cn(
        TAP,
        "group inline-flex h-5 shrink-0 cursor-pointer items-center justify-end bg-transparent p-0 text-xs font-normal whitespace-nowrap text-muted-foreground tabular-nums outline-none",
        className,
      )}
      onClick={onToggle}
    >
      <span
        className={cn(
          !open && surface.bannerHover,
          "inline-flex h-5 items-center gap-1 rounded px-1.5 transition-colors group-hover:text-foreground group-focus-visible:ring-1 group-focus-visible:ring-ring pointer-coarse:h-6 pointer-coarse:rounded-md pointer-coarse:px-2",
          open && "bg-(--surface-selected) text-foreground",
        )}
      >
        <span>{count} in progress</span>
        <Icon name={open ? "ChevronUp" : "ChevronDown"} aria-hidden className="size-3 shrink-0" />
      </span>
    </button>
  );
}

/** Scroll-bounded list of in-progress and in-review tasks; each row opens its task or crew thread. */
export function InProgressTaskList({
  id,
  tasks,
  notices,
  rowRef,
}: {
  id: string;
  tasks: readonly CaptainTaskItem[];
  notices?: ActiveTasksNotices;
  rowRef?: RefCallback<HTMLElement>;
}) {
  const items = activeTaskNoticeItems(notices);
  const canRetry = items.some((entry) => entry.retryable);
  const hasDestructive = items.some((entry) => entry.destructive);
  return (
    <div
      id={id}
      data-testid="captain-in-progress-list"
      className={cn(surface.divider, "bg-popover")}
    >
      {items.length === 0 ? null : (
        <output
          className={cn(
            "flex min-w-0 items-center gap-2 px-3 py-1 text-2xs leading-4 max-sm:px-2.5",
            hasDestructive ? "text-destructive" : "text-muted-foreground",
          )}
        >
          <span
            className="min-w-0 flex-1 truncate"
            title={items.map((entry) => entry.title).join(" · ")}
          >
            {items.map((entry) => entry.text).join(" · ")}
          </span>
          {canRetry && notices !== undefined ? (
            <CompactButton
              type="button"
              size="xs"
              variant="ghost"
              tone="muted"
              className={cn(TAP, surface.bannerHover, "h-5 shrink-0 px-1.5 text-2xs font-normal")}
              disabled={notices.isFetching}
              onClick={notices.onRetry}
            >
              {notices.isFetching ? "Retrying…" : "Retry"}
            </CompactButton>
          ) : null}
        </output>
      )}
      <ul
        className={cn(
          items.length > 0 && surface.divider,
          "m-0 flex max-h-44 list-none flex-col overflow-y-auto overscroll-contain p-0 max-sm:max-h-48",
        )}
      >
        {tasks.map((task, index) => (
          <TaskRow
            key={task.key}
            task={task}
            variant="banner"
            divider={index > 0}
            rowRef={rowRef}
          />
        ))}
      </ul>
    </div>
  );
}
