/**
 * Stack Overview: shows stack-wide category line totals (Code, Tests, Docs,
 * Test data, Generated) and every branch in bottom-first merge order with its
 * commits, PR badge, category sizes, open findings/drafts, and viewed progress.
 */
import { Badge } from "@bb-plugins/ui/badge";
import { Button } from "@bb-plugins/ui/button";
import { Card, CardContent, CardHeader } from "@bb-plugins/ui/card";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { memo, useMemo, useRef, type KeyboardEvent, type ReactNode } from "react";
import {
  addCategoryCounts,
  emptyCategoryCounts,
  FILE_CATEGORIES,
  FILE_CATEGORY_LABEL,
  type CategoryCounts,
  type FileCategory,
} from "../../core/file-category.ts";
import type { ChangeKey } from "../../core/ids.ts";
import type { ChangeDetail, ReviewTab } from "../../core/review.ts";
import {
  isBranchReviewed,
  walkableStackBranches,
  type StackBranchSummary,
} from "../../core/stack-summary.ts";
import { useEscapeLayer } from "../escape.ts";
import { cx, plural } from "../format.ts";
import {
  COARSE_ROW_CLASS,
  COARSE_TARGET_CLASS,
  RETRY_ROW_CLASS,
  RetryButton,
  SECTION_LABEL_CLASS,
} from "../ui.tsx";
import { formatCompactLines } from "./category-bar.tsx";
import type { Go } from "./hooks.ts";
import {
  BulkBar,
  openStackKeys,
  RowCheck,
  SelectLink,
  useStackOverviewScope,
  useSelectionKeys,
  useStackSelection,
} from "./bulk-bar.tsx";
import { StackIcon } from "./icons.tsx";
import { StackState, type StackRead } from "./rail.tsx";
import { ReviewScroller } from "./review-bar.tsx";

type Ready = Extract<ChangeDetail, { state: "change" }>;

const CATEGORY_BAR_TONE: Record<FileCategory, string> = {
  code: "bg-primary",
  test: "bg-success",
  docs: "bg-muted-foreground",
  testdata: "bg-warning",
  generated: "bg-border",
};

function categoryBreakdownTooltip(categories: CategoryCounts): string {
  return FILE_CATEGORIES.flatMap((cat) => {
    const stat = categories[cat];
    return stat.files > 0
      ? [
          `${FILE_CATEGORY_LABEL[cat]}: ${plural(stat.files, "file")} (+${stat.additions.toLocaleString()} −${stat.deletions.toLocaleString()})`,
        ]
      : [];
  }).join(" · ");
}

/** The branches as the Change's own read lists them, their files unread. */
function fallbackBranches(detail: Ready): StackBranchSummary[] {
  return (detail.stack ?? []).map((entry) => {
    const none = entry.commits === 0 ? 0 : null;
    return Object.assign(
      {
        title: entry.branch,
        files: none,
        additions: none,
        deletions: none,
        categories: null,
        viewedCode: 0,
        totalCode: 0,
        viewedReviewable: 0,
        totalReviewable: 0,
        viewedTotal: 0,
        openFindings: 0,
        unsentDrafts: 0,
        guidePhase: "none" as const,
      },
      entry,
    );
  });
}

function CategoryProportionBar({
  totals,
  loading,
}: {
  totals: CategoryCounts;
  /** More branches are still to come. */
  loading: boolean;
}) {
  const totalLines = FILE_CATEGORIES.reduce((sum, cat) => sum + totals[cat].additions, 0);
  if (totalLines === 0)
    return loading ? (
      <>
        <Skeleton className="h-2 w-full rounded-full" />
        <Skeleton className="h-4 w-48" />
      </>
    ) : null;
  return (
    <div className="flex flex-col gap-2">
      <div aria-hidden className="flex h-2 w-full overflow-hidden rounded-full bg-surface-raised">
        {FILE_CATEGORIES.map((cat) => {
          const additions = totals[cat].additions;
          if (additions <= 0) return null;
          const pct = Math.max(1.5, (additions / totalLines) * 100);
          return (
            <span
              key={cat}
              className={cx("h-full", CATEGORY_BAR_TONE[cat])}
              style={{ width: `${pct}%` }}
            />
          );
        })}
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs leading-4">
        {FILE_CATEGORIES.map((cat) => {
          const stat = totals[cat];
          if (stat.files === 0) return null;
          return (
            <span
              key={cat}
              title={`${FILE_CATEGORY_LABEL[cat]}: ${plural(stat.files, "file")}, +${stat.additions.toLocaleString()} −${stat.deletions.toLocaleString()}`}
              className="flex shrink-0 items-center gap-1.5 whitespace-nowrap"
            >
              <span
                aria-hidden
                className={cx("size-2 shrink-0 rounded-full", CATEGORY_BAR_TONE[cat])}
              />
              <span className="text-foreground">{FILE_CATEGORY_LABEL[cat]}</span>
              <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                +{formatCompactLines(stat.additions)}
              </span>
            </span>
          );
        })}
        {loading ? <Skeleton className="h-3 w-16" /> : null}
      </div>
    </div>
  );
}

function branchProgressMeta(branch: StackBranchSummary, reviewed: boolean) {
  if (branch.files === null) return { text: "", tone: "text-(--tertiary-foreground)" };
  if (branch.files === 0) return { text: "Empty", tone: "text-(--tertiary-foreground)" };
  if (reviewed) return { text: "Reviewed", tone: "font-medium text-success-foreground" };
  const text =
    branch.totalReviewable > 0
      ? `${branch.viewedReviewable}/${branch.totalReviewable} viewed`
      : `${branch.viewedTotal}/${branch.files} viewed`;
  const tone = branch.viewedReviewable > 0 ? "text-foreground" : "text-(--tertiary-foreground)";
  return { text, tone };
}

function BranchCategorySizes({
  files,
  categories,
  loading,
}: {
  files: number | null;
  loading: boolean;
  categories: CategoryCounts | null;
}) {
  if (files === null) return loading ? <Skeleton className="h-3 w-24 shrink-0" /> : null;
  if (!categories) return null;
  const noiseAdditions = categories.generated.additions + categories.testdata.additions;
  return (
    <>
      {categories.code.files > 0 ? (
        <span className="shrink-0 font-mono text-[11px] whitespace-nowrap text-success-foreground tabular-nums">
          +{formatCompactLines(categories.code.additions)} code
        </span>
      ) : null}
      {categories.test.files > 0 ? (
        <span className="hidden shrink-0 font-mono text-[11px] whitespace-nowrap text-muted-foreground tabular-nums @sm:inline">
          +{formatCompactLines(categories.test.additions)} tests
        </span>
      ) : null}
      {noiseAdditions > 0 ? (
        <span className="hidden shrink-0 font-mono text-[11px] whitespace-nowrap text-(--tertiary-foreground) tabular-nums @lg:inline">
          +{formatCompactLines(noiseAdditions)} gen/data
        </span>
      ) : null}
    </>
  );
}

function BranchReviewDetails({
  branch,
  loading,
  reviewed,
}: {
  branch: StackBranchSummary;
  loading: boolean;
  reviewed: boolean;
}) {
  const progress = branchProgressMeta(branch, reviewed);
  const attention = [
    branch.openFindings > 0 ? plural(branch.openFindings, "finding") : null,
    branch.unsentDrafts > 0 ? plural(branch.unsentDrafts, "draft") : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <div className="flex w-full min-w-0 items-start justify-between gap-2 ps-7 text-xs leading-4">
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
        <span className="shrink-0 whitespace-nowrap text-(--tertiary-foreground) tabular-nums">
          {plural(branch.commits, "commit")}
        </span>
        <BranchCategorySizes
          files={branch.files}
          categories={branch.categories}
          loading={loading}
        />
        {attention ? (
          <Badge
            variant="count"
            className="max-w-full whitespace-nowrap text-warning"
            title={attention}
          >
            {attention}
          </Badge>
        ) : null}
      </div>
      {progress.text ? (
        <span className={cx("shrink-0 text-[11px] whitespace-nowrap tabular-nums", progress.tone)}>
          {progress.text}
        </span>
      ) : null}
    </div>
  );
}

const OverviewBranchRow = memo(function OverviewBranchRow({
  branch,
  loading,
  stepNumber,
  checked,
  selecting,
  onOpen,
  onCheck,
  onKey,
}: {
  branch: StackBranchSummary;
  /** Branch sizes are still being read. */
  loading: boolean;
  stepNumber: number;
  checked: boolean;
  /** Select mode: the checkbox stands in for the step badge, and a click checks the row. */
  selecting: boolean;
  onOpen: (key: ChangeKey) => void;
  onCheck: (key: ChangeKey, shift: boolean) => void;
  onKey: (event: KeyboardEvent<HTMLElement>, key: ChangeKey) => void;
}) {
  const reviewed = isBranchReviewed(branch);
  const badgeTone = reviewed
    ? "bg-success/15 font-semibold text-success-foreground"
    : branch.current
      ? "bg-foreground text-background font-semibold"
      : "bg-surface-raised text-muted-foreground";
  const tooltip = branch.categories
    ? `${branch.branch} — ${categoryBreakdownTooltip(branch.categories)}`
    : branch.branch;

  return (
    <li className="relative min-w-0">
      <button
        type="button"
        data-testid="sc-stack-overview-row"
        data-branch={branch.branch}
        aria-current={branch.current ? "page" : undefined}
        title={tooltip}
        onClick={(event) => {
          if (selecting || event.shiftKey || event.metaKey || event.ctrlKey)
            onCheck(branch.key, event.shiftKey);
          else onOpen(branch.key);
        }}
        onKeyDown={(event) => onKey(event, branch.key)}
        className={cx(
          "flex w-full min-w-0 cursor-pointer flex-col gap-1.5 rounded-lg border border-solid px-3 py-2.5 text-start transition-colors hover:bg-surface-raised",
          COARSE_ROW_CLASS,
          checked
            ? "border-foreground/30 bg-state-active hover:bg-state-active"
            : branch.current
              ? "border-foreground/30 bg-surface-recessed"
              : "border-border-hairline bg-background",
        )}
      >
        <div className="flex w-full min-w-0 items-center gap-2">
          <span
            className={cx(
              "flex size-5 shrink-0 items-center justify-center rounded-full font-mono text-[11px] tabular-nums",
              selecting ? "invisible" : badgeTone,
            )}
          >
            {reviewed ? "✓" : stepNumber}
          </span>
          <span
            className="min-w-0 flex-1 truncate font-mono text-[13px] leading-5 font-medium text-foreground"
            title={branch.branch}
          >
            {branch.branch}
          </span>
          {branch.number !== null ? (
            <span className="shrink-0 font-mono text-xs whitespace-nowrap text-(--tertiary-foreground) tabular-nums">
              #{branch.number}
            </span>
          ) : null}
          <StackState entry={branch} />
        </div>

        <BranchReviewDetails branch={branch} loading={loading} reviewed={reviewed} />
      </button>
      {/* Over the step badge's place: 12px in, centred on its 20px line 10px down. */}
      {selecting ? (
        <RowCheck
          rowKey={branch.key}
          checked={checked}
          selecting={selecting}
          label={`Select ${branch.number !== null ? `#${branch.number} ` : ""}${branch.branch}`}
          onCheck={onCheck}
          onKey={onKey}
          className="absolute top-3 left-3.5"
        />
      ) : null}
    </li>
  );
});

/** The stack's counts, sizes and where to start, over its branches. */
function StackCard({
  branches,
  loading,
  failed,
  retry,
  onOpen,
}: {
  branches: readonly StackBranchSummary[];
  /** A branch's files are still being read. */
  loading: boolean;
  /** One could not be. */
  failed: boolean;
  retry: () => void;
  onOpen: (key: ChangeKey) => void;
}) {
  const totals = useMemo(() => {
    let commits = 0;
    let reviewed = 0;
    let categories = emptyCategoryCounts();
    for (const branch of branches) {
      commits += branch.commits;
      if (isBranchReviewed(branch)) reviewed += 1;
      if (branch.categories) categories = addCategoryCounts(categories, branch.categories);
    }
    return { commits, reviewed, categories };
  }, [branches]);

  const startBranch = branches.find((branch) => !isBranchReviewed(branch)) ?? branches[0];
  // Which branch comes first can't be told until this is read: no button guesses it.
  const startUnread = (loading || failed) && (startBranch?.files === null || totals.reviewed === 0);
  const count = (
    <>
      {plural(totals.commits, "commit")}
      {failed ? null : (
        <>
          {" · "}
          {loading ? (
            <Skeleton className="inline-block h-3 w-4.5 align-middle" />
          ) : (
            `${totals.reviewed}/${branches.length}`
          )}{" "}
          reviewed
        </>
      )}
    </>
  );
  return (
    <Card size="xs">
      <CardHeader>
        <div className="flex min-w-0 items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2">
            <StackIcon />
            <h2 className={cx(SECTION_LABEL_CLASS, "truncate")}>
              Stack · {plural(branches.length, "branch", "branches")}
            </h2>
            <span className="hidden shrink-0 text-xs whitespace-nowrap text-muted-foreground tabular-nums @lg:inline">
              {count}
            </span>
          </div>
          {startUnread ? (
            loading && <Skeleton className={cx("h-7 w-28 shrink-0", COARSE_TARGET_CLASS)} />
          ) : startBranch ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="sc-stack-start"
              onClick={() => onOpen(startBranch.key)}
              className={cx("h-7 shrink-0 whitespace-nowrap text-xs", COARSE_TARGET_CLASS)}
            >
              {totals.reviewed > 0 ? "Continue review" : "Start from bottom"}
            </Button>
          ) : null}
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-2">
        <span className="text-xs text-muted-foreground tabular-nums @lg:hidden">{count}</span>
        <CategoryProportionBar totals={totals.categories} loading={loading} />
        {failed ? (
          <div className={cx("flex items-center gap-2 text-xs", RETRY_ROW_CLASS)}>
            <span className="min-w-0 truncate text-muted-foreground">
              Couldn't read every branch's files.
            </span>
            <RetryButton pending={false} onClick={retry} />
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

/** A read-only overview's rows take no selection keys. */
const ignoreKey = () => {};

export const StackOverview = memo(function StackOverview({
  detail,
  summary,
  retry,
  retrying,
  targetTab,
  go,
  selectable,
  bar,
}: {
  detail: Ready;
  summary: StackRead;
  /** Reads the summary again. */
  retry: () => void;
  retrying: boolean;
  targetTab: Exclude<ReviewTab, "stack">;
  /**
   * Whether the overview offers Select and bulk actions: only the explicit Stack tab does. The
   * overview Overview or Files shows while a wrapper has no revision is for reading.
   */
  selectable: boolean;
  go: Go;
  bar?: ReactNode;
}) {
  const branches = useMemo(
    () => walkableStackBranches(summary?.branches ?? fallbackBranches(detail)),
    [summary, detail],
  );
  // A branch whose files are unread is neither reviewed nor not: nothing is counted until it is.
  const unread = branches.some((branch) => branch.files === null);
  const loading = unread && (summary === undefined || summary?.loading === true || retrying);
  const openBranch = (key: ChangeKey) => {
    go({ key, tab: targetTab }, { inPlace: true });
  };
  const branchKeys = useMemo(() => branches.map((branch) => branch.key), [branches]);
  const openKeys = useMemo(() => openStackKeys(branches), [branches]);
  const scope = useStackOverviewScope(detail.row.key);
  const selection = useStackSelection(branchKeys, scope);
  const onKey = useSelectionKeys(selection);
  const listRoot = useRef<HTMLElement>(null);
  // A read-only overview neither shows a selection nor clears one.
  useEscapeLayer(listRoot, selection.clear, { open: selectable && selection.selecting });

  return (
    <ReviewScroller
      bar={bar}
      className="min-h-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      contentClassName="flex min-w-0 flex-col gap-4 px-3 py-4 @lg:px-4 @3xl:px-6"
    >
      <div data-testid="sc-stack-overview" className="flex min-w-0 flex-col gap-4">
        <StackCard
          branches={branches}
          loading={loading}
          failed={unread && !loading}
          retry={retry}
          onOpen={openBranch}
        />

        <section
          ref={listRoot}
          aria-label="Branches in merge order"
          className="flex min-w-0 flex-col gap-2"
        >
          <div className="flex min-w-0 items-baseline justify-between gap-2">
            <h3 className={cx(SECTION_LABEL_CLASS, "truncate")}>Merge order · bottom first</h3>
            <div className="flex shrink-0 items-baseline gap-3">
              <span className="hidden shrink-0 text-xs whitespace-nowrap text-(--tertiary-foreground) @md:inline">
                Use [ and ] to step
              </span>
              {selectable ? (
                <SelectLink
                  selection={selection}
                  open={openKeys}
                  testId="sc-stack-overview-select"
                />
              ) : null}
            </div>
          </div>
          <ol className="m-0 flex min-w-0 list-none flex-col gap-1.5 p-0">
            {branches.map((branch, index) => (
              <OverviewBranchRow
                key={branch.key}
                branch={branch}
                loading={loading}
                stepNumber={index + 1}
                checked={selectable && selection.selected.has(branch.key)}
                selecting={selectable && selection.selecting}
                onOpen={openBranch}
                onCheck={selectable ? selection.check : openBranch}
                onKey={selectable ? onKey : ignoreKey}
              />
            ))}
          </ol>
          {selectable && selection.open ? (
            <BulkBar selection={selection} variant="inline" scope={scope} className="items-start" />
          ) : null}
        </section>
      </div>
    </ReviewScroller>
  );
});
