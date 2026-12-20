/**
 * The rail's Review section (board A): every finding and comment on the
 * Change, grouped by author, each with the checkbox the diff's annotation
 * and the thread tab's card share. bb's group carries its review run's
 * state and the action that starts one.
 */
import {
  experimental_useRpcMutation as useRpcMutation,
  experimental_useRpcQuery as useRpcQuery,
  useBbNavigate,
} from "@get-bb/plugin-sdk/app";
import { memo, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import { describeProblem, type Problem } from "../../core/change.ts";
import { parsePathChangeKey, reviewedByThreadIn } from "../../core/checkout-work.ts";
import type { ChangeKey } from "../../core/ids.ts";
import {
  groupItems,
  YOU_GROUP,
  type Draft,
  type ItemGroup,
  type ReviewItem,
  type ReviewRun,
} from "../../core/items.ts";
import { sourceControlContract } from "../../contract/rpc.ts";
import { cx, plural, shortAge, shortId } from "../format.ts";
import { useGuide } from "../guide-data.ts";
import { useChangeReview, useReviewActions } from "../review-data.ts";
import {
  countLabel,
  draftSpot,
  itemTitle,
  latestBatch,
  placeLabel,
  sendableDrafts,
  type StableReview,
} from "../review-model.ts";
import {
  BotMark,
  Checkbox,
  FixingMark,
  GitHubAvatar,
  PriorityChip,
  RunGlyph,
  YouMark,
} from "../review-ui.tsx";
import { BatchBanner } from "../send.tsx";
import { SLOPCOP_PLUGIN_ID, slopCopContract, slopCopInput } from "../slopcop-contract.ts";
import { Badge } from "@bb-plugins/ui/badge";
import { Icon } from "@bb-plugins/ui/icon";
import { Item } from "@bb-plugins/ui/item";
import { Button } from "@bb-plugins/ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader } from "@bb-plugins/ui/empty";
import {
  INLINE_HIT_CLASS,
  ReasonHint,
  RelativeAge,
  REVIEW_TARGET,
  SECTION_LABEL_CLASS,
  TEXT_LINK,
} from "../ui.tsx";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { ReviewPager } from "./review-bar.tsx";
import { FocusContext, useIsFocused, type Spot } from "./review-focus.ts";

const NOTE = "m-0 px-2 text-xs leading-4 text-muted-foreground";

// ── bb's run ───────────────────────────────────────────────────────────

type Started = { runKey: string | null; text: string; tone: "quiet" | "warning" } | null;

/**
 * Why no review can start here, if none can, and what the run's line says
 * before one has. A branch named by its checkout's path that no thread works
 * in has its guide say why; once a thread works there (`handedOver`), its
 * runs are on the thread's review, whatever the guide's read says yet.
 */
function runBlock(
  changeKey: ChangeKey,
  handedOver: boolean,
  problem: Problem | null | undefined,
): { unavailable: string | null; idle: string } {
  const guideSays = problem?.kind === "unavailable" ? problem.detail : null;
  if (handedOver) {
    const path = parsePathChangeKey(changeKey)?.path;
    return {
      unavailable: guideSays ?? (path ? reviewedByThreadIn(path) : null),
      idle: "Runs on the thread's review",
    };
  }
  return {
    unavailable: guideSays,
    idle: guideSays ? "Needs a thread in this checkout" : "No review yet",
  };
}

/** "finished" means the thread stopped without submitting a report. Only a
 * report for the displayed commit can say how many findings this revision has. */
function RunResult({ run, matches }: { run: ReviewRun; matches: boolean }) {
  if (!matches)
    return (
      <span title={run.head} className="min-w-0 truncate text-xs text-warning">
        Different commit · {shortId(run.head)}
      </span>
    );
  switch (run.state) {
    case "running":
      return (
        <>
          <RunGlyph state="running" />
          <span className="text-warning">Reviewing…</span>
        </>
      );
    case "failed":
      return (
        <>
          <RunGlyph state="failed" />
          <span>Failed</span>
        </>
      );
    case "finished":
      return (
        <span className="text-warning" title="The review thread finished without a report">
          No report
        </span>
      );
    case "reported":
      return (
        <>
          {run.findings ? (
            <Icon name="MessageSquare" className="size-3 shrink-0 text-warning" aria-hidden />
          ) : (
            <RunGlyph state="done" />
          )}
          <span className="whitespace-nowrap">{plural(run.findings, "finding")}</span>
        </>
      );
  }
}

function RunSummary({ summary }: { summary: string }) {
  const [full, setFull] = useState(false);
  const long = summary.length > 200;
  return (
    <div className="min-w-0 basis-full">
      <p className="m-0 text-[13px] leading-5 text-muted-foreground [overflow-wrap:anywhere]">
        {long && !full ? summary.slice(0, 196).trimEnd() + "…" : summary}
      </p>
      {long ? (
        <Button
          variant="link"
          size="sm"
          className={cx(TEXT_LINK, REVIEW_TARGET)}
          aria-expanded={full}
          onClick={() => setFull(!full)}
        >
          {full ? "Show less" : "Show full summary"}
        </Button>
      ) : null}
    </div>
  );
}

function runForHead(runs: readonly ReviewRun[] | undefined, head: string | null) {
  return runs?.find((each) => each.head === head) ?? runs?.[0] ?? null;
}

function useStartReview(changeKey: ChangeKey, head: string | null, run: ReviewRun | null) {
  const start = useRpcMutation({ contract: sourceControlContract, method: "startReview" });
  const [started, setStarted] = useState<Started>(null);
  const runKey = run ? `${head}:${run.threadId}:${run.state}:${run.findings}` : head;
  // Clear stale start feedback automatically once a newer run arrives.
  const activeStarted = started && started.runKey === runKey ? started : null;
  const onStart = () => {
    setStarted(null);
    start.mutate({ key: changeKey }).then(
      (result) =>
        setStarted(
          result.ok
            ? {
                runKey,
                text: result.reused ? "Already reviewing" : "Review started",
                tone: "quiet",
              }
            : { runKey, text: result.message, tone: "warning" },
        ),
      (error: unknown) =>
        setStarted({
          runKey,
          text: error instanceof Error ? error.message : "Couldn't start the review.",
          tone: "warning",
        }),
    );
  };
  return { activeStarted, onStart, pending: start.isPending };
}

function StartFeedback({ activeStarted }: { activeStarted: Started }) {
  if (!activeStarted) return null;
  return (
    <output
      role={activeStarted.tone === "warning" ? "alert" : "status"}
      data-testid={activeStarted.tone === "warning" ? "sc-review-start-warning" : undefined}
      className={cx(
        "basis-full [overflow-wrap:anywhere]",
        activeStarted.tone === "warning" && "text-warning",
      )}
    >
      {activeStarted.text}
    </output>
  );
}

function RunStatus({
  changeKey,
  head,
  run,
  handedOver,
}: {
  changeKey: ChangeKey;
  run: ReviewRun | null;
  head: string | null;
  handedOver: boolean;
}) {
  const navigate = useBbNavigate();
  const { unavailable, idle } = runBlock(changeKey, handedOver, useGuide(changeKey).view?.problem);
  const { activeStarted, onStart, pending } = useStartReview(changeKey, head, run);
  const matches = head !== null && head === run?.head;
  const canStart = !matches || run?.state !== "running";
  const label = !run ? "Review with bb" : matches ? "Run again" : "Review this commit";
  return (
    <div
      className="flex min-w-0 basis-full flex-wrap items-center gap-x-2 gap-y-1 text-xs leading-4 text-muted-foreground"
      data-testid="sc-review-run"
    >
      {run ? (
        <>
          <RunResult run={run} matches={matches} />
          <Button
            variant="ghost"
            tone="muted"
            size="xs"
            className={cx("ms-auto", REVIEW_TARGET)}
            onClick={() => navigate.toThread(run.threadId, { split: true })}
          >
            Open
          </Button>
        </>
      ) : unavailable ? (
        <span className="min-w-0 truncate" title={unavailable}>
          {idle}
        </span>
      ) : null}
      {canStart ? (
        <ReasonHint reason={unavailable}>
          <Button
            variant="outline"
            size="xs"
            className="pointer-coarse:min-h-11"
            disabled={pending || unavailable !== null}
            data-testid="sc-review-start"
            onClick={onStart}
          >
            {pending ? "Starting…" : label}
          </Button>
        </ReasonHint>
      ) : null}
      {!run && unavailable ? <span className="sr-only">{unavailable}</span> : null}
      <StartFeedback activeStarted={activeStarted} />
      {matches && run?.state === "reported" && run.summary ? (
        <RunSummary key={run.threadId} summary={run.summary} />
      ) : null}
    </div>
  );
}

// ── SlopCop's run ──────────────────────────────────────────────────────

type SlopCopInput = { repo: string; number: number };

/** SlopCop's state for the pull request; null when SlopCop is not installed or did not answer. */
function useSlopCop(input: SlopCopInput | null) {
  const query = useRpcQuery({
    contract: slopCopContract,
    pluginId: SLOPCOP_PLUGIN_ID,
    method: "pullRequestReview",
    input: input ?? { repo: "-/-", number: 1 },
    enabled: input !== null,
  });
  return input && !query.error ? (query.data ?? null) : null;
}

function SlopCopStatus({
  input,
  state,
}: {
  input: SlopCopInput;
  state: NonNullable<ReturnType<typeof useSlopCop>>;
}) {
  const again = useRpcMutation({
    contract: slopCopContract,
    pluginId: SLOPCOP_PLUGIN_ID,
    method: "runPullRequestAgain",
  });
  const [message, setMessage] = useState<string | null>(null);
  const onRun = () => {
    setMessage(null);
    again.mutate(input).then(
      (result) => setMessage(result.ok ? null : result.message),
      (error: unknown) =>
        setMessage(error instanceof Error ? error.message : "Couldn't start SlopCop."),
    );
  };
  const run = (
    <ReasonHint reason={state.canRunAgain ? null : state.reason}>
      <Button
        variant="link"
        size="sm"
        className={cx(TEXT_LINK, "text-xs font-medium", REVIEW_TARGET)}
        disabled={!state.canRunAgain || again.isPending}
        data-testid="sc-slopcop-run"
        onClick={onRun}
      >
        {again.isPending ? "Starting…" : "Run again"}
      </Button>
    </ReasonHint>
  );
  const quiet =
    "min-w-0 truncate text-[11px] leading-4 whitespace-pre text-(--tertiary-foreground)";
  let status;
  if (message)
    status = (
      <span className="min-w-0 truncate text-[11px] leading-4 text-warning" title={message}>
        {message}
      </span>
    );
  else if (state.state === "running")
    status = (
      <>
        <RunGlyph state="running" />
        <span className="min-w-0 truncate text-[11px] leading-4 text-warning">Reviewing…</span>
      </>
    );
  else if (state.state === "failed")
    status = (
      <>
        <RunGlyph state="failed" />
        <span className={quiet}>Failed</span>
      </>
    );
  else if (state.state === "done")
    status = (
      <>
        <RunGlyph state="done" />
        <span className={quiet}>
          {state.finishedAt ? (
            <>
              Done <RelativeAge render={(now) => shortAge(state.finishedAt!, now)} /> ago
            </>
          ) : (
            "Done"
          )}
        </span>
      </>
    );
  else status = <span className={quiet}>Not run</span>;
  return (
    <span className="flex min-w-0 items-center gap-2" data-testid="sc-slopcop-run-state">
      {status}
      {state.state === "running" ? null : run}
      {!state.canRunAgain && state.reason && state.state !== "running" ? (
        <span className="sr-only">{state.reason}</span>
      ) : null}
    </span>
  );
}

// ── Groups and rows ────────────────────────────────────────────────────

function GroupHeader({
  group,
  count,
  children,
}: {
  group: ItemGroup;
  count: number;
  children?: ReactNode;
}) {
  return (
    <div
      className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 px-2 pt-2 pb-1"
      data-testid="sc-review-group"
      data-group={group.id}
    >
      {group.kind === "person" ? (
        <GitHubAvatar login={group.label} className="size-4" />
      ) : group.kind === "you" ? (
        <YouMark />
      ) : (
        <BotMark />
      )}
      <span
        title={group.label}
        className="min-w-0 truncate text-xs leading-4 font-semibold text-foreground"
      >
        {group.label}
      </span>
      {count > 0 ? <Badge variant="count">{count}</Badge> : null}
      <span className="min-w-0 flex-1" />
      {children}
    </div>
  );
}

const ItemRow = memo(function ItemRow({
  item,
  checked,
  fixing,
  onToggle,
  onOpen,
}: {
  item: ReviewItem;
  checked: boolean;
  /** In an agent batch being fixed: progress instead of the checkbox (board A4). */
  fixing: boolean;
  onToggle: (id: string, checked: boolean) => void;
  onOpen: (item: ReviewItem) => void;
}) {
  const focused = useIsFocused(item.id);
  const title = itemTitle(item);
  const quiet = item.priority !== null && item.priority >= 2;
  return (
    <Item
      asChild
      size="row"
      className="min-w-0 pointer-coarse:gap-1"
      aria-current={focused || undefined}
      data-testid="sc-review-row"
      data-item={item.id}
    >
      <li>
        {fixing ? (
          <FixingMark />
        ) : (
          <Checkbox
            checked={checked}
            label={title}
            testId="sc-review-check"
            onChange={(next) => onToggle(item.id, next)}
          />
        )}
        <button
          type="button"
          title={title}
          onClick={() => onOpen(item)}
          className="flex min-w-0 flex-1 cursor-pointer flex-col justify-center gap-1 border-0 bg-transparent p-0 text-start max-md:min-h-11 pointer-coarse:min-h-11"
        >
          <span
            className={cx(
              "w-full min-w-0 truncate text-[13px] leading-4",
              quiet ? "text-muted-foreground" : "text-foreground",
              focused && "font-semibold",
            )}
          >
            {title}
          </span>
          <span className="flex min-w-0 items-center gap-2">
            {fixing ? (
              <span
                className="shrink-0 text-xs leading-4 text-warning"
                data-testid="sc-review-fixing"
              >
                Agent working
              </span>
            ) : item.priority !== null ? (
              <PriorityChip priority={item.priority} />
            ) : null}
            <span
              title={placeLabel(item.anchor)}
              className="min-w-0 truncate font-mono text-[11px] leading-4 text-muted-foreground"
            >
              {placeLabel(item.anchor)}
            </span>
            {item.origin.kind === "reader" ? (
              <span
                className="shrink-0 text-[11px] leading-4 text-(--tertiary-foreground)"
                data-testid="sc-review-sent"
              >
                Sent
              </span>
            ) : null}
            {item.state !== "open" ? (
              <span className="shrink-0 text-[11px] leading-4 text-(--tertiary-foreground)">
                {item.state === "outdated" ? "Outdated" : "Resolved"}
              </span>
            ) : null}
          </span>
        </button>
      </li>
    </Item>
  );
});

/** A pending or outdated draft: its first line and place; a pick scrolls the diff to it. */
const DraftRow = memo(function DraftRow({
  draft,
  spot,
  onOpen,
}: {
  draft: Draft;
  spot: Spot;
  onOpen: (spot: Spot) => void;
}) {
  const focused = useIsFocused(spot.id);
  const title =
    draft.body
      .split("\n")
      .find((line) => line.trim() !== "")
      ?.trim() || "Comment";
  return (
    <li className="flex min-w-0" data-testid="sc-review-draft" data-draft={draft.id}>
      <Item
        asChild
        size="row"
        className="min-w-0 flex-1 cursor-pointer flex-col items-stretch gap-1"
      >
        <button type="button" aria-current={focused || undefined} onClick={() => onOpen(spot)}>
          <span
            className={cx(
              "w-full min-w-0 truncate text-[13px] leading-4 text-foreground",
              focused && "font-semibold",
            )}
          >
            {title}
          </span>
          <span className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 truncate font-mono text-xs leading-4 text-(--tertiary-foreground)">
              {placeLabel(draft.anchor)}
            </span>
            <span
              className={cx(
                "shrink-0 text-[11px] leading-4",
                draft.state === "outdated" ? "text-(--tertiary-foreground)" : "text-warning",
              )}
            >
              {draft.state === "outdated" ? "Outdated" : "Pending"}
            </span>
          </span>
        </button>
      </Item>
    </li>
  );
});

const BB_GROUP: ItemGroup = { id: "bb", label: "bb review", kind: "bb" };
const SLOPCOP_GROUP: ItemGroup = { id: "slopcop", label: "SlopCop", kind: "slopcop" };

/**
 * The rail's groups. The reader's drafts (Pending) list with its sent
 * comments (Sent), so that group shows whenever either exists.
 */
function railGroups(
  items: readonly ReviewItem[],
  drafts: readonly Draft[],
): ReturnType<typeof groupItems> {
  const groups = groupItems(items);
  if (drafts.length === 0 || groups.some((entry) => entry.group.id === YOU_GROUP.id)) return groups;
  const at = groups[0]?.group.id === BB_GROUP.id ? 1 : 0;
  return groups.toSpliced(at, 0, { group: YOU_GROUP, items: [] });
}

function ItemGroups({
  groups,
  stable,
  runState,
  onToggle,
  onOpen,
}: {
  groups: ReturnType<typeof groupItems>;
  stable: StableReview;
  runState: Record<string, ReactNode>;
  onToggle: (id: string, checked: boolean) => void;
  onOpen: (spot: Spot) => void;
}) {
  const byId = useMemo(() => new Map(stable.items.map((item) => [item.id, item])), [stable.items]);
  const draftSpots = useMemo(
    () => new Map(stable.drafts.map((draft) => [draft.id, draftSpot(draft, byId)])),
    [stable.drafts, byId],
  );
  return groups.map(({ group, items }) => {
    const drafts = group.id === YOU_GROUP.id ? stable.drafts : [];
    return (
      <div
        key={group.id}
        className="flex min-w-0 flex-col"
        data-testid={drafts.length > 0 ? "sc-review-drafts" : undefined}
      >
        <GroupHeader group={group} count={items.length + drafts.length}>
          {runState[group.id]}
        </GroupHeader>
        <ul className="m-0 flex list-none flex-col p-0">
          {drafts.map((draft) => (
            <DraftRow
              key={draft.id}
              draft={draft}
              spot={draftSpots.get(draft.id)!}
              onOpen={onOpen}
            />
          ))}
          {items.map((item) => (
            <ItemRow
              key={item.id}
              item={item}
              checked={stable.selected.has(item.id)}
              fixing={stable.fixing.has(item.id)}
              onToggle={onToggle}
              onOpen={onOpen}
            />
          ))}
        </ul>
      </div>
    );
  });
}

/** "2 being fixed · 2 findings · 2 comments" (board A4): items being fixed count apart. */
function railCounts(fixing: number, rest: readonly ReviewItem[]): string {
  return [fixing > 0 ? `${fixing} being fixed` : null, countLabel(rest) || null]
    .filter(Boolean)
    .join(" · ");
}

function ReviewUnread({ error, refetch }: { error: string | null; refetch: () => void }) {
  if (error)
    return (
      <Empty size="sm">
        <EmptyHeader>
          <EmptyDescription>Couldn't read the review. {error}</EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button
            variant="link"
            size="sm"
            className={cx(TEXT_LINK, "relative text-xs font-medium", INLINE_HIT_CLASS)}
            onClick={refetch}
          >
            Try again
          </Button>
        </EmptyContent>
      </Empty>
    );
  return (
    <div aria-busy="true" aria-label="Reading the review" className="flex flex-col gap-2 px-2 py-1">
      <Skeleton className="h-3 w-40" />
      <Skeleton className="h-3 w-48" />
      <Skeleton className="h-3 w-32" />
    </div>
  );
}

/** Select all, and what a send would carry: "2 findings · 1 reply queued" (board A). */
function SelectionBar({
  all,
  selected,
  queued,
  actions,
}: {
  /** The items that can be checked: none being fixed. */
  all: readonly ReviewItem[];
  selected: ReadonlySet<string>;
  queued: number;
  actions: ReturnType<typeof useReviewActions>;
}) {
  const chosen = all.filter((item) => selected.has(item.id));
  const allChosen = chosen.length === all.length;
  const summary = [
    chosen.length > 0 ? countLabel(chosen) : null,
    queued > 0 ? `${plural(queued, "reply", "replies")} queued` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const onClick = () => {
    const ids = allChosen ? chosen : all.filter((item) => !selected.has(item.id));
    actions.setSelected(
      ids.map((item) => item.id),
      !allChosen,
    );
  };
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2 px-2 pt-2">
      <Button
        size="xs"
        variant="default"
        data-testid="sc-review-select-all"
        onClick={onClick}
        className="whitespace-pre"
      >
        {allChosen ? "Clear selection" : "Select all"}
      </Button>
      {summary ? (
        <span
          className="min-w-0 truncate text-xs leading-4 text-(--tertiary-foreground)"
          data-testid="sc-review-selection"
        >
          {summary}
        </span>
      ) : null}
    </div>
  );
}

/** The rail follows its visible author groups. The phone has a pager in the bottom bar. */
function ReviewHeading({
  counts,
  groups,
  fixing,
  inline,
}: {
  counts: string;
  groups: ReturnType<typeof groupItems>;
  fixing: StableReview["fixing"];
  inline: boolean;
}) {
  const open = useMemo(
    () =>
      inline
        ? []
        : groups.flatMap(({ items }) =>
            items.filter((item) => item.state === "open" && !fixing.has(item.id)),
          ),
    [inline, groups, fixing],
  );
  return (
    <div
      className={cx(
        "flex min-w-0 items-center gap-2 pb-2",
        !inline && "sticky top-0 z-10 bg-background",
      )}
    >
      <h2 className={SECTION_LABEL_CLASS}>Review</h2>
      <span
        title={counts || undefined}
        className="min-w-0 flex-1 truncate text-end text-xs leading-4 text-(--tertiary-foreground)"
      >
        {counts}
      </span>
      {open.length > 1 ? <ReviewPager items={open} compact /> : null}
    </div>
  );
}

export const ReviewSection = memo(function ReviewSection({
  changeKey,
  head,
  repo,
  number,
  handedOver,
  onReveal,
}: {
  changeKey: ChangeKey;
  head: string | null;
  onReveal?: () => void;
  /** A path review whose checkout a thread works in now: its runs are the listed Change's. */
  handedOver: boolean;
  /** "owner/name" and the pull request's number, for SlopCop's run; number null without one. */
  repo: string;
  number: number | null;
}) {
  const { review, stable, error, refetch } = useChangeReview(changeKey);
  const actions = useReviewActions(changeKey);
  const focus = useContext(FocusContext);
  const groups = useMemo(
    () => railGroups(stable.items, stable.drafts),
    [stable.items, stable.drafts],
  );
  const slopCopIn = useMemo(() => slopCopInput(repo, number), [repo, number]);
  const slopCop = useSlopCop(slopCopIn);
  const onToggle = useCallback(
    (id: string, checked: boolean) => actions.setSelected([id], checked),
    [actions],
  );
  const onOpen = useCallback(
    (spot: Spot) => {
      focus?.reveal(spot);
      onReveal?.();
    },
    [focus, onReveal],
  );
  const run = runForHead(review?.runs, head);
  // Items being fixed have no checkbox: they count apart, and Select all leaves them.
  const all = stable.items.filter((item) => !stable.fixing.has(item.id));
  const counts = railCounts(stable.items.length - all.length, all);
  const batch = latestBatch(stable.batches);
  const slopCopStatus =
    slopCopIn && slopCop ? <SlopCopStatus input={slopCopIn} state={slopCop} /> : null;
  // Each run's state beside its group's header.
  const runState: Record<string, ReactNode> = {
    bb: <RunStatus changeKey={changeKey} head={head} run={run} handedOver={handedOver} />,
    slopcop: slopCopStatus,
  };
  const hasGroup = (id: string) => groups.some((entry) => entry.group.id === id);
  const lateSlopCop = !hasGroup("slopcop") && slopCop !== null && slopCop.state !== "none";

  const body = !review ? (
    <ReviewUnread error={error} refetch={refetch} />
  ) : (
    <>
      {hasGroup("bb") ? null : (
        <GroupHeader group={BB_GROUP} count={0}>
          {runState.bb}
        </GroupHeader>
      )}
      <ItemGroups
        groups={groups}
        stable={stable}
        runState={runState}
        onToggle={onToggle}
        onOpen={onOpen}
      />
      {lateSlopCop ? (
        <GroupHeader group={SLOPCOP_GROUP} count={0}>
          {slopCopStatus}
        </GroupHeader>
      ) : null}
      {review.forge.problem ? (
        <p className={cx(NOTE, "pt-1")}>
          {describeProblem(review.forge.problem)} These are the last GitHub comments bb read.
        </p>
      ) : null}
      {all.length > 0 ? (
        <SelectionBar
          all={all}
          selected={stable.selected}
          queued={sendableDrafts(stable.drafts).length}
          actions={actions}
        />
      ) : null}
    </>
  );
  return (
    <section className="flex min-w-0 flex-col" aria-label="Review" data-testid="sc-rail-review">
      {batch ? (
        <div className="pb-3">
          <BatchBanner changeKey={changeKey} batch={batch} />
        </div>
      ) : null}
      <ReviewHeading
        counts={counts}
        groups={groups}
        fixing={stable.fixing}
        inline={Boolean(onReveal)}
      />
      {body}
    </section>
  );
});
