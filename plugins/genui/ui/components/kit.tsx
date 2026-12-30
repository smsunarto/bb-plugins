// Unified UI micro-kit shared by performance (Benchmark, Waterfall),
// code-health (Findings, Acceptance),
// and project (Changes, Commits, Threads, Environments, Plugins) components.
import {
  createContext,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import {
  experimental_useEnvironment as useEnvironment,
  experimental_useThread as useThread,
} from "@get-bb/plugin-sdk/app";
import { notifyManager, QueryClient, useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button, CompactButton } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { Spinner } from "@bb-plugins/ui/spinner";
import { ToggleGroup, ToggleGroupItem } from "@bb-plugins/ui/toggle-group";
import { cn } from "@/lib/utils";
import { relativeTime, type ProjectFailure } from "../../core/project";
import { displayPath, workspacePath } from "../../core/test-results";
import {
  checkoutEnvironmentId,
  checkoutRoot,
  isSettingUp,
  type WorkingThread,
} from "../../core/work-environment";
import { CardDepthContext, useUiRuntime, type TextFile } from "../runtime";
import { formatNumber } from "../values";
import { IconButton } from "./iconButton";
import { FOCUS_RING } from "./inputs";
import { useHeightHold } from "./media";
import {
  FADE,
  RISE,
  SMOOTH_HEIGHT_CLASS,
  useEntrance,
  useSmoothHeight,
  type Entrance,
  /* workaround:genui/show-all-at-end begin */
  SNAP_HEIGHT,
  /* workaround:genui/show-all-at-end end */
} from "./motion";
import { answerSignature, pollDelay, settingUpDelay } from "./project-logic";
/* workaround:genui/show-all-at-end begin */
import { flushSync } from "react-dom";
/* workaround:genui/show-all-at-end end */

// ---------------------------------------------------------------------------
// Shared frames, headings, segmented controls, and links

/** The frame enters at once; only its rows are staggered (as layout.tsx's Card). */
const FRAME_RISE: Entrance = { ...RISE, stagger: false };

/** The outermost component draws the frame; inside a Card it sits flat. */
export function Frame({ label, children }: { label: string; children: ReactNode }) {
  const depth = useContext(CardDepthContext);
  const fade = useEntrance<HTMLDivElement>(FADE);
  const body = (
    <div ref={fade} className="@container flex min-w-0 flex-col gap-3">
      {children}
    </div>
  );
  if (depth > 0)
    return (
      <div aria-label={label} className="min-w-0 text-sm text-foreground">
        {body}
      </div>
    );
  return (
    <CardDepthContext value={1}>
      <section aria-label={label} className="min-w-0 text-sm text-foreground">
        {body}
      </section>
    </CardDepthContext>
  );
}

/** Outer frame for code-health report panels. */
export function ReportFrame({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section aria-label={label} className="min-w-0 text-sm text-foreground">
      {children}
    </section>
  );
}

/** The bordered frame every Project component shares: a quiet header strip over its rows. */
export function Panel({
  label,
  header,
  children,
}: {
  label: string;
  header: ReactNode;
  children: ReactNode;
}) {
  const rise = useEntrance<HTMLElement>(FRAME_RISE);
  return (
    <section
      ref={rise}
      aria-label={label}
      className="min-w-0 overflow-hidden rounded-lg border border-border bg-background text-sm text-foreground"
    >
      <header className="flex min-h-9 min-w-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border bg-surface-recessed py-1 pl-3 pr-1 text-xs leading-5 text-muted-foreground">
        {header}
      </header>
      {children}
    </section>
  );
}

/**
 * A title with a quiet line under it; `aside` (a switch, a toggle) sits at the right, or under the title when the frame is narrow.
 * `meta` is a status line ("75 · 88% of src · 2 items") that stays on one line and ends in "…";
 * pass `metaProse` when it explains in sentences, so it wraps like a paragraph.
 */
export function Heading({
  title,
  meta,
  metaProse = false,
  aside,
}: {
  title: ReactNode;
  meta?: ReactNode;
  metaProse?: boolean;
  aside?: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-wrap items-start justify-between gap-x-3 gap-y-2">
      <div className="flex min-w-[min(100%,15rem)] flex-1 flex-col">
        <h3
          className="m-0 min-w-0 truncate text-[17px] font-semibold leading-6 tracking-[-0.01em] text-foreground"
          title={typeof title === "string" ? title : undefined}
        >
          {title}
        </h3>
        {meta === undefined || meta === null ? null : (
          <div
            className={cn(
              "min-w-0 text-xs leading-5 text-muted-foreground",
              !metaProse && "truncate",
            )}
            title={metaProse ? undefined : plainMeta(meta)}
          >
            {meta}
          </div>
        )}
      </div>
      {aside}
    </div>
  );
}

/** One quiet line saying what is true: empty, nothing usable. */
export function Quiet({ children }: { children: ReactNode }) {
  return <p className="m-0 text-xs leading-5 text-muted-foreground">{children}</p>;
}

/** One quiet line with an optional leading icon. */
export function QuietLine({
  icon,
  children,
  className,
}: {
  icon?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <p
      className={cn(
        "m-0 flex min-w-0 items-start gap-2 text-xs leading-5 text-muted-foreground",
        className,
      )}
    >
      {icon === undefined ? null : (
        <Icon name={icon} aria-hidden className="mt-0.5 size-3.5 shrink-0" />
      )}
      <span className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
    </p>
  );
}

/** A small two-or-more-way exclusive view switch (Map | List, By file | By severity). */
export function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly { readonly value: T; readonly label: string }[];
  onChange: (value: T) => void;
}) {
  return (
    <ToggleGroup
      type="single"
      size="sm"
      aria-label={label}
      value={value}
      // A press on the chosen option would clear it; a switch always has one.
      onValueChange={(next) => {
        if (next !== "") onChange(next as T);
      }}
      className="w-fit max-w-full shrink-0 justify-start gap-1 rounded-lg bg-surface-recessed p-1"
    >
      {options.map((option) => (
        <ToggleGroupItem
          key={option.value}
          value={option.value}
          title={option.label}
          className="h-5 min-w-0 shrink whitespace-nowrap px-2 text-xs leading-5 max-md:h-11 max-md:min-w-11 max-md:px-1 pointer-coarse:h-11 pointer-coarse:min-w-11 pointer-coarse:px-1"
        >
          <span className="truncate">{option.label}</span>
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}

/** Opens `href` through the runtime's OpenUrl action, which owns the scheme check and the user's browser choice. */
export function useOpenUrl(): (href: string) => void {
  const { run } = useUiRuntime();
  return (href) => void run([{ kind: "action", type: "openUrl", url: href }]);
}

/**
 * Vertical grid lines every `step` of an axis `span` long, as a background:
 * one per tick on every row without a DOM node each.
 */
export function gridLines(step: number, span: number): string | undefined {
  if (!(step > 0) || !(span > 0)) return undefined;
  const percent = (step / span) * 100;
  return `repeating-linear-gradient(to right, color-mix(in oklch, var(--border) 70%, transparent) 0 1px, transparent 1px ${percent}%)`;
}

// ---------------------------------------------------------------------------
// Project queries (TanStack Query), polling, freshness, and list chrome

/** Shared TanStack Query cache so blocks BB remounts show their last answer immediately. */
notifyManager.setScheduler(queueMicrotask);
const projectQueryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: false,
      refetchOnWindowFocus: false,
    },
  },
});

/** Poll history lives and expires with the answer. Diffs and other static
 * snapshots never need a second, serialized copy of their data. */
interface ProjectSnapshot<T> {
  readonly answer: T;
  readonly signature: string | null;
  readonly unchanged: number;
}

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

/** Whether the element is on screen in a visible page: live components poll only then. */
export function useVisible<T extends Element>(): [RefObject<T | null>, boolean] {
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
        : new IntersectionObserver((entries) =>
            setOnScreen(entries.some((entry) => entry.isIntersecting)),
          );
    if (element !== null) observer?.observe(element);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      observer?.disconnect();
    };
  }, []);
  return [ref, onScreen && pageVisible];
}

export type Query<T> =
  /** `settingUp`: BB is still creating the checkout to read, and is asked again until it is there. */
  | { readonly status: "loading"; readonly settingUp: boolean }
  | { readonly status: "ready"; readonly answer: T; readonly refreshing: boolean };

function failed(cause: unknown): ProjectFailure {
  return {
    ok: false,
    reason: "unavailable",
    message: cause instanceof Error ? cause.message : String(cause),
  };
}

/** Why a read gave nothing to show, when trying again may help; every other failure is BB's answer. */
function retryable(answer: { readonly ok: boolean }): ProjectFailure | null {
  if (answer.ok) return null;
  const failure = answer as ProjectFailure;
  return failure.reason === "unavailable" || failure.reason === "pending" ? failure : null;
}

/** Whether BB is still creating the checkout `answer` would come from. */
function isPending(answer: { readonly ok: boolean }): boolean {
  return retryable(answer)?.reason === "pending";
}

/** A dropped connection is tried again this often before it is shown as a failure. */
const READ_RETRIES = 2;
const READ_RETRY_MS = 1_000;

/**
 * One read of BB state through the plugin's RPCs, backed by TanStack Query.
 * `read(refresh)` asks the backend; `refresh` replaces a kept snapshot, and
 * `retry` asks again after a failure. While `live(answer)` holds and the
 * component is `visible`, the read repeats with backoff (`pollDelay`). A
 * later read that fails keeps what is shown; a failure is shown only while
 * nothing is being read. Nothing repeats off screen.
 */
export function useProjectQuery<T extends { readonly ok: boolean }>(
  key: string,
  read: (refresh: boolean) => Promise<T>,
  { live, visible }: { live?: (answer: T) => boolean; visible: boolean },
): { query: Query<T>; refresh: () => Promise<void>; retry: () => void } {
  const [refreshing, setRefreshing] = useState(false);
  const queryKey = ["genui-project", key];
  function snapshot(next: T, previous?: ProjectSnapshot<T>): ProjectSnapshot<T> {
    const answer = previous?.answer.ok && retryable(next) !== null ? previous.answer : next;
    const signature = isPending(answer) || live?.(answer) ? answerSignature(next) : null;
    const unchanged =
      signature !== null && previous?.signature === signature ? previous.unchanged + 1 : 0;
    return { answer, signature, unchanged };
  }
  const result = useQuery<ProjectSnapshot<T>>(
    {
      queryKey,
      queryFn: async () => {
        const next = await read(false);
        return snapshot(next, projectQueryClient.getQueryData<ProjectSnapshot<T>>(queryKey));
      },
      retry: READ_RETRIES,
      retryDelay: READ_RETRY_MS,
      // BB may be on this machine, so the browser being offline says nothing about it.
      networkMode: "always",
      staleTime: 0,
      // Keep a quick scroll back instant and release old patches as the user moves on.
      gcTime: 5 * 60_000,
      refetchInterval: (q) => {
        const current = q.state.data;
        if (!visible || !current || current.signature === null) return false;
        const { answer, unchanged } = current;
        // A read that failed meanwhile is shown with its Retry, which asks again.
        if (isPending(answer)) return q.state.error === null && settingUpDelay(unchanged);
        return pollDelay(unchanged);
      },
    },
    projectQueryClient,
  );

  const refresh = async () => {
    setRefreshing(true);
    try {
      let next: T;
      try {
        next = await read(true);
      } catch (cause) {
        next = failed(cause) as unknown as T;
      }
      const shown = projectQueryClient.getQueryData<ProjectSnapshot<T>>(queryKey)?.answer;
      if (!next.ok && shown?.ok) {
        toast.error((next as unknown as ProjectFailure).message);
        return;
      }
      // A scroll-back read may still be waiting on the old snapshot.
      await projectQueryClient.cancelQueries({ queryKey, exact: true });
      projectQueryClient.setQueryData(queryKey, snapshot(next));
    } finally {
      setRefreshing(false);
    }
  };

  // An answer stays through a later read's error, unless it only said to ask again.
  const answer =
    result.error !== null && (result.data === undefined || isPending(result.data.answer))
      ? (failed(result.error) as unknown as T)
      : result.data?.answer;
  const failure = answer === undefined ? null : retryable(answer);
  const settingUp = answer !== undefined && isPending(answer);
  const query: Query<T> =
    answer === undefined || settingUp || (failure !== null && result.isFetching)
      ? { status: "loading", settingUp }
      : { status: "ready", answer, refreshing };
  return { query, refresh, retry: () => void result.refetch() };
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
        <span role="status" className="min-w-0 flex-1 truncate" title="Setting up the checkout…">
          Setting up the checkout…
        </span>
      ) : null}
      <span
        aria-hidden
        className="ml-auto flex h-6 shrink-0 items-center gap-2 max-md:h-11 pointer-coarse:h-11"
      >
        <Skeleton className="h-2 w-20 rounded-sm motion-reduce:animate-none" />
        <Skeleton className="mx-2 size-4 rounded-full motion-reduce:animate-none" />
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
    <div role="status" aria-label={label} className="flex min-w-0 flex-col">
      {Array.from({ length: rows }, (_, index) => (
        <div key={index} className="border-b border-border last:border-b-0">
          <div className={cn("flex items-center gap-2 px-3", LOADING_ROW[row])}>
            <Skeleton className="size-4 shrink-0 rounded-sm motion-reduce:animate-none" />
            <span className="flex min-w-0 flex-1 flex-col gap-2">
              <Skeleton
                className="h-3 rounded-sm motion-reduce:animate-none"
                style={{ width: `${[58, 42, 66, 50][index % 4]}%` }}
              />
              {row === "file" ? null : (
                <Skeleton
                  className={cn(
                    "h-2 w-1/3 rounded-sm motion-reduce:animate-none",
                    row === "commit" && "sm:hidden",
                  )}
                />
              )}
            </span>
          </div>
        </div>
      ))}
    </div>
  );
}

/** The nearest ancestor that scrolls `element` up and down; while all of it fits, the outermost that would. */
function scrollerOf(element: Element): Element | null {
  let fits: Element | null = null;
  for (let box = element.parentElement; box !== null; box = box.parentElement) {
    if (!/auto|scroll/.test(getComputedStyle(box).overflowY)) continue;
    if (box.scrollHeight > box.clientHeight) return box;
    fits = box;
  }
  // jsdom has no scrollingElement.
  return fits ?? document.scrollingElement ?? null;
}

/* workaround:genui/show-all-at-end begin */
/** How near its end bb still counts a thread as at it. */
const BB_END_PX = 4;

/**
 * bb keeps a thread it holds at its end there while content grows, so a list
 * opened from the end pushes its own rows off the top. bb lets go when the
 * reader scrolls up, and a wheel event is how it tells a reader's scroll from
 * its own. So this lets bb follow, then scrolls back before the frame paints:
 * its observer is newer than bb's, so it runs after it. False when `scroller`
 * isn't at its end.
 */
function growFromEnd(control: Element, scroller: Element, grow: () => void): boolean {
  const start = scroller.scrollTop;
  if (scroller.scrollHeight - scroller.clientHeight - start > BB_END_PX) return false;
  // A glide would start at the old height, which is the end again.
  control.dispatchEvent(new Event(SNAP_HEIGHT, { bubbles: true }));
  flushSync(grow);
  const observer = new ResizeObserver(() => {
    observer.disconnect();
    scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -1 }));
    scroller.scrollTop = start;
  });
  observer.observe(scroller);
  return true;
}
/* workaround:genui/show-all-at-end end */

const SHOW_ALL_BOX =
  "h-auto w-full rounded-none border-0 py-2 max-md:min-h-11 pointer-coarse:min-h-11";

/** Where ShowAll goes while the list loads, as tall as the control: the same button around an empty line. */
export function ShowAllPlaceholder() {
  return (
    <div aria-hidden className="border-t border-border">
      <Button asChild variant="plain" size="sm" className={cn(SHOW_ALL_BOX, "pointer-events-none")}>
        <span>
          &nbsp;
          <Skeleton className="h-2 w-20 rounded-sm motion-reduce:animate-none" />
        </span>
      </Button>
    </div>
  );
}

/**
 * "Show all 40 files" under a collapsed list. With `open` it stays under the
 * expanded list as "Show fewer". The rows it hides sit above it, so closing a
 * long list could carry the control off the top of the view; it then scrolls
 * back to where it was pressed.
 */
export function ShowAll({
  count,
  noun,
  open,
  onClick,
}: {
  count: number;
  noun: string;
  open?: boolean;
  onClick: () => void;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const pressedAt = useRef<number | null>(null);
  useLayoutEffect(() => {
    const before = pressedAt.current;
    pressedAt.current = null;
    if (open !== false || before === null || button.current === null) return;
    const scroller = scrollerOf(button.current);
    if (scroller === null) return;
    const top = scroller === document.scrollingElement ? 0 : scroller.getBoundingClientRect().top;
    const after = button.current.getBoundingClientRect().top;
    if (after < top) scroller.scrollTop += after - before;
  }, [open]);
  return (
    <div className="border-t border-border">
      <Button
        ref={button}
        aria-expanded={open}
        type="button"
        // Not ghost, which stays filled while expanded and would read as a stuck selection.
        variant="plain"
        size="sm"
        onClick={() => {
          const control = button.current;
          if (control === null) return;
          pressedAt.current = control.getBoundingClientRect().top;
          /* workaround:genui/show-all-at-end begin */
          const scroller = open ? null : scrollerOf(control);
          if (scroller !== null && growFromEnd(control, scroller, onClick)) return;
          /* workaround:genui/show-all-at-end end */
          onClick();
        }}
        className={cn(SHOW_ALL_BOX, "gap-1 font-normal text-muted-foreground hover:bg-state-hover")}
      >
        {open ? "Show fewer" : `Show all ${formatNumber(count)} ${noun}`}
        <Icon name="ChevronDown" aria-hidden className={cn(open && "rotate-180")} />
      </Button>
    </div>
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

// ---------------------------------------------------------------------------
// Workspace paths, file excerpts, and disclosure controls

/** The checkout root as far as bb has said: undefined until it has. */
type KnownRoot = string | null | undefined;

/** Reports the checkout root of the environment `environmentId` while mounted, following bb's live environment state. */
function CheckoutRootProbe({
  thread,
  environmentId,
  onRoot,
}: {
  thread: WorkingThread;
  environmentId: string;
  onRoot(root: KnownRoot): void;
}) {
  const { environment, status } = useEnvironment(environmentId);
  const known = checkoutRoot(thread, environment);
  const root =
    known === null && (status === "loading" || isSettingUp(environment?.status))
      ? undefined
      : known;
  useEffect(() => onRoot(root), [onRoot, root]);
  return null;
}

/** Reports `threadId`'s checkout root while mounted: its environment ids from bb's thread state, then that environment's. */
function WorkspaceRootResolver({
  threadId,
  onRoot,
}: {
  threadId: string;
  onRoot(root: KnownRoot): void;
}) {
  const { thread, status } = useThread(threadId);
  const environmentId = thread === null ? null : checkoutEnvironmentId(thread);
  const loading = status === "loading";
  useEffect(() => {
    if (environmentId === null) onRoot(loading ? undefined : null);
  }, [environmentId, loading, onRoot]);
  return thread === null || environmentId === null ? null : (
    <CheckoutRootProbe
      key={environmentId}
      thread={thread}
      environmentId={environmentId}
      onRoot={onRoot}
    />
  );
}

/**
 * The thread's checkout path while `needed`; null where there is none, and
 * while `pending`: until bb has said, or set the checkout up. It is its own environment's, else for a bb harness thread its
 * first work environment's once ready, by the rule data-source.ts reads files
 * and Fence.tsx opens them with (core/work-environment.ts). Render `resolver`
 * anywhere in the report: it is the only part that reads bb, follows the
 * thread and environment live (a worktree turning ready re-renders it), and
 * is null when no path needs a root, so such a report subscribes to nothing.
 */
export function useWorkspaceRoot(needed: boolean): {
  readonly root: string | null;
  readonly pending: boolean;
  readonly resolver: ReactNode;
} {
  const { threadId } = useUiRuntime();
  const [root, setRoot] = useState<KnownRoot>(undefined);
  if (!needed || threadId === null) return { root: null, pending: false, resolver: null };
  return {
    root: root ?? null,
    pending: root === undefined,
    resolver: <WorkspaceRootResolver key={threadId} threadId={threadId} onRoot={setRoot} />,
  };
}

/** How a report's paths read and open: the checkout root and the reported paths' common directory. */
export interface ReportPaths {
  readonly root: string | null;
  /** `root` isn't known yet, so neither is how a full path reads or whether it opens. */
  readonly pending: boolean;
  readonly common: string;
}

export const ReportPathsContext = createContext<ReportPaths>({
  root: null,
  pending: false,
  common: "",
});

/** Whether `path` waits for the checkout root; a relative one never does. */
function waitsForRoot(path: string, { pending }: ReportPaths): boolean {
  return pending && /^(?:file:\/\/)?\//.test(path);
}

/** A path as shown: relative to the checkout, else without the report's common directory; whole while the checkout isn't known. */
export function shownPath(path: string, paths: ReportPaths): string {
  return displayPath(path, paths.root, waitsForRoot(path, paths) ? "" : paths.common);
}

export function useShownPath(): (path: string) => string {
  const paths = useContext(ReportPathsContext);
  return (path) => shownPath(path, paths);
}

/** `path` with `suffix` (its line) as shown, or a shimmer about its length until the checkout is known. */
export function ShownPath({ path, suffix = "" }: { path: string; suffix?: string }) {
  const paths = useContext(ReportPathsContext);
  if (!waitsForRoot(path, paths)) return `${shownPath(path, paths)}${suffix}`;
  const length = displayPath(path, null, paths.common).length + suffix.length;
  return (
    <Skeleton
      role="status"
      aria-label={`Loading the path of ${path}`}
      className="inline-block h-[0.75em] max-w-full rounded-sm align-baseline motion-reduce:animate-none"
      style={{ width: `${length}ch` }}
    />
  );
}

/** How `path` opens in BB: the path BB opens, and `open` at a line (a toast when it fails); null where BB can't open it. */
export function useFileOpener(
  path: string,
): { readonly target: string; open(line: number | null): Promise<void> } | null {
  const { openFile } = useUiRuntime();
  const { root } = useContext(ReportPathsContext);
  const target = workspacePath(path, root);
  if (openFile === null || target === null) return null;
  return {
    target,
    async open(line) {
      let opened = false;
      try {
        opened = await openFile(target, line ?? undefined);
      } catch {
        opened = false;
      }
      if (!opened) toast.error(`Couldn't open ${target}`);
    },
  };
}

/** An icon that opens `path` in BB at `line`, where BB can open it; nothing elsewhere. */
export function OpenFileButton({
  path,
  line,
  label,
}: {
  path: string;
  line: number | null;
  label?: string;
}) {
  const file = useFileOpener(path);
  const waits = waitsForRoot(path, useContext(ReportPathsContext));
  if (file === null) return waits ? <span aria-hidden className="size-6 shrink-0" /> : null;
  const where = line === null ? file.target : `${file.target}:${line}`;
  return (
    <IconButton
      label={
        label ?? (line === null ? `Open ${file.target}` : `Open ${file.target} at line ${line}`)
      }
      tooltip={`Open ${where}`}
      onClick={(event) => {
        event.stopPropagation();
        void file.open(line);
      }}
    >
      <Icon name="FileText" />
    </IconButton>
  );
}

/**
 * Paths to try for a reported path, in order: as given, inside the checkout,
 * and for module paths (Go's `github.com/org/repo/pkg/a.go`) the same path
 * without its first one to three segments.
 */
function readCandidates(path: string, root: string | null): string[] {
  const candidates = [path];
  const relative = workspacePath(path, root);
  if (relative !== null) candidates.push(relative);
  const parts = path.split("/");
  if (!path.startsWith("/") && parts.length > 2 && parts[0]!.includes(".")) {
    for (let drop = 1; drop <= 3 && parts.length - drop >= 1; drop++)
      candidates.push(parts.slice(drop).join("/"));
  }
  return [...new Set(candidates)];
}

/** Files already read, per surface (its readText), so a remounted row shows its code at once. */
const READ = new WeakMap<object, Map<string, TextFile>>();
const READER_IDS = new WeakMap<object, number>();
let nextReaderId = 1;

function readerId(reader: object): number {
  let id = READER_IDS.get(reader);
  if (id === undefined) {
    id = nextReaderId++;
    READER_IDS.set(reader, id);
  }
  return id;
}

/** The text of a file a report names: null while it loads. */
export function useFileText(path: string | null): TextFile | null {
  const { readText } = useUiRuntime();
  const paths = useContext(ReportPathsContext);
  const { root } = paths;
  const key = path === null ? null : `${root ?? ""}\n${path}`;
  const cached = key === null || readText === null ? undefined : READ.get(readText)?.get(key);
  const { data } = useQuery<TextFile>(
    {
      queryKey: ["genui-file-text", readText === null ? 0 : readerId(readText), key],
      enabled: path !== null && !waitsForRoot(path, paths),
      initialData: cached,
      staleTime: Number.POSITIVE_INFINITY,
      queryFn: async () => {
        if (readText === null) return { ok: false, error: "files can't be read here" };
        let file: TextFile = { ok: false, error: "file not found" };
        for (const candidate of readCandidates(path!, root)) {
          file = await readText(candidate);
          if (file.ok) break;
        }
        let cache = READ.get(readText);
        if (cache === undefined) READ.set(readText, (cache = new Map()));
        if (file.ok) cache.set(key!, file);
        return file;
      },
    },
    projectQueryClient,
  );
  return path === null ? null : (data ?? cached ?? null);
}

/** Lines shown above and below what an excerpt marks. */
const CONTEXT_LINES = 3;
/** Lines an excerpt shows at most; a longer range shows its start and says how much more there is. */
const MAX_EXCERPT_LINES = 40;

export type MarkTone = "bad" | "warn" | "info";

/** The wash over a marked line; the sticky gutter lays it over the background so code scrolling under it stays hidden. */
const MARK_TINT: Record<MarkTone, string> = {
  bad: "color-mix(in oklch, var(--destructive) 9%, transparent)",
  warn: "color-mix(in oklch, var(--warning) 14%, transparent)",
  info: "color-mix(in oklch, var(--color-timeline-accent, var(--primary)) 10%, transparent)",
};

const MARK_GUTTER: Record<MarkTone, string> = {
  bad: "border-destructive text-destructive",
  warn: "border-warning text-warning-text",
  info: "border-[var(--color-timeline-accent,var(--primary))] text-foreground",
};

const MARK_UNDERLINE: Record<MarkTone, string> = {
  bad: "decoration-destructive",
  warn: "decoration-warning",
  info: "decoration-[var(--color-timeline-accent,var(--primary))]",
};

/** The span a column marks on its line: to `endColumn`, else the word (or one character) at `column`. */
function columnSpan(
  text: string,
  column: number,
  endColumn: number | null,
): [number, number] | null {
  const start = Math.min(column - 1, text.length);
  if (start < 0) return null;
  if (endColumn !== null && endColumn > column)
    return [start, Math.min(endColumn - 1, text.length)];
  const word = /^[\w$]+/.exec(text.slice(start));
  const end = word !== null ? start + word[0].length : Math.min(start + 1, text.length);
  return end > start ? [start, end] : null;
}

export interface ExcerptMark {
  /** First and last line marked (1-based, inclusive). */
  readonly start: number;
  readonly end: number;
  /** A column on `start` to underline (a finding's), with its end on the same line when known. */
  readonly column?: { readonly start: number; readonly end: number | null } | null;
}

function Placeholder({ rows, label }: { rows: number; label: string }) {
  return (
    <div role="status" aria-label={label} className="flex flex-col gap-2 px-3 py-3">
      {Array.from({ length: rows }, (_, index) => (
        <Skeleton
          key={index}
          className="h-3 rounded-sm motion-reduce:animate-none"
          style={{ width: `${[62, 80, 45, 70, 54][index % 5]}%` }}
        />
      ))}
    </div>
  );
}

/**
 * The lines of `path` around `mark`, numbered as in the file, the marked
 * lines tinted with a bar in the gutter and the marked column underlined.
 * The file is read through `runtime.readText`; while it loads the excerpt
 * holds its height. Where it can't be read, one quiet line says why.
 */
export function CodeExcerpt({
  path,
  file,
  mark,
  tone,
}: {
  path: string;
  file: TextFile | null;
  mark: ExcerptMark;
  tone: MarkTone;
}) {
  const shown = useShownPath()(path);
  const marked = mark.end - mark.start + 1;
  const range = mark.start === mark.end ? `L${mark.start}` : `L${mark.start}–${mark.end}`;
  const frame = (body: ReactNode, caption: ReactNode = range) => (
    <div className="min-w-0 overflow-hidden rounded-lg border border-border bg-background">
      <div className="flex h-7 items-center justify-between gap-3 border-b border-border bg-surface-recessed pl-3 pr-1 text-[11px] text-muted-foreground">
        <span className="flex min-w-0 items-center gap-2 font-mono">
          <span className="truncate text-foreground" title={path}>
            <ShownPath path={path} />
          </span>
          <span className="shrink-0 tabular-nums">{caption}</span>
        </span>
        <OpenFileButton path={path} line={mark.start} />
      </div>
      {body}
    </div>
  );

  if (file === null) {
    const rows = Math.min(marked, MAX_EXCERPT_LINES) + CONTEXT_LINES * 2;
    return frame(<Placeholder rows={rows} label={`Reading ${shown}`} />);
  }
  if (!file.ok) {
    return (
      <p className="m-0 flex min-w-0 items-start gap-1 text-xs leading-5 text-muted-foreground">
        <Icon name="FileQuestion" aria-hidden className="mt-0.5 size-3.5 shrink-0" />
        <span className="min-w-0 [overflow-wrap:anywhere]">
          Couldn't show {shown}:{mark.start}: {file.error}
        </span>
      </p>
    );
  }
  const all = file.text.split(/\r?\n/);
  if (mark.start > all.length) {
    return (
      <p className="m-0 text-xs leading-5 text-muted-foreground">
        {shown} has {formatNumber(all.length)} lines; line {formatNumber(mark.start)} is past its
        end (the file changed since the report).
      </p>
    );
  }
  const from = Math.max(1, mark.start - CONTEXT_LINES);
  const cut = marked > MAX_EXCERPT_LINES;
  const to = Math.min(
    all.length,
    cut ? mark.start + MAX_EXCERPT_LINES - 1 : mark.end + CONTEXT_LINES,
  );
  const hidden = cut ? mark.end - to : 0;
  return frame(
    <>
      <ExcerptLines lines={all.slice(from - 1, to)} first={from} mark={mark} tone={tone} />
      {hidden > 0 ? (
        <p className="m-0 border-t border-border/60 px-3 py-1 text-[11px] leading-5 text-muted-foreground">
          {formatNumber(hidden)} more marked {hidden === 1 ? "line" : "lines"} to line{" "}
          {formatNumber(mark.end)}
        </p>
      ) : null}
    </>,
  );
}

function ExcerptLines({
  lines,
  first,
  mark,
  tone,
}: {
  lines: readonly string[];
  first: number;
  mark: ExcerptMark;
  tone: MarkTone;
}) {
  const width = String(first + lines.length - 1).length;
  return (
    <div className="max-h-[26rem] overflow-auto py-2 font-mono text-[11.5px] leading-5 [tab-size:2]">
      <div className="min-w-max">
        {lines.map((text, index) => {
          const number = first + index;
          const marked = number >= mark.start && number <= mark.end;
          const span =
            marked && number === mark.start && mark.column != null
              ? columnSpan(text, mark.column.start, mark.column.end)
              : null;
          return (
            <div
              key={number}
              className="flex"
              style={marked ? { backgroundColor: MARK_TINT[tone] } : undefined}
            >
              <span
                className={cn(
                  "sticky left-0 shrink-0 select-none border-l-2 bg-background pl-2 pr-3 text-right tabular-nums",
                  marked ? MARK_GUTTER[tone] : "border-transparent text-muted-foreground/70",
                )}
                style={{
                  minWidth: `${width + 2.5}ch`,
                  backgroundImage: marked
                    ? `linear-gradient(${MARK_TINT[tone]}, ${MARK_TINT[tone]})`
                    : undefined,
                }}
              >
                {number}
                {marked ? <span className="sr-only"> (marked)</span> : null}
              </span>
              <span
                className={cn(
                  "whitespace-pre pr-4",
                  marked ? "text-foreground" : "text-foreground/80",
                )}
              >
                {span === null ? (
                  text === "" ? (
                    " "
                  ) : (
                    text
                  )
                ) : (
                  <>
                    {text.slice(0, span[0])}
                    <span
                      className={cn(
                        "underline decoration-wavy decoration-[1.5px] underline-offset-[3px]",
                        MARK_UNDERLINE[tone],
                      )}
                    >
                      {text.slice(span[0], span[1])}
                    </span>
                    {text.slice(span[1])}
                  </>
                )}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function Chevron({ open }: { open: boolean }) {
  return (
    <Icon
      name="ChevronRight"
      aria-hidden
      className={cn(
        "size-3.5 shrink-0 text-muted-foreground transition-transform duration-200 group-hover:text-foreground motion-reduce:transition-none",
        open && "rotate-90",
      )}
    />
  );
}

/** A row that opens to a body: the body mounts on first open, and the height glides on the user's click. */
export function Disclosure({
  open,
  onToggle,
  header,
  label,
  children,
  className,
}: {
  open: boolean;
  onToggle: () => void;
  header: ReactNode;
  label?: string;
  children: () => ReactNode;
  className?: string;
}) {
  const id = useId();
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);
  const { outer, inner } = useSmoothHeight<HTMLDivElement, HTMLDivElement>();
  return (
    <div ref={outer} className={cn("min-w-0", SMOOTH_HEIGHT_CLASS, className)}>
      <div ref={inner} className="flex min-w-0 flex-col">
        <button
          type="button"
          id={`${id}-header`}
          aria-expanded={open}
          aria-controls={`${id}-body`}
          aria-label={label}
          onClick={onToggle}
          className={cn(
            "group flex w-full min-w-0 cursor-pointer touch-manipulation items-start gap-2 rounded-md text-left max-md:min-h-11 max-md:items-center pointer-coarse:min-h-11 pointer-coarse:items-center",
            FOCUS_RING,
          )}
        >
          {header}
        </button>
        <div
          id={`${id}-body`}
          role="region"
          aria-labelledby={`${id}-header`}
          hidden={!open}
          className={cn("min-w-0 flex-col", open ? "flex" : "hidden")}
        >
          {mounted ? children() : null}
        </div>
      </div>
    </div>
  );
}

/** A string list kept by usePersistedState: anything else stored is refused. */
export function acceptStrings(stored: unknown): string[] | null {
  return Array.isArray(stored) && stored.every((item) => typeof item === "string") ? stored : null;
}

/** A heading's status line as plain text for its title, when it is all text. */
function plainMeta(meta: ReactNode): string | undefined {
  if (typeof meta === "string") return meta;
  if (Array.isArray(meta) && meta.every((part) => typeof part === "string")) return meta.join("");
  return undefined;
}

// ---------------------------------------------------------------------------
// WAI-ARIA role="tree" roving focus, keyboard navigation, and indent guides

/** Per tree level, in px. */
export const TREE_INDENT = 16;

/** Vertical indent guide lines for one WAI-ARIA `treeitem` at `depth`. */
export function TreeIndentGuides({ depth, rowPad }: { depth: number; rowPad: number }) {
  const guideOffset = rowPad + 7;
  return Array.from({ length: depth }, (_, level) => (
    <span
      key={level}
      aria-hidden
      className="pointer-events-none absolute inset-y-0 w-px bg-border"
      style={{ left: level * TREE_INDENT + guideOffset }}
    />
  ));
}

export function TreeChevron({ open }: { open: boolean }) {
  return (
    <Icon
      name="ChevronRight"
      aria-hidden
      className={cn(
        "size-3 transition-transform duration-150 motion-reduce:transition-none",
        open && "rotate-90",
      )}
    />
  );
}

/** Roving focus, DOM refs, and ArrowDown/ArrowUp/Home/End keys for a WAI-ARIA `role="tree"`. */
export function useTreeFocus<R>(rows: readonly R[], getId: (row: R) => string) {
  const [focused, setFocused] = useState<string | null>(null);
  const rowRefs = useRef(new Map<string, HTMLDivElement>());
  const tabStop = rows.some((row) => getId(row) === focused)
    ? focused
    : rows[0]
      ? getId(rows[0])
      : null;
  const rowRef = (id: string) => (el: HTMLDivElement | null) => {
    if (el === null) rowRefs.current.delete(id);
    else rowRefs.current.set(id, el);
  };
  const focusRow = (row: R | undefined) => {
    if (row === undefined) return;
    const id = getId(row);
    setFocused(id);
    rowRefs.current.get(id)?.focus();
  };
  const moveFocus = (key: string, index: number): boolean => {
    if (key === "ArrowDown") focusRow(rows[index + 1]);
    else if (key === "ArrowUp") focusRow(rows[index - 1]);
    else if (key === "Home") focusRow(rows[0]);
    else if (key === "End") focusRow(rows[rows.length - 1]);
    else return false;
    return true;
  };
  return { focused, setFocused, tabStop, rowRef, focusRow, moveFocus };
}
