/**
 * The linked Linear issue of a thread whose session is on one: in the thread
 * context card (a row) and, where bb shows no card (narrow panes, phones),
 * in the context row above the composer (a banner segment).
 *
 * - Visibility comes from `linkedIssue`, bb's own record of the session
 *   (no Linear call), so a thread without a link never shows or reserves a
 *   row, and one with a link shows its identifier and title at once. Until
 *   that record is read, the card holds the row's place only for threads that
 *   Linear started or that had an issue the last time this browser looked.
 * - The state comes from `issueState`, read from Linear and cached by the
 *   server. It sits in a slot of one fixed width whether it is loading,
 *   loaded or unavailable, so nothing beside it moves when it changes. A
 *   failed read keeps the last state, marked stale; with none, or when the
 *   RPC itself fails, the slot offers a retry.
 * - The link opens Linear's issue page; bb builds its URL from the
 *   workspace's key and the identifier, never from text Linear supplied.
 */
import {
  experimental_ThreadContextCardRow as ThreadContextCardRow,
  experimental_usePluginId,
  experimental_useRpcQuery,
  experimental_useThread as useThread,
  type ExperimentalThreadContextCardProps,
  type ExperimentalThreadContextSegmentInput,
  type ExperimentalThreadContextSegmentProps,
  useBbNavigate,
} from "@get-bb/plugin-sdk/app";
import { Icon } from "@bb-plugins/ui/icon";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { StatusDot } from "@bb-plugins/ui/status-dot";
import { cn } from "@bb-plugins/ui/utils";
import { useEffect, useId, useMemo } from "react";
import { contract, type IssueStateRead, type LinkedIssue } from "../shared/contract.ts";

export const ISSUE_ICON = "linear-agent/issue";

/** Linear's state types in the monokai palette, as StatusDot tones. */
const TONES = {
  triage: "info",
  backlog: "muted",
  unstarted: "neutral",
  started: "warning",
  completed: "success",
  canceled: "muted",
  duplicate: "muted",
} as const;

type Tone = (typeof TONES)[keyof typeof TONES];
const toneOf = (type: string): Tone => (TONES as Record<string, Tone>)[type] ?? "neutral";

/** A stale state's dot: hollow, its ring in the tone the filled dot would have. */
const HOLLOW: Record<Tone, string> = {
  info: "ring-(--timeline-accent,var(--primary))",
  muted: "ring-muted-foreground/40",
  neutral: "ring-muted-foreground",
  warning: "ring-warning",
  success: "ring-success",
};

function useLinkedIssue(threadId: string) {
  return experimental_useRpcQuery({ contract, method: "linkedIssue", input: { threadId } });
}

/** Threads last seen with an issue, newest first. */
const LINKED_KEY = "linear-agent:linked-threads";
const MAX_LINKED = 200;

function linkedThreads(): string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(LINKED_KEY) ?? "[]");
    return Array.isArray(stored) ? stored.filter((id) => typeof id === "string") : [];
  } catch {
    return [];
  }
}

function rememberLinked(threadId: string, linked: boolean): void {
  const known = linkedThreads();
  if (known.includes(threadId) === linked) return;
  const others = known.filter((id) => id !== threadId);
  try {
    localStorage.setItem(
      LINKED_KEY,
      JSON.stringify(linked ? [threadId, ...others].slice(0, MAX_LINKED) : others),
    );
  } catch {
    // Without storage, only threads Linear started hold the row's place.
  }
}

function useIssueState(threadId: string, enabled: boolean) {
  return experimental_useRpcQuery({ contract, method: "issueState", input: { threadId }, enabled });
}

type StateQuery = ReturnType<typeof useIssueState>;

/** What the state slot shows: the state, a placeholder while it loads, or a retry. */
type StateView =
  | { kind: "loading" }
  | { kind: "state"; read: IssueStateRead & { state: NonNullable<IssueStateRead["state"]> } }
  | { kind: "unavailable"; reason: string };

/**
 * The slot's view. With no state to show, a read in flight shows the
 * placeholder, also when it retries a failure. The RPC failing (`query.error` before any value) and
 * Linear failing with no earlier state both read as unavailable, with a
 * retry. A state kept from an
 * earlier read reads as stale when the latest read failed, in Linear or in
 * the RPC itself.
 */
export function stateView(query: Pick<StateQuery, "data" | "error" | "isFetching">): StateView {
  const read = query.data;
  if (read?.state != null) {
    // The query keeps its last value when a refresh fails: that value is stale now.
    if (query.error !== null) {
      return {
        kind: "state",
        read: { state: read.state, stale: true, error: query.error.message },
      };
    }
    return { kind: "state", read: { ...read, state: read.state } };
  }
  if (query.isFetching) return { kind: "loading" };
  if (read !== undefined && read.error !== null) return { kind: "unavailable", reason: read.error };
  if (query.error !== null) return { kind: "unavailable", reason: query.error.message };
  return { kind: "loading" };
}

/**
 * The state slot's width in every view, so nothing beside it moves when the
 * state lands, fails or comes back; a longer state name truncates.
 */
export const STATE_SLOT = "w-[5.5rem] shrink-0";

/**
 * Below md the banner pill keeps its state to the dot, in a slot that with
 * its gap makes 44 px, the Retry button's width, so the title keeps one
 * width there too and gets what the state name would have taken.
 */
const COMPACT_SLOT = "max-md:w-[2.375rem] max-md:justify-center";
const COMPACT_RETRY = "max-md:w-11 max-md:mx-0 max-md:justify-center";

export function useLinkedIssueVisible({
  threadId,
}: ExperimentalThreadContextSegmentInput): boolean {
  return useLinkedIssue(threadId).data != null;
}

/** The state in the fixed-width slot: "In Progress", or the placeholder while it loads. */
export function IssueStateLabel({
  view,
  className,
  dotBelowMd = false,
}: {
  view: Exclude<StateView, { kind: "unavailable" }>;
  className?: string;
  /** Below md, the dot only; the name is the caller's accessible description. */
  dotBelowMd?: boolean;
}) {
  if (view.kind === "loading") {
    return (
      <span className={cn(STATE_SLOT, "flex items-center", className)}>
        <Skeleton
          data-testid="linear-issue-state-loading"
          aria-label="Loading the issue state"
          className="h-3 w-full"
        />
      </span>
    );
  }
  const { read } = view;
  const tone = toneOf(read.state.type);
  // Stale reads in the slot's width as a hollow dot; the name keeps its
  // contrast. "(stale)" is for screen readers and the tooltip, since the slot
  // would clip it.
  return (
    <span
      data-testid="linear-issue-state"
      data-stale={read.stale ? "" : undefined}
      className={cn(STATE_SLOT, "flex min-w-0 items-center gap-1.5", className)}
      title={
        read.stale ? `Last known state; ${read.error ?? "the latest read failed"}` : read.state.name
      }
    >
      <StatusDot
        tone={tone}
        size="sm"
        className={read.stale ? cn("bg-transparent ring-1 ring-inset", HOLLOW[tone]) : undefined}
      />
      <span className={cn("truncate", dotBelowMd && "max-md:hidden")}>
        {read.state.name}
        {read.stale ? <span className="sr-only"> (stale)</span> : null}
      </span>
    </span>
  );
}

/** Reads the state again; stands in the state slot when it could not be read. */
function RetryState({
  label = "Issue state unavailable; read it again",
  reason,
  onRetry,
  className,
  iconBelowMd = false,
}: {
  label?: string;
  reason: string;
  onRetry: () => void;
  className?: string;
  /** Below md, the icon only, in a 44 px button. */
  iconBelowMd?: boolean;
}) {
  return (
    <button
      type="button"
      data-bb-plugin="linear-agent"
      data-testid="linear-issue-state-retry"
      title={reason}
      aria-label={label}
      onClick={onRetry}
      className={cn(
        STATE_SLOT,
        "flex min-h-6 items-center gap-1 rounded-md px-1 text-xs leading-4 whitespace-nowrap text-muted-foreground",
        "pointer-fine:hover:bg-state-hover focus-visible:outline-2 focus-visible:outline-ring",
        "touch-manipulation select-none max-md:min-h-11 pointer-coarse:min-h-11",
        className,
      )}
    >
      <Icon name="RotateCcw" className="size-3.5 shrink-0" aria-hidden />
      <span className={cn("truncate", iconBelowMd && "max-md:hidden")}>Retry</span>
    </button>
  );
}

const issueLabel = (issue: NonNullable<LinkedIssue>) =>
  issue.title ? `${issue.identifier} ${issue.title}` : issue.identifier;

/** Keep the distinguishing issue number visible when the project key is long. */
function IssueIdentifier({ identifier }: { identifier: string }) {
  const suffix = identifier.match(/-\d+$/)?.[0] ?? "";
  return (
    <span className="flex min-w-0 max-w-full shrink-0 font-medium text-foreground" dir="ltr">
      <span className="truncate">{identifier.slice(0, identifier.length - suffix.length)}</span>
      {suffix && <span className="shrink-0">{suffix}</span>}
    </span>
  );
}

/**
 * The row's place in the card before bb's record of the issue is read, or once that read failed.
 * Only for a thread that Linear started or that had an issue when last seen.
 */
function UnreadIssueRow({
  threadId,
  error,
  onRetry,
}: {
  threadId: string;
  error: Error | null;
  onRetry: () => void;
}) {
  const pluginId = experimental_usePluginId();
  const { thread } = useThread(threadId);
  const remembered = useMemo(() => linkedThreads().includes(threadId), [threadId]);
  if (!remembered && thread?.originPluginId !== pluginId) return null;
  return (
    <ThreadContextCardRow
      leading={<Icon name={ISSUE_ICON} className="size-4" aria-hidden />}
      label={
        <span data-bb-plugin="linear-agent" className="block min-w-0 truncate">
          {error === null ? (
            <Skeleton
              className="inline-block h-3 w-32 max-w-full align-middle"
              aria-label="Loading the Linear issue"
            />
          ) : (
            <span className="text-muted-foreground">Linear issue unavailable</span>
          )}
        </span>
      }
      title={error?.message}
      action={
        error === null ? undefined : (
          <RetryState
            label="Linear issue unavailable; read it again"
            reason={error.message}
            onRetry={onRetry}
          />
        )
      }
    />
  );
}

/** The context card's row: identifier and title, the state at the end; opens Linear. */
export function LinkedIssueRow({ threadId }: ExperimentalThreadContextCardProps) {
  const link = useLinkedIssue(threadId);
  const issue = link.data;
  const linked = issue === undefined ? undefined : issue !== null;
  useEffect(() => {
    if (linked !== undefined) rememberLinked(threadId, linked);
  }, [threadId, linked]);
  const state = useIssueState(threadId, issue != null);
  const navigate = useBbNavigate();
  if (issue === undefined) {
    return (
      <UnreadIssueRow threadId={threadId} error={link.error} onRetry={() => void link.refetch()} />
    );
  }
  if (issue === null) return null;
  const view = stateView(state);
  return (
    <ThreadContextCardRow
      leading={<Icon name={ISSUE_ICON} className="size-4" aria-hidden />}
      label={
        <span data-bb-plugin="linear-agent" className="block min-w-0 truncate">
          <span className="font-medium">{issue.identifier}</span>
          {issue.title ? <span className="text-muted-foreground"> {issue.title}</span> : null}
        </span>
      }
      title={`${issueLabel(issue)} — open in Linear`}
      trailing={
        view.kind === "unavailable" ? (
          <span
            data-bb-plugin="linear-agent"
            data-testid="linear-issue-state-unavailable"
            className={cn(STATE_SLOT, "truncate text-muted-foreground")}
            title={view.reason}
          >
            State unavailable
          </span>
        ) : (
          <IssueStateLabel view={view} />
        )
      }
      // Shown in place of the state on hover and always on touch screens.
      action={
        view.kind === "unavailable" ? (
          <RetryState reason={view.reason} onRetry={() => void state.refetch()} />
        ) : undefined
      }
      onClick={() => navigate.openUrl(issue.url)}
    />
  );
}

/**
 * The banner segment: the same in one line above the composer. The title
 * takes what the identifier and the fixed state slot leave and truncates;
 * every control is 44 px tall wherever the pointer is coarse.
 */
export function LinkedIssueSummary({ threadId, segments }: ExperimentalThreadContextSegmentProps) {
  const issue = useLinkedIssue(threadId).data;
  const state = useIssueState(threadId, issue != null);
  const navigate = useBbNavigate();
  const describedBy = useId();
  if (issue == null) return null;
  const view = stateView(state);
  const stateText =
    view.kind === "state"
      ? `${view.read.state.name}${view.read.stale ? " (stale)" : ""}`
      : view.kind === "unavailable"
        ? "State unavailable"
        : "Loading the state";
  return (
    <span
      data-bb-plugin="linear-agent"
      className={cn(
        "flex max-w-full min-w-0 items-center",
        // Leaves bb's other segments (the branch) room to stay readable.
        segments.length > 1 && "max-w-2/3",
      )}
    >
      <button
        type="button"
        data-testid="linear-issue-segment"
        aria-label={issueLabel(issue)}
        title={`${issueLabel(issue)} · ${stateText} — open in Linear`}
        // Below md the state shows as a dot only; its name stays readable here.
        aria-describedby={describedBy}
        onClick={() => navigate.openUrl(issue.url)}
        className={cn(
          "flex min-h-6 min-w-0 items-center gap-1.5 overflow-hidden rounded-md px-2 py-1 text-xs leading-4 whitespace-nowrap max-md:pr-0",
          "pointer-fine:hover:bg-state-hover focus-visible:outline-2 focus-visible:outline-ring",
          // A finger needs 44 px, whatever the viewport.
          "touch-manipulation select-none max-md:min-h-11 pointer-coarse:min-h-11 pointer-coarse:text-[13px]",
          // The retry beside it takes the gap and padding the slot had, so the title keeps its width.
          view.kind === "unavailable" && "pr-0",
        )}
      >
        <Icon name={ISSUE_ICON} className="size-3.5 shrink-0" aria-hidden />
        <span className="flex min-w-0 items-center gap-1.5">
          <IssueIdentifier identifier={issue.identifier} />
          {issue.title ? (
            <span
              data-testid="linear-issue-title"
              className="min-w-0 truncate text-muted-foreground"
            >
              {issue.title}
            </span>
          ) : null}
        </span>
        {view.kind === "unavailable" ? null : (
          <IssueStateLabel
            view={view}
            className={cn("text-muted-foreground", COMPACT_SLOT)}
            dotBelowMd
          />
        )}
      </button>
      {/* A hidden node still names the button's description. */}
      <span id={describedBy} hidden>
        {stateText}
      </span>
      {view.kind === "unavailable" ? (
        <RetryState
          reason={view.reason}
          onRetry={() => void state.refetch()}
          className={cn("mr-2 ml-1.5 pointer-coarse:text-[13px]", COMPACT_RETRY)}
          iconBelowMd
        />
      ) : null}
    </span>
  );
}
