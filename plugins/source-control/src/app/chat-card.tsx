/**
 * The Change card an agent puts in its reply (board B), from the directive
 * `::source-control{key="<encoded ChangeKey>" revision="<head>"}`. The
 * attributes are untrusted: the key is decoded and validated before any
 * read. The card reads the Change and its review by key, only while it is
 * on screen, and says when it shows an old read, could not read, or the
 * Change has moved past the revision the agent wrote about.
 *
 * An agent can also write the directive by hand, with no tool call:
 * `::source-control` alone is this thread's work as it is now, which
 * `thread-card.tsx` draws, and `::source-control{pr="owner/repo#12"}` is a
 * pull request anywhere, resolved on the server as the cutover's cards are.
 */
import {
  experimental_Icon as Icon,
  experimental_useRpcKeyedQuery as useRpcKeyedQuery,
  type PluginMessageDirectiveProps,
} from "@get-bb/plugin-sdk/app";
import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { describeProblem, readAgo, type CheckRow } from "../core/change.ts";
import { parseDirective, parseGroup } from "../core/directive.ts";
import type { ChangeKey } from "../core/ids.ts";
import type { ChangeDetail, RowState } from "../core/review.ts";
import { sourceControlContract } from "../contract/rpc.ts";
import { FindingList, FindingsError, fixLabel } from "./findings-card.tsx";
import { cx, plural, shortId } from "./format.ts";
import { OpenReviewButton } from "./open-review-button.tsx";
import { StateBadge } from "./page/rail.tsx";
import { STATE_WORDS, type ChangeState } from "../core/status.ts";
import { useChangeReview, useReviewActions, type ReviewRead } from "./review-data.ts";
import { useConnectionLost } from "./surface-active.ts";
import { useKeyedFailure, useSettled } from "./page/hooks.ts";
import { MergeButton, mergeTarget, readyToMerge, useChangeMerge, useMergePhase } from "./merge.tsx";
import { latestBatch } from "./review-model.ts";
import { BatchLine, useFixSelected } from "./send.tsx";
import { ChangeGroup } from "./group-card.tsx";
import { LegacyCards, pullRequestTarget } from "./legacy-card.tsx";
import { OwnChangeCard, ThreadCard, type ThreadShip } from "./thread-card.tsx";
import { CheckoutCard } from "./checkout-card.tsx";
import { checkoutAttributes } from "../core/checkout-work.ts";
import { Badge } from "@bb-plugins/ui/badge";
import { CompactButton } from "@bb-plugins/ui/button";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import {
  CARD_ACTION_CLASS,
  COARSE_ICON_TARGET_CLASS,
  COARSE_TARGET_CLASS,
  Pending,
  RelativeAge,
  SourceControlTooltips,
} from "./ui.tsx";
import { Alert, AlertDescription } from "@bb-plugins/ui/alert";
import { EmptyState } from "@bb-plugins/ui/empty-state";
import { FieldError } from "@bb-plugins/ui/field";

type Ready = Extract<ChangeDetail, { state: "change" }>;

/** True once the element has been on screen; IntersectionObserver reports it without forcing layout. */
/** The chip for `changeState`, the words the composer strip leads with. */
export function statusChip(status: ChangeState): { label: string; state: RowState } {
  return { label: status.label, state: status.tone === "pushed" ? "local" : status.tone };
}

export function useSeen(ref: RefObject<HTMLElement | null>): boolean {
  const [seen, setSeen] = useState(() => typeof IntersectionObserver === "undefined");
  const [onScreen, setOnScreen] = useState(seen);
  useEffect(() => {
    const element = ref.current;
    if (!element || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      const entry = entries.at(-1);
      if (!entry) return;
      setOnScreen(entry.isIntersecting);
      if (entry.isIntersecting) setSeen(true);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return seen && onScreen;
}

/** Why a card's or tab's own read of `key` failed, once it was on screen to be read. */
export const useCardFailure = (
  query: Parameters<typeof useKeyedFailure>[0],
  key: string,
  visible: boolean,
): string | null => useKeyedFailure(query, useSettled(key, visible) ? key : null);

export const CARD =
  "flex w-full max-w-[576px] min-w-0 flex-col overflow-clip rounded-lg border border-solid border-border bg-background text-start font-sans text-foreground";

export function BranchGlyph() {
  return (
    <span aria-hidden className="flex h-5 w-4 shrink-0 items-center justify-center">
      <svg width="15" height="15" viewBox="0 0 10 10" className="shrink-0">
        <g fill="none" stroke="var(--tertiary-foreground)" strokeWidth="0.9" strokeLinecap="round">
          <circle cx="2.5" cy="2" r="1.2" />
          <circle cx="2.5" cy="8" r="1.2" />
          <circle cx="7.5" cy="8" r="1.2" />
          <path d="M2.5 3.2V6.8M7.5 6.8V4.5C7.5 3.4 6.9 2.8 5.8 2.8H5" />
        </g>
      </svg>
    </span>
  );
}

function ChecksChip({ rows }: { rows: readonly CheckRow[] }) {
  const failed = rows.filter((row) => row.outcome === "failed").length;
  const running = rows.filter((row) => row.outcome === "pending").length;
  if (rows.length === 0) return null;
  const [text, variant, dot] =
    failed > 0
      ? ([STATE_WORDS.checksFailed(failed), "danger", "bg-destructive"] as const)
      : running > 0
        ? ([STATE_WORDS.checksRunning(running), "warning", "bg-warning"] as const)
        : (["Passed", "success", "bg-success"] as const);
  return (
    <Badge variant={variant} data-testid="sc-card-checks">
      <span aria-hidden className={cx("size-1.5 shrink-0 rounded-full", dot)} />
      <span className="whitespace-pre">{text}</span>
    </Badge>
  );
}

/** `actions`: the buttons the loaded card will have. Most have two or fewer, which take one row; three take two on a phone. */
export function CardSkeleton({ actions = 1 }: { actions?: number }) {
  return (
    <div
      className={CARD}
      aria-busy="true"
      aria-label="Reading this change"
      data-testid="sc-card-loading"
    >
      {/* The loaded card's rows at their sizes, so the timeline does not move when it reads. */}
      <div className="flex min-w-0 items-start gap-2 p-3">
        <span aria-hidden className="h-5 w-4 shrink-0" />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <Skeleton className="h-5 w-56 max-w-full" />
          <Skeleton className="h-5 w-80 max-w-full" />
        </div>
      </div>
      <div className="flex min-w-0 flex-wrap gap-2 px-3 pt-1 pb-3">
        <Skeleton className={cx("h-7", CARD_ACTION_CLASS)} />
        <Skeleton className={cx("h-7", CARD_ACTION_CLASS)} />
        {actions > 2 ? <Skeleton className={cx("h-7", CARD_ACTION_CLASS)} /> : null}
      </div>
    </div>
  );
}

/** A card-sized notice: a failed read alerts in the destructive tone; a note is a plain box. */
export function CardNote({
  children,
  testId,
  tone = "failed",
}: {
  children: ReactNode;
  testId: string;
  tone?: "failed" | "note" | undefined;
}) {
  return (
    <Alert
      variant={tone === "failed" ? "destructive" : "default"}
      role={tone === "failed" ? "alert" : "none"}
      className="max-w-[576px] min-w-0 gap-2 font-sans"
      data-testid={testId}
    >
      {children}
    </Alert>
  );
}

/** A read that failed: why, and Try again. */
export function FailedNote({
  children,
  tone,
  onRetry,
}: {
  children: ReactNode;
  tone?: "failed" | "note";
  onRetry: () => void;
}) {
  return (
    <CardNote testId="sc-card-failed" tone={tone}>
      <AlertDescription>{children}</AlertDescription>
      <div>
        <CompactButton
          size="sm"
          variant="outline"
          className={COARSE_TARGET_CLASS}
          onClick={onRetry}
        >
          Try again
        </CompactButton>
      </div>
    </CardNote>
  );
}

/** The card's head (board B): state, number and branch, size, title and checks, then any caveat. */
function CardHeader({
  detail,
  revision,
  visible,
}: {
  detail: Ready;
  revision: string | null;
  visible: boolean;
}) {
  const { row } = detail;
  let stale: string | null = null;
  if (useConnectionLost()) stale = "Reconnecting to bb… This is what bb last read.";
  else if (detail.problem) stale = `${describeProblem(detail.problem)} This is what bb last read.`;
  const checkKeys = useMemo(() => [row.key], [row.key]);
  const checks = useRpcKeyedQuery({
    contract: sourceControlContract,
    method: "checksForChange",
    keys: checkKeys,
    enabled: visible && row.number !== null,
  });
  const facet = checks.data?.[row.key];
  const results = facet?.read?.value;
  // A delayed checks response must never put a "Passed" badge on a new commit.
  const checkRows =
    row.number !== null && results?.head === detail.head && !facet?.problem && !checks.error
      ? results.rows
      : [];
  const chip = statusChip(detail.status);
  const head = detail.head;
  const moved =
    revision !== null && head !== null && !head.startsWith(revision) && !revision.startsWith(head);
  const size = [
    detail.files !== null ? (
      <span key="files" className="hidden text-xs leading-4 text-muted-foreground @sm:inline">
        {plural(detail.files, "file")}
      </span>
    ) : null,
    detail.additions !== null ? (
      <span key="add" className="font-mono text-xs leading-4 text-success-foreground">
        +{detail.additions}
      </span>
    ) : null,
    detail.deletions !== null ? (
      <span key="del" className="font-mono text-xs leading-4 text-destructive-text">
        −{detail.deletions}
      </span>
    ) : null,
  ];
  return (
    <div className="flex min-w-0 items-start gap-2 p-3">
      <BranchGlyph />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex min-w-0 items-center gap-2">
          <StateBadge state={chip.state} label={chip.label} className="h-5 shrink-0 leading-4" />
          <span
            className="min-w-0 truncate text-xs leading-4 text-muted-foreground"
            title={row.repo}
          >
            {row.repo}
          </span>
          {row.number !== null ? (
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
              #{row.number}
            </span>
          ) : null}
          {row.title !== row.branch ? (
            <span
              className="hidden min-w-0 truncate font-mono text-xs leading-4 text-muted-foreground @md:inline"
              title={row.branch}
            >
              {row.branch}
            </span>
          ) : null}
          <span className="ms-auto flex shrink-0 items-center gap-1.5 whitespace-nowrap tabular-nums">
            {size}
          </span>
        </div>
        <div className="flex min-w-0 items-center gap-2">
          <span
            className="min-w-0 flex-1 truncate text-sm leading-5 font-semibold text-foreground"
            title={row.title}
          >
            {row.title}
          </span>
          <ChecksChip rows={checkRows} />
        </div>
        {moved ? (
          <span className="text-xs leading-4 text-muted-foreground" data-testid="sc-card-moved">
            The change moved past this revision ({shortId(revision)}); this is its head now,{" "}
            {shortId(head)}.
          </span>
        ) : null}
        {stale ? (
          <span className="text-xs leading-4 text-muted-foreground" data-testid="sc-card-stale">
            {stale} <RelativeAge active={visible} render={(now) => readAgo(detail.at, now)} />.
          </span>
        ) : null}
      </div>
    </div>
  );
}

/**
 * A merge of this card's pull request started anywhere, while the card has
 * no Merge it of its own to show it: checks still running, or grouped.
 */
function CardMergeProgress({ detail }: { detail: Ready }) {
  const { row } = detail;
  const phase = useMergePhase(row.number === null ? null : { repo: row.repo, number: row.number });
  // Once the card's own read says merged or closed, its chip says so.
  if (phase === "idle" || row.number === null || row.state !== "open") return null;
  return (
    <output
      data-testid="sc-card-merge-progress"
      className="flex min-h-7 items-center gap-1.5 text-xs leading-4 text-muted-foreground"
    >
      <Pending pending={phase === "merging"} icon="Check" />
      {phase === "merging" ? `Merging #${row.number}…` : `Merged #${row.number}`}
    </output>
  );
}

/** "Merge it" on a Change whose pull request is ready: today's merge dialog, pinned to the head shown. */
function CardMerge({ detail }: { detail: Ready }) {
  const submit = useChangeMerge();
  const target = mergeTarget(detail);
  if (!target) return null;
  return (
    <MergeButton
      submit={submit}
      target={target}
      label="Merge it"
      variant="default"
      testId="sc-card-merge"
      className={CARD_ACTION_CLASS}
    />
  );
}

function ReadyCard({
  detail,
  revision,
  threadId,
  visible,
  review,
  grouped,
  thread,
}: {
  detail: Ready;
  revision: string | null;
  threadId: string;
  visible: boolean;
  review: ReviewRead;
  /** On a grouped card, whose Merge all merges it. */
  grouped: boolean;
  /** On a thread's own card: Create PR and Ship to main. */
  thread: ThreadShip | null;
}) {
  const key = detail.row.key;
  const { stable } = review;
  const actions = useReviewActions(key);
  const fix = useFixSelected(key, stable, detail.head, threadId);
  const batch = latestBatch(stable.batches);
  const hasItems = stable.items.length > 0;
  return (
    <div className={CARD} data-testid="sc-card" data-key={key}>
      <CardHeader detail={detail} revision={revision} visible={visible} />
      {review.review ? null : (
        <div className="px-3 pb-2">
          {review.error ? (
            <FindingsError error={review.error} retry={review.refetch} />
          ) : (
            <Skeleton className="h-4 w-48 max-w-full" />
          )}
        </div>
      )}
      {hasItems ? (
        <FindingList
          threadId={threadId}
          changeKey={key}
          stable={stable}
          actions={actions}
          className="border-t border-solid border-border px-3 py-2"
        />
      ) : null}
      {batch?.destination === "agent" ? (
        <div className="flex min-w-0 px-3 pb-1">
          <BatchLine
            changeKey={key}
            batch={batch}
            here={batch.target.kind === "thread" && batch.target.threadId === threadId}
          />
        </div>
      ) : null}
      <div className="flex min-w-0 flex-wrap gap-2 px-3 pt-1 pb-3">
        <OpenReviewButton threadId={threadId} changeKey={key} />
        {thread?.button}
        {!grouped && readyToMerge(detail) ? (
          <CardMerge detail={detail} />
        ) : (
          <CardMergeProgress detail={detail} />
        )}
        {hasItems ? (
          <CompactButton
            size="sm"
            variant="default"
            data-testid="sc-card-fix"
            disabled={fix.count === 0 || fix.pending || detail.head === null}
            onClick={fix.fix}
            className={CARD_ACTION_CLASS}
          >
            {fixLabel(fix)}
          </CompactButton>
        ) : null}
      </div>
      {thread?.sent ? (
        <output className="px-3 pb-3 text-xs leading-4 text-muted-foreground">{thread.sent}</output>
      ) : null}
      {fix.error ? (
        <div className="mx-3 mb-3 flex min-w-0 items-center gap-2">
          <FieldError className="min-w-0 flex-1">{fix.error}</FieldError>
          <CompactButton
            variant="ghost"
            size="icon-xs"
            tone="muted"
            className={COARSE_ICON_TARGET_CLASS}
            aria-label="Dismiss error"
            onClick={fix.dismissError}
          >
            <Icon name="X" className="size-3" aria-hidden />
          </CompactButton>
        </div>
      ) : null}
    </div>
  );
}

export function ChangeCard({
  changeKey,
  revision,
  threadId,
  grouped = false,
  thread = null,
  waiting = false,
}: {
  changeKey: ChangeKey;
  revision: string | null;
  threadId: string;
  grouped?: boolean;
  thread?: ThreadShip | null;
  /** Whether `thread` is still being read. */
  waiting?: boolean;
}) {
  const root = useRef<HTMLDivElement>(null);
  const visible = useSeen(root);
  const keys = useMemo(() => [changeKey], [changeKey]);
  const query = useRpcKeyedQuery({
    contract: sourceControlContract,
    method: "changeDetail",
    keys,
    enabled: visible,
  });
  const detail = query.data?.[changeKey];
  const failure = useCardFailure(query, changeKey, visible);
  const review = useChangeReview(changeKey, visible && detail?.state !== "missing");
  // The card draws once, with everything that sizes it: nothing arrives later to move the messages below.
  const complete =
    detail?.state === "change" &&
    detail.forge.state !== "unread" &&
    (review.review !== undefined || review.error !== null) &&
    !waiting;
  const [drawn, setDrawn] = useState<ChangeKey | null>(null);
  if (complete && drawn !== changeKey) setDrawn(changeKey);
  const loading = <CardSkeleton actions={1 + (thread?.count ?? 0)} />;
  const unread = detail?.state !== "missing" && !complete && drawn !== changeKey;
  let body;
  if (
    !detail ||
    detail.state === "pending" ||
    (unread && detail.state === "change" && detail.forge.state === "unread")
  )
    body = failure ? (
      <FailedNote onRetry={() => void query.refetch()}>
        Couldn't read this change. {failure}
      </FailedNote>
    ) : (
      loading
    );
  else if (detail.state === "missing")
    body = (
      <CardNote testId="sc-card-missing" tone="note">
        <EmptyState
          messageClassName="m-0"
          message={
            detail.problem
              ? describeProblem(detail.problem)
              : "bb doesn't know this change. Its branch may have been deleted."
          }
        />
      </CardNote>
    );
  else if (unread) body = loading;
  else
    body = (
      <ReadyCard
        detail={detail}
        revision={revision}
        threadId={threadId}
        visible={visible}
        review={review}
        grouped={grouped}
        thread={thread}
      />
    );
  return (
    <div ref={root} data-bb-plugin="source-control" className="@container my-2 flex w-full min-w-0">
      {body}
    </div>
  );
}

/** `::source-control{key revision}`, `{changes}` for several, `{pr}` for a pull request, or alone for the thread's own work. */
export function ChangeDirective({ attributes, message }: PluginMessageDirectiveProps) {
  const group = useMemo(() => {
    const entries = parseGroup(attributes);
    return entries?.map((entry) => ({ id: entry.key, entry }));
  }, [attributes]);
  const content = group ? (
    <ChangeGroup items={group} threadId={message.threadId} />
  ) : attributes.key === undefined && attributes.changes === undefined ? (
    <HandWritten attributes={attributes} threadId={message.threadId} />
  ) : (
    <OneChange attributes={attributes} threadId={message.threadId} />
  );
  return <SourceControlTooltips>{content}</SourceControlTooltips>;
}

/**
 * Written by the agent, not returned by the tool: a pull request it names, a
 * checkout or branch it names, else this thread's own work.
 */
function HandWritten({
  attributes,
  threadId,
}: {
  attributes: PluginMessageDirectiveProps["attributes"];
  threadId: string;
}) {
  const { pr } = attributes;
  const targets = useMemo(() => {
    const target = pr === undefined ? null : pullRequestTarget(pr);
    return target ? [target] : null;
  }, [pr]);
  const checkout = useMemo(() => checkoutAttributes(attributes), [attributes]);
  if (targets) return <LegacyCards targets={targets} threadId={threadId} />;
  const problem =
    pr !== undefined
      ? "bb can't show this pull request: its link is not owner/repo#123 or a GitHub URL."
      : checkout && "problem" in checkout
        ? checkout.problem
        : null;
  if (problem) return <InvalidNote>{problem}</InvalidNote>;
  if (checkout && !("problem" in checkout))
    return <CheckoutCard threadId={threadId} path={checkout.path} branch={checkout.branch} />;
  return <ThreadCard threadId={threadId} />;
}

/**
 * A directive bb could not read, said to the reader: one line each, with a
 * glyph, so several in one message stay apart instead of running together.
 */
function InvalidNote({ children }: { children: string }) {
  return (
    <span
      data-bb-plugin="source-control"
      data-testid="sc-card-invalid"
      role="note"
      className="my-1 flex max-w-[576px] min-w-0 items-start gap-1.5 text-xs leading-4 text-muted-foreground"
    >
      <Icon name="AlertCircle" aria-hidden className="mt-px size-3.5 shrink-0" />
      <span className="min-w-0">{children}</span>
    </span>
  );
}

function OneChange({
  attributes,
  threadId,
}: {
  attributes: PluginMessageDirectiveProps["attributes"];
  threadId: string;
}) {
  const parsed = parseDirective(attributes);
  if (!parsed) return <InvalidNote>bb can't show this change: its link is incomplete.</InvalidNote>;
  return (
    <OwnChangeCard
      key={parsed.key}
      changeKey={parsed.key}
      revision={parsed.revision}
      threadId={threadId}
    />
  );
}
