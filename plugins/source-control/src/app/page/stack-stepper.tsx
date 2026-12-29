/**
 * Bottom-first walkthrough bar for stacked changes, at the top of the review
 * page: steps to the previous or next branch in merge order (with `[` and `]`
 * shortcuts), opens the Stack Overview, and quietly prefetches the next
 * branch's metadata and file list.
 */
import { experimental_useRpcKeyedQuery as useRpcKeyedQuery } from "@get-bb/plugin-sdk/app";
import { Badge } from "@bb-plugins/ui/badge";
import { Button } from "@bb-plugins/ui/button";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { memo, useCallback, useEffect, useMemo } from "react";
import type { ChangeKey } from "../../core/ids.ts";
import type { ChangeDetail, ReviewRevision, ReviewTab } from "../../core/review.ts";
import {
  isBranchReviewed,
  stackNeighborBranches,
  type StackBranchSummary,
  type StackSummary,
  type StackWalkEntry,
} from "../../core/stack-summary.ts";
import { sourceControlContract } from "../../contract/rpc.ts";
import { cx } from "../format.ts";
import { useGuide } from "../guide-data.ts";
import { COARSE_TARGET_CLASS, Hint } from "../ui.tsx";
import { useFilesRead } from "./files-view.tsx";
import type { Go } from "./hooks.ts";
import { StackIcon } from "./icons.tsx";

type Ready = Extract<ChangeDetail, { state: "change" }>;

const NO_KEYS: readonly string[] = [];

function shortBranch(branch: string): string {
  const slash = branch.lastIndexOf("/");
  return slash >= 0 && slash + 1 < branch.length ? branch.slice(slash + 1) : branch;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

/** Prefetches the next branch's detail, file list and guide quietly; never starts a guide run. */
function NextBranchPrefetch({ nextKey }: { nextKey: ChangeKey | null }) {
  const keys = useMemo(() => (nextKey ? [nextKey] : NO_KEYS), [nextKey]);
  const detailQuery = useRpcKeyedQuery({
    contract: sourceControlContract,
    method: "changeDetail",
    keys,
    enabled: nextKey !== null,
  });
  const nextDetail = nextKey ? detailQuery.data?.[nextKey] : undefined;
  const revision = nextDetail?.state === "change" ? nextDetail.revision : null;
  // The next branch's files wait for its marks and guide.
  useGuide(nextKey);
  return nextKey && revision ? <FilesPrefetch changeKey={nextKey} revision={revision} /> : null;
}

function FilesPrefetch({
  changeKey,
  revision,
}: {
  changeKey: ChangeKey;
  revision: ReviewRevision;
}) {
  useFilesRead(changeKey, revision, true);
  return null;
}

function useStackStepKeys(
  enabled: boolean,
  prevKey: ChangeKey | null,
  nextKey: ChangeKey | null,
  stepTo: (key: ChangeKey) => void,
) {
  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      if (isEditableTarget(event.target)) return;
      if (event.key === "[" && prevKey) {
        event.preventDefault();
        stepTo(prevKey);
      } else if (event.key === "]" && nextKey) {
        event.preventDefault();
        stepTo(nextKey);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [enabled, prevKey, nextKey, stepTo]);
}

function StepButton({
  direction,
  target,
  highlightLabel,
  onStep,
}: {
  direction: "prev" | "next";
  target: StackWalkEntry | null;
  highlightLabel?: string;
  onStep: (key: ChangeKey) => void;
}) {
  const isPrev = direction === "prev";
  const hint = target
    ? isPrev
      ? `Previous branch ([): ${target.branch}`
      : `${highlightLabel ?? "Next branch (])"}: ${target.branch}`
    : null;
  const label = target ? (
    highlightLabel ? (
      highlightLabel
    ) : (
      <>
        <span className="hidden @lg:inline">{target.branch}</span>
        <span className="@lg:hidden">{shortBranch(target.branch)}</span>
      </>
    )
  ) : isPrev ? (
    "Bottom"
  ) : (
    "Top"
  );
  const button = (
    <Button
      type="button"
      size="sm"
      variant={highlightLabel ? "secondary" : "ghost"}
      disabled={!target}
      data-testid={isPrev ? "sc-stack-prev" : "sc-stack-next"}
      aria-label={hint ?? (isPrev ? "At bottom of stack" : "At top of stack")}
      onClick={() => target && onStep(target.key)}
      className={cx(
        "h-7 max-w-full min-w-0 gap-1.5 px-2 text-xs",
        isPrev ? "justify-start" : "justify-end",
        highlightLabel
          ? "font-medium text-foreground"
          : "text-muted-foreground hover:text-foreground",
        COARSE_TARGET_CLASS,
      )}
    >
      {isPrev ? (
        <span aria-hidden className="shrink-0">
          ←
        </span>
      ) : null}
      <span className="min-w-0 truncate">{label}</span>
      {!isPrev ? (
        <span aria-hidden className="shrink-0">
          →
        </span>
      ) : null}
    </Button>
  );
  return (
    <div className={cx("flex min-w-0", isPrev ? "justify-start" : "justify-end")}>
      {hint ? <Hint label={hint}>{button}</Hint> : button}
    </div>
  );
}

/** How many branches are reviewed. Null while a branch is not read: half a stack's count is not the stack's. */
function ReviewedBadge(props: { reviewed: number | null; of: number; loading: boolean }) {
  if (props.reviewed === null)
    return props.loading ? <Skeleton className="hidden h-4 w-8 @sm:block" /> : null;
  return props.reviewed > 0 ? (
    <Badge variant="count" className="hidden @sm:inline-flex">
      {props.reviewed}/{props.of}
    </Badge>
  ) : null;
}

/**
 * The bar at the top of the review page. Its side buttons are ghost buttons with
 * 8px of padding, so the bar's own padding is the page's less 8px: their arrows
 * line up with the header's text and buttons below.
 */
const BAR =
  "grid shrink-0 grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2 border-b border-solid border-border-hairline bg-surface-recessed px-2 py-1 @3xl:px-6";

/** The bar's row, empty, while a step's Change is read: the page below does not jump. */
export function StackStepperPlaceholder() {
  return (
    <div aria-hidden className={BAR} data-testid="sc-stack-stepper-placeholder">
      <span className={cx("col-start-2 h-7", COARSE_TARGET_CLASS)} />
    </div>
  );
}

export const StackStepper = memo(function StackStepper({
  detail,
  summary,
  activeTab,
  lastContentTab,
  go,
}: {
  detail: Ready;
  /** Undefined while it is read, and null when it can't be. */
  summary: StackSummary | null | undefined;
  activeTab: ReviewTab;
  lastContentTab: Exclude<ReviewTab, "stack">;
  go: Go;
}) {
  const stack = detail.stack;
  const summaryByKey = useMemo(() => {
    const map = new Map<ChangeKey, StackBranchSummary>();
    for (const branch of summary?.branches ?? []) map.set(branch.key, branch);
    return map;
  }, [summary]);

  const { ordered, index, prev, next, nextUnreviewed } = useMemo(() => {
    if (!stack || stack.length < 2) {
      return { ordered: [], index: -1, prev: null, next: null, nextUnreviewed: null };
    }
    return stackNeighborBranches(stack, detail.row.key, (entry) => {
      const branch = summaryByKey.get(entry.key);
      return branch ? isBranchReviewed(branch) : false;
    });
  }, [stack, detail.row.key, summaryByKey]);

  const isRead = (entry: StackWalkEntry) => (summaryByKey.get(entry.key)?.files ?? null) !== null;
  const allRead = ordered.every(isRead);
  const reviewedCount = useMemo(
    () =>
      ordered.filter((entry) => {
        const branch = summaryByKey.get(entry.key);
        return branch ? isBranchReviewed(branch) : false;
      }).length,
    [ordered, summaryByKey],
  );

  const targetTab: Exclude<ReviewTab, "stack"> =
    activeTab === "stack" || activeTab === "conversation" ? lastContentTab : activeTab;

  const stepTo = useCallback(
    (key: ChangeKey) => go({ key, tab: targetTab }, { inPlace: true }),
    [go, targetTab],
  );
  const toggleOverview = useCallback(
    () =>
      go(
        { key: detail.row.key, tab: activeTab === "stack" ? lastContentTab : "stack" },
        { inPlace: true },
      ),
    [go, detail.row.key, activeTab, lastContentTab],
  );

  useStackStepKeys(ordered.length >= 2, prev?.key ?? null, next?.key ?? null, stepTo);

  if (!stack || stack.length < 2 || ordered.length === 0) return null;

  const currentBranch = summaryByKey.get(detail.row.key);
  // A branch that is not read may be reviewed: until it is known, the step is the plain next one.
  const preferUnreviewed = Boolean(
    currentBranch && isBranchReviewed(currentBranch) && nextUnreviewed && isRead(nextUnreviewed),
  );
  const rightTarget = preferUnreviewed ? nextUnreviewed : next;
  const positionText =
    index >= 0 ? `${index + 1} of ${ordered.length}` : `Stack · ${ordered.length}`;

  return (
    <nav aria-label="Stack navigation" data-testid="sc-stack-stepper" className={BAR}>
      <NextBranchPrefetch nextKey={rightTarget?.key ?? null} />
      <StepButton direction="prev" target={prev} onStep={stepTo} />
      <Hint label="Open stack overview">
        <Button
          type="button"
          size="sm"
          variant={activeTab === "stack" ? "secondary" : "ghost"}
          aria-pressed={activeTab === "stack"}
          data-testid="sc-stack-position"
          onClick={toggleOverview}
          className={cx(
            "h-7 shrink-0 gap-1.5 whitespace-nowrap px-2.5 text-xs font-medium text-foreground",
            COARSE_TARGET_CLASS,
          )}
        >
          <StackIcon />
          <span className="tabular-nums">{positionText}</span>
          <ReviewedBadge
            reviewed={allRead ? reviewedCount : null}
            of={ordered.length}
            loading={summary === undefined || summary?.loading === true}
          />
        </Button>
      </Hint>
      <StepButton
        direction="next"
        target={rightTarget}
        highlightLabel={preferUnreviewed ? "Next unreviewed" : undefined}
        onStep={stepTo}
      />
    </nav>
  );
});
