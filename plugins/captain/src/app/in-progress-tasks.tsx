import { Badge } from "@bb-plugins/ui/badge";
import { Button, CompactButton } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { surface } from "@bb-plugins/ui/surface";
import { cn } from "@bb-plugins/ui/utils";
import {
  experimental_useAppPanel as useAppPanel,
  experimental_usePluginId as usePluginId,
} from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, type ReactNode, type RefCallback } from "react";
import { DEFAULT_ICON_GLYPH } from "../contract/icon.ts";
import type { CaptainTaskItem } from "../contract/rpc.ts";
import { TAP } from "./banner-tokens.ts";
import { readStoredJson, useStoredThreadState } from "./collapsed-storage.ts";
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

export type ActiveTasksDegradedCue = { label: string; title: string; destructive: boolean };
type NoticeItem = { text: string; title: string; retryable: boolean; destructive: boolean };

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
  return items;
}

function degradedCueOf(notices: ActiveTasksNotices | undefined): ActiveTasksDegradedCue | null {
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
const MAX_LOADING_ROWS = 6;
const IN_PROGRESS_STORAGE_SCOPE = "banner-in-progress";

function parseInProgressStorage(raw: unknown): InProgressStorage {
  if (raw === null || typeof raw !== "object") return DEFAULT_IN_PROGRESS_STORAGE;
  const stored = raw as { open?: unknown; lastCount?: unknown };
  const lastCount =
    typeof stored.lastCount === "number" &&
    Number.isInteger(stored.lastCount) &&
    stored.lastCount >= 0
      ? stored.lastCount
      : 0;
  return { open: typeof stored.open === "boolean" ? stored.open : true, lastCount };
}

export type InProgressBannerState = { open: boolean; lastCount: number; onToggleOpen: () => void };

export function useInProgressStoredSnapshot(threadId: string): InProgressStorage {
  const pluginId = usePluginId();
  return readStoredJson(
    `${pluginId}:${IN_PROGRESS_STORAGE_SCOPE}:${threadId}`,
    parseInProgressStorage,
    DEFAULT_IN_PROGRESS_STORAGE,
  );
}

/** Single owner of per-Captain `{ open, lastCount }` banner storage. */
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
  extra?: ReactNode;
}) {
  const listId = `${id}-tasks`;
  const cue = degradedCueOf(notices);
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
              <span
                className={open ? "sr-only" : cn("min-w-0 truncate text-2xs font-normal", cueTone)}
              >
                {cue.label}
              </span>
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

function InProgressTaskList({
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
