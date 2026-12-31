// What a component that reads live data shows around it: how fresh it is, that it
// is loading, and why it isn't there.
import { CompactButton } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { Spinner } from "@bb-plugins/ui/spinner";
import { cn } from "@bb-plugins/ui/utils";
import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { relativeTime, type ProjectFailure } from "../../../core/components/project/project";
import { useHeightHold } from "../content/media";
import { retryable } from "../project/project-logic";
import { QuietLine } from "./frame";
import { IconButton } from "./iconButton";

/** Relative times only need a clock while they are on screen. */
export function useNow(visible: boolean, intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!visible) return;
    const elapsed = Date.now() - now;
    const delay = elapsed < 0 ? 0 : Math.max(0, intervalMs - elapsed);
    const timer = setTimeout(() => setNow(Date.now()), delay);
    return () => clearTimeout(timer);
  }, [visible, intervalMs, now]);
  return now;
}

/** Whether the element is on screen in a visible page, or within `margin` of it: live components poll only then. */
export function useVisible<T extends Element>(margin = "0px"): [RefObject<T | null>, boolean] {
  const ref = useRef<T>(null);
  const [onScreen, setOnScreen] = useState(false);
  const [pageVisible, setPageVisible] = useState(() => document.visibilityState === "visible");
  useEffect(() => {
    const element = ref.current;
    const onVisibility = () => setPageVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", onVisibility);
    const observer =
      element === null
        ? null
        : new IntersectionObserver(
            (entries) => setOnScreen(entries.some((entry) => entry.isIntersecting)),
            { rootMargin: margin },
          );
    if (element !== null) observer?.observe(element);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      observer?.disconnect();
    };
  }, [margin]);
  return [ref, onScreen && pageVisible];
}

const CLOCK = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

const DAY_CLOCK = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

export const EXACT_TIME = new Intl.DateTimeFormat(undefined, {
  dateStyle: "full",
  timeStyle: "medium",
});

/**
 * When what is shown was read: "as of 10:42" for a kept snapshot (it no
 * longer follows the checkout), "updated 2 min ago" for live state, with a
 * Refresh that reads BB again.
 */
export function Freshness({
  at,
  stored,
  refreshing,
  onRefresh,
  now,
}: {
  at: number;
  stored: boolean;
  refreshing: boolean;
  onRefresh: () => void;
  now: number;
}) {
  const sameDay = new Date(at).toDateString() === new Date(now).toDateString();
  const label = stored
    ? `as of ${(sameDay ? CLOCK : DAY_CLOCK).format(at)}`
    : `updated ${relativeTime(at, now)}`;
  return (
    <span className="ml-auto flex shrink-0 items-center gap-1 text-[11px] leading-4 text-muted-foreground">
      <time
        dateTime={new Date(at).toISOString()}
        title={`${stored ? "Saved with this reply" : "Read from BB"} ${EXACT_TIME.format(at)}`}
        className="tabular-nums"
      >
        {label}
      </time>
      <IconButton
        label={stored ? "Refresh: replace this snapshot with the current state" : "Refresh"}
        tooltip={stored ? "Replace this snapshot with the current state" : "Refresh"}
        disabled={refreshing}
        className="max-md:size-11 pointer-coarse:size-11"
        onClick={onRefresh}
      >
        {refreshing ? <Spinner /> : <Icon name="RotateCcw" aria-hidden />}
      </IconButton>
    </span>
  );
}

/** A Project header's Freshness while BB answers: its space, and why it takes long when the checkout isn't there yet. */
export function FreshnessPlaceholder({ settingUp }: { settingUp: boolean }) {
  return (
    <>
      {settingUp ? (
        <output className="min-w-0 flex-1 truncate" title="Setting up the checkout…">
          Setting up the checkout…
        </output>
      ) : null}
      <span
        aria-hidden
        className="ml-auto flex h-6 shrink-0 items-center gap-2 max-md:h-11 pointer-coarse:h-11"
      >
        <Skeleton className="h-2 w-20 rounded-sm" />
        <Skeleton className="mx-2 size-4 rounded-full" />
      </span>
    </>
  );
}

/** A Project component outside any thread (the gallery without `?thread=`): what it would show. */
export function NeedsThread({ icon, children }: { icon: string; children: ReactNode }) {
  return (
    <div className="min-w-0 rounded-lg border border-dashed border-border px-3 py-3">
      <QuietLine icon={icon}>{children}</QuietLine>
    </div>
  );
}

/** The heights rows settle at: Changes' files, Commits' (two lines on a phone), Threads' and Plugins'. */
const LOADING_ROW = {
  file: "h-8 max-md:h-11 pointer-coarse:h-11",
  commit: "h-9 pointer-coarse:h-11 max-sm:h-14",
  item: "h-14",
} as const;

/** Placeholder rows while BB answers, as tall as the rows they stand in for. */
export function LoadingRows({
  label,
  row,
  rows = 3,
}: {
  label: string;
  row: keyof typeof LOADING_ROW;
  rows?: number;
}) {
  useHeightHold(true);
  return (
    <output aria-label={label} className="flex min-w-0 flex-col">
      {Array.from({ length: rows }, (_, index) => (
        <div key={index} className="border-b border-border last:border-b-0">
          <div className={cn("flex items-center gap-2 px-3", LOADING_ROW[row])}>
            <Skeleton className="size-4 shrink-0 rounded-sm" />
            <span className="flex min-w-0 flex-1 flex-col gap-2">
              <Skeleton
                className="h-3 rounded-sm"
                style={{ width: `${[58, 42, 66, 50][index % 4]}%` }}
              />
              {row === "file" ? null : (
                <Skeleton className={cn("h-2 w-1/3 rounded-sm", row === "commit" && "sm:hidden")} />
              )}
            </span>
          </div>
        </div>
      ))}
    </output>
  );
}

/** A failure BB reported, in the panel body, with a Retry where asking again may help. */
export function FailureLine({
  failure,
  onRetry,
}: {
  failure: ProjectFailure;
  onRetry: () => void;
}) {
  return (
    <div className="flex min-h-10 min-w-0 items-center justify-between gap-2 pl-3 pr-1">
      <QuietLine
        icon={
          failure.reason === "not-git" || failure.reason === "no-environment"
            ? "FolderUnknown"
            : "AlertCircle"
        }
        className="py-2"
      >
        {failure.message}
      </QuietLine>
      {retryable(failure) === null ? null : (
        <CompactButton
          variant="ghost"
          size="sm"
          onClick={onRetry}
          className="shrink-0 max-md:min-h-11 pointer-coarse:min-h-11"
        >
          Retry
        </CompactButton>
      )}
    </div>
  );
}
