/**
 * The review page (board A): the selected Change's header, ship path, Files
 * and Commits tabs, and the rail. With no Change selected, a phone shows the
 * Changes list here (board D) and a desktop shows the review queue.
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
  useBbNavigate,
  useRealtimeConnectionState,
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
import { describeProblem, readAgo, type ForgeAction, type ForgeResult } from "../../core/change.ts";
import { readingOrder } from "../../core/guide.ts";
import type { ChangeKey } from "../../core/ids.ts";
import {
  parseReviewPath,
  type ChangeDetail,
  type ReviewLocation,
  type ReviewTab,
} from "../../core/review.ts";
import { walkableStackBranches, type StackSummary } from "../../core/stack-summary.ts";
import { sourceControlContract } from "../../contract/rpc.ts";
import { Confirm } from "../branch-actions.tsx";
import { cx } from "../format.ts";
import { ChangeGuideContext, useGuide, useOpenGuide } from "../guide-data.ts";
import { MergeButton, mergeTarget, useChangeMerge } from "../merge.tsx";
import { ChangeReviewContext, useChangeReview } from "../review-data.ts";
import { SendControls, useSendControls } from "../send.tsx";
import { Icon } from "@bb-plugins/ui/icon";
import { CopyValue } from "../copy-value.tsx";
import { ShipPath } from "../status.tsx";
import { Badge } from "@bb-plugins/ui/badge";
import { Button, CompactButton } from "@bb-plugins/ui/button";
import { Separator } from "@bb-plugins/ui/separator";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@bb-plugins/ui/dropdown-menu";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@bb-plugins/ui/tabs";
import {
  COARSE_TARGET_CLASS,
  Hint,
  OpenOnGitHub,
  Pending,
  REVIEW_TARGET,
  RelativeAge,
  RetryButton,
  TEXT_LINK,
} from "../ui.tsx";
import { ReviewQueue, useQueuePlace } from "./review-queue.tsx";
import { ChangesList } from "./changes-nav.tsx";
import { usePhoneViewport, usePublishPhoneList } from "./phone-list.ts";
import { CommitsView } from "./commits-view.tsx";
import { ConversationView, PullRequestDescription } from "./conversation-view.tsx";
import { PrImagesContext } from "../pr-markdown.tsx";
import { FilesView, WrapContext } from "./files-view.tsx";
import { GuidedView, ViewedProgress } from "./guided-view.tsx";
import { ReviewBar, ReviewScroller } from "./review-bar.tsx";
import {
  DIFF_WRAP,
  PANEL_PATH,
  PHONE,
  THREE_PANE,
  WIDE,
  useGo,
  useIsPage,
  useWidth,
  type Go,
} from "./hooks.ts";
import { AskHost, BotIcon, useAskAgent } from "./ask-panel.tsx";
import { ArrowRight, Chevron, StackIcon, StateIcon } from "./icons.tsx";
import { RailSections } from "./rail.tsx";
import { FocusContext, ReviewFocus } from "./review-focus.ts";
import { ReviewSection } from "./review-section.tsx";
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

const PAD = "px-4 @3xl:px-6";

// ── Status menu ────────────────────────────────────────────────────────

type Outcome = { head: string; result: ForgeResult } | null;

function outcomeText(outcome: Outcome, head: string | null): string | null {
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
  const [outcome, setOutcome] = useState<Outcome>(null);
  // Close asks once more first, as Close on the Changes tab and in a bulk selection do.
  const [asking, setAsking] = useState<string | null>(null);
  const mutate = useRef(mutation.mutate);
  useLayoutEffect(() => {
    mutate.current = mutation.mutate;
  });
  const { row, head } = detail;
  const pending = mutation.pendingInputs.some((input) => input.key === row.key);
  const live = row.number !== null && head !== null;
  const canToggle =
    live && ((row.state === "draft" && detail.canMarkReady) || (row.state === "open" && row.mine));
  const canClose = live && row.mine && (row.state === "draft" || row.state === "open");
  return useMemo(() => {
    const run = (action: ForgeAction) => () => {
      setOutcome(null);
      mutate.current({ key: row.key, action, expected: { number: row.number!, head: head! } }).then(
        (result) => setOutcome({ head: head!, result }),
        (error: unknown) =>
          setOutcome({
            head: head!,
            result: {
              status: "failed",
              problem: {
                kind: "failed",
                site: "GitHub",
                detail: error instanceof Error ? error.message : "The request failed.",
              },
            },
          }),
      );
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
  }, [canToggle, canClose, row.key, row.state, row.number, head, pending, outcome, asking]);
}

/** The status chip's pill, its glyphs at 12px rather than the shared Button's 16px. */
const CHIP = "h-6 gap-1 rounded-full px-2 [&_svg]:size-3";

function StatusMenu({
  detail,
  draft,
}: {
  detail: Ready;
  draft: ReturnType<typeof useStateActions>;
}) {
  const { state } = detail.row;
  const icon = <StateIcon state={state} size={11} />;
  if (!draft.toggle && !draft.close)
    return (
      <Badge variant="secondary" className={CHIP} data-testid="sc-review-state">
        {icon}
        {detail.status.label}
      </Badge>
    );
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="secondary"
          size="sm"
          data-testid="sc-review-state"
          className={cx(CHIP, "pointer-coarse:min-h-11")}
        >
          {icon}
          {detail.status.label}
          <Chevron />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent>
        {draft.toggle ? (
          <DropdownMenuItem disabled={draft.pending} onSelect={() => draft.toggle?.()}>
            {state === "draft" ? "Mark ready for review" : "Convert to draft"}
          </DropdownMenuItem>
        ) : null}
        {draft.close ? (
          <DropdownMenuItem
            variant="destructive"
            data-testid="sc-close-pr"
            disabled={draft.pending}
            onSelect={() => draft.close?.()}
          >
            Close pull request
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// ── Header ─────────────────────────────────────────────────────────────

/** What the Change conflicts with, from the chips its row already derives. */
function conflictText(row: Ready["row"]): string | null {
  if (row.chips.some((chip) => chip.id === "conflicted")) return "Conflicted in its checkout";
  if (row.chips.some((chip) => chip.id === "conflicts"))
    return row.baseRef ? `Conflicts with ${row.baseRef}` : "Conflicts with its base";
  return null;
}

/** "Ask agent" (board A): opens the floating conversation about this Change. */
function AskButton({ compact }: { compact?: boolean }) {
  const ask = useAskAgent();
  if (!ask) return null;
  return (
    <Hint label={compact ? "Ask agent" : null}>
      <CompactButton
        size={compact ? "sm" : "default"}
        variant="outline"
        data-testid="sc-ask-agent"
        aria-label={compact ? "Ask agent" : undefined}
        onClick={(event) => ask({ trigger: event.currentTarget })}
        className={cx(
          "bg-surface-raised hover:bg-surface-recessed pointer-coarse:min-h-11",
          compact ? "w-7 px-0 max-md:size-11 pointer-coarse:size-11" : "gap-2",
        )}
      >
        <BotIcon />
        {compact ? null : "Ask agent"}
      </CompactButton>
    </Hint>
  );
}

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

/** On a phone the number doubles as the link, leaving the top row for actions. */
function PrNumber({ number, href }: { number: number | null; href?: string | null }) {
  if (number === null) return null;
  if (!href)
    return (
      <span className="shrink-0 font-mono text-sm text-(--tertiary-foreground)">#{number}</span>
    );
  const label = `Open #${number} in GitHub`;
  return (
    <UrlLink
      href={href}
      title={label}
      aria-label={label}
      className={cx(
        "inline-flex shrink-0 items-center justify-center gap-0.5 font-mono text-muted-foreground hover:text-foreground",
        REVIEW_TARGET,
      )}
    >
      #{number}
      <Icon name="ArrowUpRight" aria-hidden className="size-3" />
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
          <span className="min-w-0 truncate font-mono text-foreground" title={row.branch}>
            {row.branch}
          </span>
          <CopyValue value={row.branch} kind="branch name" />
        </>
      )}
      {row.baseRef ? (
        <>
          {titleIsBranch ? <span className="shrink-0">into</span> : <ArrowRight />}
          <span className="max-w-1/4 min-w-0 truncate font-mono" title={row.baseRef}>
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

function HeaderActions({
  detail,
  phone,
  draft,
  controls,
}: {
  detail: Ready;
  phone: boolean;
  draft: ReturnType<typeof useStateActions>;
  controls: ReactNode;
}) {
  const { row } = detail;
  return (
    <div className="flex shrink-0 items-center gap-1.5">
      {!phone || row.number === null ? <HeaderGitHubLink row={row} compact={phone} /> : null}
      <AskButton compact={phone} />
      <PageMerge detail={detail} compact={phone} />
      {!phone && row.state === "draft" && draft.toggle ? (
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
      {phone ? null : controls}
    </div>
  );
}

/** The same header and controls survive a panel resize, including a pending confirmation. */
function Header({
  detail,
  phone,
  controls,
}: {
  detail: Ready;
  phone: boolean;
  controls: ReactNode;
}) {
  const { row } = detail;
  const navigate = useBbNavigate();
  const page = useIsPage();
  const draft = useStateActions(detail);
  const conflict = conflictText(row);
  return (
    <header
      data-testid={phone ? "sc-phone-header" : "sc-review-header"}
      className={cx(
        "flex min-w-0 shrink-0 flex-col",
        phone ? "gap-1 px-3 py-1" : cx("gap-1.5 pt-3 pb-2", PAD),
      )}
    >
      <div className="flex min-w-0 items-center gap-2">
        {page ? (
          <Hint label="Back to changes">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Back to changes"
              onClick={() => navigate.toPluginPanel(PANEL_PATH, { subPath: "" })}
              className="size-7 shrink-0 max-md:size-11 pointer-coarse:size-11"
            >
              <Chevron className="rotate-90" />
            </Button>
          </Hint>
        ) : null}
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <h1
            className={cx(
              "m-0 min-w-0 truncate font-semibold tracking-[-0.01em] text-foreground",
              phone
                ? "text-[15px] leading-5"
                : "text-[18px] leading-6 @5xl:text-[20px] @5xl:leading-7",
            )}
            data-testid="sc-review-title"
            title={row.title}
          >
            {row.title}
          </h1>
          {!phone && row.title === row.branch ? (
            <CopyValue value={row.branch} kind="branch name" />
          ) : null}
          {phone ? null : <PrNumber number={row.number} />}
        </div>
        <HeaderActions detail={detail} phone={phone} draft={draft} controls={controls} />
      </div>
      <div className="flex min-w-0 items-center gap-2 text-xs leading-4 text-muted-foreground">
        <StatusMenu detail={detail} draft={draft} />
        {phone ? (
          <>
            <PrNumber number={row.number} href={row.url} />
            {controls}
            <span className="ms-auto shrink-0">
              {detail.revision ? (
                <ViewedProgress changeKey={row.key} revision={detail.revision} compact />
              ) : null}
            </span>
          </>
        ) : (
          <BranchMetadata detail={detail} />
        )}
      </div>
      {conflict ? (
        <span
          data-testid="sc-review-conflicts"
          title={conflict}
          className="min-w-0 truncate text-xs font-medium text-destructive-text"
        >
          {conflict}
        </span>
      ) : null}
      <HeaderNotices detail={detail} draft={draft} />
      <HandedOver listed={detail.listed} />
    </header>
  );
}

function DetailsToggle({
  detail,
  inline,
  open,
  onToggle,
}: {
  detail: Ready;
  inline: boolean;
  open: boolean;
  onToggle: () => void;
}) {
  const { stable } = useChangeReview(detail.row.key);
  const items = stable.items.filter((item) => item.state === "open").length;
  const check = detail.ship.find((step) => step.id === "checks");
  const summary = check?.detail.map((part) => part.text).join(" ");
  const label = open ? "Hide checks and review" : "Show checks and review";
  return (
    <Hint label={summary ? `${label} · ${summary}` : label}>
      <Button
        variant="ghost"
        tone="muted"
        size={inline ? "sm" : "icon-sm"}
        aria-expanded={open}
        aria-label={label}
        data-testid="sc-toggle-details"
        className={cx(REVIEW_TARGET, inline && "min-w-0 shrink gap-1 px-1.5")}
        onClick={onToggle}
      >
        <Icon
          name={inline ? "ListTodo" : "PanelRight"}
          aria-hidden
          className={cx(
            check?.state === "failed" && "text-destructive-text",
            check?.state === "running" && "text-warning",
          )}
        />
        {inline ? (
          <>
            <span className="hidden min-w-0 truncate text-xs @min-[350px]:inline" title={label}>
              Review
            </span>
            {items > 0 ? <Badge variant="count">{items}</Badge> : null}
            <Chevron className={open ? "rotate-180" : undefined} />
          </>
        ) : null}
      </Button>
    </Hint>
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

/** The page while its Change is read; stepping along a stack keeps the stack bar's row. */
function HeaderSkeleton({ stacked = false }: { stacked?: boolean }) {
  return (
    <div
      aria-busy="true"
      aria-label="Reading this change"
      data-testid="sc-review-loading"
      className="flex flex-col"
    >
      {stacked ? <StackStepperPlaceholder /> : null}
      <div className={cx("flex flex-col gap-2 pt-3 pb-2", PAD)}>
        <Skeleton className="h-8 w-96 max-w-full" />
        <div className="flex items-center gap-2">
          <Skeleton className="h-6 w-16 rounded-full" />
          <Skeleton className="h-3 w-72 max-w-full" />
        </div>
      </div>
      <div className={cx("pb-2", PAD)}>
        <Skeleton className="h-4 w-[36rem] max-w-full" />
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

function MissingRevision({
  detail,
  bar,
  description,
}: {
  detail: Ready;
  bar: ReactNode;
  description: ReactNode;
}) {
  return (
    <ReviewScroller
      bar={bar}
      className="min-h-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      contentClassName="flex flex-col gap-4 px-4 pt-4 @3xl:px-6"
    >
      {description}
      {/* EmptyState takes no testid: the wrapper carries it. */}
      <div data-testid="sc-no-revision">
        <EmptyState
          messageClassName="m-0"
          message={
            detail.problem
              ? `${describeProblem(detail.problem)} Files appear once bb can read them.`
              : "Files appear once bb has read this change's head and base."
          }
        />
      </div>
    </ReviewScroller>
  );
}

/** The tab's body: no files before a revision is known, else the tab's own view. */
function TabBody({
  location,
  detail,
  stackSummary,
  lastContentTab,
  go,
  showNav,
  phone,
  bar,
  onPath,
  onCommit,
}: {
  location: Here;
  detail: Ready;
  stackSummary: StackSummary | null;
  lastContentTab: Exclude<ReviewTab, "stack">;
  go: Go;
  /** Wide enough to show the left tree, outline, or commit list alongside the diff column. */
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
  const description =
    tab === "overview" && detail.row.number !== null ? (
      <PullRequestDescription changeKey={key} />
    ) : null;
  if (tab === "conversation")
    return (
      <ConversationView
        changeKey={key}
        hasPullRequest={detail.row.number !== null}
        bar={floatingBar}
      />
    );
  const stackSelected = tab === "stack" && (hasStack || overviewPinned);
  // Without a revision we can still show the stack, but only the Stack tab owns bulk actions.
  if (stackSelected || (!revision && hasStack))
    return (
      <StackOverview
        detail={detail}
        summary={stackSummary}
        targetTab={lastContentTab}
        go={go}
        selectable={stackSelected}
        bar={floatingBar}
      />
    );
  if (!revision) {
    return <MissingRevision detail={detail} bar={floatingBar} description={description} />;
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
        wide={showNav}
        phone={phone}
        bar={bar}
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
    />
  );
}

/** The tab row's end: viewed progress on the file tabs, then the send controls. A phone has both elsewhere. */
function TabControls({
  location,
  detail,
  send,
  compact,
}: {
  compact: boolean;
  location: Here;
  detail: Ready;
  send: ReactNode;
}) {
  const { revision } = detail;
  const progress =
    revision && (location.tab === "overview" || location.tab === "files") ? (
      <ViewedProgress changeKey={location.key} revision={revision} compact={compact} />
    ) : null;
  return (
    <div className="ms-auto flex min-w-0 flex-wrap items-center justify-end gap-2 pb-1 @4xl:gap-3 @4xl:pb-0">
      {progress}
      {progress ? <Separator orientation="vertical" className="h-4 self-center" /> : null}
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
  const query = useRpcQuery({
    contract: sourceControlContract,
    method: "changeFiles",
    input: { key: changeKey, revision },
  });
  const files = query.data?.ok ? query.data.files : null;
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

function useReviewStack(detail: Ready, tab: ReviewTab, go: Go, onStack: StackHint["onStack"]) {
  const { key } = detail.row;
  const hasStack = Boolean(detail.stack && detail.stack.length >= 2);
  useReportStack(detail, onStack);
  const stackSummaryQuery = useRpcQuery({
    contract: sourceControlContract,
    method: "stackSummary",
    input: { key },
    enabled: hasStack,
  });
  const stackSummary = hasStack ? (stackSummaryQuery.data ?? null) : null;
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
  const onOpenStackOverview = useCallback(
    () => go({ key, tab: "stack" }, { inPlace: true }),
    [go, key],
  );
  return { hasStack, stackSummary, stackCount, lastContentTab, onOpenStackOverview };
}

function useReviewLayout(width: number) {
  const inline = width < WIDE;
  const [detailsOpen, setDetailsOpen] = useState<boolean | null>(null);
  const showRail = detailsOpen ?? !inline;
  const closeInline = useCallback(() => setDetailsOpen(false), []);
  const showNav = width >= THREE_PANE;
  const phone = width < PHONE;
  // Estimate the diff column's width as the fallback before DiffColumn's own ResizeObserver reports.
  const estimatedDiffWidth = width - (showRail && !inline ? 304 : 0) - (showNav ? 272 : 0);
  return {
    inline,
    showNav,
    phone,
    showRail,
    setDetailsOpen,
    closeInline,
    wrap: estimatedDiffWidth < DIFF_WRAP,
  };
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
  const { inline, showNav, phone, showRail, setDetailsOpen, closeInline, wrap } =
    useReviewLayout(width);
  const { hasStack, stackSummary, stackCount, lastContentTab, onOpenStackOverview } =
    useReviewStack(detail, location.tab, go, onStack);
  const onPath = useCallback(
    (path: string) =>
      go({ key, tab: location.tab, commit: location.commit, path }, { replace: true }),
    [go, key, location.tab, location.commit],
  );
  const onCommit = useCallback((commit: string) => go({ key, tab: "commits", commit }), [go, key]);
  const rail = (
    <>
      <RailSections
        detail={detail}
        summary={stackSummary}
        go={go}
        onOverview={hasStack ? onOpenStackOverview : undefined}
        showStack={!inline}
      />
      <ReviewSection
        changeKey={key}
        head={detail.head}
        repo={detail.row.repo}
        number={detail.row.number}
        handedOver={detail.listed !== undefined}
        onReveal={inline ? closeInline : undefined}
      />
    </>
  );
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
        <Header
          detail={detail}
          phone={phone}
          controls={
            <DetailsToggle
              detail={detail}
              inline={inline}
              open={showRail}
              onToggle={() => setDetailsOpen(!showRail)}
            />
          }
        />
        {!phone && detail.ship.length ? (
          <div className={cx("shrink-0 pt-0.5 pb-2", PAD)}>
            <ShipPath steps={detail.ship} />
          </div>
        ) : null}
        <ReviewTabs location={location} files={detail.files} stackCount={stackCount} go={go}>
          {phone ? null : (
            <TabControls location={location} detail={detail} send={send} compact={inline} />
          )}
        </ReviewTabs>
        <div className={cx("flex min-h-0 min-w-0 flex-1", inline && "flex-col")}>
          <PrImagesContext value={location.key}>
            <TabBody
              location={location}
              detail={detail}
              stackSummary={stackSummary}
              lastContentTab={lastContentTab}
              go={go}
              showNav={showNav}
              phone={phone}
              bar={phone ? send : null}
              onPath={onPath}
              onCommit={onCommit}
            />
          </PrImagesContext>
          {showRail ? (
            <aside
              aria-label="Stack, checks and review"
              className={cx(
                "flex min-h-0 shrink-0 flex-col gap-5 overflow-y-auto overscroll-contain border-solid border-border-hairline px-4 py-4 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
                inline ? "order-first max-h-[60%] border-b bg-surface-recessed" : "w-76 border-s",
              )}
            >
              {rail}
            </aside>
          ) : null}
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

/** Keep the reader's place and drafts mounted during a connection interruption. */
function ReadNotice({ at, error, retry }: { at?: number; error?: string; retry?: () => void }) {
  const connection = useRealtimeConnectionState();
  if (connection === "connected" && !error) return null;
  const label =
    connection === "connected"
      ? "Couldn’t refresh this change."
      : connection === "connecting"
        ? "Connecting to bb…"
        : "Reconnecting to bb…";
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
      {retry && connection === "connected" ? <RetryButton onClick={retry} pending={false} /> : null}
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
  const go = useGo();
  // One per Change (this component is keyed by it): the rail's pick, and the diff that shows it.
  const [focus] = useState(() => new ReviewFocus());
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
    if (query.error)
      return (
        <Empty size="sm" role="alert">
          <EmptyHeader>
            <EmptyDescription>Couldn't read this change. {query.error.message}</EmptyDescription>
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
      <ReadNotice at={detail.at} error={query.error?.message} retry={() => void query.refetch()} />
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

/** The phone page's Changes list. While it is drawn, the sidebar drawer leaves the list to it. */
function PhoneList({ subPath }: { subPath: string }) {
  usePublishPhoneList();
  return <ChangesList subPath={subPath} variant="phone" />;
}

export function ReviewPage({ subPath }: { subPath: string }) {
  const location = useMemo(() => parseReviewPath(subPath), [subPath]);
  return <ReviewView location={location} subPath={subPath} />;
}

/** The review of `location`, as the page draws it, laid out for the window's width at first. */
export function ReviewView({
  location,
  subPath,
}: {
  location: ReviewLocation;
  /** The page's subPath, for the phone's Changes list when no Change is picked. */
  subPath: string;
}) {
  const root = useRef<HTMLDivElement>(null);
  return <ReviewFrame root={root} width={useWidth(root)} location={location} subPath={subPath} />;
}

/**
 * The review of one Change in a side panel tab. The window says nothing about
 * the panel's width, so it draws once the panel has been measured, never a
 * layout for the wrong width.
 */
export function PanelReview({ location }: { location: Here }) {
  const root = useRef<HTMLDivElement>(null);
  return <ReviewFrame root={root} width={useWidth(root, true)} location={location} subPath="" />;
}

function ReviewFrame({
  root,
  width,
  location,
  subPath,
}: {
  root: RefObject<HTMLDivElement | null>;
  /** Null until measured: nothing is drawn yet. */
  width: number | null;
  location: ReviewLocation;
  subPath: string;
}) {
  const { key } = location;
  // A narrow viewport means a phone-wide page now, a render before its measured width says so.
  const phoneList = usePhoneViewport() || (width !== null && width < PHONE);
  const queuePlace = useQueuePlace();
  // Outlives each Change's keyed page, so a step to one still being read keeps the bar's row.
  const [stackKeys, onStack] = useState("");
  const hint = useMemo(() => ({ stackKeys, onStack }), [stackKeys]);
  return (
    <div
      ref={root}
      data-bb-plugin="source-control"
      data-testid="sc-review-page"
      // Under bb Monokai on a phone the page runs under the home indicator; the phone
      // list and the guided view's action bar pad by --plugin-page-bottom-inset.
      className="@container relative flex h-[calc(100%+var(--plugin-page-bottom-inset,0px))] mb-[calc(-1*var(--plugin-page-bottom-inset,0px))] min-h-0 min-w-0 flex-col bg-background text-foreground"
    >
      {width === null ? null : (
        <AskHost changeKey={key} phone={width < PHONE}>
          {key ? null : <ReadNotice />}
          {key ? (
            <Review key={key} location={{ ...location, key }} width={width} hint={hint} />
          ) : phoneList ? (
            <PhoneList subPath={subPath} />
          ) : (
            <ReviewQueue place={queuePlace} />
          )}
        </AskHost>
      )}
    </div>
  );
}
