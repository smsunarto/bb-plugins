import { surface } from "@bb-plugins/ui/surface";
import {
  experimental_useAppPanel as useAppPanel,
  experimental_usePluginId as usePluginId,
} from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, type ReactNode, type RefCallback } from "react";
import { DEFAULT_ICON_GLYPH } from "../contract/icon.ts";
import type { CaptainTaskItem } from "../contract/rpc.ts";
import { GROUP_TEXT_ACTION_PRESS, TAP } from "./banner-tokens.ts";
import { readStoredJson, useStoredThreadState } from "./collapsed-storage.ts";
import { Badge } from "@bb-plugins/ui/badge";
import { Button, CompactButton } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { cn } from "@bb-plugins/ui/utils";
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

export type ActiveTasksDegradedCue = {
  label: string;
  title: string;
  destructive: boolean;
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

/** Summarise any degraded notice (or initial failure) into a compact header/toggle cue. */
export function degradedCueOf(
  initialError: string | null,
  notices: ActiveTasksNotices | undefined,
): ActiveTasksDegradedCue | null {
  if (initialError !== null) {
    return { label: "Couldn’t load tasks", title: initialError, destructive: true };
  }
  const items = activeTaskNoticeItems(notices);
  if (items.length === 0) return null;
  return {
    label: items[0]!.text,
    title: items.map((entry) => entry.title).join(" · "),
    destructive: items.some((entry) => entry.destructive),
  };
}

type InProgressStorage = { open: boolean; lastCount: number };
const DEFAULT_IN_PROGRESS_STORAGE: InProgressStorage = { open: true, lastCount: 0 };
/** Max placeholder rows reserved while loading; list container caps at max-h-44 / max-sm:max-h-48. */
const MAX_LOADING_ROWS = 6;

function parseInProgressStorage(raw: unknown): InProgressStorage {
  if (raw === null || typeof raw !== "object") return DEFAULT_IN_PROGRESS_STORAGE;
  const stored = raw as { open?: unknown; lastCount?: unknown };
  const open = typeof stored.open === "boolean" ? stored.open : true;
  const lastCount =
    typeof stored.lastCount === "number" &&
    Number.isInteger(stored.lastCount) &&
    stored.lastCount >= 0
      ? stored.lastCount
      : 0;
  return { open, lastCount };
}

export type InProgressBannerState = {
  open: boolean;
  lastCount: number;
  onToggleOpen: () => void;
};

const IN_PROGRESS_STORAGE_SCOPE = "banner-in-progress";

/** Read-only snapshot of persisted `{ open, lastCount }` for pre-confirmation placeholders. */
export function useInProgressStoredSnapshot(threadId: string): InProgressStorage {
  const pluginId = usePluginId();
  return readStoredJson(
    `${pluginId}:${IN_PROGRESS_STORAGE_SCOPE}:${threadId}`,
    parseInProgressStorage,
    DEFAULT_IN_PROGRESS_STORAGE,
  );
}

/**
 * Single owner of per-Captain `{ open, lastCount }` banner storage. Only `Banner`
 * calls this hook and passes the state down; children never read or write storage,
 * so toggling collapse and recording a new task count cannot overwrite each other.
 */
export function useInProgressBannerState(
  captainId: string,
  activeCount: number | null,
): InProgressBannerState {
  const [stored, setStored] = useStoredThreadState(
    IN_PROGRESS_STORAGE_SCOPE,
    captainId,
    parseInProgressStorage,
    DEFAULT_IN_PROGRESS_STORAGE,
  );
  useEffect(() => {
    if (activeCount === null) return;
    setStored((current) =>
      current.lastCount === activeCount ? current : { ...current, lastCount: activeCount },
    );
  }, [activeCount, setStored]);
  const onToggleOpen = useCallback(() => {
    setStored((current) => ({ ...current, open: !current.open }));
  }, [setStored]);
  return { open: stored.open, lastCount: stored.lastCount, onToggleOpen };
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

/**
 * Reserved-height loading skeleton shown while active tasks first load. Uses the
 * Captain's saved collapse state and last known row count (capped at the list's
 * max height) so transitioning to the loaded list avoids a visible jump.
 */
export function InProgressLoadingRow({
  id,
  open,
  lastCount,
  showOverview = true,
}: {
  id: string;
  open: boolean;
  lastCount: number;
  showOverview?: boolean;
}) {
  const rows = open ? Math.min(lastCount, MAX_LOADING_ROWS) : 0;
  return (
    <div aria-busy="true" data-testid="captain-tasks-loading" className="flex min-w-0 flex-col">
      <div className="flex min-h-8 w-full min-w-0 items-center gap-1.5 px-3 py-1.5 text-xs text-foreground pointer-coarse:min-h-11 pointer-coarse:py-0 max-sm:px-2.5">
        <Icon name={DEFAULT_ICON_GLYPH} aria-hidden className="size-3.5 shrink-0 text-foreground" />
        <span id={id} className="sr-only">
          Loading active tasks
        </span>
        <span aria-hidden className="flex min-w-0 flex-1 items-center">
          <span className="h-3 w-24 animate-pulse rounded bg-muted motion-reduce:animate-none" />
        </span>
        {showOverview ? (
          <OverviewButton className="-mr-1.5" />
        ) : (
          <span aria-hidden className="flex h-5 items-center pointer-coarse:min-h-11">
            <span className="h-3.5 w-14 shrink-0 animate-pulse rounded bg-muted motion-reduce:animate-none" />
          </span>
        )}
      </div>
      {rows > 0 ? (
        <ul
          aria-hidden
          data-testid="captain-tasks-loading-rows"
          className={cn(
            surface.divider,
            "m-0 flex max-h-44 list-none flex-col overflow-hidden bg-popover p-0 max-sm:max-h-48",
          )}
        >
          {Array.from({ length: rows }, (_, index) => (
            <li
              key={index}
              className={cn(
                TAP,
                "flex min-w-0 items-center gap-1.5 px-3 py-1.5 max-sm:px-2.5",
                index > 0 && surface.divider,
              )}
            >
              <span className="size-3.5 shrink-0 animate-pulse rounded-full bg-muted motion-reduce:animate-none" />
              <span className="flex min-w-0 flex-1 flex-col-reverse gap-0.5 sm:flex-row sm:items-center sm:gap-1.5">
                <span className="h-3.5 w-12 shrink-0 animate-pulse rounded bg-muted motion-reduce:animate-none" />
                <span className="h-4 w-3/5 animate-pulse rounded bg-muted motion-reduce:animate-none" />
              </span>
              <span className="h-3.5 w-20 shrink-0 animate-pulse rounded bg-muted motion-reduce:animate-none" />
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/**
 * Replaces the "All clear" row when the Captain has in-progress or in-review
 * tasks and no open asks. Starts expanded so active work is visible at a glance,
 * remembers its folded state per Captain thread, and keeps any degraded cue
 * visible in the header when collapsed.
 */
export function InProgressBanner({
  id,
  tasks,
  open,
  onToggleOpen,
  notices,
  focusReturnRef,
  extra,
}: {
  id: string;
  tasks: readonly CaptainTaskItem[];
  open: boolean;
  onToggleOpen: () => void;
  notices?: ActiveTasksNotices;
  focusReturnRef?: RefCallback<HTMLElement>;
  /** A control beside Overview, such as the banner's `N later`. */
  extra?: ReactNode;
}) {
  const listId = `${id}-tasks`;
  const cue = degradedCueOf(null, notices);
  const cueTone = cue?.destructive ? "text-destructive" : "text-warning-text";
  return (
    <div data-testid="captain-in-progress" className="flex min-w-0 flex-col">
      <div className="flex min-h-8 w-full min-w-0 items-center text-xs text-foreground">
        <button
          ref={focusReturnRef}
          type="button"
          aria-expanded={open}
          aria-controls={listId}
          title={cue?.title}
          className={cn(
            TAP,
            surface.bannerHover,
            "flex min-h-8 min-w-0 flex-1 items-center gap-1.5 px-3 py-1.5 text-start outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring max-sm:px-2.5",
          )}
          onClick={onToggleOpen}
        >
          <Icon
            name={DEFAULT_ICON_GLYPH}
            aria-hidden
            className="size-3.5 shrink-0 text-foreground"
          />
          <span id={id} className="shrink-0 font-medium text-foreground">
            In progress
          </span>
          <Badge variant="count" size="sm" className="shrink-0 tabular-nums">
            {tasks.length}
          </Badge>
          {cue === null ? null : (
            <>
              <Icon name="AlertTriangle" aria-hidden className={cn("size-3.5 shrink-0", cueTone)} />
              {open ? (
                <span className="sr-only">{cue.label}</span>
              ) : (
                <span className={cn("min-w-0 truncate text-2xs font-normal", cueTone)}>
                  {cue.label}
                </span>
              )}
            </>
          )}
          <Icon
            name={open ? "ChevronDown" : "ChevronRight"}
            aria-hidden
            className="size-3.5 shrink-0 text-muted-foreground"
          />
        </button>
        {extra}
        <OverviewButton className="me-1.5" />
      </div>
      {open ? (
        <InProgressTaskList id={listId} tasks={tasks} notices={notices} rowRef={focusReturnRef} />
      ) : null}
    </div>
  );
}

function toggleAriaLabel({
  loading,
  opensOverview,
  count,
  label,
  degraded,
}: {
  loading: boolean;
  opensOverview: boolean;
  count: number;
  label: string;
  degraded: ActiveTasksDegradedCue | null;
}): string | undefined {
  if (loading)
    return opensOverview ? "Loading active tasks, open Overview" : "Loading active tasks";
  if (opensOverview) {
    return count > 0 && degraded !== null
      ? `${label}, ${degraded.label}, open Overview`
      : `${label}, open Overview`;
  }
  return count > 0 && degraded !== null ? `${label}, ${degraded.label}` : undefined;
}

function toggleViewModel({
  count,
  loading,
  placeholderCount,
  open,
  opensOverview,
  degraded,
}: {
  count: number;
  loading: boolean;
  placeholderCount: number;
  open: boolean;
  opensOverview: boolean;
  degraded: ActiveTasksDegradedCue | null;
}) {
  const cueTone = degraded?.destructive ? "text-destructive" : "text-warning-text";
  const label = count > 0 ? `${count} in progress` : (degraded?.label ?? "Tasks unavailable");
  const icon = opensOverview ? "ChevronRight" : open ? "ChevronUp" : "ChevronDown";
  const ariaLabel = toggleAriaLabel({ loading, opensOverview, count, label, degraded });
  const title = loading
    ? undefined
    : (degraded?.title ?? (opensOverview ? "Open Overview" : undefined));
  const placeholderLabel = `${placeholderCount > 0 ? placeholderCount : "–"} in progress`;
  return {
    cueTone,
    label,
    placeholderLabel,
    icon,
    ariaLabel,
    title,
    expandedInline: !opensOverview && open,
    showAlert: !loading && degraded !== null,
    alertOnly: !loading && count === 0 && degraded !== null,
  } as const;
}

/**
 * Compact header toggle shown while an ask is open so the in-progress task list
 * (or any degraded active-tasks state) stays one tap away. On desktop it expands
 * the inline list; on phones it opens the Captain Overview tab instead so tall
 * asks never collide with bb's thread header. While tasks are loading it keeps a
 * placeholder count so the header height stays constant.
 */
export function InProgressToggle({
  count,
  loading = false,
  placeholderCount = 0,
  open,
  opensOverview = false,
  controlsId,
  onToggle,
  degraded = null,
  buttonRef,
  className,
}: {
  count: number;
  loading?: boolean;
  placeholderCount?: number;
  open: boolean;
  opensOverview?: boolean;
  controlsId: string;
  onToggle: () => void;
  degraded?: ActiveTasksDegradedCue | null;
  buttonRef?: RefCallback<HTMLButtonElement>;
  className?: string;
}) {
  const view = toggleViewModel({
    count,
    loading,
    placeholderCount,
    open,
    opensOverview,
    degraded,
  });
  return (
    <CompactButton
      ref={buttonRef}
      type="button"
      size="xs"
      variant="plain"
      disabled={loading && !opensOverview}
      aria-busy={loading || undefined}
      aria-expanded={opensOverview ? undefined : open}
      aria-controls={opensOverview ? undefined : controlsId}
      aria-label={view.ariaLabel}
      title={view.title}
      className={cn(
        TAP,
        "group h-5 shrink-0 justify-end p-0 font-normal whitespace-nowrap tabular-nums focus-visible:border-transparent focus-visible:shadow-none",
        className,
      )}
      onClick={onToggle}
    >
      <span
        className={cn(
          !view.expandedInline && surface.bannerHover,
          GROUP_TEXT_ACTION_PRESS,
          "inline-flex h-5 items-center gap-1 rounded px-1.5 group-hover:text-foreground group-focus-visible:ring-1 group-focus-visible:ring-ring pointer-coarse:h-6 pointer-coarse:rounded-md pointer-coarse:px-2",
          view.expandedInline && "bg-(--surface-selected) text-foreground",
          view.alertOnly && view.cueTone,
        )}
      >
        {view.showAlert ? (
          <Icon name="AlertTriangle" aria-hidden className={cn("size-3 shrink-0", view.cueTone)} />
        ) : null}
        {loading ? (
          <span aria-hidden className="opacity-60">
            {view.placeholderLabel}
          </span>
        ) : (
          <span>{view.label}</span>
        )}
        <Icon
          name={view.icon}
          aria-hidden
          className={cn("size-3 shrink-0", loading && "opacity-60")}
        />
      </span>
    </CompactButton>
  );
}

/**
 * Scroll-bounded list of in-progress and in-review tasks; each row opens its
 * task (or, waiting on ship, its change) or crew thread, and a row waiting on
 * ship with a PR also links that PR on GitHub.
 */
export function InProgressTaskList({
  id,
  tasks,
  notices,
  initialError = null,
  rowRef,
}: {
  id: string;
  tasks: readonly CaptainTaskItem[];
  notices?: ActiveTasksNotices;
  initialError?: string | null;
  rowRef?: RefCallback<HTMLElement>;
}) {
  const items =
    initialError !== null
      ? [{ text: "Couldn’t load tasks", title: initialError, retryable: true, destructive: true }]
      : activeTaskNoticeItems(notices);
  const canRetry = items.some((entry) => entry.retryable);
  const hasDestructive = items.some((entry) => entry.destructive);
  return (
    <div
      id={id}
      data-testid="captain-in-progress-list"
      className={cn(surface.divider, "bg-popover")}
    >
      {items.length === 0 ? null : (
        <div
          className={cn(
            "flex min-w-0 items-center gap-2 px-3 py-1 text-2xs leading-4 max-sm:px-2.5",
            hasDestructive ? "text-destructive" : "text-muted-foreground",
          )}
        >
          <output
            className="min-w-0 flex-1 truncate"
            title={items.map((entry) => entry.title).join(" · ")}
          >
            {items.map((entry) => entry.text).join(" · ")}
          </output>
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
        </div>
      )}
      {tasks.length === 0 ? null : (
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
      )}
    </div>
  );
}
