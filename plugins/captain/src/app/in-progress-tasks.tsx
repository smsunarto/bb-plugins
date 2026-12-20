import { surface } from "@bb-plugins/ui/surface";
import { experimental_useAppPanel as useAppPanel } from "@get-bb/plugin-sdk/app";
import { useCallback, type ReactNode, type RefCallback } from "react";
import { DEFAULT_ICON_GLYPH } from "../contract/icon.ts";
import type { CaptainTaskItem } from "../contract/rpc.ts";
import { BANNER_CONTROL, BannerButton, TapButton } from "./banner-dismiss.tsx";
import { useStoredThreadState } from "./collapsed-storage.ts";
import { Badge } from "@bb-plugins/ui/badge";
import { Icon } from "@bb-plugins/ui/icon";
import { cn } from "@bb-plugins/ui/utils";
import { TaskRow } from "./task-status.tsx";

import { OVERVIEW_TAB as CAPTAIN_OVERVIEW_TAB } from "./overview-default.ts";
export { CAPTAIN_OVERVIEW_TAB };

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

type InProgressStorage = { open: boolean };
const DEFAULT_IN_PROGRESS_STORAGE: InProgressStorage = { open: true };

function parseInProgressStorage(raw: unknown): InProgressStorage {
  if (raw === null || typeof raw !== "object") return DEFAULT_IN_PROGRESS_STORAGE;
  const { open } = raw as Record<string, unknown>;
  return {
    open: typeof open === "boolean" ? open : true,
  };
}

type InProgressBannerState = {
  open: boolean;
  onToggleOpen: () => void;
};

const IN_PROGRESS_STORAGE_SCOPE = "banner-in-progress";

export function useInProgressBannerState(captainId: string): InProgressBannerState {
  const [stored, setStored] = useStoredThreadState(
    IN_PROGRESS_STORAGE_SCOPE,
    captainId,
    parseInProgressStorage,
    DEFAULT_IN_PROGRESS_STORAGE,
  );
  const onToggleOpen = useCallback(() => setStored((cur) => ({ open: !cur.open })), [setStored]);
  return { open: stored.open, onToggleOpen };
}

/** Shared button opening the Captain Overview tab from banner status rows. */
export function OverviewButton({ className }: { className?: string }) {
  const panel = useAppPanel();
  return (
    <TapButton
      size="xs"
      tone="muted"
      className={cn(
        surface.bannerHover,
        "max-md:min-h-11 h-5 shrink-0 px-1.5 font-normal focus-visible:ring-inset",
        className,
      )}
      onClick={() => panel.openTab({ tab: CAPTAIN_OVERVIEW_TAB })}
    >
      Overview
    </TapButton>
  );
}

/** Shared retry ghost button for banner status rows. */
export const BannerRetryButton = ({
  retrying,
  onRetry,
  className,
}: {
  retrying: boolean;
  onRetry: () => void;
  className?: string;
}) => (
  <BannerButton
    tone="muted"
    className={cn("h-5 shrink-0 px-1.5 font-normal focus-visible:ring-inset", className)}
    disabled={retrying}
    onClick={onRetry}
  >
    {retrying ? "Retrying…" : "Retry"}
  </BannerButton>
);

const LIST_BASE =
  "m-0 flex max-h-44 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden list-none flex-col p-0 max-sm:max-h-48";

/**
 * Replaces the "All clear" row when the Captain has in-progress or in-review
 * tasks and no open asks. Starts expanded so active work is visible at a glance,
 * remembers its folded state per Captain thread, and keeps any degraded cue
 * visible in the header when collapsed.
 */
export function InProgressBanner(props: {
  id: string;
  tasks: readonly CaptainTaskItem[];
  open: boolean;
  onToggleOpen: () => void;
  notices?: ActiveTasksNotices;
  focusReturnRef?: RefCallback<HTMLElement>;
  /** A trailing control, such as the banner's `N later`. */
  extra?: ReactNode;
}) {
  const { id, tasks, open, onToggleOpen, notices, focusReturnRef, extra } = props;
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
            BANNER_CONTROL,
            "max-md:min-h-11 flex min-h-8 min-w-0 flex-1 items-center gap-1.5 px-3 py-1.5 text-start outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring max-sm:px-2.5",
          )}
          onClick={onToggleOpen}
        >
          <Icon
            name={DEFAULT_ICON_GLYPH}
            aria-hidden
            className="size-3.5 shrink-0 text-foreground"
          />
          <span id={id} className="shrink-0 font-medium text-foreground">
            Captain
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
function InProgressTaskList(props: {
  id: string;
  tasks: readonly CaptainTaskItem[];
  items: readonly NoticeItem[];
  cue: ActiveTasksDegradedCue | null;
  notices?: ActiveTasksNotices;
  rowRef?: RefCallback<HTMLElement>;
}) {
  const { id, tasks, items, cue, notices, rowRef } = props;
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
            <BannerRetryButton
              retrying={notices.isFetching}
              onRetry={notices.onRetry}
              className="text-2xs"
            />
          ) : null}
        </div>
      )}
      {tasks.length === 0 ? null : (
        <ul
          className={cn(
            items.length > 0 && surface.divider,
            LIST_BASE,
            "overflow-y-auto overscroll-contain",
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
