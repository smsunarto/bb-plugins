/**
 * The review page (board A): the selected Change's header and its tabs. Its
 * stack, checks and review sit beside it in bb's right sidebar (`details.tsx`),
 * or fold out under the header in a thread's side panel. With no Change
 * selected, it shows the review queue at every width.
 *
 * Everything below `ReviewPage` is keyed by ChangeKey, so local state (open
 * files, menus, write outcomes) belongs to one Change, and a late answer for
 * another Change can only land in that Change's cache entries.
 */
import {
  experimental_useRpcKeyedQuery as useRpcKeyedQuery,
  experimental_useRpcMutation as useRpcMutation,
  experimental_useRpcQuery as useRpcQuery,
  UrlLink,
} from "@get-bb/plugin-sdk/app";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { describeProblem, readAgo, type ForgeAction } from "../../core/change.ts";
import { readingOrder } from "../../core/guide.ts";
import type { ChangeKey } from "../../core/ids.ts";
import {
  parseReviewPath,
  type ChangeDetail,
  type ReviewLocation,
  type ReviewTab,
} from "../../core/review.ts";
import { walkableStackBranches } from "../../core/stack-summary.ts";
import { sourceControlContract } from "../../contract/rpc.ts";
import { Confirm } from "../branch-actions.tsx";
import { useConnectionLost } from "../surface-active.ts";
import { cx } from "../format.ts";
import { ChangeGuideContext, useGuide, useOpenGuide } from "../guide-data.ts";
import { MergeButton, mergeTarget, useChangeMerge } from "../merge.tsx";
import { ChangeReviewContext, useChangeReview } from "../review-data.ts";
import { SendControls, useSendControls } from "../send.tsx";
import { CopyBranch } from "../copy-value.tsx";
import { PullRequestStateMenu, useForgeActionOutcome, type DraftOutcome } from "../status.tsx";
import { Badge } from "@bb-plugins/ui/badge";
import { Button, CompactButton } from "@bb-plugins/ui/button";
import { Separator } from "@bb-plugins/ui/separator";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@bb-plugins/ui/tabs";
import {
  COARSE_TARGET_CLASS,
  OpenOnGitHub,
  Pending,
  REVIEW_TARGET,
  RelativeAge,
  RetryButton,
  TEXT_LINK,
} from "../ui.tsx";
import { ReviewQueue, useQueuePlace } from "./review-queue.tsx";
import { CommitsView } from "./commits-view.tsx";
import {
  ConversationView,
  DescriptionSkeleton,
  PullRequestDescription,
} from "./conversation-view.tsx";
import { usePullRequestRead, type PullRequestRead } from "./pull-request-read.ts";
import { FileRowsSkeleton, PatchesProblem } from "../file-cards.tsx";
import { PrImagesContext } from "../pr-markdown.tsx";
import { FileWorkspace } from "./file-navigation.tsx";
import { FilesView, useFilesRead, WrapContext } from "./files-view.tsx";
import { GuidedView, ProgressSkeleton, ViewedProgress } from "./guided-view.tsx";
import { ReviewBar, ReviewScroller } from "./review-bar.tsx";
import {
  DIFF_WRAP,
  PHONE,
  TWO_PANE,
  WIDE,
  useGo,
  useIsPage,
  useKeyedFailure,
  useReadAgain,
  useRefreshFailure,
  useWidth,
  type Go,
} from "./hooks.ts";
import { AskHost } from "./ask-panel.tsx";
import { ArrowRight, StackIcon, StateIcon } from "./icons.tsx";
import { ChangeDetails, ReviewSignals, type DetailsFold } from "./details.tsx";
import { stackRead } from "./rail.tsx";
import { FocusContext, pageFocus, ReviewFocus } from "./review-focus.ts";
import { StackOverview } from "./stack-overview.tsx";
import { useScopePinned, useStackOverviewScope } from "./bulk-bar.tsx";
import { StackStepper, StackStepperPlaceholder } from "./stack-stepper.tsx";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@bb-plugins/ui/empty";
import { EmptyState } from "@bb-plugins/ui/empty-state";

type Ready = Extract<ChangeDetail, { state: "change" }>;

/** One left edge for the header, the tabs and each tab's content, at every width. */
const PAD = "px-3 @lg:px-4 @3xl:px-6";

// ── Status menu ────────────────────────────────────────────────────────

function outcomeText(outcome: DraftOutcome, head: string | null): string | null {
  if (!outcome || outcome.head !== head) return null;
  const { result } = outcome;
  if (result.status === "conflict") return result.detail;
  if (result.status === "failed")
    return "detail" in result.problem ? result.problem.detail : describeProblem(result.problem);
  return null;
}

/**
 * Mark ready, Convert to draft, or Close, only while the pull request is
 * still at the head the reader sees. Close is offered on the reader's own
 * pull requests, as Convert to draft is.
 */
function useStateActions(detail: Ready) {
  const mutation = useRpcMutation({ contract: sourceControlContract, method: "changeForgeAction" });
  const { outcome, run: runForge } = useForgeActionOutcome(mutation.mutate);
  // Close asks once more first, as Close on the Changes tab and in a bulk selection do.
  const [asking, setAsking] = useState<string | null>(null);
  const { row, head } = detail;
  const pending = mutation.pendingInputs.some((input) => input.key === row.key);
  const live = row.number !== null && head !== null;
  const canToggle =
    live && ((row.state === "draft" && detail.canMarkReady) || (row.state === "open" && row.mine));
  const canClose = live && row.mine && (row.state === "draft" || row.state === "open");
  return useMemo(() => {
    const run = (action: ForgeAction) => () => {
      void runForge(head!, {
        key: row.key,
        action,
        expected: { number: row.number!, head: head! },
      });
    };
    const close = run({ kind: "close" });
    return {
      toggle: canToggle ? run({ kind: "setDraft", draft: row.state !== "draft" }) : null,
      close: canClose ? () => setAsking(head) : null,
      /** Close is waiting on the reader's answer, at the head it was asked at. */
      asking: canClose && asking !== null && asking === head,
      confirmClose: () => {
        setAsking(null);
        close();
      },
      cancelClose: () => setAsking(null),
      number: row.number,
      pending,
      message: outcomeText(outcome, head),
    };
  }, [
    canToggle,
    canClose,
    row.key,
    row.state,
    row.number,
    head,
    pending,
    outcome,
    asking,
    runForge,
  ]);
}

// ── Header ─────────────────────────────────────────────────────────────

/** Merge for an open pull request, at the head and base the header shows. */
function PageMerge({ detail, compact }: { detail: Ready; compact?: boolean }) {
  const submit = useChangeMerge();
  const target = mergeTarget(detail);
  if (!target) return null;
  return (
    <MergeButton
      submit={submit}
      target={target}
      size={compact ? "sm" : "default"}
      className="pointer-coarse:min-h-11"
      label="Merge"
    />
  );
}

/** Shared GitHub external link button for desktop and phone headers. */
function HeaderGitHubLink({ row, compact }: { row: Ready["row"]; compact?: boolean }) {
  if (!row.url) return null;
  return (
    <OpenOnGitHub
      href={row.url}
      label={row.number !== null ? `Open #${row.number} in GitHub` : "Open in GitHub"}
      compact={compact}
      className="pointer-coarse:size-11"
    />
  );
}

/**
 * The pull request's number, leading the title in the title's own type. On a
 * phone it doubles as the link to GitHub, leaving the row to the title.
 */
function PrNumber({ number, href }: { number: number | null; href: string | null }) {
  if (number === null) return null;
  const look = "shrink-0 font-normal text-muted-foreground tabular-nums";
  if (!href) return <span className={look}>#{number}</span>;
  const label = `Open #${number} in GitHub`;
  return (
    <UrlLink
      href={href}
      title={label}
      aria-label={label}
      className={cx("inline-flex items-center hover:text-foreground", look, REVIEW_TARGET)}
    >
      #{number}
    </UrlLink>
  );
}

/** Shared state-action feedback and stale-read notice for desktop and phone headers. */
function HeaderNotices({
  detail,
  draft,
  className,
}: {
  detail: Ready;
  draft: ReturnType<typeof useStateActions>;
  className?: string;
}) {
  return (
    <>
      {draft.asking ? (
        <div className={className} data-testid="sc-close-confirm">
          <Confirm
            tone="destructive"
            prompt={`Close #${draft.number} without merging? It can be reopened on GitHub.`}
            label="Close pull request"
            pending={draft.pending}
            onConfirm={draft.confirmClose}
            onCancel={draft.cancelClose}
          />
        </div>
      ) : null}
      {draft.message ? (
        <output className={cx("text-xs leading-4 text-warning", className)}>{draft.message}</output>
      ) : null}
      {detail.problem ? (
        <span
          className={cx("text-xs leading-4 text-muted-foreground", className)}
          data-testid="sc-review-stale"
        >
          {describeProblem(detail.problem)} This is what bb last read.{" "}
          <RelativeAge render={(now) => readAgo(detail.at, now)} />.
        </span>
      ) : null}
    </>
  );
}

/**
 * A branch named by its checkout's path that a thread works in now: the
 * branch's one review is the listed Change's, where its guide and runs go.
 */
function HandedOver({ listed, className }: { listed: ChangeKey | undefined; className?: string }) {
  const go = useGo();
  if (!listed) return null;
  return (
    <span
      data-testid="sc-review-handed-over"
      className={cx(
        "flex flex-wrap items-center gap-x-2 text-xs leading-4 text-muted-foreground",
        className,
      )}
    >
      <span>A thread works in this checkout now, so this branch's review is the thread's.</span>
      <Button
        variant="link"
        size="sm"
        className={cx(TEXT_LINK, "font-medium text-foreground", COARSE_TARGET_CLASS)}
        data-testid="sc-review-open-listed"
        onClick={() => go({ key: listed })}
      >
        Open its review
      </Button>
    </span>
  );
}

function DiffTotals({ additions, deletions }: Pick<Ready, "additions" | "deletions">) {
  if (additions === null && deletions === null) return null;
  return (
    <span className="flex shrink-0 items-baseline gap-1.5 font-mono tabular-nums">
      {additions === null ? null : (
        <span className="text-success-foreground">+{additions.toLocaleString()}</span>
      )}
      {deletions === null ? null : (
        <span className="text-destructive-text">−{deletions.toLocaleString()}</span>
      )}
    </span>
  );
}

function BranchMetadata({ detail }: { detail: Ready }) {
  const { row } = detail;
  const page = useIsPage();
  const stackMeta = useMemo(() => {
    if (detail.stack && detail.stack.length >= 2 && walkableStackBranches(detail.stack).length > 0)
      return null;
    return row.stack && row.stack.size > 1 ? row.stack : null;
  }, [detail.stack, row.stack]);
  const titleIsBranch = row.title === row.branch;

  return (
    <>
      {page ? null : (
        <span className="max-w-1/3 min-w-0 truncate" title={row.repo}>
          {row.repo}
        </span>
      )}
      {titleIsBranch ? null : (
        <>
          {page ? null : <span aria-hidden>·</span>}
          <CopyBranch branch={row.branch} className="font-mono" />
        </>
      )}
      {row.baseRef ? (
        <>
          {titleIsBranch ? <span className="shrink-0">into</span> : <ArrowRight />}
          <span className="max-w-1/4 shrink-0 truncate font-mono" title={row.baseRef}>
            {row.number === null ? row.baseRef.replace(/^origin\//, "") : row.baseRef}
          </span>
        </>
      ) : null}
      {stackMeta ? (
        <span className="flex shrink-0 items-center gap-1 whitespace-nowrap">
          <StackIcon /> {stackMeta.position} of {stackMeta.size}
        </span>
      ) : null}
      <DiffTotals additions={detail.additions} deletions={detail.deletions} />
    </>
  );
}

/** The pill's 44px of touch height, drawn by nothing: its row is as tall, so it covers no neighbour. */
const PILL_TARGET =
  "relative max-md:after:absolute max-md:after:inset-x-0 max-md:after:-inset-y-2.5 pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-inset-y-2.5";

/** The title's own type, which the pull request's number shares. */
const TITLE = "font-semibold tracking-[-0.01em]";

/** The viewed progress, its place held while GitHub has not said whether there is a revision to read. */
function PageProgress({
  detail: { row, revision },
  pr,
  compact,
}: {
  detail: Ready;
  pr: PullRequestRead;
  compact: boolean;
}) {
  if (revision) return <ViewedProgress changeKey={row.key} revision={revision} compact={compact} />;
  return pr.state === "unread" ? <ProgressSkeleton compact={compact} /> : null;
}

/** The same header and controls survive a panel resize, including a pending confirmation. */
function Header({
  detail,
  pr,
  phone,
  fold,
}: {
  detail: Ready;
  pr: PullRequestRead;
  phone: boolean;
  fold: DetailsFold | null;
}) {
  const { row } = detail;
  const draft = useStateActions(detail);
  const titleIsBranch = row.title === row.branch;
  const signals = <ReviewSignals detail={detail} fold={fold} phone={phone} />;
  // It stands before the number and title; with no pull request the title starts the line.
  const state = (
    <PullRequestStateMenu
      label={detail.status.label}
      icon={<StateIcon state={row.state} size={11} />}
      isDraft={row.state === "draft"}
      pending={draft.pending}
      onToggle={draft.toggle}
      onClose={draft.close}
      testId="sc-review-state"
      triggerClassName={PILL_TARGET}
    />
  );
  return (
    <header
      data-testid={phone ? "sc-phone-header" : "sc-review-header"}
      className={cx("flex min-w-0 shrink-0 flex-col", PAD, phone ? "py-1" : "gap-1.5 pt-3 pb-2")}
    >
      <div className="flex min-w-0 items-center gap-2">
        {row.number === null ? null : state}
        <div
          className={cx(
            "flex min-w-0 flex-1 items-center gap-1.5",
            TITLE,
            phone
              ? "text-[15px] leading-5"
              : "text-[18px] leading-6 @5xl:text-[20px] @5xl:leading-7",
          )}
        >
          <PrNumber number={row.number} href={phone ? row.url : null} />
          <h1
            className={cx(
              "m-0 min-w-0 [font:inherit] text-foreground",
              titleIsBranch ? "flex" : "truncate",
            )}
            data-testid="sc-review-title"
            title={titleIsBranch ? undefined : row.title}
          >
            {titleIsBranch ? <CopyBranch branch={row.branch} /> : row.title}
          </h1>
        </div>
        {phone ? null : (
          <div className="flex shrink-0 items-center gap-1.5">
            <HeaderGitHubLink row={row} />
            <PageMerge detail={detail} />
            {row.state === "draft" && draft.toggle ? (
              <Button
                size="sm"
                variant="outline"
                data-testid="sc-mark-ready"
                className="h-8 font-medium pointer-coarse:min-h-11"
                disabled={draft.pending}
                onClick={draft.toggle}
              >
                <Pending pending={draft.pending} />
                Mark ready for review
              </Button>
            ) : null}
          </div>
        )}
      </div>
      <div className="flex min-w-0 items-center gap-2 text-xs leading-4 text-muted-foreground">
        {row.number === null ? state : null}
        {phone ? (
          <>
            {titleIsBranch ? null : (
              // Takes what the rest leaves it, and never less than a finger's width.
              <span className="flex min-w-11 flex-1 basis-0">
                <CopyBranch branch={row.branch} className="font-mono" />
              </span>
            )}
            <span className="ms-auto flex min-w-0 items-center justify-end">{signals}</span>
            <PageProgress detail={detail} pr={pr} compact />
            {row.number === null ? <HeaderGitHubLink row={row} compact /> : null}
            <PageMerge detail={detail} compact />
          </>
        ) : (
          <>
            <BranchMetadata detail={detail} />
            <span className="ms-auto -me-2 flex max-w-3/5 shrink-0 items-center justify-end">
              {signals}
            </span>
          </>
        )}
      </div>
      <HeaderNotices detail={detail} draft={draft} />
      <HandedOver listed={detail.listed} />
    </header>
  );
}

function ReviewTabs({
  location,
  files,
  stackCount,
  go,
  children,
}: {
  location: ReviewLocation & { key: ChangeKey };
  files: number | null;
  stackCount: number;
  go: Go;
  /** The review controls at the row's end (board A). */
  children?: ReactNode;
}) {
  // A bulk run or outcome on the Stack tab keeps the tab reachable after its stack folds.
  const stackPinned = useScopePinned(useStackOverviewScope(location.key));
  const hasStack = stackCount >= 2;
  const tabs: { id: ReviewTab; label: string; count: number | null }[] = [
    { id: "overview", label: "Overview", count: null },
    { id: "files", label: "Files", count: files },
    { id: "commits", label: "Commits", count: null },
    { id: "conversation", label: "Conversation", count: null },
    ...(hasStack || stackPinned
      ? [{ id: "stack" as const, label: "Stack", count: hasStack ? stackCount : null }]
      : []),
  ];
  return (
    <Tabs
      value={location.tab}
      // Arrow keys move focus along the tabs; Enter or a click opens one.
      activationMode="manual"
      onValueChange={(tab) => go({ key: location.key, tab: tab as ReviewTab })}
      className={cx(
        // Wrapping in reverse keeps the tabs on the bottom line, against their border.
        "flex shrink-0 flex-row flex-wrap-reverse items-end gap-x-3 border-b border-solid border-border-hairline",
        PAD,
      )}
    >
      <TabsList
        aria-label="Review"
        // Let labels use the strip before allocating space for counts. At extreme
        // text sizes keep the overflow scrollable for the full touch targets.
        className="-mb-px h-auto max-w-full justify-start gap-4 overflow-x-auto @4xl:gap-6 rounded-none bg-transparent p-0 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden @max-md:w-full @max-md:justify-between @max-md:gap-2"
      >
        {tabs.map((tab) => (
          <TabsTrigger
            key={tab.id}
            value={tab.id}
            data-testid={`sc-tab-${tab.id}`}
            // Each tab keeps its label's width and the list scrolls: a finger's 44px minimum
            // would otherwise stand in for that width and let a label run into the next.
            className="flex-none cursor-pointer gap-1.5 rounded-none border-b-2 border-solid border-b-transparent px-0 py-2 text-[13px] max-md:min-w-11 max-md:min-h-11 pointer-coarse:min-w-11 pointer-coarse:min-h-11 leading-5 font-normal hover:text-foreground data-[state=active]:border-b-foreground data-[state=active]:bg-transparent data-[state=active]:font-semibold data-[state=active]:shadow-none"
          >
            {tab.id === "conversation" ? (
              <>
                <span className="@max-[350px]:sr-only">{tab.label}</span>
                <span aria-hidden className="hidden @max-[350px]:inline">
                  Activity
                </span>
              </>
            ) : (
              tab.label
            )}
            {tab.count !== null ? (
              <Badge
                variant="count"
                className={hasStack || stackPinned ? "@max-md:hidden" : "@max-[350px]:hidden"}
              >
                {tab.count}
              </Badge>
            ) : null}
          </TabsTrigger>
        ))}
      </TabsList>
      {children}
    </Tabs>
  );
}

// ── States ─────────────────────────────────────────────────────────────

/** The review before it is read, with the stack bar's row while stepping along a stack; `title` is what is known of it already. */
export function HeaderSkeleton({ stacked = false, title }: { stacked?: boolean; title?: string }) {
  return (
    <div
      aria-busy="true"
      aria-label="Reading this change"
      data-testid="sc-review-loading"
      className="flex flex-col"
    >
      {stacked ? <StackStepperPlaceholder /> : null}
      <div className={cx("flex flex-col gap-2 pt-3 pb-2", PAD)}>
        {title ? (
          <h1
            className={cx("m-0 truncate text-[18px] leading-8 text-foreground", TITLE)}
            title={title}
            translate="no"
          >
            {title}
          </h1>
        ) : (
          <Skeleton className="h-8 w-96 max-w-full" />
        )}
        <div className="flex items-center gap-2">
          <Skeleton className="h-6 w-16 rounded-full" />
          <Skeleton className="h-3 w-72 max-w-full" />
        </div>
      </div>
      <div
        className={cx(
          "flex h-10 items-center gap-6 border-b border-solid border-border-hairline",
          PAD,
        )}
      >
        <Skeleton className="h-4 w-12" />
        <Skeleton className="h-4 w-16" />
      </div>
    </div>
  );
}

function Missing({
  changeKey,
  problem,
}: {
  changeKey: ChangeKey;
  problem: Extract<ChangeDetail, { state: "missing" }>["problem"];
}) {
  // Try again reads the Change's checkout and pull request now; the answer arrives as a new read.
  const refresh = useRpcMutation({ contract: sourceControlContract, method: "refreshChange" });
  return (
    <Empty size="sm" data-testid="sc-review-missing" role="alert">
      <EmptyHeader>
        {/* EmptyTitle is a div: the h1 keeps the page's heading. */}
        <EmptyTitle>
          <h1 className="m-0 [font:inherit]">bb doesn't know this change</h1>
        </EmptyTitle>
        <EmptyDescription>
          {problem
            ? describeProblem(problem)
            : "No checkout or pull request bb can read has this branch. It may have been deleted, or the link may be from another bb."}
        </EmptyDescription>
      </EmptyHeader>
      {problem ? (
        <EmptyContent>
          <CompactButton
            size="sm"
            variant="outline"
            className={COARSE_TARGET_CLASS}
            data-testid="sc-review-missing-retry"
            disabled={refresh.isPending}
            onClick={() => void refresh.mutate({ key: changeKey }).catch(() => undefined)}
          >
            <Pending pending={refresh.isPending} />
            Try again
          </CompactButton>
        </EmptyContent>
      ) : null}
    </Empty>
  );
}

// ── The selected Change ────────────────────────────────────────────────

type Here = ReviewLocation & { key: ChangeKey };

function RevisionState({ detail, pr }: { detail: Ready; pr: PullRequestRead }) {
  if (pr.state === "unread") return <FileRowsSkeleton rows={6} label="Loading files…" />;
  if (pr.state === "failed")
    return (
      <PatchesProblem
        text={`${describeProblem(pr.problem)} Files appear once bb can read them.`}
        onRetry={pr.retry}
      />
    );
  return (
    <EmptyState
      messageClassName="m-0"
      message={
        detail.problem
          ? `${describeProblem(detail.problem)} Files appear once bb can read them.`
          : "Files appear once bb has read this change's head and base."
      }
    />
  );
}

function MissingRevision({
  tab,
  detail,
  pr,
  bar,
  description,
}: {
  tab: ReviewTab;
  detail: Ready;
  pr: PullRequestRead;
  bar: ReactNode;
  description: ReactNode;
}) {
  // The files' toolbar keeps its row, so what loads under it stays in place.
  return (
    <FileWorkspace navigation={pr.state === "unread" && tab !== "commits" ? "loading" : null}>
      <ReviewScroller
        bar={bar}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        contentClassName={cx("flex flex-col gap-4 pt-4", PAD)}
      >
        {description}
        <div data-testid="sc-no-revision">
          <RevisionState detail={detail} pr={pr} />
        </div>
      </ReviewScroller>
    </FileWorkspace>
  );
}

/** The Overview's description, held while GitHub has not said whether there is a pull request. */
function descriptionOf(key: ChangeKey, pr: PullRequestRead): ReactNode {
  if (pr.state === "unread") return <DescriptionSkeleton />;
  return pr.state === "read" ? <PullRequestDescription changeKey={key} /> : null;
}

/** The tab's body: no files before a revision is known, else the tab's own view. */
function TabBody({
  location,
  detail,
  pr,
  stack: { stackSummary, again, lastContentTab },
  go,
  showNav,
  phone,
  bar,
  onPath,
  onCommit,
}: {
  location: Here;
  detail: Ready;
  pr: PullRequestRead;
  stack: ReturnType<typeof useReviewStack>;
  go: Go;
  /** Wide enough to show the file tree or commit list alongside the diff column. */
  showNav: boolean;
  phone: boolean;
  /** The phone's bottom-bar send controls, or null. */
  bar: ReactNode;
  onPath: (path: string) => void;
  onCommit: (commit: string) => void;
}) {
  const { key, tab } = location;
  const { revision } = detail;
  // A bulk action's question, run or outcome keeps the Stack tab up after its stack folds.
  const overviewPinned = useScopePinned(useStackOverviewScope(key));
  const hasStack = Boolean(detail.stack && detail.stack.length >= 2);
  const floatingBar =
    bar && tab !== "overview" ? (
      <PhoneBar changeKey={key} revision={revision}>
        {bar}
      </PhoneBar>
    ) : null;
  const description = tab === "overview" ? descriptionOf(key, pr) : null;
  if (tab === "conversation") return <ConversationView changeKey={key} pr={pr} bar={floatingBar} />;
  const stackSelected = tab === "stack" && (hasStack || overviewPinned);
  // Without a revision we can still show the stack, but only the Stack tab owns bulk actions.
  if (stackSelected || (!revision && hasStack))
    return (
      <StackOverview
        detail={detail}
        summary={stackSummary}
        {...again}
        targetTab={lastContentTab}
        go={go}
        selectable={stackSelected}
        bar={floatingBar}
      />
    );
  if (!revision) {
    return (
      <MissingRevision
        tab={tab}
        detail={detail}
        pr={pr}
        bar={floatingBar}
        description={description}
      />
    );
  }
  if (tab === "overview")
    return (
      <GuidedView
        changeKey={key}
        revision={revision}
        path={location.path}
        line={location.line}
        onPath={onPath}
        description={description}
        phone={phone}
        bar={bar}
        pr={pr}
      />
    );
  if (tab === "commits")
    return (
      <CommitsView
        changeKey={key}
        revision={revision}
        commit={location.commit}
        path={location.path}
        line={location.line}
        url={detail.row.url}
        bar={floatingBar}
        wide={showNav}
        onCommit={onCommit}
        onPath={onPath}
      />
    );
  return (
    <FilesView
      changeKey={key}
      revision={revision}
      path={location.path}
      line={location.line}
      onPath={onPath}
      bar={floatingBar}
      showTree={showNav}
      annotate
      pr={pr}
    />
  );
}

/** The tab row's end: viewed progress on the file tabs, then the send controls. A phone has both elsewhere. */
function TabControls({
  location,
  detail,
  pr,
  send,
  compact,
}: {
  compact: boolean;
  location: Here;
  detail: Ready;
  pr: PullRequestRead;
  send: ReactNode;
}) {
  return (
    <div className="ms-auto flex min-w-0 flex-wrap items-center justify-end gap-2 pb-1 @4xl:gap-3 @4xl:pb-0">
      {location.tab === "overview" || location.tab === "files" ? (
        <PageProgress detail={detail} pr={pr} compact={compact} />
      ) : null}
      <Separator orientation="vertical" className="h-4 self-center first:hidden" />
      {send}
    </div>
  );
}

const NO_ORDER: ReadonlyMap<string, number> = new Map();

/** The phone's review bar off the guide: items step in the Files tab's order once a revision is known. */
function PhoneBar({
  changeKey,
  revision,
  children,
}: {
  changeKey: ChangeKey;
  revision: Ready["revision"];
  children: ReactNode;
}) {
  if (!revision)
    return (
      <ReviewBar changeKey={changeKey} order={NO_ORDER}>
        {children}
      </ReviewBar>
    );
  return (
    <OrderedBar changeKey={changeKey} revision={revision}>
      {children}
    </OrderedBar>
  );
}

function OrderedBar({
  changeKey,
  revision,
  children,
}: {
  changeKey: ChangeKey;
  revision: NonNullable<Ready["revision"]>;
  children: ReactNode;
}) {
  const files = useFilesRead(changeKey, revision, true).answer?.files;
  const order = useMemo(
    () =>
      files ? new Map(readingOrder(files).map((file, index) => [file.path, index])) : NO_ORDER,
    [files],
  );
  return (
    <ReviewBar changeKey={changeKey} order={order}>
      {children}
    </ReviewBar>
  );
}

/** Joins stack members' keys into one value, so an unchanged stack sets no state. */
const STACK_KEYS_SEPARATOR = "\n";

/** Tells the frame the stack this Change's bar walks, for the loading page of a step along it. */
function useReportStack(detail: Ready, onStack: (keys: string) => void): void {
  const keys =
    detail.stack && detail.stack.length >= 2
      ? detail.stack.map((each) => each.key).join(STACK_KEYS_SEPARATOR)
      : "";
  useEffect(() => onStack(keys), [keys, onStack]);
}

function useReviewStack(detail: Ready, tab: ReviewTab, onStack: StackHint["onStack"]) {
  const { key } = detail.row;
  const hasStack = Boolean(detail.stack && detail.stack.length >= 2);
  useReportStack(detail, onStack);
  const stackSummaryQuery = useRpcQuery({
    contract: sourceControlContract,
    method: "stackSummary",
    input: { key },
    enabled: hasStack,
  });
  const stackSummary = hasStack ? stackRead(stackSummaryQuery) : null;
  const stackCount = useMemo(
    () =>
      detail.stack && detail.stack.length >= 2 ? walkableStackBranches(detail.stack).length : 0,
    [detail.stack],
  );
  const [lastContentTab, setLastContentTab] = useState<Exclude<ReviewTab, "stack">>(() =>
    tab === "stack" ? "files" : tab,
  );
  if (tab !== "stack" && tab !== lastContentTab) {
    setLastContentTab(tab);
  }
  return {
    hasStack,
    stackSummary,
    again: useReadAgain(
      useMemo(() => [key], [key]),
      stackSummaryQuery.refetch,
    ),
    stackCount,
    lastContentTab,
  };
}

function useReviewLayout(width: number, treeShows: boolean) {
  const showNav = width >= TWO_PANE;
  // Estimate the diff column's width as the fallback before DiffColumn's own ResizeObserver reports.
  const estimatedDiffWidth = width - (showNav && treeShows ? 272 : 0);
  return {
    compact: width < WIDE,
    showNav,
    phone: width < PHONE,
    wrap: estimatedDiffWidth < DIFF_WRAP,
  };
}

/** On the page bb's sidebar holds the details; a thread's side panel folds them out in place. */
function useDetailsFold(): DetailsFold | null {
  const page = useIsPage();
  const [open, setOpen] = useState(false);
  return page ? null : { open, toggle: () => setOpen((now) => !now), close: () => setOpen(false) };
}

function ReviewReady({
  location,
  detail,
  width,
  focus,
  sendControls,
  onStack,
}: {
  location: Here;
  detail: Ready;
  width: number;
  focus: ReviewFocus;
  sendControls: ReturnType<typeof useSendControls>;
  onStack: (keys: string) => void;
}) {
  const { key } = location;
  const go = useGo();
  const { compact, showNav, phone, wrap } = useReviewLayout(
    width,
    location.tab === "files" || location.tab === "commits",
  );
  const fold = useDetailsFold();
  const pr = usePullRequestRead(detail);
  const stack = useReviewStack(detail, location.tab, onStack);
  const { hasStack, stackSummary, stackCount, lastContentTab } = stack;
  const onOverview = useCallback(() => go({ key, tab: "stack" }, { inPlace: true }), [go, key]);
  const onPath = useCallback(
    (path: string) =>
      go({ key, tab: location.tab, commit: location.commit, path }, { replace: true }),
    [go, key, location.tab, location.commit],
  );
  const onCommit = useCallback((commit: string) => go({ key, tab: "commits", commit }), [go, key]);
  const send = (
    <SendControls
      controls={sendControls}
      isDraft={detail.row.state === "draft"}
      size={width < 880 ? "bar" : "row"}
    />
  );
  return (
    <FocusContext.Provider value={focus}>
      <WrapContext.Provider value={wrap}>
        {/* The stack's walk leads the page, above the Change it steps through, on every tab. */}
        {hasStack ? (
          <StackStepper
            detail={detail}
            summary={stackSummary}
            activeTab={location.tab}
            lastContentTab={lastContentTab}
            go={go}
          />
        ) : null}
        <Header detail={detail} pr={pr} phone={phone} fold={fold} />
        {fold?.open ? (
          <aside
            aria-label="Checks and review"
            className={cx(
              "flex max-h-[60%] min-h-0 shrink-0 flex-col gap-5 overflow-y-auto overscroll-contain border-y border-solid border-border-hairline bg-surface-recessed py-4 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
              PAD,
            )}
          >
            <ChangeDetails
              detail={detail}
              summary={stackSummary}
              go={go}
              onOverview={hasStack ? onOverview : undefined}
              onReveal={fold.close}
            />
          </aside>
        ) : null}
        <ReviewTabs location={location} files={detail.files} stackCount={stackCount} go={go}>
          {phone ? null : (
            <TabControls
              location={location}
              detail={detail}
              pr={pr}
              send={send}
              compact={compact}
            />
          )}
        </ReviewTabs>
        <div className="flex min-h-0 min-w-0 flex-1">
          <PrImagesContext value={location.key}>
            <TabBody
              location={location}
              detail={detail}
              pr={pr}
              stack={stack}
              go={go}
              showNav={showNav}
              phone={phone}
              bar={phone ? send : null}
              onPath={onPath}
              onCommit={onCommit}
            />
          </PrImagesContext>
        </div>
      </WrapContext.Provider>
    </FocusContext.Provider>
  );
}

type StackHint = {
  /**
   * The stack the last Change drawn walks, its keys joined. A Change in it,
   * as a step from the bar opens, keeps the bar's row while it is read.
   */
  stackKeys: string;
  onStack: (keys: string) => void;
};

/**
 * Keep the reader's place and drafts mounted during a connection interruption.
 * A page still opening its first connection has lost nothing, and says nothing.
 */
function ReadNotice({
  at,
  error,
  retrying = false,
  retry,
}: {
  at?: number;
  error?: string | null;
  retrying?: boolean;
  retry?: () => void;
}) {
  const lost = useConnectionLost();
  if (!lost && !error) return null;
  const label = lost ? "Reconnecting to bb…" : "Couldn’t refresh this change.";
  return (
    <div
      data-testid="sc-review-connection"
      className={cx(
        "flex min-w-0 shrink-0 items-center gap-2 bg-surface-recessed py-1.5 text-xs leading-4 text-muted-foreground",
        PAD,
      )}
    >
      <output title={error ?? label} className="min-w-0 truncate">
        {label}
      </output>
      {at !== undefined ? (
        <span className="shrink-0 whitespace-nowrap">
          <RelativeAge render={(now) => readAgo(at, now)} />
        </span>
      ) : null}
      {retry && !lost ? <RetryButton onClick={retry} pending={retrying} /> : null}
    </div>
  );
}

function Review({ location, width, hint }: { location: Here; width: number; hint: StackHint }) {
  const { key } = location;
  const reviewRead = useChangeReview(key);
  const guideRead = useGuide(key);
  const sharedReview = useMemo(() => ({ key, read: reviewRead }), [key, reviewRead]);
  const sharedGuide = useMemo(() => ({ key, read: guideRead }), [key, guideRead]);
  return (
    <ChangeReviewContext.Provider value={sharedReview}>
      <ChangeGuideContext.Provider value={sharedGuide}>
        <ReviewBody location={location} width={width} hint={hint} />
      </ChangeGuideContext.Provider>
    </ChangeReviewContext.Provider>
  );
}

function ReviewBody({ location, width, hint }: { location: Here; width: number; hint: StackHint }) {
  const { key } = location;
  const keys = useMemo(() => [key], [key]);
  const query = useRpcKeyedQuery({
    contract: sourceControlContract,
    method: "changeDetail",
    keys,
  });
  const detail = query.data?.[key];
  const failure = useKeyedFailure(query, key);
  const stalled = useRefreshFailure(query, key);
  const go = useGo();
  // One per Change (this component is keyed by it): a pick in the details, and the diff that shows
  // it. The page's tab in bb's sidebar reads the same one from outside this tree.
  const page = useIsPage();
  const [focus] = useState(() => (page ? pageFocus(key) : new ReviewFocus()));
  const ready = detail?.state === "change" ? detail : null;
  const sendControls = useSendControls(key, ready?.row.number ?? null, ready?.head ?? null);
  // The page's ask for a guide run: once per mount, and again at a new head only for a
  // Change left with no run. The server starts only a branch's first run, when a thread
  // arrives at an open path review's checkout.
  // A Change with no files is the server's to settle: its count here may be the pull request's.
  useOpenGuide(key, ready?.revision?.head ?? null);
  useLayoutEffect(
    () => focus.onDetached((item) => go({ key, tab: "files", path: item.anchor.path })),
    [focus, go, key],
  );
  if (!detail || detail.state === "pending") {
    if (failure)
      return (
        <Empty size="sm" role="alert">
          <EmptyHeader>
            <EmptyDescription>Couldn't read this change. {failure}</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <CompactButton
              size="sm"
              variant="outline"
              className={COARSE_TARGET_CLASS}
              onClick={() => void query.refetch()}
            >
              Try again
            </CompactButton>
          </EmptyContent>
        </Empty>
      );
    return <HeaderSkeleton stacked={hint.stackKeys.split(STACK_KEYS_SEPARATOR).includes(key)} />;
  }
  if (detail.state === "missing") return <Missing changeKey={key} problem={detail.problem} />;
  return (
    <>
      <ReadNotice
        at={detail.at}
        error={stalled}
        retrying={query.isFetching}
        retry={() => void query.refetch()}
      />
      <ReviewReady
        location={location}
        detail={detail}
        width={width}
        focus={focus}
        sendControls={sendControls}
        onStack={hint.onStack}
      />
    </>
  );
}

export function ReviewPage({ subPath }: { subPath: string }) {
  const location = useMemo(() => parseReviewPath(subPath), [subPath]);
  return <ReviewView location={location} />;
}

/** The review of `location`, as the page draws it, laid out for the window's width at first. */
export function ReviewView({ location }: { location: ReviewLocation }) {
  const root = useRef<HTMLDivElement>(null);
  return <ReviewFrame root={root} width={useWidth(root)} location={location} />;
}

/**
 * The review of one Change in a side panel tab. The window says nothing about
 * the panel's width, so it draws once the panel has been measured, never a
 * layout for the wrong width.
 */
export function PanelReview({ location }: { location: Here }) {
  const root = useRef<HTMLDivElement>(null);
  return <ReviewFrame root={root} width={useWidth(root, true)} location={location} />;
}

function ReviewFrame({
  root,
  width,
  location,
}: {
  root: RefObject<HTMLDivElement | null>;
  /** Null until measured: nothing is drawn yet. */
  width: number | null;
  location: ReviewLocation;
}) {
  const { key } = location;
  const queuePlace = useQueuePlace();
  // Outlives each Change's keyed page, so a step to one still being read keeps the bar's row.
  const [stackKeys, onStack] = useState("");
  const hint = useMemo(() => ({ stackKeys, onStack }), [stackKeys]);
  return (
    <div
      ref={root}
      data-bb-plugin="source-control"
      data-testid="sc-review-page"
      // Takes focus back when the Ask panel closes and the line it was opened from is gone.
      tabIndex={-1}
      // Under bb Monokai on a phone the page runs under the home indicator; the queue
      // and the guided view's action bar pad by --plugin-page-bottom-inset.
      className="@container relative flex outline-none h-[calc(100%+var(--plugin-page-bottom-inset,0px))] mb-[calc(-1*var(--plugin-page-bottom-inset,0px))] min-h-0 min-w-0 flex-col bg-background text-foreground"
    >
      {width === null ? null : (
        <AskHost changeKey={key} phone={width < PHONE}>
          {key ? null : <ReadNotice />}
          {key ? (
            <Review key={key} location={{ ...location, key }} width={width} hint={hint} />
          ) : (
            <ReviewQueue place={queuePlace} />
          )}
        </AskHost>
      )}
    </div>
  );
}
