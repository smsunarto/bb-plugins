/**
 * The linked Linear issue of a thread whose session is on one: in the thread
 * context card (a row) and, where bb shows no card (narrow panes, phones),
 * in the context row above the composer (a banner segment).
 *
 * - Visibility comes from `linkedIssue`, bb's own record of the session
 *   (no Linear call), so a thread without a link never shows or reserves a
 *   row, and one with a link shows its identifier and title at once.
 * - The state comes from `issueState`, read from Linear and cached by the
 *   server; until it answers, a fixed-width placeholder holds its place, so
 *   nothing moves when it lands. A failed read keeps the last state, marked
 *   stale, or says the state is unavailable.
 * - The link opens Linear's issue page; bb builds its URL from the
 *   workspace's key and the identifier, never from text Linear supplied.
 */
import {
  experimental_ThreadContextCardRow as ThreadContextCardRow,
  experimental_useRpcQuery,
  type ExperimentalThreadContextCardProps,
  type ExperimentalThreadContextSegmentInput,
  type ExperimentalThreadContextSegmentProps,
  useBbNavigate,
} from "@get-bb/plugin-sdk/app";
import { Icon } from "@bb-plugins/ui/icon";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { StatusDot } from "@bb-plugins/ui/status-dot";
import { cn } from "@bb-plugins/ui/utils";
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

export function useLinkedIssue(threadId: string): LinkedIssue | undefined {
  return experimental_useRpcQuery({ contract, method: "linkedIssue", input: { threadId } }).data;
}

function useIssueState(threadId: string, enabled: boolean) {
  return experimental_useRpcQuery({ contract, method: "issueState", input: { threadId }, enabled });
}

export function useLinkedIssueVisible({
  threadId,
}: ExperimentalThreadContextSegmentInput): boolean {
  return useLinkedIssue(threadId) != null;
}

/** "In Progress", a placeholder while it loads, or why it is missing; one line. */
export function IssueStateLabel({
  read,
  loading,
  className,
}: {
  read: IssueStateRead | undefined;
  loading: boolean;
  className?: string;
}) {
  if (read === undefined || (loading && read.state === null)) {
    return (
      <Skeleton
        data-testid="linear-issue-state-loading"
        aria-label="Loading the issue state"
        className={cn("h-3 w-16 shrink-0", className)}
      />
    );
  }
  if (read.state === null) {
    return (
      <span
        className={cn("shrink-0 truncate text-muted-foreground", className)}
        title={read.error ?? undefined}
      >
        State unavailable
      </span>
    );
  }
  const label = read.stale ? `${read.state.name} (stale)` : read.state.name;
  return (
    <span
      className={cn("flex max-w-32 min-w-0 shrink-0 items-center gap-1.5", className)}
      title={read.stale ? `Last known state; ${read.error ?? "the latest read failed"}` : label}
    >
      <StatusDot tone={toneOf(read.state.type)} size="sm" />
      <span className="truncate">{label}</span>
    </span>
  );
}

const issueLabel = (issue: NonNullable<LinkedIssue>) =>
  issue.title ? `${issue.identifier} ${issue.title}` : issue.identifier;

/** The context card's row: identifier and title, the state at the end; opens Linear. */
export function LinkedIssueRow({ threadId }: ExperimentalThreadContextCardProps) {
  const issue = useLinkedIssue(threadId);
  const state = useIssueState(threadId, issue != null);
  const navigate = useBbNavigate();
  if (issue == null) return null;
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
      trailing={<IssueStateLabel read={state.data} loading={state.isLoading} />}
      onClick={() => navigate.openUrl(issue.url)}
    />
  );
}

/** The banner segment: the same, in one line above the composer. */
export function LinkedIssueSummary({ threadId, segments }: ExperimentalThreadContextSegmentProps) {
  const issue = useLinkedIssue(threadId);
  const state = useIssueState(threadId, issue != null);
  const navigate = useBbNavigate();
  if (issue == null) return null;
  return (
    <button
      type="button"
      data-bb-plugin="linear-agent"
      data-testid="linear-issue-segment"
      title={`${issueLabel(issue)} — open in Linear`}
      onClick={() => navigate.openUrl(issue.url)}
      className={cn(
        "flex min-h-6 min-w-0 items-center gap-1.5 overflow-hidden rounded-md px-2 py-1 text-xs leading-4 whitespace-nowrap",
        "hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-ring",
        // A finger needs 44 px; the row holds it on phones.
        "max-md:pointer-coarse:min-h-11 max-md:pointer-coarse:text-[13px]",
        segments.length > 1 && "max-w-2/3",
      )}
    >
      <Icon name={ISSUE_ICON} className="size-3.5 shrink-0" aria-hidden />
      <span className="shrink-0 font-medium text-foreground">{issue.identifier}</span>
      {issue.title ? (
        // A phone's pill has room for the identifier and state only; the
        // button's title (its accessible description) still names the issue.
        <span className="min-w-0 shrink-[100] truncate text-muted-foreground max-md:hidden">
          {issue.title}
        </span>
      ) : null}
      <IssueStateLabel
        read={state.data}
        loading={state.isLoading}
        // Gives up width only once the title has none left (flexbox freezes the title at
        // zero, then takes the rest from here), and truncates rather than clipping.
        className="shrink-[0.001] text-muted-foreground"
      />
    </button>
  );
}
