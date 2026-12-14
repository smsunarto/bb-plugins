import { surface } from "@bb-plugins/ui/surface";
import {
  experimental_useAppPanel as useAppPanel,
  experimental_usePluginId as usePluginId,
} from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, type ReactNode, type RefCallback } from "react";
import { DEFAULT_ICON_GLYPH } from "../contract/icon.ts";
import type { CaptainTaskItem } from "../contract/rpc.ts";
import { TAP } from "./banner-tokens.ts";
import { readStoredJson, useStoredThreadState } from "./collapsed-storage.ts";
import { Badge } from "@bb-plugins/ui/badge";
import { Button, CompactButton } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { Skeleton } from "@bb-plugins/ui/skeleton";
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
  const push = (text: string, title: string, destructive = false) =>
    items.push({ text, title, retryable: true, destructive });
  if (notices.refreshError !== null) push("Couldn’t refresh tasks", notices.refreshError, true);
  if (notices.crewError !== null)
    push("Crew unavailable", `Crew unavailable · ${notices.crewError}`);
  if (notices.unavailable.length > 0) {
    const label = `Couldn’t load ${notices.unavailable.join(", ")}`;
    push(label, label);
  }
  return items;
}

type InProgressStorage = { open: boolean; lastCount: number };
const DEFAULT_IN_PROGRESS_STORAGE: InProgressStorage = { open: true, lastCount: 0 };
/** Max placeholder rows reserved while loading; list container caps at max-h-44 / max-sm:max-h-48. */
const MAX_LOADING_ROWS = 6;

function parseInProgressStorage(raw: unknown): InProgressStorage {
  if (raw === null || typeof raw !== "object") return DEFAULT_IN_PROGRESS_STORAGE;
  const { open, lastCount } = raw as Record<string, unknown>;
  return {
    open: typeof open === "boolean" ? open : true,
    lastCount:
      typeof lastCount === "number" && Number.isInteger(lastCount) && lastCount >= 0
        ? lastCount
        : 0,
  };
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
        "max-md:min-h-11",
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
          <Skeleton className="h-3 w-24 rounded motion-reduce:animate-none" />
        </span>
        {showOverview ? (
          <OverviewButton className="-mr-1.5" />
        ) : (
          <span aria-hidden className="flex h-5 items-center pointer-coarse:min-h-11">
            <Skeleton className="h-3.5 w-14 shrink-0 rounded motion-reduce:animate-none" />
          </span>
        )}
      </div>
      {rows > 0 ? (
        <ul
          aria-hidden
          data-testid="captain-tasks-loading-rows"
          className={cn(
            surface.divider,
            "m-0 flex max-h-44 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden list-none flex-col overflow-hidden bg-popover p-0 max-sm:max-h-48",
          )}
        >
          {Array.from({ length: rows }, (_, index) => (
            <li
              key={index}
              className={cn(
                TAP,
                "max-md:min-h-11",
                "flex min-w-0 items-center gap-1.5 px-3 py-1.5 max-sm:px-2.5",
                index > 0 && surface.divider,
              )}
            >
              <Skeleton className="size-3.5 shrink-0 rounded-full motion-reduce:animate-none" />
              <span className="flex min-w-0 flex-1 items-center gap-1.5">
                <Skeleton className="h-3.5 w-12 shrink-0 rounded motion-reduce:animate-none" />
                <Skeleton className="h-4 w-3/5 rounded motion-reduce:animate-none" />
              </span>
              <Skeleton className="h-3.5 w-20 shrink-0 rounded motion-reduce:animate-none" />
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
  const items = activeTaskNoticeItems(notices);
  const cue: ActiveTasksDegradedCue | null =
    items.length === 0
      ? null
      : {
          label: items[0]!.text,
          title: items.map((entry) => entry.title).join(" · "),
          destructive: items.some((entry) => entry.destructive),
        };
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
            "max-md:min-h-11",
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
        <InProgressTaskList
          id={listId}
          tasks={tasks}
          items={items}
          cue={cue}
          notices={notices}
          rowRef={focusReturnRef}
        />
      ) : null}
    </div>
  );
}

/**
 * Scroll-bounded list of in-progress and in-review tasks; each row opens its
 * task (or, waiting on ship, its change) or crew thread, and a row waiting on
 * ship with a PR also links that PR on GitHub.
 */
function InProgressTaskList({
  id,
  tasks,
  items,
  cue,
  notices,
  rowRef,
}: {
  id: string;
  tasks: readonly CaptainTaskItem[];
  items: readonly NoticeItem[];
  cue: ActiveTasksDegradedCue | null;
  notices?: ActiveTasksNotices;
  rowRef?: RefCallback<HTMLElement>;
}) {
  return (
    <div
      id={id}
      data-testid="captain-in-progress-list"
      className={cn(surface.divider, "bg-popover")}
    >
      {cue === null ? null : (
        <div
          className={cn(
            "flex min-w-0 items-center gap-2 px-3 py-1 text-2xs leading-4 max-sm:px-2.5",
            cue.destructive ? "text-destructive" : "text-muted-foreground",
          )}
        >
          <output className="min-w-0 flex-1 truncate" title={cue.title}>
            {items.map((entry) => entry.text).join(" · ")}
          </output>
          {items.some((entry) => entry.retryable) && notices !== undefined ? (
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
            "m-0 flex max-h-44 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden list-none flex-col overflow-y-auto overscroll-contain p-0 max-sm:max-h-48",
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
