/**
 * What stands between a Change and merging, beside its review: the stack, the
 * checks on its pull request's head, and every open item. The review page
 * shows it as a tab in bb's own right sidebar (`DetailsTab`); a review in a
 * thread's side panel, which has no sidebar of its own, folds it out under
 * the header. `ReviewSignals` says at a glance what is in it, and opens it.
 */
import {
  experimental_useAppPanel as useAppPanel,
  experimental_useRpcKeyedQuery as useRpcKeyedQuery,
  experimental_useRpcQuery as useRpcQuery,
  experimental_useTabVisible as useTabVisible,
} from "@get-bb/plugin-sdk/app";
import { Button } from "@bb-plugins/ui/button";
import { Empty, EmptyDescription, EmptyHeader } from "@bb-plugins/ui/empty";
import { useIsCompactViewport } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { Icon } from "@bb-plugins/ui/icon";
import { Item } from "@bb-plugins/ui/item";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { useCallback, useMemo, type ReactNode } from "react";
import { describeProblem } from "../../core/change.ts";
import type { ChangeKey } from "../../core/ids.ts";
import { parseReviewPath, type ChangeDetail } from "../../core/review.ts";
import { sourceControlContract } from "../../contract/rpc.ts";
import { cx, plural } from "../format.ts";
import { useChangeReview } from "../review-data.ts";
import { SurfaceActive, useSurfaceActive } from "../surface-active.ts";
import {
  Hint,
  RetryButton,
  REVIEW_TARGET,
  SECTION_LABEL_CLASS,
  SourceControlTooltips,
} from "../ui.tsx";
import { useOpenAsk } from "./ask-panel.tsx";
import { useGo, useKeyedFailure, type Go } from "./hooks.ts";
import { BotIcon, Chevron } from "./icons.tsx";
import { usePullRequestRead } from "./pull-request-read.ts";
import { RailSections, stackRead, type StackRead } from "./rail.tsx";
import { FocusContext, pageFocus } from "./review-focus.ts";
import { ReviewSection } from "./review-section.tsx";

type Ready = Extract<ChangeDetail, { state: "change" }>;

/** The review page's tab in bb's right sidebar. */
export const DETAILS_TAB = {
  id: "details",
  context: { kind: "nav-panel", panelId: "source-control" },
  availability: "fixed",
} as const;

// ── At a glance ────────────────────────────────────────────────────────

type Signal = { id: string; label: string; tone: "error" | "warning" };

const TONE: Record<Signal["tone"], string> = {
  error: "text-destructive-text",
  warning: "text-warning",
};

/** Chips of the Change's row that hold it back; the others are good news, or told by the state. */
const BLOCKING = new Set(["conflicted", "conflicts", "failed", "changes", "running"]);

/** What holds the Change back from merging, most urgent first. */
function signalsOf({ row, ship }: Ready): Signal[] {
  if (row.state === "merged" || row.state === "closed") return [];
  const signals: Signal[] = [];
  for (const chip of row.chips)
    if (BLOCKING.has(chip.id))
      signals.push({
        id: chip.id,
        label: chip.id === "conflicted" ? "Conflicted in its checkout" : chip.label,
        tone: chip.tone === "warning" ? "warning" : "error",
      });
  // What the checkout holds that the remote lacks. Without a pull request the state under the
  // title already says Unpushed.
  for (const { id, detail } of ship)
    if (id === "committed" || (id === "pushed" && row.number !== null))
      for (const { text } of detail) signals.push({ id, label: text, tone: "warning" });
  return signals.toSorted((a, b) => Number(a.tone === "warning") - Number(b.tone === "warning"));
}

/** Where the details fold out in place, for a review with no sidebar of bb's beside it. */
export type DetailsFold = { open: boolean; toggle: () => void; close: () => void };

/**
 * What holds the Change back and how many items are open, on one line that
 * opens the details. With room it names each; narrower, the first and how
 * many more. On the page it is drawn only when there is something to say, as
 * bb's own button opens the sidebar; a fold's button always shows.
 */
export function ReviewSignals({
  detail,
  fold,
  phone,
}: {
  detail: Ready;
  fold: DetailsFold | null;
  /** A phone's bottom bar counts the open items already. */
  phone: boolean;
}) {
  const { stable } = useChangeReview(detail.row.key);
  const panel = useAppPanel();
  const signals = signalsOf(detail);
  const items = stable.items.filter((item) => item.state === "open").length;
  const count = phone ? 0 : items;
  if (!fold && signals.length === 0 && count === 0) return null;
  const told = [
    ...signals.map((signal) => signal.label),
    ...(items > 0 ? [plural(items, "open item")] : []),
  ].join(" · ");
  const action = fold ? `${fold.open ? "Hide" : "Show"} checks and review` : "Checks and review";
  return (
    <Hint label={told ? `${action} · ${told}` : action}>
      <Button
        variant="ghost"
        size="sm"
        aria-label={told ? `${action}: ${told}` : action}
        aria-expanded={fold?.open}
        data-testid="sc-review-signals"
        className={cx("h-6 min-w-0 shrink gap-2 px-2 text-xs font-normal", REVIEW_TARGET)}
        onClick={() => (fold ? fold.toggle() : panel.openTab({ tab: DETAILS_TAB }))}
      >
        {signals.map((signal, index) => (
          <span
            key={signal.id}
            data-signal={signal.id}
            className={cx("min-w-0 truncate", TONE[signal.tone], index > 0 && "hidden @4xl:inline")}
          >
            {signal.label}
          </span>
        ))}
        {signals.length > 1 ? (
          <span aria-hidden className="shrink-0 text-muted-foreground @4xl:hidden">
            +{signals.length - 1}
          </span>
        ) : null}
        {count > 0 ? (
          <span className="flex shrink-0 items-center gap-1 text-muted-foreground tabular-nums">
            <Icon name="MessageSquare" aria-hidden className="size-3.5" />
            {count}
          </span>
        ) : null}
        {fold && signals.length === 0 && count === 0 ? (
          <span className="min-w-0 truncate">Checks and review</span>
        ) : null}
        {fold ? <Chevron className={fold.open ? "rotate-180" : undefined} /> : null}
      </Button>
    </Hint>
  );
}

// ── The content ────────────────────────────────────────────────────────

/** The way back into a conversation started from a line, once there is one. */
function Conversation({ changeKey, onOpen }: { changeKey: ChangeKey; onOpen?: () => void }) {
  const keys = useMemo(() => [changeKey], [changeKey]);
  const query = useRpcKeyedQuery({
    contract: sourceControlContract,
    method: "askForChange",
    keys,
  });
  const openAsk = useOpenAsk(changeKey);
  if (!query.data?.[changeKey]?.threadId) return null;
  return (
    <Item asChild size="row" className="min-w-0 shrink-0 cursor-pointer">
      <button
        type="button"
        data-testid="sc-open-conversation"
        onClick={(event) => {
          onOpen?.();
          openAsk({ trigger: event.currentTarget });
        }}
      >
        <span className="shrink-0 text-muted-foreground">
          <BotIcon />
        </span>
        <span
          className="min-w-0 flex-1 truncate text-[13px] leading-5"
          title="Your questions to the agent"
        >
          Your questions to the agent
        </span>
        <Chevron className="-rotate-90" />
      </button>
    </Item>
  );
}

/** Signals the checks and the review below already list; the rest have nowhere else to be read. */
const LISTED = new Set(["failed", "running", "changes"]);

/**
 * What holds the Change back besides its checks and review: a conflict, or
 * work the remote lacks. The header names each where it has room, and only
 * counts them where it does not.
 */
function BranchSection({ detail }: { detail: Ready }) {
  const signals = signalsOf(detail).filter((signal) => !LISTED.has(signal.id));
  if (signals.length === 0) return null;
  return (
    <section className="flex flex-col gap-1" aria-label="Branch" data-testid="sc-details-branch">
      <h2 className={cx(SECTION_LABEL_CLASS, "pb-2")}>Branch</h2>
      <ul className="m-0 flex list-none flex-col p-0">
        {signals.map((signal) => (
          <li
            key={signal.id}
            title={signal.label}
            className={cx("min-w-0 truncate px-2 py-1 text-[13px] leading-5", TONE[signal.tone])}
          >
            {signal.label}
          </li>
        ))}
      </ul>
    </section>
  );
}

export function ChangeDetails({
  detail,
  summary,
  go,
  onOverview,
  onReveal,
}: {
  detail: Ready;
  summary: StackRead;
  go: Go;
  /** Opens the Stack tab; absent outside a stack. */
  onOverview?: () => void;
  /** Puts the details away once a pick is shown in the diff, where they cover it. */
  onReveal?: () => void;
}) {
  const { row } = detail;
  const pr = usePullRequestRead(detail);
  return (
    <>
      <BranchSection detail={detail} />
      <RailSections detail={detail} pr={pr} summary={summary} go={go} onOverview={onOverview} />
      <ReviewSection
        changeKey={row.key}
        repo={row.repo}
        number={row.number}
        pr={pr}
        decision={detail.ship.find((step) => step.id === "approval") ?? null}
        onReveal={onReveal}
      />
      <Conversation changeKey={row.key} onOpen={onReveal} />
    </>
  );
}

// ── bb's right sidebar ─────────────────────────────────────────────────

function Note({ children }: { children: ReactNode }) {
  return (
    <Empty size="sm">
      <EmptyHeader>
        <EmptyDescription>{children}</EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}

function TabDetails({ changeKey }: { changeKey: ChangeKey }) {
  const keys = useMemo(() => [changeKey], [changeKey]);
  const query = useRpcKeyedQuery({
    contract: sourceControlContract,
    method: "changeDetail",
    keys,
  });
  const detail = query.data?.[changeKey];
  const failure = useKeyedFailure(query, changeKey);
  const hasStack = detail?.state === "change" && (detail.stack?.length ?? 0) >= 2;
  const stack = useRpcQuery({
    contract: sourceControlContract,
    method: "stackSummary",
    input: { key: changeKey },
    enabled: hasStack,
  });
  const go = useGo();
  const onOverview = useCallback(
    () => go({ key: changeKey, tab: "stack" }, { inPlace: true }),
    [go, changeKey],
  );
  // A phone's sidebar is a drawer over the page: a pick puts it away to show the diff.
  const drawer = useIsCompactViewport();
  const panel = useAppPanel();
  if (!detail || detail.state === "pending")
    return failure ? (
      <Note>
        Couldn't read this change. {failure}{" "}
        <RetryButton onClick={() => void query.refetch()} pending={false} />
      </Note>
    ) : (
      <div aria-busy="true" aria-label="Reading this change" className="flex flex-col gap-2">
        <Skeleton className="h-3 w-24" />
        <Skeleton className="h-7 w-full" />
        <Skeleton className="h-7 w-full" />
      </div>
    );
  if (detail.state === "missing")
    return (
      <Note>
        {detail.problem ? describeProblem(detail.problem) : "bb doesn't know this change."}
      </Note>
    );
  return (
    <ChangeDetails
      detail={detail}
      summary={hasStack ? stackRead(stack) : null}
      go={go}
      onOverview={hasStack ? onOverview : undefined}
      onReveal={drawer ? () => void panel.close() : undefined}
    />
  );
}

/** The tab: the open Change's details, following the page from Change to Change. */
export function DetailsTab({ subPath }: { subPath: string }) {
  const key = useMemo(() => parseReviewPath(subPath).key, [subPath]);
  const visible = useTabVisible();
  const active = useSurfaceActive(visible);
  const focus = useMemo(() => (key ? pageFocus(key) : null), [key]);
  return (
    <SourceControlTooltips>
      <SurfaceActive.Provider value={active}>
        <div
          data-bb-plugin="source-control"
          data-testid="sc-details-tab"
          className="flex h-full min-h-0 min-w-0 flex-col gap-5 overflow-y-auto overscroll-contain px-4 py-4 text-foreground [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {/* A tab nobody can see reads nothing; what it read before draws at once when it shows. */}
          {!visible ? null : key ? (
            <FocusContext.Provider value={focus}>
              <TabDetails key={key} changeKey={key} />
            </FocusContext.Provider>
          ) : (
            <Note>Open a change to see its checks and review.</Note>
          )}
        </div>
      </SurfaceActive.Provider>
    </SourceControlTooltips>
  );
}
