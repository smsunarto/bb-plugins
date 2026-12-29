/**
 * The first of a Change's details (`details.tsx`, board A): its stack, top
 * first, and the checks on its pull request's head, where failing ones can be
 * sent to a new thread to fix.
 */
import {
  experimental_Icon as Icon,
  experimental_useRpcKeyedQuery as useRpcKeyedQuery,
} from "@get-bb/plugin-sdk/app";
import { memo, useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  describeProblem,
  type CheckRow,
  type ChecksValue,
  type Problem,
} from "../../core/change.ts";
import { checkId, MAX_FIX_CHECKS } from "../../core/fix-checks.ts";
import type { ChangeKey } from "../../core/ids.ts";
import type { ChangeDetail, RowState } from "../../core/review.ts";
import {
  isBranchReviewed,
  walkableStackBranches,
  type StackBranchSummary,
  type StackSummary,
} from "../../core/stack-summary.ts";
import { sourceControlContract } from "../../contract/rpc.ts";
import { useEscapeLayer } from "../escape.ts";
import { FixDialog, type FixTarget } from "../fix-dialog.tsx";
import { cx, shortId } from "../format.ts";
import { Checkbox } from "../review-ui.tsx";
import {
  COARSE_TARGET_CLASS,
  MERGED_BADGE,
  ReasonHint,
  RelativeAge,
  SECTION_LABEL_CLASS,
  TEXT_LINK,
} from "../ui.tsx";
import { Badge, type BadgeProps } from "@bb-plugins/ui/badge";
import { cn } from "@bb-plugins/ui/utils";
import { Button, CompactButton } from "@bb-plugins/ui/button";
import {
  BulkBar,
  openStackKeys,
  RowCheck,
  SelectLink,
  useSelectionKeys,
  useStackSelection,
  useRailScope,
} from "./bulk-bar.tsx";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { formatCompactLines } from "./category-bar.tsx";
import { useKeyedFailure, useRefreshFailure, type Go } from "./hooks.ts";
import type { PullRequestRead } from "./pull-request-read.ts";
import { CheckIcon, Chevron, StackIcon } from "./icons.tsx";
import { EmptyState } from "@bb-plugins/ui/empty-state";
import { Item } from "@bb-plugins/ui/item";

type Ready = Extract<ChangeDetail, { state: "change" }>;
type StackEntry = NonNullable<Ready["stack"]>[number];

const STATE_LOOK: Record<
  RowState,
  { label: string; variant: NonNullable<BadgeProps["variant"]>; className?: string }
> = {
  local: { label: "No PR", variant: "outline" },
  draft: { label: "Draft", variant: "secondary" },
  open: { label: "Open", variant: "success" },
  merged: { label: "Merged", variant: "outline", className: MERGED_BADGE },
  closed: { label: "Closed", variant: "danger" },
};

/** The stack's summary: undefined while it is first read, null when there is none to show. */
export type StackRead = StackSummary | null | undefined;
export const stackRead = (query: {
  data: StackSummary | null | undefined;
  error: unknown;
}): StackRead => (query.data === undefined && query.error ? null : query.data);

/** A Change's state as a pill: No PR, Draft, Open, Merged or Closed, or `label` in that state's tone. */
export function StateBadge({
  state,
  label,
  className,
}: {
  state: RowState;
  label?: string;
  className?: string;
}) {
  const look = STATE_LOOK[state];
  return (
    <Badge variant={look.variant} className={cn("rounded-full py-0", look.className, className)}>
      {label ?? look.label}
    </Badge>
  );
}

/** A stack's branch's state, once GitHub has said whether it has a pull request. */
export function StackState({ entry }: { entry: Pick<StackEntry, "state" | "unanswered"> }) {
  if (entry.unanswered === "unread") return <Skeleton className="h-5 w-12 shrink-0 rounded-full" />;
  return (
    <StateBadge
      state={entry.state}
      label={entry.unanswered === "failed" ? "Not read" : undefined}
      className="h-5 shrink-0 whitespace-nowrap"
    />
  );
}

function stackRowMeta(
  entry: StackEntry,
  summary: StackBranchSummary | undefined,
  loading: boolean,
) {
  const reviewed = summary ? isBranchReviewed(summary) : false;
  const codeStat = summary?.categories?.code;
  const parts = [
    entry.number !== null ? `#${entry.number}` : null,
    `${entry.commits} ${entry.commits === 1 ? "commit" : "commits"}`,
    codeStat && codeStat.files > 0 ? `+${formatCompactLines(codeStat.additions)} code` : null,
  ].filter(Boolean);
  let progress: string | null = null;
  if (summary && summary.files !== null && summary.files > 0) {
    if (reviewed) progress = "✓";
    else if (summary.totalReviewable > 0)
      progress = `${summary.viewedReviewable}/${summary.totalReviewable}`;
    else progress = `${summary.viewedTotal}/${summary.files}`;
  }
  const openFindings = summary?.openFindings ?? 0;
  const unsentDrafts = summary?.unsentDrafts ?? 0;
  return {
    reviewed,
    subtitle: parts.join(" · "),
    progress,
    loading: loading && (summary?.files ?? null) === null && entry.commits > 0,
    attentionTitle:
      openFindings + unsentDrafts > 0 ? `${openFindings} findings, ${unsentDrafts} drafts` : null,
  };
}

const StackRow = memo(function StackRow({
  entry,
  summary,
  loading,
  checked,
  selecting,
  onOpen,
  onCheck,
  onKey,
}: {
  entry: StackEntry;
  summary: StackBranchSummary | undefined;
  /** Summaries are still being read, this branch's perhaps among them. */
  loading: boolean;
  checked: boolean;
  /** Select mode: each row shows its checkbox, and a click checks the row. */
  selecting: boolean;
  onOpen: (key: ChangeKey) => void;
  onCheck: (key: ChangeKey, shift: boolean) => void;
  onKey: (event: KeyboardEvent<HTMLElement>, key: ChangeKey) => void;
}) {
  const meta = stackRowMeta(entry, summary, loading);
  return (
    <li className="flex min-w-0 items-start gap-2">
      {selecting ? (
        <RowCheck
          rowKey={entry.key}
          checked={checked}
          selecting={selecting}
          label={`Select ${entry.number !== null ? `#${entry.number} ` : ""}${entry.branch}`}
          onCheck={onCheck}
          onKey={onKey}
          className="mt-2.5 ms-1"
        />
      ) : null}
      <Item
        asChild
        size="xs"
        className={cx(
          "min-w-0 flex-1 cursor-pointer flex-col items-stretch gap-1",
          checked && "bg-state-active hover:bg-state-active",
        )}
      >
        <button
          type="button"
          data-testid="sc-rail-stack-row"
          data-key={entry.key}
          aria-current={entry.current ? "page" : undefined}
          onClick={(event) => {
            if (selecting || event.shiftKey || event.metaKey || event.ctrlKey)
              onCheck(entry.key, event.shiftKey);
            else onOpen(entry.key);
          }}
          onKeyDown={(event) => onKey(event, entry.key)}
        >
          <span className="flex w-full min-w-0 items-center gap-2">
            <span
              className={cx(
                "min-w-0 flex-1 truncate font-mono text-[13px] leading-5",
                entry.current ? "font-semibold text-foreground" : "text-muted-foreground",
              )}
              title={entry.branch}
            >
              {entry.branch}
            </span>
            <StackState entry={entry} />
          </span>
          <span className="flex w-full min-w-0 items-center justify-between gap-2 text-xs leading-4 text-(--tertiary-foreground)">
            <span className="min-w-0 truncate tabular-nums">{meta.subtitle}</span>
            <span className="flex shrink-0 items-center gap-1.5 whitespace-nowrap tabular-nums">
              {meta.attentionTitle ? (
                <span
                  className="size-1.5 shrink-0 rounded-full bg-warning"
                  title={meta.attentionTitle}
                />
              ) : null}
              {meta.loading ? (
                <Skeleton className="h-2.5 w-8" />
              ) : meta.progress ? (
                <span
                  className={cx(
                    "font-mono text-[11px]",
                    meta.reviewed
                      ? "font-semibold text-success-foreground"
                      : "text-muted-foreground",
                  )}
                >
                  {meta.progress}
                </span>
              ) : null}
            </span>
          </span>
        </button>
      </Item>
    </li>
  );
});

function StackSection({
  detail,
  summary,
  go,
  onOverview,
}: {
  detail: Ready;
  summary: StackRead;
  go: Go;
  onOverview?: () => void;
}) {
  const onOpen = useMemo(() => (key: ChangeKey) => go({ key }, { inPlace: true }), [go]);
  const summaryByKey = useMemo(() => {
    const map = new Map<ChangeKey, StackBranchSummary>();
    for (const branch of summary?.branches ?? []) map.set(branch.key, branch);
    return map;
  }, [summary]);
  const reviewedStats = useMemo(() => {
    if (!summary) return null;
    const walkable = walkableStackBranches(summary.branches);
    if (walkable.length === 0) return null;
    let done = 0;
    for (const branch of walkable) if (isBranchReviewed(branch)) done += 1;
    return { done, total: walkable.length };
  }, [summary]);
  const stackKeys = useMemo(() => (detail.stack ?? []).map((entry) => entry.key), [detail.stack]);
  const openKeys = useMemo(() => openStackKeys(detail.stack ?? []), [detail.stack]);
  const scope = useRailScope(detail.row.key);
  const selection = useStackSelection(stackKeys, scope);
  const onKey = useSelectionKeys(selection);
  const root = useRef<HTMLElement>(null);
  useEscapeLayer(root, selection.clear, { open: selection.selecting });
  const stack = detail.stack ?? [];
  // A run's bar outlives the stack it acted on, so its outcome shows after the stack folds.
  if (stack.length < 2 && !selection.open) return null;
  return (
    <section
      ref={root}
      className="flex flex-col gap-1"
      aria-label="Stack"
      data-testid="sc-rail-stack"
    >
      <div className="flex min-w-0 items-center justify-between gap-2 pb-2">
        <div className="flex min-w-0 items-center gap-2">
          <StackIcon />
          <h2 className={cx(SECTION_LABEL_CLASS, "truncate")}>
            {reviewedStats ? `Stack · ${reviewedStats.done}/${reviewedStats.total}` : "Stack"}
          </h2>
        </div>
        <div className="flex shrink-0 items-center gap-3">
          <SelectLink selection={selection} open={openKeys} testId="sc-rail-stack-select" />
          {onOverview ? (
            <Button
              type="button"
              variant="link"
              size="sm"
              data-testid="sc-rail-stack-overview"
              onClick={onOverview}
              className={cx(TEXT_LINK, "whitespace-nowrap", COARSE_TARGET_CLASS)}
            >
              Overview
            </Button>
          ) : null}
        </div>
      </div>
      <ol className="m-0 flex list-none flex-col gap-1 p-0">
        {stack.map((entry) => (
          <StackRow
            key={entry.key}
            entry={entry}
            summary={summaryByKey.get(entry.key)}
            loading={summary === undefined || summary?.loading === true}
            checked={selection.selected.has(entry.key)}
            selecting={selection.selecting}
            onOpen={onOpen}
            onCheck={selection.check}
            onKey={onKey}
          />
        ))}
      </ol>
      {selection.open ? (
        <BulkBar
          selection={selection}
          variant="inline"
          scope={scope}
          className="items-start pt-2"
        />
      ) : null}
    </section>
  );
}

function duration(check: CheckRow, now: number): string {
  if (!check.startedAt) return "";
  const start = Date.parse(check.startedAt);
  const end = check.completedAt ? Date.parse(check.completedAt) : now;
  if (Number.isNaN(start) || Number.isNaN(end) || end < start) return "";
  const seconds = Math.round((end - start) / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function CheckLine({
  check,
  selected,
  onSelect,
}: {
  check: CheckRow;
  /** Null for a check that is not failing, which Fix does not take. */
  selected: boolean | null;
  onSelect: (id: string, include: boolean) => void;
}) {
  const name = check.workflow ? `${check.name} (${check.workflow})` : check.name;
  const body = (
    <>
      <CheckIcon outcome={check.outcome} />
      <span
        title={name}
        className={cx(
          "min-w-0 flex-1 truncate text-[13px] leading-5",
          check.outcome === "passed" || check.outcome === "skipped"
            ? "text-muted-foreground"
            : "text-foreground",
        )}
      >
        {name}
      </span>
      <span className="shrink-0 text-xs leading-4 text-(--tertiary-foreground)">
        {check.startedAt && !check.completedAt ? (
          <RelativeAge render={(now) => duration(check, now)} />
        ) : (
          duration(check, 0)
        )}
      </span>
    </>
  );
  return (
    <li className="flex min-w-0 items-center">
      {selected !== null ? (
        <Checkbox
          className="ms-2"
          checked={selected}
          label={`Include ${name} in Fix`}
          onChange={(include) => onSelect(checkId(check), include)}
        />
      ) : null}
      {check.url ? (
        <Item asChild size="row" className="min-w-0 flex-1 no-underline">
          <a href={check.url} target="_blank" rel="noreferrer">
            {body}
          </a>
        </Item>
      ) : (
        <Item size="row" className="min-w-0 flex-1">
          {body}
        </Item>
      )}
    </li>
  );
}

const settled = (row: CheckRow) => row.outcome === "passed" || row.outcome === "skipped";

/** "2 running · 9 passed". */
export function checksSummary(rows: readonly CheckRow[]): string {
  const count = (outcome: CheckRow["outcome"]) =>
    rows.filter((row) => row.outcome === outcome).length;
  const passed = rows.filter(settled).length;
  return [
    [count("failed"), "failed"],
    [count("pending"), "running"],
    [passed, "passed"],
  ]
    .filter(([n]) => n !== 0)
    .map(([n, word]) => `${n} ${word}`)
    .join(" · ");
}

/** The passed checks as one line: "Lint, Typecheck and 7 more". */
function passedLine(passed: readonly CheckRow[]): string {
  if (!passed.length) return "";
  const [first, second] = passed;
  if (passed.length === 1) return first!.name;
  if (passed.length === 2) return `${first!.name} and ${second!.name}`;
  return `${first!.name}, ${second!.name} and ${passed.length - 2} more`;
}

function RailNote({ message }: { message: string }) {
  return <EmptyState className="mx-2" messageClassName="m-0" message={message} />;
}

function FixButton({ count, onFix }: { count: number; onFix: () => void }) {
  const tooMany = count > MAX_FIX_CHECKS;
  let reason = `Start a thread that fixes ${count === 1 ? "this check" : `these ${count} checks`}`;
  if (count === 0) reason = "Select at least one failing check";
  else if (tooMany) reason = `Fix takes up to ${MAX_FIX_CHECKS} checks at a time`;
  return (
    <ReasonHint reason={reason} off={count === 0 || tooMany} className="flex px-2 pb-1">
      <CompactButton
        size="sm"
        variant="outline"
        className="min-w-0 flex-1"
        data-testid="sc-fix-checks"
        disabled={count === 0 || tooMany}
        onClick={onFix}
      >
        <Icon name="Toolbox" className="size-3.5 shrink-0" aria-hidden />
        {count > 1 ? `Fix ${count} checks` : "Fix"}
      </CompactButton>
    </ReasonHint>
  );
}

const NO_EXCLUDED: ReadonlySet<string> = new Set();

function CheckList({
  changeKey,
  value,
  problem,
}: {
  changeKey: ChangeKey;
  value: NonNullable<ChecksValue>;
  problem: Problem | null;
}) {
  const [expanded, setExpanded] = useState(false);
  // Every failure starts selected, including ones that fail later, so the reader's choice is what they left out.
  // Keyed by `value.head` so pushing a new head resets excluded check selections automatically.
  const [excludedState, setExcludedState] = useState<{
    head: string;
    ids: ReadonlySet<string>;
  }>(() => ({ head: value.head, ids: NO_EXCLUDED }));
  const excluded = excludedState.head === value.head ? excludedState.ids : NO_EXCLUDED;
  const [fix, setFix] = useState<FixTarget | null>(null);
  if (value.rows.length === 0) return <RailNote message="No checks on this head." />;
  const attention = value.rows.filter((row) => !settled(row));
  const passed = value.rows.filter(settled);
  const passedLabel = expanded ? "Hide passed" : passedLine(passed);
  const failing = value.rows.filter((row) => row.outcome === "failed");
  const chosen = failing.filter((row) => !excluded.has(checkId(row)));
  const onSelect = (id: string, include: boolean) =>
    setExcludedState((current) => {
      const base = current.head === value.head ? current.ids : NO_EXCLUDED;
      const next = new Set(base);
      if (include) next.delete(id);
      else next.add(id);
      return { head: value.head, ids: next };
    });
  return (
    <>
      {failing.length > 0 ? (
        <FixButton
          count={chosen.length}
          // The dialog keeps the head and checks seen now, whatever arrives meanwhile.
          onFix={() => setFix({ changeKey, head: value.head, checks: chosen })}
        />
      ) : null}
      {fix ? <FixDialog target={fix} onClose={() => setFix(null)} /> : null}
      <ul className="m-0 flex list-none flex-col p-0" data-testid="sc-rail-checks">
        {attention.map((check) => (
          <CheckLine
            key={checkId(check)}
            check={check}
            selected={check.outcome === "failed" ? !excluded.has(checkId(check)) : null}
            onSelect={onSelect}
          />
        ))}
        {passed.length > 0 ? (
          <li>
            <Button
              variant="ghost"
              aria-expanded={expanded}
              data-testid="sc-checks-toggle-passed"
              onClick={() => setExpanded((open) => !open)}
              className="h-auto w-full min-w-0 justify-start gap-2 px-2 py-1 text-start font-normal pointer-coarse:min-h-11"
            >
              <CheckIcon outcome="passed" />
              <span
                title={passedLabel}
                className="min-w-0 flex-1 truncate text-[13px] leading-5 text-muted-foreground"
              >
                {passedLabel}
              </span>
              <Chevron
                className={cx(
                  "shrink-0 transition-transform duration-150 motion-reduce:transition-none",
                  expanded && "rotate-180",
                )}
              />
            </Button>
          </li>
        ) : null}
        {expanded
          ? passed.map((check) => (
              <CheckLine key={checkId(check)} check={check} selected={null} onSelect={onSelect} />
            ))
          : null}
        {problem ? (
          <li className="px-2 pt-1 text-xs leading-4 text-muted-foreground">
            {describeProblem(problem)} These are the last checks bb read.
          </li>
        ) : null}
      </ul>
    </>
  );
}

function CheckRevision({ value, head }: { value: ChecksValue; head: string | null }) {
  if (!value || value.head === head) return null;
  return (
    <p className="m-0 px-2 pb-1 text-xs leading-4 text-warning" data-testid="sc-checks-other-head">
      Checks ran on <code title={value.head}>{shortId(value.head)}</code>.
      {head ? (
        <>
          {" "}
          Viewing <code title={head}>{shortId(head)}</code>.
        </>
      ) : null}
    </p>
  );
}

function ChecksSection({
  changeKey,
  head,
  pr,
}: {
  changeKey: ChangeKey;
  head: string | null;
  pr: PullRequestRead;
}) {
  const keys = useMemo(() => [changeKey], [changeKey]);
  const query = useRpcKeyedQuery({
    contract: sourceControlContract,
    method: "checksForChange",
    keys,
    enabled: pr.state !== "none",
  });
  const failure = useKeyedFailure(query, pr.state === "none" ? null : changeKey);
  const stalled = useRefreshFailure(query, changeKey);
  const facet = query.data?.[changeKey];
  const value = facet?.read?.value ?? null;
  let body;
  if (pr.state === "none")
    body = <RailNote message="Checks run once the branch has a pull request." />;
  else if (facet?.read)
    body = value ? <CheckList changeKey={changeKey} value={value} problem={facet.problem} /> : null;
  else if (pr.state !== "unread" && !pr.retrying && (facet?.problem || failure))
    body = (
      <div className="flex min-w-0 flex-col gap-2">
        <RailNote
          message={facet?.problem ? describeProblem(facet.problem) : "Couldn’t read checks."}
        />
        <Button
          variant="outline"
          size="xs"
          className="self-start pointer-coarse:min-h-11"
          // A call to bb that failed is made again; a pull request GitHub refused is read again.
          onClick={() => (failure ? void query.refetch() : pr.retry())}
        >
          Retry checks
        </Button>
      </div>
    );
  else
    body = (
      <div aria-busy="true" aria-label="Reading checks" className="flex flex-col gap-2 px-2 py-1">
        <Skeleton className="h-3 w-40" />
        <Skeleton className="h-3 w-32" />
      </div>
    );
  const summary = value ? checksSummary(value.rows) : "";
  return (
    <section className="flex flex-col gap-1" aria-label="Checks">
      <div className="flex items-baseline justify-between gap-2 pb-2">
        <h2 className={SECTION_LABEL_CLASS}>Checks</h2>
        {summary ? (
          <span
            title={summary}
            className="min-w-0 truncate text-xs leading-4 text-(--tertiary-foreground)"
          >
            {summary}
          </span>
        ) : null}
      </div>
      <CheckRevision value={value} head={head} />
      {value && !facet?.problem && stalled ? (
        <RailNote message="Checks couldn’t refresh. Showing the last results." />
      ) : null}
      {body}
    </section>
  );
}

export const RailSections = memo(function RailSections({
  detail,
  pr,
  summary,
  go,
  onOverview,
}: {
  detail: Ready;
  pr: PullRequestRead;
  summary: StackRead;
  go: Go;
  onOverview?: () => void;
}) {
  return (
    <>
      <StackSection detail={detail} summary={summary} go={go} onOverview={onOverview} />
      <ChecksSection changeKey={detail.row.key} head={detail.head} pr={pr} />
    </>
  );
});
