import { taskLink } from "../contract/task-url.ts";
import { TaskUrlLink } from "./task-url-link.tsx";
import { ItemText } from "./item-text.tsx";
import { createPortal } from "react-dom";
import { openDeck, closeDeck, useDeck, leaveDeck } from "./triage-deck.tsx";
/**
 * Needs you: the queue above a Captain's composer.
 * bb mounts composer banners on every thread, so the banner
 * reads one shared, cached list of Captain ids and renders nothing on any
 * other thread, before any other read. bb hides the card while it is empty.
 */
import {
  experimental_useAppPanel as useAppPanel,
  useBbNavigate,
  useComposer,
  useSdk,
  useRealtimeConnectionState,
} from "@get-bb/plugin-sdk/app";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefCallback,
  type RefObject,
} from "react";
import { DEFAULT_ICON_GLYPH } from "../contract/icon.ts";
import {
  age,
  isNote,
  isSending,
  needsUser,
  nextWake,
  prepareQueue,
  deliveryLabel,
  type AskItem,
  type BlockedItem,
  type NoteItem,
  type QueueItem,
} from "../contract/queue.ts";
import {
  ASK_ANSWER_MAX,
  answerLength,
  answerLine,
  answerProblem,
  characters,
  normalizeAnswer,
  PLAN_APPROVE,
  PLAN_CHANGES,
  PLAN_FEEDBACK_MAX,
  PLAN_HOLD,
} from "../contract/ask-answer.ts";
import { hasImages } from "../contract/item-images.ts";
import { HOLD_ANSWER, isShipApproval, isShipCaution, SHIP_ANSWER } from "../contract/ship.ts";

import { surface } from "@bb-plugins/ui/surface";
import {
  BrowserPreview,
  directActions,
  formTarget,
  itemBrowser,
  openThreadForm,
  secretTitle,
  useReopen,
  usePageVisible,
  useSessionState,
  useFormPollOwner,
  useSplitLayoutReader,
  type DirectContext,
  type SessionState,
} from "./banner-actions.tsx";
import { NoteFooter, useSeeNote, useSeeOnFocus } from "./banner-notes.tsx";
import {
  BANNER_ACTION,
  BANNER_CONTROL,
  BannerButton,
  DisclosureToggle,
  DismissButton,
  TapButton,
  DismissRefusalBar,
  useDismiss,
  type ItemRead,
} from "./banner-dismiss.tsx";
import { GuidedSteps, isStepsAsk, StepRequestsProvider, useStepRequests } from "./banner-steps.tsx";
import { BANNER_PRIMARY, FOCUS_OUTLINE, TAP, useDisclosureToggle } from "./banner-tokens.ts";
export { TAP };
import { Alert, AlertDescription } from "@bb-plugins/ui/alert";
import { Button, CompactButton } from "@bb-plugins/ui/button";
import { useMediaQuery } from "@bb-plugins/ui/hooks/use-media-query";
import { Icon } from "@bb-plugins/ui/icon";
import { Kbd } from "@bb-plugins/ui/kbd";
import { Textarea } from "@bb-plugins/ui/textarea";
import {
  activeTaskNoticeItems,
  BannerRetryButton,
  CAPTAIN_OVERVIEW_TAB,
  InProgressBanner,
  OverviewButton,
  useInProgressBannerState,
  type ActiveTasksNotices,
} from "./in-progress-tasks.tsx";
export { CAPTAIN_OVERVIEW_TAB };
import { cn } from "@bb-plugins/ui/utils";
import { NO_INPUT } from "./collapsed-storage.ts";
import { useOverviewOnOpen } from "./overview-default.ts";
import { plural, useCaptainMutation, useCaptainQuery } from "./rpc-hooks.ts";
import { isShipAsk, ShipAskBody, ShipTitle, ShipTrouble, TitleWithTaskKey } from "./ship-ask.tsx";
import { ShipLinkGroup } from "./ship-links-card.tsx";
import { prefillText, useOtherDraft } from "./other-drafts.ts";
import { itemTitle, revealSnoozed, SnoozeMenu, useDefer } from "./snooze.tsx";
import { activeWorkTasks } from "./task-status.tsx";

const NO_UNAVAILABLE: readonly string[] = [];
/** Matches Tailwind `max-sm` (< 640 px) or touch-primary devices where tall asks cannot expand tasks inline. */
const PHONE_BANNER_QUERY = "(max-width: 639px), (pointer: coarse)";
/** `editing`: Other… is open here; its text is the item's shared draft (see other-drafts.ts).
 * `note`: A neutral note on a direct action's outcome, such as a sent reopen request. */
const CLOSED_UI = {
  editing: false,
  error: null as string | null,
  note: null as string | null,
  planOpen: false,
  detailOpen: false,
};
type PlanControl = { id: string; open: boolean; toggle: () => void };
type QueueReads = ReturnType<typeof useBannerReads>["reads"];
const ASKS_UNAVAILABLE = "Couldn’t refresh asks";

/** Ages and Later both read the clock; a minute is fine-grained enough for either. */
const TICK_MS = 30_000;
const MOBILE_ANSWER = "max-sm:h-auto max-sm:px-2 max-sm:py-1 max-sm:leading-4";
const ANSWER_ROW =
  "col-start-2 flex min-w-0 items-start gap-1.5 max-sm:col-span-2 max-sm:col-start-1";

// External contract harnesses (e.g. prompt-banner-contract) mount this banner with only
// captains/asks/crew mocked; real server unknown_method errors still show the failed state.
const isUnmockedRpc = (error: { code: string; message: string } | null | undefined): boolean =>
  error?.code === "unknown_method" && error.message.includes("renderSlot options.rpc");

const realRpcError = (error: { code: string; message: string } | null | undefined) =>
  isUnmockedRpc(error) ? undefined : error?.message;

const keepFocusIn = (root: HTMLElement | null): void => {
  if (root?.contains(document.activeElement)) root.focus();
};

export function NeedsYouBanner() {
  const { scope } = useComposer();
  return scope.kind === "thread" ? <CaptainGate threadId={scope.threadId} /> : null;
}

function MaintenanceBanner() {
  const status = useCaptainQuery("maintenanceStatus", NO_INPUT);
  const d = status.data;
  const { refetch } = status;
  const visible = usePageVisible();
  const connected = useRealtimeConnectionState() === "connected";
  const wasVisible = useRef(visible);
  useEffect(() => {
    const restored = !wasVisible.current && visible;
    wasVisible.current = visible;
    if (!visible || !connected) return;
    // BB invalidates live queries on reconnect. A visibility change alone needs a fresh read.
    if (restored) void refetch();
    const timer = window.setInterval(() => void refetch(), 30000);
    return () => window.clearInterval(timer);
  }, [refetch, visible, connected]);
  return (
    <section
      data-bb-plugin="captain"
      className="flex max-h-[52dvh] min-w-0 flex-col gap-1 overflow-y-auto px-3 py-2 text-sm [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    >
      <strong className="shrink-0 truncate">Captain maintenance is on</strong>
      {status.error && (
        <p data-captain-prose="" role="alert">
          Status unavailable. Check maintenance status in the CLI.
        </p>
      )}
      {d?.enabled && (
        <>
          <p data-captain-prose="" className="[overflow-wrap:anywhere]">
            {d.actor} · {d.at !== null && new Date(d.at).toISOString()} ·{" "}
            {d.reason || "No reason given"}
          </p>
          <p data-captain-prose="">Blocked: {d.blocked}</p>
          <p data-captain-prose="">Recovery: {d.stage}</p>
          <p data-captain-prose="">
            Rollback: {d.rollback}. {d.warning}
          </p>
          <p data-captain-prose="">{d.operator}</p>
          {d.decisions
            .filter((row) => row.state === "open" || row.state === "expired")
            .map((row) => (
              <DecisionControls key={row.id} row={row} closed={d.rollback === "closed"} />
            ))}
        </>
      )}
    </section>
  );
}

function DecisionControls({
  row,
  closed,
}: {
  row: import("../contract/rpc.ts").RecoveryDecision;
  closed: boolean;
}) {
  const mutation = useCaptainMutation("answerMaintenance");
  const [message, setMessage] = useState("");
  const [locked, setLocked] = useState(false);
  const [expired, setExpired] = useState(() => row.expiresAt <= Date.now());
  useEffect(() => {
    const timer = setTimeout(() => setExpired(true), Math.max(0, row.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [row.expiresAt]);
  const blocked = closed && row.action === "rollback";
  const expiry = `${expired || row.state === "expired" ? "Expired" : "Expires"} ${new Date(row.expiresAt).toISOString()}${blocked ? " · Rollback closed" : ""}`;
  async function answer(choice: "approved" | "rejected") {
    setLocked(true);
    setMessage("Recording…");
    try {
      const { id, incident, head, action, expiresAt } = row;
      await mutation.mutate({ id, incident, head, action, expiresAt, answer: choice });
      setMessage("Decision " + choice);
    } catch (error) {
      setLocked(false);
      setMessage(error instanceof Error ? error.message : "Check maintenance status");
    }
  }
  return (
    <div className="flex shrink-0 flex-col gap-1 border-t py-2">
      <p data-captain-prose="" className="break-all">
        Operator decision · {row.incident} · {row.action} · {row.head}
      </p>
      <span className="truncate" title={expiry}>
        {expiry}
      </span>
      {message && (
        <output className="truncate" title={message}>
          {message}
        </output>
      )}
      <div className="flex gap-2">
        {(["approved", "rejected"] as const).map((choice) => (
          <Button
            key={choice}
            variant="outline"
            className="min-h-11 min-w-11 truncate"
            disabled={
              locked || expired || row.state === "expired" || (blocked && choice === "approved")
            }
            onClick={() => void answer(choice)}
          >
            {choice === "approved" ? "Approve" : "Reject"}
          </Button>
        ))}
      </div>
    </div>
  );
}
function CaptainGate({ threadId }: { threadId: string }) {
  const captains = useCaptainQuery("captains", NO_INPUT);
  const isCaptain = captains.data === undefined ? null : captains.data.ids.includes(threadId);
  return (
    <>
      {isCaptain && captains.data?.maintenance && <MaintenanceBanner />}
      <OverviewOnOpen threadId={threadId} isCaptain={isCaptain} />
      {isCaptain && <Banner key={threadId} captainId={threadId} />}
    </>
  );
}

/**
 * Rides on the banner's slot, mounted on every thread before bb says which
 * are Captains, so a panel opened meanwhile still lands on Overview.
 */
function OverviewOnOpen({ threadId, isCaptain }: { threadId: string; isCaptain: boolean | null }) {
  const anchor = useOverviewOnOpen(threadId, isCaptain);
  return isCaptain === false ? null : <span ref={anchor} hidden data-captain-overview-anchor="" />;
}

export type Action = {
  label: string;
  run: () => void;
  primary?: boolean;
  recommended?: boolean;
  /** Hover tooltip describing what the action does. */
  tooltip?: string;
  /** Opens the manual step (a link, a browser, a form) rather than answering. */
  direct?: boolean;
  /** The host a direct link opens, shown on its button. */
  host?: string;
  /** A leading icon for a direct action. */
  icon?: string;
  /** Shown but not clickable, such as a request already sent. */
  disabled?: boolean;
  /**
   * An answer Alt- or Shift-click puts in Other… instead of sending, so the
   * user can add a caveat; absent where a click must stay the only way, as on Ship.
   */
  prefill?: string;
  /** One line on what the answer means, from `--option "Label | detail"`. */
  detail?: string;
  /** Focus comes back to this button when the box it opened is cancelled, as Request changes'. */
  restoresFocus?: boolean;
  /** One of a ship ask's answers, which share one row (see `ActionList`). */
  shipAnswer?: boolean;
};

function useBannerReads(captainId: string) {
  const input = useMemo(() => ({ captainId }), [captainId]);
  const asks = useCaptainQuery("asks", input);
  const crew = useCaptainQuery("crew", input);
  const notes = useCaptainQuery("notes", input);
  const tasks = useCaptainQuery("activeTasks", input);
  const now = useNow([asks.data?.items, crew.data?.items, notes.data?.items]);
  const prepared = useMemo(
    () => prepareQueue(asks.data, crew.data, notes.data, now),
    [asks.data, crew.data, notes.data, now],
  );
  const stepRequests = useStepRequests(crew, asks);
  const activeTasks = useMemo(() => activeWorkTasks(tasks.data?.tasks), [tasks.data]);
  const hasTasks = tasks.data !== undefined;
  const inProgress = useInProgressBannerState(captainId);
  const tasksUnmocked = isUnmockedRpc(tasks.error);
  const errMsg = realRpcError(tasks.error) ?? null;
  const notices: ActiveTasksNotices | undefined =
    hasTasks || errMsg !== null
      ? {
          refreshError: hasTasks ? errMsg : null,
          crewError: tasks.data?.crewError ?? null,
          unavailable: tasks.data?.unavailable ?? NO_UNAVAILABLE,
          isFetching: tasks.isFetching,
          onRetry: () => void tasks.refetch(),
        }
      : undefined;
  return {
    // Any source can supply the saved selection or a higher-priority card.
    loading: [asks, crew, notes].some((read) => read.data === undefined && read.error === null),
    prepared,
    now,
    stepRequests,
    reads: {
      tasks: activeTasks,
      tasksLoading: !tasksUnmocked && notices === undefined,
      tasksError: hasTasks ? null : errMsg,
      tasksReady: hasTasks || tasksUnmocked,
      notices,
      inProgress,
      asksError: asks.error?.message,
      crewError: crew.error?.message,
      notesError: realRpcError(notes.error),
      laterCount: prepared.allItems.filter(
        (item) => item.snoozedUntil !== null && item.snoozedUntil > now,
      ).length,
      refetch: (read: ItemRead) => void { asks, crew, notes }[read].refetch(),
    },
  };
}

function Banner({ captainId }: { captainId: string }) {
  const { loading, prepared, now, stepRequests, reads } = useBannerReads(captainId);
  if (loading) return null;
  return (
    <StepRequestsProvider value={stepRequests}>
      <Queue key={captainId} captainId={captainId} prepared={prepared} reads={reads} now={now} />
    </StepRequestsProvider>
  );
}

export function useShipAskReview(captainId: string, item: QueueItem | undefined) {
  const shipAskId = item?.kind === "ask" && item.askKind === "ship" ? item.id : null;
  const input = useMemo(() => ({ captainId, askId: shipAskId ?? "a0" }), [captainId, shipAskId]);
  const review = useCaptainQuery("shipReview", input, shipAskId !== null);
  const preview = review.data?.summary ?? (item?.kind === "ask" ? item.ship : null);
  const errorReason = review.error?.message ?? review.data?.unavailableReason ?? null;
  return { review, caution: shipAskId !== null && isShipCaution(preview, errorReason) };
}

const PLAN_OPEN_LINES = 24;
/** The most of a plan the loading reserve reads: more than its box can show at any width. */
const PLAN_RESERVE_CHARS = 4000;

/** One line of a plan's loading reserve: where it starts in the plan, its text, and whether it is a heading. */
type PlanReserveLine = { at: number; text: string; heading: boolean };

/**
 * The lines that hold the plan's height while bb's Markdown loads (it renders
 * an empty `aria-busy` box first), so the banner does not shrink and grow back
 * as the plan arrives: the plan's first `lines` non-empty source lines. The
 * box sets them as bb's collapsed Markdown sets its blocks, one block per line
 * with headings keeping their margins, inside the same scrollable box, so the browser
 * wraps them at the box's real width. It reads only that prefix, at most
 * `PLAN_RESERVE_CHARS`, however long the plan is.
 */
export function planReserve(content: string, lines: number): PlanReserveLine[] {
  const shown: PlanReserveLine[] = [];
  for (
    let start = 0, budget = PLAN_RESERVE_CHARS;
    shown.length < lines && start < content.length && budget > 0;
  ) {
    const nl = content.indexOf("\n", start);
    const end = nl === -1 || nl - start > budget ? Math.min(content.length, start + budget) : nl;
    const text = content.slice(start, end).trim();
    const at = start;
    budget -= end - start + 1;
    start = end + 1;
    if (!text) continue;
    const marker = /^#{1,6}\s+/u.exec(text);
    shown.push({
      at,
      text: marker ? text.slice(marker[0].length) : text,
      heading: marker !== null,
    });
  }
  return shown;
}

const PLAN_CODE =
  "[&_:not(pre)>code]:rounded-sm! [&_:not(pre)>code]:bg-muted/60! [&_:not(pre)>code]:px-1! [&_:not(pre)>code]:py-0! [&_:not(pre)>code]:text-[0.85em]! [&_:not(pre)>code]:leading-[inherit]! [&_:not(pre)>code]:whitespace-normal! [&_:not(pre)>code]:wrap-anywhere!";

/** Holds a text's height until bb's Markdown has drawn it. The plan's box cuts what it does not show. */
const reservePlan = (text: string) => (
  <div aria-hidden data-plan-reserve="" className="invisible hidden [[aria-busy=true]+&]:block">
    <div className={cn(READABLE, "break-words whitespace-pre-wrap")}>
      {planReserve(text, PLAN_OPEN_LINES).map((line) => (
        // bb's Markdown gives a heading these margins; other blocks have none collapsed.
        <div
          key={line.at}
          className={line.heading ? "mt-4 mb-2 font-semibold first:mt-0" : undefined}
        >
          {line.text}
        </div>
      ))}
    </div>
  </div>
);

function PlanPreview({
  captainId,
  id,
  content,
  open,
  expand,
}: {
  captainId: string;
  id: string;
  content: string;
  open: boolean;
  expand?: () => void;
}) {
  return (
    <div className="flex min-h-0 min-w-0 flex-col rounded-lg border border-border">
      <div
        id={id}
        ref={observeBannerOverflow}
        data-plan-preview=""
        data-captain-prose=""
        className={cn(
          PANEL_SCROLL,
          PLAN_CODE,
          FOCUS_OUTLINE,
          "min-h-11 px-3 py-2.5 text-sm leading-relaxed wrap-anywhere",
          // Open, it scrolls with the panel.
          !open && "max-h-[12lh]",
          // With the keyboard up, keep the full-plan trigger instead of a single faded line.
          expand && "max-sm:max-h-[280px] max-sm:[@media(max-height:550px)]:hidden",
        )}
      >
        <div>
          <ItemText
            captainId={captainId}
            content={content}
            className={READABLE}
            reserve={reservePlan}
          />
        </div>
      </div>
      {expand && (
        <CompactButton
          type="button"
          variant="ghost"
          size="sm"
          className={cn(TAP, FOCUS_OUTLINE, "shrink-0 sm:hidden")}
          onClick={expand}
        >
          Read full plan <Icon name="ArrowUpRight" aria-hidden className="size-3.5!" />
        </CompactButton>
      )}
    </div>
  );
}

/** A pending secret or sudo request's purpose, and where its value goes: never to Captain. */
function renderFormRequestBody(item: BlockedItem) {
  const purpose = item.secret?.purpose ?? item.sudo?.purpose ?? null;
  const note = item.sudo
    ? "Approve it in the secure form; Captain never sees the password."
    : `Enter ${item.secret?.names.length === 1 ? "it" : "them"} in the secure form; Captain never sees the value.`;
  return (
    <div
      data-captain-prose=""
      className="col-start-2 flex min-w-0 flex-col gap-2 text-sm leading-relaxed text-foreground max-sm:col-span-2 max-sm:col-start-1"
    >
      {item.sudo ? (
        <p className="m-0 wrap-anywhere">
          Runs <code dir="ltr">{item.sudo.command}</code>
          {item.sudo.host ? ` on ${item.sudo.host}` : ""}.
        </p>
      ) : null}
      {purpose ? (
        <p dir="auto" className="m-0 wrap-anywhere">
          {purpose}
        </p>
      ) : null}
      <p className="m-0">{note}</p>
    </div>
  );
}

/**
 * The item's browser session: a headless one's live view, and a line once
 * the session has ended, so a dead session never looks actionable.
 */
function renderSessionView(item: QueueItem, model: AskCardModel, isPhone: boolean) {
  const browser = itemBrowser(item);
  if (browser === null) return null;
  const ended = model.sessionState === "ended";
  return (
    <>
      {browser.backend === "local" ? (
        <BrowserPreview key={browser.sessionId} session={browser} ended={ended} compact={isPhone} />
      ) : null}
      {ended ? (
        <output className="m-0 block text-xs text-muted-foreground">
          The browser session ended
          {browser.threadId === model.captainId ? "." : "; ask the crew to reopen it."}
        </output>
      ) : null}
    </>
  );
}

function renderDetail(model: AskCardModel, content: string, onToggleGone: () => void) {
  const { item } = model;
  return model.full ? (
    <div
      data-plan-preview={model.plan ? "" : undefined}
      data-captain-prose=""
      className={cn("min-w-0 text-sm leading-relaxed wrap-anywhere", model.plan && PLAN_CODE)}
    >
      <ItemText key={item.key} captainId={model.captainId} content={content} />
    </div>
  ) : model.plan ? (
    <PlanPreview
      key={item.key}
      captainId={model.captainId}
      id={model.plan.id}
      content={content}
      open={model.plan.open}
      expand={isPlanAsk(item) ? () => openDeck(model.captainId, item.key) : undefined}
    />
  ) : (
    <Detail
      key={item.key}
      captainId={model.captainId}
      roomy={actionable(item)}
      open={model.detailOpen}
      setOpen={(detailOpen) => model.patchUi({ detailOpen })}
      content={content}
      onToggleGone={onToggleGone}
      onExpand={() => model.see(item)}
    />
  );
}
function QueueBody({ model, onToggleGone }: { model: AskCardModel; onToggleGone: () => void }) {
  const { item } = model;
  const isPhone = useMediaQuery(PHONE_BANNER_QUERY);
  if (item.kind === "blocked" && (item.secret || item.sudo)) return renderFormRequestBody(item);
  const preview = renderSessionView(item, model, isPhone);
  const ship = item.kind === "ask" && isShipAsk(item) && (
    <ShipAskBody key={item.key} captainId={model.captainId} item={item} review={model.shipReview} />
  );
  if (!model.detail && !preview) return ship || null;
  return (
    <div
      className={cn(
        "col-start-2 min-w-0 max-sm:col-span-2 max-sm:col-start-1",
        model.detail && "flex flex-col gap-2",
        isPlanAsk(item) && !model.full && "min-h-0",
      )}
    >
      {ship}
      {model.detail ? (
        <>
          {renderDetail(model, model.detail, onToggleGone)}
          {item.kind === "blocked" && item.plan ? (
            <p data-captain-prose="" className="m-0 text-2xs leading-4 text-muted-foreground">
              Approve or revise it in the thread’s own plan form; Captain never answers it.
            </p>
          ) : null}
        </>
      ) : null}
      {preview}
    </div>
  );
}

/**
 * The final editor can hand focus to the same frame after All clear mounts.
 * workaround:captain/composer-banner-clip
 * Host `chrome: "card"` owns the outer PromptStackCard frame and edge; keep
 * overflow-hidden + rounded-lg here so expanded popover surfaces clip cleanly
 * until core's PluginComposerBanners wrapper adds overflow-hidden.
 */
// A size container, so the counts row stacks by the banner's width (`@max-lg`).
const FRAME_CLASS_NAME = `@container flex min-w-0 flex-col overflow-hidden rounded-lg text-xs text-foreground ${FOCUS_OUTLINE}`;

function queueEmptyStatus(reads: QueueReads) {
  const { notices, tasksError, tasksReady, asksError, crewError } = reads;
  if (asksError !== undefined) return { label: ASKS_UNAVAILABLE, degraded: true, hideLater: true };
  if (crewError !== undefined) return { label: "Crew status unavailable", degraded: true };
  const retrying = notices?.isFetching;
  const onRetry = notices?.onRetry;
  if (tasksError !== null) {
    return { label: "Couldn’t load tasks", title: tasksError, degraded: true, onRetry, retrying };
  }
  const incomplete = activeTaskNoticeItems(notices);
  const first = incomplete[0];
  if (first !== undefined) {
    return {
      label: first.text,
      title: incomplete.map((entry) => entry.title).join(" · "),
      degraded: first.retryable,
      onRetry: first.retryable ? onRetry : undefined,
      retrying,
    };
  }
  return tasksReady ? { label: "All clear", degraded: false } : null;
}

function renderQueueEmpty(
  id: string,
  reads: QueueReads,
  focusReturnRef: RefCallback<HTMLElement>,
  later: ReactNode,
) {
  const { tasks, tasksLoading, tasksError, notices, inProgress, asksError, crewError } = reads;
  if (asksError === undefined && crewError === undefined) {
    if (tasksLoading) return null;
    if (tasks.length > 0 && tasksError === null) {
      return (
        <InProgressBanner
          id={id}
          tasks={tasks}
          open={inProgress.open}
          onToggleOpen={inProgress.onToggleOpen}
          notices={notices}
          focusReturnRef={focusReturnRef}
          extra={later}
        />
      );
    }
  }
  const status = queueEmptyStatus(reads);
  if (status === null) return null;
  return (
    <div className="flex min-h-8 w-full min-w-0 items-center gap-1.5 px-3 py-1.5 text-xs text-foreground pointer-coarse:py-0 max-sm:px-2.5">
      <Icon
        name={status.degraded ? "AlertTriangle" : DEFAULT_ICON_GLYPH}
        aria-hidden
        className={cn(
          "size-3.5 shrink-0",
          status.degraded ? "text-warning-text" : "text-foreground",
        )}
      />
      <span
        id={id}
        title={status.title}
        className="min-w-0 flex-1 truncate font-medium text-foreground"
      >
        {status.label}
      </span>
      {status.onRetry !== undefined ? (
        <BannerRetryButton retrying={status.retrying ?? false} onRetry={status.onRetry} />
      ) : null}
      {status.hideLater ? null : later}
      <OverviewButton className="-mr-1.5" />
    </div>
  );
}

function useAskCardModel(args: {
  captainId: string;
  id: string;
  item: QueueItem | undefined;
  root: HTMLElement | null;
  see: (item: QueueItem | undefined) => void;
  dismiss: () => void;
  advance: () => void;
}) {
  const { captainId, id, item, root, see, dismiss } = args;
  const itemKey = item?.key ?? null;
  const navigate = useBbNavigate();
  const sdk = useSdk();
  const sending = item !== undefined && isSending(item);
  const ui = useItemUi(itemKey);
  const [draft, setDraft] = useOtherDraft(captainId, itemKey);
  const other = ui.editing ? (draft ?? "") : null;
  const setOther = (value: string | null) => {
    setDraft(value);
    ui.patchUi({ editing: value !== null });
  };
  const commands = useItemCommands(captainId, itemKey, root, ui.setError, other !== null);
  const restoreOtherFocus = useRef(false);
  const focusOther = useCallback((node: HTMLButtonElement | null) => {
    if (!node || !restoreOtherFocus.current) return;
    restoreOtherFocus.current = false;
    node.focus();
  }, []);
  const { review: shipReview, caution: shipCaution } = useShipAskReview(captainId, item);
  const disabled = sending || commands.pending;
  const browser = itemBrowser(item);
  const session = useSessionState(browser);
  const reopen = useReopen(captainId, browser, ui.tell, ui.failNote);
  const layout = useSplitLayoutReader();
  useFormPollOwner();
  const actions =
    !item || disabled
      ? []
      : itemActions(item, {
          ...commands,
          navigate,
          sdk,
          shipCaution,
          requestChanges: () => setOther(draft ?? ""),
          captainId,
          root,
          layout,
          session,
          tell: ui.tell,
          reopen,
        });
  const kind = item ? bannerKind(item) : undefined;
  const detail = item?.kind === "blocked" ? (item.plan ?? null) : item?.detail;
  const plan: PlanControl | null =
    kind === "plan" && detail
      ? {
          id: `${id}-plan`,
          open: ui.planOpen,
          toggle: () => {
            const el = document.getElementById(`${id}-plan`);
            if (ui.planOpen && el) el.scrollTop = 0;
            ui.patchUi({ planOpen: !ui.planOpen });
          },
        }
      : null;
  return {
    ...ui,
    ...commands,
    later: (until?: number) => {
      args.advance();
      commands.later(until);
    },
    sending,
    other,
    draft,
    setOther,
    dismiss,
    see,
    focusOther,
    cancelOther: () => {
      restoreOtherFocus.current = true;
      setOther(null);
    },
    shipReview,
    actions,
    kind,
    detail,
    plan,
    disabled,
    captainId,
    sessionState: session.state as SessionState,
  };
}

type AskCardModel = Omit<ReturnType<typeof useAskCardModel>, "kind"> & {
  item: QueueItem;
  kind: BannerKind;
  full?: boolean;
};

function useBannerFocusHandlers(root: HTMLElement | null) {
  const frameHandlers = {
    "data-bb-plugin": "captain",
    "data-bb-plugin-scope-captain": "",
  };
  const onToggleGone = useCallback(() => root?.focus(), [root]);
  return { frameHandlers, onToggleGone };
}

const isQueueEmptyReady = (r: QueueReads) =>
  r.asksError !== undefined || r.crewError !== undefined || !r.tasksLoading;

type RelatedNotesProps = {
  captainId: string;
  item: QueueItem;
  dismiss: (note: QueueItem) => void;
};

export function RelatedNotes(props: RelatedNotesProps) {
  const notes = props.item.related;
  if (!notes?.length) return null;
  // The open state must live exactly as long as the native disclosure, including removal and restoration.
  return <RelatedNotesDisclosure key={props.item.key} {...props} notes={notes} />;
}

function RelatedNotesDisclosure({
  captainId,
  item,
  dismiss,
  notes,
}: RelatedNotesProps & { notes: NoteItem[] }) {
  const see = useSeeNote(captainId);
  const [open, setOpen] = useState(false);
  const count = `${notes.length} related ${notes.length === 1 ? "note" : "notes"}`;
  const label = `${deliveryLabel(item)} · ${count}`;
  return (
    <details
      className="col-span-full min-w-0 text-xs"
      onToggle={(event) => {
        setOpen(event.currentTarget.open);
        if (event.currentTarget.open) notes.forEach(see);
      }}
    >
      <summary
        className="min-h-11 cursor-pointer truncate leading-[44px]"
        title={label}
        aria-label={label}
      >
        {isPlanAsk(item) || isShipAsk(item) ? count : label}
      </summary>
      {open
        ? notes.map((note) => (
            <div className="flex min-w-0 flex-col gap-2 py-2" key={note.key}>
              <details className="min-w-0">
                <summary
                  className="min-h-11 cursor-pointer truncate font-medium leading-[44px]"
                  title={note.noteKind + " · " + note.text}
                >
                  {note.noteKind} · {note.text}
                </summary>
                <p data-captain-prose="" className="m-0 [overflow-wrap:anywhere]">
                  {note.text}
                </p>
              </details>
              {note.detail ? (
                <div data-captain-prose="" className="min-w-0 [overflow-wrap:anywhere]">
                  <ItemText
                    captainId={captainId}
                    content={note.detail}
                    className="min-w-0 text-muted-foreground"
                  />
                </div>
              ) : null}
              <NoteFooter
                captainId={captainId}
                item={note}
                onDismiss={() => dismiss(note)}
                onJump={() => see(note)}
              />
            </div>
          ))
        : null}
    </details>
  );
}

/** A stable frame keeps the navigation targets still while the body changes.
 * Editors, explicit disclosures and embedded flows need their natural height. */
const actionable = (item: QueueItem) => item.kind === "ask" || item.kind === "blocked";
function fixedDeck(model: AskCardModel, multiple: boolean) {
  return (
    multiple &&
    !model.planOpen &&
    !model.detailOpen &&
    !model.editing &&
    !isStepsAsk(model.item) &&
    !model.error &&
    !model.note &&
    !itemBrowser(model.item) &&
    model.actions.length <= 4
  );
}
const CARD_GRID = "grid min-w-0 grid-cols-[14px_minmax(0,1fr)] gap-x-1.5 gap-y-2 max-sm:gap-y-1";
const SCROLL_BODY = "min-h-0 overflow-y-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden";

type QueueProps = {
  captainId: string;
  prepared: ReturnType<typeof prepareQueue>;
  reads: QueueReads;
  now: number;
};
function useQueue(props: QueueProps) {
  const { captainId, prepared, reads } = props;
  const id = useId();
  const [root, setRoot] = useState<HTMLElement | null>(null);
  const deck = useDeck(captainId);
  const [selected, setSelected] = useSelectedKey(captainId);
  const dismissal = useDismiss(captainId, prepared.items, {
    labelOf: title,
    refetch: reads.refetch,
  });
  const visible = dismissal.shown;
  const queue = useReviewQueue(
    useMemo(() => prepared.group(visible), [prepared, visible]),
    selected,
  );
  const { recordAnswer, cards, item } = queue;
  const see = useSeeNote(captainId);
  useSeeOnFocus(root, item, see);
  const { frameHandlers, onToggleGone } = useBannerFocusHandlers(root);
  const { index, direction, advance, step, dismiss } = useNavigation(
    queue,
    root,
    see,
    setSelected,
    dismissal,
  );
  const model = useAskCardModel({
    captainId,
    id,
    item,
    root,
    see,
    dismiss,
    advance,
  });
  const focusReturnRef = useQueueFocusReturn(root);
  const refusalBar = dismissal.refused.length ? (
    <DismissRefusalBar refused={dismissal.refused} />
  ) : null;
  const activeModel = activeCard(item, model);
  const multiple = cards.length > 1;
  const showHeader = !!deck || multiple || reads.laterCount > 0;
  const emptyReady = isQueueEmptyReady(reads);
  const laterChip = <LaterChip captainId={captainId} count={reads.laterCount} />;

  const panel = useRef<HTMLDivElement>(null);
  useAdvanceAnimation(item?.key, panel, direction);

  useLayoutEffect(() => {
    if (deck && root && deck.contains(root) && root.dataset.item === item?.key) {
      if (!root.contains(document.activeElement)) root.focus({ preventScroll: true });
      root.querySelector("[data-captain-body]")?.scrollTo?.(0, 0);
    }
  }, [deck, root, item?.key]);
  useEffect(() => {
    if (deck) see(item);
  }, [deck, see, item]);
  const expand = () => openDeck(captainId, item?.key);
  const opener = (
    <BannerButton action title="Open review deck" aria-label="Open review deck" onClick={expand}>
      <Icon name="Expand" aria-hidden />
    </BannerButton>
  );
  return {
    deck,
    root,
    setRoot,
    frameHandlers,
    activeModel,
    emptyReady,
    id,
    refusalBar,
    focusReturnRef,
    laterChip,
    multiple,
    showHeader,
    queue,
    index,
    step,
    opener,
    panel,
    onToggleGone,
    dismissal,
    recordAnswer,
  };
}
type QueueState = ReturnType<typeof useQueue>;
function Queue(props: QueueProps) {
  const state = useQueue(props);
  const { reads, captainId } = props;
  const {
    deck,
    root,
    setRoot,
    frameHandlers,
    activeModel,
    emptyReady,
    id,
    refusalBar,
    focusReturnRef,
    laterChip,
  } = state;
  const hasItem = activeModel !== null;
  if (deck && !hasItem) {
    return createPortal(
      <div
        ref={setRoot}
        {...frameHandlers}
        role="toolbar"
        aria-label="Review deck"
        tabIndex={-1}
        className="flex min-h-0 flex-1 flex-col outline-none"
      >
        <div className="flex flex-1 flex-col items-center justify-center gap-3">
          <output className="truncate text-base font-medium">
            {reads.notesError ?? (emptyReady ? queueEmptyStatus(reads)?.label : "Checking queue…")}
          </output>
          <BannerButton action onClick={closeDeck}>
            Done
          </BannerButton>
        </div>
        {refusalBar && <div className={cn(SCROLL_BODY, "max-h-[28dvh]")}>{refusalBar}</div>}
      </div>,
      deck,
    );
  }
  if (!hasItem && !emptyReady && !root) {
    return null;
  }
  if (!hasItem) {
    return (
      <div
        ref={setRoot}
        {...frameHandlers}
        role="toolbar"
        tabIndex={-1}
        data-captain-empty={captainId}
        aria-describedby={emptyReady ? id : undefined}
        className={cn(FRAME_CLASS_NAME, "empty:hidden")}
      >
        {renderQueueEmpty(id, reads, focusReturnRef, laterChip)}
        {refusalBar}
      </div>
    );
  }
  const content = renderCard(state, props, activeModel);
  return deck ? createPortal(content, deck) : content;
}
/**
 * How tall a banner or the deck gets. bb's thread window is a size container, so `100cqh` is
 * its height. `--room` is that without bb's composer, and on a phone its header.
 */
function frameHeight(item: QueueItem, deck: boolean, images: boolean) {
  if (deck)
    return "min-h-0 flex-1 rounded-none bg-popover [--captain-image-max:28rem] focus-visible:outline-none";
  return cn(
    "h-auto [--room:calc(100cqh_-_9.75rem)] max-md:[--room:calc(100cqh_-_14rem)] max-md:pointer-coarse:[--room:calc(100cqh_-_12rem)]",
    images
      ? "max-h-[min(46rem,var(--room))]"
      : actionable(item)
        ? "max-h-[min(460px,55dvh,var(--room))]"
        : "max-h-[min(55dvh,var(--room))] data-[captain-fixed=true]:max-h-[min(360px,52dvh,var(--room))] sm:pointer-fine:data-[captain-fixed=true]:max-h-[min(220px,55dvh,var(--room))]",
    !images && isPlanAsk(item) && "max-sm:max-h-[min(510px,68dvh,var(--room))]",
  );
}
function renderCard(state: QueueState, props: QueueProps, activeModel: AskCardModel) {
  const { captainId, now } = props;
  const {
    deck,
    setRoot,
    frameHandlers,
    refusalBar,
    laterChip,
    multiple,
    showHeader,
    queue,
    index,
    step,
    opener,
  } = state;
  const { cards } = queue;

  const current = activeModel.item;
  const card = deck ? { ...activeModel, full: true } : activeModel;
  const images = hasImages(activeModel.detail, captainId);
  const fixed = fixedDeck(activeModel, multiple) && !images;
  const content = (
    <div
      ref={setRoot}
      {...frameHandlers}
      data-captain-fixed={!deck && fixed}
      data-item={current.key}
      data-captain-deck={deck ? "" : undefined}
      className={cn(FRAME_CLASS_NAME, frameHeight(current, deck !== null, images))}
      role="toolbar"
      tabIndex={0}
      aria-label={`Needs you, ${queueLabel(queue.needsCount, queue.updatesCount)}`}
      data-testid="captain-needs-you"
      data-captain-review={captainId}
    >
      {showHeader ? (
        <TriageHeader
          current={current}
          count={cards.length}
          index={index}
          now={now}
          step={step}
          laterChip={deck ? null : laterChip}
          control={
            deck ? (
              <BannerButton
                action
                title="Close review deck"
                aria-label="Close review deck"
                onClick={closeDeck}
              >
                <Icon name="X" aria-hidden />
              </BannerButton>
            ) : (
              opener
            )
          }
          full={!!deck}
        />
      ) : null}
      {deck && (
        <div className="h-0.5 shrink-0 bg-muted">
          <div
            className="h-full origin-left bg-foreground opacity-60"
            style={{ transform: `scaleX(${(index + 1) / cards.length})` }}
          />
        </div>
      )}
      {renderPanel(state, props, card)}
      {deck && refusalBar ? (
        <div className={cn(SCROLL_BODY, "max-h-[20%] shrink-0")}>{refusalBar}</div>
      ) : (
        refusalBar
      )}
    </div>
  );
  return content;
}
/**
 * Fades the edges of a scroller with more past them, and lets the first image of the banner's
 * body take the room that the text above it and the buttons leave. It watches the natural
 * content height too: a preview can finish loading without changing the viewport's size.
 */
export function observeBannerOverflow(viewport: HTMLElement | null) {
  const content = viewport?.firstElementChild;
  if (!viewport || !content || typeof ResizeObserver === "undefined") return;
  const body = viewport.hasAttribute("data-captain-body");
  const set = (name: string, value: string) => {
    if (viewport.style.getPropertyValue(name) !== value) viewport.style.setProperty(name, value);
  };
  const height = (element: Element) => element.getBoundingClientRect().height;
  const fitImage = () => {
    const image = content.querySelector("[data-captain-images]");
    const frame = viewport.closest("[data-captain-review]");
    const footer = viewport.parentElement?.querySelector("[data-captain-footer]");
    let least = "";
    let room = "";
    if (image && frame && footer) {
      const cap = (element: Element, none: number) =>
        parseFloat(getComputedStyle(element).maxHeight) || none;
      // What the body and the buttons share when the banner is as tall as it gets.
      const both = cap(frame, height(frame)) - height(frame) + height(viewport) + height(footer);
      const rows = footer.firstElementChild!;
      const buttons = Math.min(cap(footer, Infinity), height(rows));
      const answers = footer.querySelector("[data-captain-answers]") ?? rows;
      const box = image.getBoundingClientRect();
      const { top, bottom } = content.getBoundingClientRect();
      // Text cut below the image fades there, not over the image.
      const above = Math.ceil(box.top - top) + (bottom - box.bottom > 1 ? 16 : 0);
      const left = both - buttons - above;
      // The rows under the answers may scroll, so that an image of 7rem fits. One that does
      // not fit even so keeps its size, and scrolls.
      const spare =
        buttons - (answers.getBoundingClientRect().bottom - rows.getBoundingClientRect().top);
      if (left + spare >= 112) room = `${Math.max(112, Math.floor(left))}px`;
      if (room && left < 112) least = `${above + 112}px`;
    }
    set("min-height", least);
    set("--captain-image-room", room);
  };
  const sync = () => {
    const { scrollHeight, clientHeight, scrollTop } = viewport;
    viewport.toggleAttribute("data-overflow", scrollHeight > clientHeight);
    // The fade stays off the answers where they show whole: it is for the rows under them.
    const answers = content.querySelector<HTMLElement>("[data-captain-answers]")?.offsetHeight ?? 0;
    const rest = clientHeight - (answers <= clientHeight ? answers : 0);
    const edge = (hidden: number) => (hidden > 1 ? Math.round(Math.min(16, rest / 4, hidden)) : 0);
    const above = edge(scrollTop);
    const below = edge(scrollHeight - clientHeight - scrollTop);
    set(
      "mask-image",
      above || below
        ? `linear-gradient(transparent, black ${above}px, black calc(100% - ${below}px), transparent)`
        : "",
    );
  };
  const resized = () => {
    if (body) fitImage();
    sync();
  };
  viewport.addEventListener("scroll", sync, { passive: true });
  const observer = new ResizeObserver(resized);
  observer.observe(viewport);
  observer.observe(content);

  // A shrinking plan body can stay exactly the same size as its viewport
  // while a disclosure grows past both. Track its rows, including late mounts.
  const rows = body
    ? new MutationObserver((records) => {
        for (const record of records) {
          for (const node of record.removedNodes)
            if (node instanceof Element) observer.unobserve(node);
          for (const node of record.addedNodes) if (node instanceof Element) observer.observe(node);
        }
        resized();
      })
    : null;
  if (rows) {
    for (const row of content.children) observer.observe(row);
    rows.observe(content, { childList: true });
    // More room lets a shrunk image grow, which nothing inside the banner shows.
    const pane = viewport.closest("[data-thread-window]");
    if (pane) observer.observe(pane);
  }
  return () => {
    rows?.disconnect();
    observer.disconnect();
    viewport.removeEventListener("scroll", sync);
  };
}
const PANEL_SCROLL =
  "min-w-0 data-[overflow]:overflow-y-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden";

/** It gives way only once the body above it is down to a line, and its first row goes last. */
function footerLayout(item: QueueItem, deck: boolean) {
  return cn(
    PANEL_SCROLL,
    "min-h-0",
    actionable(item) && "max-h-[min(258px,30dvh)]",
    deck &&
      "shrink-0 max-h-[calc(100%-min(5.5rem,50%)-0.25rem)] border-t border-border pt-3 max-sm:pt-2",
  );
}

function renderPanelHeading(
  state: QueueState,
  props: QueueProps,
  card: AskCardModel,
  preview: boolean,
) {
  const { deck, multiple, opener, showHeader, onToggleGone } = state;
  const headerIcon = multiple || deck;
  const related = (
    <RelatedNotes captainId={props.captainId} item={card.item} dismiss={state.dismissal.dismiss} />
  );
  const roomy = actionable(card.item);
  return (
    <>
      <Icon
        name={BANNER_ICONS[card.kind]}
        aria-hidden
        className={cn(
          "mt-px size-3.5 shrink-0",
          headerIcon && "invisible max-sm:hidden",
          bannerIcon(card.item).tone,
          roomy && "hidden",
        )}
      />
      <div
        className={cn(
          "flex min-w-0 items-center gap-1",
          preview && "shrink-0",
          preview && "max-sm:[@media(max-height:550px)]:[&_[data-testid=captain-meta]]:hidden",
          (roomy || headerIcon) && "max-sm:col-span-full",
        )}
      >
        <Heading
          now={props.now}
          headed={multiple || deck !== null}
          compact={!deck && multiple}
          model={card}
          related={preview && card.item.related?.length ? related : null}
          reads={props.reads}
          onToggleGone={onToggleGone}
        />
        {!showHeader &&
          (preview ? <div className="self-start max-sm:hidden">{opener}</div> : opener)}
      </div>
      {!preview && related}
    </>
  );
}

function renderPanel(state: QueueState, props: QueueProps, card: AskCardModel) {
  const { deck, id, panel, onToggleGone, recordAnswer, focusReturnRef } = state;
  const roomy = actionable(card.item);
  const preview = !deck && isPlanAsk(card.item) && !!card.detail;
  // Fit the preview until the plan or a related disclosure opens. Then
  // scroll the whole body so neither section shrinks to an unusable sliver.
  const fitPreview = preview && !card.planOpen;
  return (
    <div
      id={`${id}-panel`}
      ref={panel}
      data-captain-panel=""
      className={cn(
        state.showHeader && !deck && surface.divider,
        "flex min-h-0 min-w-0 flex-auto flex-col gap-2 bg-popover px-3 py-[clamp(0.125rem,2.2cqh_-_0.3rem,0.625rem)] max-sm:gap-1 max-sm:px-2.5 max-sm:py-1.5",
        // On a short screen the space around the rows goes before the rows do.
        roomy &&
          "gap-(--space) px-4 py-(--space) [--space:clamp(0.125rem,2.2cqh_-_0.3rem,0.75rem)] max-sm:px-3 max-sm:[--space:clamp(0.125rem,2.2cqh_-_0.3rem,0.5rem)]",
        deck && "gap-4 px-6 py-4 max-sm:px-4 max-sm:py-2",
      )}
    >
      <div
        data-captain-body=""
        ref={observeBannerOverflow}
        className={cn(
          PANEL_SCROLL,
          fitPreview && "flex flex-col",
          // It gives way before the buttons do, down to a line or more. On a ship ask under a
          // header that says so, it goes altogether: what is wrong needs the room.
          "flex-[1_999999_auto]",
          state.showHeader && isShipAsk(card.item) ? "min-h-0" : "min-h-[min(2rem,8cqh)]",
        )}
      >
        <div
          className={cn(
            roomy ? "flex min-w-0 shrink-0 flex-col gap-3" : CARD_GRID,
            fitPreview && "min-h-0 shrink max-sm:gap-1.5 has-[details[open]]:shrink-0",
            deck && "gap-y-4 max-sm:gap-y-3",
          )}
        >
          {renderPanelHeading(state, props, card, preview)}
          <QueueBody model={card} onToggleGone={onToggleGone} />
        </div>
      </div>
      {card.item.kind === "ask" && isShipAsk(card.item) ? (
        <ShipTrouble item={card.item} review={card.shipReview} />
      ) : null}
      <div
        ref={observeBannerOverflow}
        data-captain-footer=""
        className={footerLayout(card.item, deck !== null)}
      >
        <div className={roomy ? "flex min-w-0 shrink-0 flex-col gap-2" : CARD_GRID}>
          <QueueAskFooter
            model={card}
            recordAnswer={recordAnswer}
            focusReturnRef={focusReturnRef}
          />
        </div>
      </div>
    </div>
  );
}

/** Keep the selection across split pane remounts. */
function useSelectedKey(captainId: string): [string | null, (key: string | null) => void] {
  const storageKey = `captain.banner.selected.${captainId}`;
  const read = () => {
    try {
      return window.sessionStorage.getItem(storageKey);
    } catch {
      return null;
    }
  };
  const [state, setState] = useState(() => ({ captainId, key: read() }));
  const current = state.captainId === captainId ? state.key : read();
  if (state.captainId !== captainId) setState({ captainId, key: current });
  const select = useCallback(
    (key: string | null) => {
      setState({ captainId, key });
      try {
        if (key === null) window.sessionStorage.removeItem(storageKey);
        else window.sessionStorage.setItem(storageKey, key);
      } catch {
        // Storage off or full: the selection lasts as long as this pane.
      }
    },
    [captainId, storageKey],
  );
  return [current, select];
}

function useReviewQueue(items: readonly QueueItem[], selected: string | null) {
  // An acknowledgement can arrive before the refreshed asks list.
  const [recorded, setRecorded] = useState<ReadonlyMap<string, string>>(() => new Map());
  let queueItems = items;
  if (recorded.size > 0) {
    const current = new Map<string, string>();
    queueItems = items.map((entry) => {
      if (entry.kind !== "ask" || entry.answer !== null) return entry;
      const ans = recorded.get(entry.id);
      if (ans === undefined) return entry;
      current.set(entry.id, ans);
      return { ...entry, answer: ans };
    });
    if (current.size < recorded.size) setRecorded(current);
  }
  const waiting = queueItems.filter((entry) => !isSending(entry));
  const cards = waiting.length ? waiting : queueItems;
  const needsCount = waiting.filter(needsUser).length;
  const [cursor, setCursor] = useState({ selected, index: 0 });
  // Keep the same slot when the selected item leaves on answer or snooze.
  const position = cards.findIndex((entry) => entry.key === selected);
  const index =
    position >= 0
      ? position
      : cursor.selected === selected && cursor.index < cards.length
        ? cursor.index
        : 0;
  if (cursor.selected !== selected || cursor.index !== index) setCursor({ selected, index });
  return {
    recordAnswer: (id: string, ans: string) => setRecorded((prev) => new Map(prev).set(id, ans)),
    waiting,
    cards,
    item: cards[index],
    needsCount,
    updatesCount: waiting.length - needsCount,
  };
}

/**
 * The note to show after one is dismissed: the next note, else the one
 * before, else null, so the queue's first item shows.
 */
function noteAfterDismiss(waiting: readonly QueueItem[], noteId: string): string | null {
  const notes = waiting.filter(isNote);
  const i = notes.findIndex((note) => note.id === noteId);
  return i === -1 ? null : ((notes[i + 1] ?? notes[i - 1])?.key ?? null);
}

/** The toolbar's name, from the counts the banner shows: what needs the user, then the updates. */
/** The banner's counts, now only in its accessible name: `0 items` only when nothing at all waits. */
function queueLabel(needs: number, updates: number): string {
  if (updates === 0) return plural(needs, "item");
  return needs === 0
    ? plural(updates, "update")
    : `${plural(needs, "item")}, ${plural(updates, "update")}`;
}

function approvalLabel(label: string | undefined) {
  return label?.trim().toLowerCase() === PLAN_APPROVE.toLowerCase() || isShipApproval(label);
}

/** A first-class plan ask, with fixed answers; a decision named like a plan keeps its own. */
export const isPlanAsk = (item: QueueItem | undefined): item is AskItem & { askKind: "plan" } =>
  item?.kind === "ask" && item.askKind === "plan";

/** The open answer box shared by Banner and Overview: PlanFeedback for plan asks, else OtherAnswer. */
export function ItemAnswerEditor(
  props: AnswerEditorBaseProps & {
    item: AskItem;
    pending: boolean;
    compact?: boolean;
    plan?: PlanControl | null;
    onRefused: (reason: string) => void;
    onSend: (text: string, feedback?: string) => void;
  },
) {
  const { item, compact = true, plan = null, onRefused, onSend, ...base } = props;
  const { value, onChange, onCancel, pending, className } = base;
  const hintId = useId();
  const [refused, setRefused] = useState(false);
  if (!isPlanAsk(item)) {
    return (
      <OtherAnswer
        {...base}
        showCancel={compact}
        onSubmit={(text) => {
          const problem = typedAnswerProblem(item, text);
          if (problem === null) onSend(text);
          else onRefused(problem);
        }}
      />
    );
  }
  const Control = compact ? CompactButton : Button;
  const submit = () => {
    if (pending) return;
    const text = value.trim();
    if (text === "") setRefused(true);
    else onSend(PLAN_CHANGES, text);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) =>
    editorKeyDown(e, pending ? null : onCancel, e.metaKey || e.ctrlKey ? submit : null, true);
  const modifier = sendModifier();
  return (
    <form
      data-captain-plan-feedback=""
      aria-busy={pending}
      className={cn("flex min-w-0 flex-1 flex-col gap-1.5", className)}
      onSubmit={(e) => (e.preventDefault(), submit())}
    >
      <Textarea
        ref={focusOnMount}
        aria-label="What should change in the plan"
        aria-describedby={hintId}
        aria-invalid={refused || undefined}
        placeholder="What should change? The Captain gets this with your answer."
        rows={3}
        maxLength={PLAN_FEEDBACK_MAX}
        value={value}
        readOnly={pending}
        onKeyDown={onKeyDown}
        className={cn("max-h-[8lh] min-h-[3lh] w-full min-w-0 resize-y text-xs leading-snug", TAP)}
        onChange={(e) => {
          if (refused) setRefused(false);
          onChange(e.target.value);
        }}
      />
      <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5 max-sm:grid max-sm:grid-cols-2">
        <p
          id={hintId}
          role={refused ? "alert" : undefined}
          className={cn(
            "m-0 me-auto min-w-0 text-2xs leading-4 max-sm:col-span-2",
            refused ? "text-destructive" : "text-muted-foreground pointer-coarse:hidden",
          )}
        >
          {refused ? (
            "Say what should change before sending."
          ) : (
            <>
              <Kbd className={KBD_CLASS}>{modifier}</Kbd>
              <Kbd className={cn("ms-0.5", KBD_CLASS)}>↵</Kbd> to send ·{" "}
              <Kbd className={KBD_CLASS}>Esc</Kbd> to cancel
            </>
          )}
        </p>
        {plan ? (
          <PlanToggleButton plan={plan} compact={compact} ghost onKeyDown={onKeyDown} />
        ) : null}
        <Control
          type="button"
          size="sm"
          variant="ghost"
          tone="muted"
          className={PLAN_GHOST_CLASS}
          disabled={pending}
          onClick={onCancel}
          onKeyDown={onKeyDown}
        >
          Cancel
        </Control>
        <Control
          type="submit"
          size="sm"
          className={cn(TAP, "max-sm:w-full max-sm:justify-center")}
          disabled={pending || value.trim() === ""}
          aria-keyshortcuts={modifier === "⌘" ? "Meta+Enter" : "Control+Enter"}
          onKeyDown={onKeyDown}
        >
          {pending ? "Sending…" : "Send changes"}
        </Control>
      </div>
    </form>
  );
}

const KBD_CLASS = "h-4 min-w-4 text-2xs";

function PlanToggleButton(p: {
  plan: PlanControl;
  compact?: boolean;
  ghost?: boolean;
  spanFull?: boolean;
  onKeyDown?: (event: KeyboardEvent<HTMLElement>) => void;
}) {
  const Control = p.compact === false ? Button : CompactButton;
  const ghost = p.ghost === true;
  return (
    <Control
      type="button"
      size="sm"
      variant={ghost ? "ghost" : "outline"}
      tone={ghost ? "muted" : undefined}
      className={
        ghost
          ? cn(PLAN_GHOST_CLASS, "max-sm:col-span-2", p.compact && "max-sm:hidden")
          : cn(
              BANNER_CONTROL,
              MOBILE_ANSWER,
              "max-sm:w-full max-sm:justify-center",
              p.spanFull && "max-sm:col-span-full",
            )
      }
      aria-expanded={p.plan.open}
      aria-controls={p.plan.id}
      onClick={p.plan.toggle}
      onKeyDown={p.onKeyDown}
    >
      <Icon name="FileText" aria-hidden data-icon="inline-start" className="size-3.5!" />
      {p.plan.open ? "Close plan" : "Read plan"}
    </Control>
  );
}

const footerPlan = (model: AskCardModel) => (model.full ? null : model.plan);
function QueueAskFooter({
  model,
  recordAnswer,
  focusReturnRef,
}: {
  model: AskCardModel;
  recordAnswer: (askId: string, answer: string) => void;
  focusReturnRef: RefCallback<HTMLElement>;
}) {
  const { item } = model;
  const editing = model.other !== null && item.kind === "ask" && !model.sending;
  let body: ReactNode;
  if (item.kind === "note") {
    body = (
      <NoteFooter
        captainId={model.captainId}
        item={item}
        onDismiss={() => model.dismiss()}
        onJump={() => model.see(item)}
        leading={model.actions.map((action) => (
          <ActionButton
            key={`${action.direct ? "direct" : "answer"}:${action.label}`}
            action={action}
            bannerKind={model.kind}
            className={action.direct ? DIRECT_OWN_ROW : "max-sm:col-span-full"}
          />
        ))}
      />
    );
  } else if (isStepsAsk(item) && item.answer === null && !model.pending && !editing) {
    body = (
      <GuidedSteps
        key={item.key}
        item={item}
        later={model.later}
        onDismiss={() => model.dismiss()}
        onError={model.setError}
      />
    );
  } else {
    const answerContent = editing ? (
      <div
        key={item.key}
        ref={focusReturnRef}
        data-captain-answer-row=""
        className={cn(ANSWER_ROW, "basis-full")}
      >
        <ItemAnswerEditor
          item={item}
          value={model.other ?? ""}
          pending={model.pending}
          plan={footerPlan(model)}
          onChange={model.setOther}
          onCancel={model.cancelOther}
          onRefused={model.setError}
          onSend={(text, fb) =>
            void model.answer(item.id, text, fb).then((ok) => {
              if (ok) {
                recordAnswer(item.id, text);
                model.setOther(null);
              }
              return ok;
            })
          }
        />
      </div>
    ) : (
      <AnswerRow model={model} />
    );
    body =
      model.kind === "ship" && item.kind === "ask" ? (
        <div
          data-captain-ship-footer=""
          className="col-start-2 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 max-sm:col-span-2 max-sm:col-start-1 max-sm:gap-1"
        >
          {answerContent}
          <ShipLinkGroup
            captainId={model.captainId}
            item={item}
            preview={model.shipReview.data?.summary ?? item.ship ?? null}
          />
        </div>
      ) : (
        answerContent
      );
  }
  const feedback = model.error ?? model.note;
  return (
    <>
      {body}
      {feedback ? (
        <Alert
          variant={model.error ? "destructive" : undefined}
          role="none"
          className="col-start-2 min-w-0"
        >
          <AlertDescription className="break-words">{feedback}</AlertDescription>
        </Alert>
      ) : null}
    </>
  );
}

const ANSWERS_BASE = "flex items-center gap-1.5";
const DIRECT_OWN_ROW = "max-sm:col-span-full sm:@max-2xl:basis-full sm:@max-2xl:justify-center";
const renderSnoozeTrigger = (ship: boolean, quiet: boolean) => (
  <BannerButton
    action
    size="sm"
    variant={quiet ? "ghost" : "outline"}
    tone={ship ? "muted" : undefined}
    className={cn(
      "shrink-0 whitespace-nowrap text-muted-foreground hover:text-foreground max-sm:px-2",
      !ship && "max-sm:justify-center",
    )}
    aria-label={ship ? "Remind me later" : undefined}
    aria-description="Hide without answering until a time you pick"
    title="Remind me later — pick when it comes back"
    data-captain-snooze=""
  >
    <Icon name="Clock" aria-hidden data-icon="inline-start" className="size-3.5!" />
    <span>{ship ? "Later" : "Remind me later"}</span>
  </BannerButton>
);

const renderOtherButton = (
  focusOther: (node: HTMLButtonElement | null) => void,
  hasDraft: boolean,
  onOpen: () => void,
) => (
  <BannerButton
    ref={focusOther}
    size="sm"
    tone="muted"
    aria-label="Other…"
    aria-description={hasDraft ? "Your draft answer is kept" : undefined}
    data-captain-other-draft={hasDraft ? "" : undefined}
    className="px-2"
    onClick={onOpen}
  >
    <svg
      data-icon="inline-start"
      aria-hidden="true"
      className="size-3.5!"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M13 21h8m.174-14.188a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z" />
    </svg>
    <span>Other…</span>
    {hasDraft ? (
      <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warning-text" />
    ) : null}
  </BannerButton>
);

/**
 * An item's buttons in order. A ship ask's answers share one row that never
 * wraps: equal columns when `equal`, else each as wide as its label. There,
 * Ship and Don't ship take their width first and any further option truncates.
 * Direct actions come before that row.
 */
export function ActionList({
  actions,
  equal = false,
  render,
}: {
  actions: Action[];
  equal?: boolean;
  render: (action: Action) => ReactNode;
}) {
  const ship = actions.filter((action) => action.shipAnswer);
  return (
    <>
      {actions.filter((action) => !action.shipAnswer).map(render)}
      {ship.length > 0 ? (
        <div
          data-captain-ship-answers=""
          className={cn(
            "grid max-w-full min-w-0 auto-cols-fr grid-flow-col gap-2 max-sm:gap-1.5",
            !equal && "grid-cols-[minmax(0,max-content)_minmax(0,max-content)]",
          )}
        >
          {ship.map(render)}
        </div>
      ) : null}
    </>
  );
}

function renderAnswers(model: AskCardModel, openOther: (prefill?: string) => void) {
  const { item, kind, actions, focusOther } = model;
  const plan = footerPlan(model);
  const roomy = actionable(item);
  return actions.length > 0 || plan ? (
    <div
      data-captain-answers=""
      className={
        roomy
          ? cn(
              "flex min-w-0 flex-col gap-2",
              isPlanAsk(item) && "max-sm:grid max-sm:grid-cols-2 max-sm:gap-1.5",
            )
          : cn(ANSWERS_BASE, "min-w-0 flex-wrap max-sm:contents")
      }
    >
      <ActionList
        actions={actions}
        equal
        render={(action) => (
          <ActionButton
            key={`${action.direct ? "direct" : "answer"}:${action.label}`}
            action={action}
            bannerKind={kind}
            onPrefill={openOther}
            controlRef={action.restoresFocus ? focusOther : undefined}
            className={
              roomy
                ? cn(
                    "focus-visible:-outline-offset-4! focus-visible:outline-current! focus-visible:outline-2 focus-visible:outline-solid h-auto w-full min-w-0 justify-start py-2 text-left text-sm max-sm:justify-start max-sm:py-2 @2xl:max-w-full",
                    action.shipAnswer && "justify-center max-sm:justify-center",
                    isPlanAsk(item) && "max-sm:justify-center",
                    isPlanAsk(item) &&
                      (action.direct || action.label === PLAN_APPROVE) &&
                      "max-sm:col-span-full",
                  )
                : undefined
            }
          />
        )}
      />
      {plan &&
        (isPlanAsk(item) ? (
          <div className="max-sm:hidden [&>button]:w-full">
            <PlanToggleButton plan={plan} />
          </div>
        ) : (
          <PlanToggleButton plan={plan} spanFull={actions.length % 2 === 0} />
        ))}
    </div>
  ) : null;
}

function AnswerRow({ model }: { model: AskCardModel }) {
  const { item, kind, focusOther, later, dismiss, draft, setOther, pending } = model;
  if (item.kind === "ask" && (item.answer !== null || pending)) {
    const status = sendingText(item.answer);
    return (
      <output className="col-start-2 block min-w-0 truncate text-muted-foreground" title={status}>
        {status}
      </output>
    );
  }
  const openOther = (prefill?: string) => setOther(prefill ?? draft ?? "");
  const roomy = actionable(item);
  const ship = kind === "ship";
  const showOther = item.kind === "ask" && !ship && !isPlanAsk(item);
  return (
    <div
      data-captain-answer-row=""
      className={
        roomy
          ? cn(
              "flex w-full min-w-0 flex-col gap-2",
              isPlanAsk(item) && "max-sm:[@media(max-height:550px)]:gap-1.5",
            )
          : cn(
              ANSWER_ROW,
              "sm:flex-wrap sm:items-center max-sm:flex-col max-sm:items-stretch max-sm:gap-1",
            )
      }
    >
      {renderAnswers(model, openOther)}
      <div
        data-captain-secondary-actions=""
        className={
          roomy
            ? "flex min-w-0 flex-wrap items-center justify-between gap-2"
            : "flex min-w-0 flex-wrap items-center gap-1.5 max-sm:grid max-sm:w-full max-sm:grid-cols-2 max-sm:gap-1"
        }
      >
        <SnoozeMenu onSnooze={later} trigger={renderSnoozeTrigger(ship, ship || isPlanAsk(item))} />
        <DismissButton
          onDismiss={() => dismiss()}
          quiet={roomy}
          className={cn("max-sm:px-2", roomy && "max-sm:w-auto")}
        />
        {showOther ? renderOtherButton(focusOther, draft !== null, () => openOther()) : null}
      </div>
    </div>
  );
}

/** Editors give focus back to the queue when they unmount with focus. */
function useQueueFocusReturn(root: HTMLElement | null) {
  const lostFocus = useRef(false);
  const focusReturnRef = useCallback(
    (node: HTMLElement | null) =>
      node
        ? () => {
            if (node.contains(document.activeElement)) lostFocus.current = true;
          }
        : undefined,
    [],
  );
  useLayoutEffect(() => {
    if (!lostFocus.current) return;
    lostFocus.current = false;
    // Cancel can already have focused Other. A reply must never steal focus.
    if (document.activeElement !== document.body || !root) return;
    root.focus({ preventScroll: true });
  });
  return focusReturnRef;
}

/** Key local UI to the item so async updates from previous items are ignored. */
function useItemUi(key: string | null) {
  const [ui, setUi] = useState(() => ({ key, ...CLOSED_UI }));
  if (ui.key !== key) setUi({ key, ...CLOSED_UI });
  const patchUi = (patch: Partial<typeof CLOSED_UI>) =>
    setUi((cur) => (cur.key === key ? { ...cur, ...patch } : cur));
  return {
    ...ui,
    patchUi,
    setError: (error: string | null) => patchUi({ error }),
    tell: (note: string) => patchUi({ note, error: null }),
    failNote: (error: string) => patchUi({ error, note: null }),
  };
}

/**
 * Answer and Later for the item on show. Each keeps keyboard focus on
 * the banner when the clicked button unmounts, and reports a failure inline.
 */
export function useItemCommands(
  captainId: string,
  key: string | null,
  root: HTMLElement | null,
  setError: (value: string | null) => void,
  editInPlace = false,
) {
  // Mark the cached ask answered before the server replies, except when typing
  // in place (so a rejected send keeps the input and draft) or retrying.
  const retry = useCaptainMutation("retryObligation");
  const resolve = useCaptainMutation("resolveAsk", ({ askId, answer }, cache) => {
    if (editInPlace || answer === undefined) return;
    cache.update("asks", { captainId }, (cur) => ({
      items: cur.items.map((i) => (i.kind === "ask" && i.id === askId ? { ...i, answer } : i)),
    }));
  });
  const defer = useDefer(captainId);
  const fail = (failure: unknown) => setError((failure as Error).message);
  /**
   * Answer an ask; without `text`, send its recorded answer again. A plan
   * ask's Request changes carries `feedback`. Returns true once the server
   * holds the answer, even if sending it on failed.
   */
  const answer = async (askId: string, text?: string, feedback?: string): Promise<boolean> => {
    if (!editInPlace) keepFocusIn(root);
    setError(null);
    try {
      const result = await resolve.mutate(
        text === undefined
          ? { askId }
          : { askId, answer: text, ...(feedback === undefined ? {} : { feedback }) },
      );
      if (result.state === "undelivered") setError(result.warnings.join("; "));
      return true;
    } catch (failure) {
      fail(failure);
      return false;
    }
  };
  const runDefer = (op: (itemKey: string) => Promise<unknown>) => {
    if (key === null) return;
    keepFocusIn(root);
    void op(key).catch(fail);
  };
  return {
    retryWake: (obligationKind: "report" | "routine", obligationId: string) =>
      void retry.mutate({ captainId, obligationKind, obligationId }).catch(fail),
    answer,
    /** Snooze the item on show until `until`; an hour when omitted. */
    later: (until?: number) => runDefer((itemKey) => defer.later(itemKey, until)),
    fail,
    /** An answer is on its way to the server. */
    pending: resolve.pendingInputs.some(({ askId }) => key === `ask:${askId}`),
  };
}

const BANNER_ICONS = {
  decision: "GitBranch",
  ship: "GitMerge",
  access: "Lock",
  improve: "Lightbulb",
  plan: "ListTodo",
  blocked: "MessageCircle",
  health: "AlertTriangle",
  answer: "MessageSquare",
  result: "CircleCheck",
  blocker: "AlertCircle",
} as const;

type BannerKind = keyof typeof BANNER_ICONS;

/** Each kind in the words a person uses, for a row that names it. */
export const BANNER_KIND_LABEL: Record<BannerKind, string> = {
  decision: "Decision",
  ship: "Ready to ship",
  access: "Access request",
  improve: "Suggestion",
  plan: "Plan review",
  blocked: "Crew blocked",
  health: "Captain problem",
  answer: "Answer",
  result: "Result",
  blocker: "Blocker",
};

/** The item's glyph and tone, shared by the banner and the Overview: warning, or muted for an update. */
export const bannerIcon = (item: QueueItem) => ({
  name: BANNER_ICONS[bannerKind(item)],
  tone:
    item.kind === "note" && item.noteKind !== "blocker"
      ? "text-muted-foreground"
      : "text-warning-text",
});

/**
 * The banner template an item uses. A plan ask, a crew thread's plan-mode
 * request, and an older decision whose text asks to approve a plan all show
 * as a plan; only the plan ask has the fixed answers (see `isPlanAsk`).
 */
export function bannerKind(item: QueueItem): BannerKind {
  if (item.kind === "note") return item.noteKind;
  if (item.kind === "blocked" && item.plan) return "plan";
  if (item.kind !== "ask") return item.kind;
  return item.askKind === "decision" &&
    approvalLabel(item.options[0]) &&
    /^(?:approve|review) (?:the |this )?plan\b/iu.test(item.text)
    ? "plan"
    : item.askKind;
}

const previewKind = (item: QueueItem) =>
  item.kind === "ask"
    ? item.askKind === "ship"
      ? BANNER_KIND_LABEL.ship
      : `${item.askKind} ask`
    : item.kind === "blocked"
      ? "paused crew"
      : item.kind === "health"
        ? "health"
        : item.noteKind;

const previewMeta = (item: QueueItem, now: number) =>
  [item.task, previewKind(item), item.since === null ? null : `${age(now, item.since)} ago`]
    .filter(Boolean)
    .join(" · ");

/**
 * `N later`: what is snoozed. It opens the Overview with its Snoozed list
 * expanded, where each comes back with one click.
 */
function LaterChip({ captainId, count }: { captainId: string; count: number }) {
  const panel = useAppPanel();
  if (count === 0) return null;
  return (
    <TapButton
      size="xs"
      variant="outline"
      tone="muted"
      data-testid="captain-later-chip"
      aria-description="Opens the Overview's Snoozed list to bring items back"
      className={cn(surface.bannerHover, "h-5 shrink-0 gap-1 px-1.5 font-normal tabular-nums")}
      onClick={() => {
        revealSnoozed(captainId);
        panel.openTab({ tab: CAPTAIN_OVERVIEW_TAB });
      }}
    >
      <Icon name="Clock" aria-hidden data-icon="inline-start" className="size-3!" />
      {count} later
    </TapButton>
  );
}

function renderHeadingText(text: string, taskKey: string | null, full?: boolean) {
  return (
    <p
      dir="auto"
      title={text}
      className={cn(
        "m-0 truncate text-xs leading-snug font-medium text-foreground",
        taskKey !== null && "min-w-0",
        full && "text-lg font-semibold",
      )}
    >
      {text}
    </p>
  );
}
function ActionMetadata({
  item,
  reads,
  now,
  related,
  kindShown,
}: {
  item: QueueItem;
  reads: QueueReads;
  now: number;
  related: ReactNode;
  kindShown: boolean;
}) {
  const supplied = "taskUrl" in item ? item.taskUrl : undefined;
  const href = item.task
    ? taskLink(
        item.task,
        supplied !== undefined ? supplied : reads.tasks.find((t) => t.key === item.task)?.taskUrl,
      )
    : null;
  const metadata = (
    <div
      data-testid="captain-meta"
      className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground"
    >
      {kindShown ? null : (
        <span className="truncate first-letter:uppercase" title={previewKind(item)}>
          {previewKind(item)}
        </span>
      )}
      {item.task && (
        <>
          {kindShown ? null : " · "}
          {href ? (
            <TaskUrlLink
              href={href}
              title={item.task}
              className={cn(TAP, "inline-flex max-w-2/5 items-center hover:underline")}
            >
              <span data-testid="captain-task-key" title={item.task} className="truncate">
                {item.task}
              </span>
            </TaskUrlLink>
          ) : (
            <span className="max-w-2/5 truncate" title={item.task}>
              {item.task}
            </span>
          )}
        </>
      )}
      {item.since !== null && <span className="shrink-0">· {age(now, item.since)} ago</span>}
    </div>
  );
  // The summary shares the metadata row, but its open contents use the full width.
  if (!related) return metadata;
  return (
    <div className="grid min-w-0 grid-cols-1 [&>details]:row-start-1 [&>details>summary]:ms-auto [&>details>summary]:w-2/5 [&>details>summary]:text-end">
      <div className="z-1 col-start-1 row-start-1 flex min-h-11 w-3/5 items-center pe-1 self-start">
        {metadata}
      </div>
      {related}
    </div>
  );
}
function compactMetadata(item: QueueItem, compact: boolean, reads: QueueReads) {
  return compact && !actionable(item) && !reads.asksError && !reads.crewError;
}
function Heading({
  related,
  headed,
  now,
  compact,
  model,
  reads,
  onToggleGone,
}: {
  related: ReactNode;
  /** The header above says which item this is. */
  headed: boolean;
  now: number;
  compact: boolean;
  model: AskCardModel;
  reads: QueueReads;
  onToggleGone: () => void;
}) {
  const { item, captainId, kind } = model;
  const text = title(item);
  const taskKey = item.task && !text.includes(item.task) ? item.task : null;
  const shipAsk = kind === "ship" && item.kind === "ask";
  const roomy = actionable(item);
  if (compactMetadata(item, compact, reads)) {
    const meta = [taskKey, !item.related?.length && deliveryLabel(item)]
      .filter(Boolean)
      .join(" · ");
    return (
      <span
        className="truncate leading-snug text-muted-foreground max-sm:col-span-2 max-sm:col-start-1"
        title={meta}
      >
        {meta}
      </span>
    );
  }
  const headingText = roomy ? (
    <h3 title={text} className="m-0 truncate text-sm font-semibold tracking-tight sm:text-base">
      {text}
    </h3>
  ) : compact ? null : (
    renderHeadingText(text, taskKey, model.full)
  );
  return (
    <div
      className={cn(
        "flex min-w-0 flex-col gap-0.5 max-sm:gap-0",
        shipAsk && "max-sm:col-span-2",
        "flex-1",
      )}
    >
      {shipAsk ? (
        // A ship ask's title is one line with More to read it whole (see `ShipTitle`).
        <ShipTitle
          key={item.key}
          captainId={captainId}
          askId={item.id}
          text={item.text}
          taskKey={item.task}
          activeTitle={
            reads.tasks.find((task) => task.key === item.task)?.title ?? item.ship?.taskTitle
          }
          onToggleGone={onToggleGone}
        />
      ) : taskKey && !roomy ? (
        // One line: the title truncates first, and the key after it keeps up to
        // 40% of the row before it truncates too. Each holds its full text in `title`.
        <TitleWithTaskKey taskKey={taskKey}>{headingText}</TitleWithTaskKey>
      ) : (
        headingText
      )}
      {roomy && (
        <ActionMetadata
          item={item}
          reads={reads}
          now={now}
          related={related}
          kindShown={shipAsk && headed}
        />
      )}
      {!item.related?.length && !isPlanAsk(item) && !shipAsk ? (
        <span className="truncate text-xs text-muted-foreground">{deliveryLabel(item)}</span>
      ) : null}
      <ReadProblems reads={reads} />
    </div>
  );
}

const ReadProblems = ({ reads }: { reads: QueueReads }) => (
  <>
    {reads.asksError !== undefined ? (
      <span className="text-muted-foreground" title={reads.asksError}>
        {ASKS_UNAVAILABLE}
      </span>
    ) : null}
    {reads.crewError ? (
      <span className="text-destructive" title={reads.crewError}>
        crew not read
      </span>
    ) : null}
  </>
);

/** An ask's status while its answer is on the way to the Captain. */
export function sendingText(answer: string | null): string {
  return answer === null
    ? "Sending…"
    : `Answered ${JSON.stringify(answerLine(answer).text)} · Sending…`;
}

const PREFILL_HINT = "Alt- or Shift-click to add a note first";

/** An answer button's classes (a banner's, or the Overview's plain ones) and tooltip metadata. */
function actionButtonMeta(
  action: Action,
  bannerKind: BannerKind | undefined,
  prefill: string | undefined,
  className: string | undefined,
) {
  const tooltip =
    action.tooltip && prefill !== undefined
      ? `${action.tooltip} · ${PREFILL_HINT}`
      : action.tooltip;
  return {
    classes: bannerKind
      ? cn(
          BANNER_CONTROL,
          MOBILE_ANSWER,
          bannerKind !== "ship" && "max-sm:w-full max-sm:min-w-0 max-sm:justify-center",
          action.primary && BANNER_PRIMARY,
          action.host !== undefined && "max-w-full min-w-0 @2xl:max-w-80 @2xl:shrink-0",
          className,
        )
      : cn(
          TAP,
          "h-auto min-h-8 max-w-full py-1.5 text-start",
          action.shipAnswer && "min-w-0",
          // The theme greys a plain primary button; Ship keeps the banner's white fill.
          action.shipAnswer && action.primary && [surface.bannerHover, BANNER_PRIMARY],
          className,
        ),
    title: bannerKind ? tooltip : undefined,
    labelTitle: bannerKind && tooltip !== undefined ? undefined : action.label,
    description:
      [action.host && `Opens ${action.host}`, action.detail, prefill !== undefined && PREFILL_HINT]
        .filter(Boolean)
        .join(". ") || undefined,
  };
}

export function ActionButton(props: {
  action: Action;
  bannerKind?: BannerKind;
  className?: string;
  onPrefill?: (text: string) => void;
  controlRef?: (node: HTMLButtonElement | null) => void;
}) {
  const { action, bannerKind, className, onPrefill, controlRef } = props;
  const Control = bannerKind ? CompactButton : Button;
  const prefill = onPrefill === undefined ? undefined : action.prefill;
  const meta = actionButtonMeta(action, bannerKind, prefill, className);
  const showDetail = action.detail !== undefined;
  const label = (
    <span
      title={meta.labelTitle}
      className={cn(
        showDetail ? "truncate" : "min-w-0 truncate text-start [unicode-bidi:plaintext]",
        !showDetail && action.host !== undefined && "shrink",
      )}
    >
      {action.label}
    </span>
  );
  return (
    <Control
      ref={controlRef}
      type="button"
      size="sm"
      variant={action.primary ? "default" : "outline"}
      className={meta.classes}
      onKeyDown={(event) => {
        if (event.key === "Enter" && !action.direct && approvalLabel(action.label))
          event.preventDefault();
      }}
      title={meta.title}
      aria-description={meta.description}
      disabled={action.disabled}
      onClick={(event) =>
        prefill !== undefined && (event.altKey || event.shiftKey)
          ? onPrefill?.(prefillText(prefill))
          : action.run()
      }
    >
      {action.icon !== undefined ? (
        <Icon
          name={action.icon}
          className="size-3.5!"
          aria-hidden
          data-icon="inline-start"
          fallback="ExternalLink"
        />
      ) : null}
      {action.recommended ? (
        <Icon
          name={bannerKind === "ship" ? "GitMerge" : "Star"}
          className={cn("size-3! shrink-0", bannerKind !== "ship" && "fill-current")}
          aria-hidden
          data-icon="inline-start"
        />
      ) : null}
      {showDetail ? (
        <span className="flex min-w-0 flex-col text-start [unicode-bidi:plaintext]">
          {label}
          <span
            aria-hidden
            data-captain-prose=""
            className="text-xs leading-relaxed font-normal whitespace-normal wrap-anywhere opacity-80"
          >
            {action.detail}
          </span>
        </span>
      ) : (
        label
      )}
      {action.host !== undefined ? (
        <span
          data-captain-link-host=""
          title={action.host}
          className="max-w-[60%] min-w-0 shrink truncate font-normal whitespace-nowrap opacity-70 [direction:rtl]"
        >
          <bdi dir="ltr">{action.host}</bdi>
        </span>
      ) : null}
      {action.recommended ? (
        <span
          className={
            // Ship's fill and icon already say it, and the word would starve the row's labels.
            bannerKind || action.shipAnswer
              ? "sr-only"
              : "shrink-0 font-normal whitespace-nowrap opacity-70"
          }
        >
          Recommended
        </span>
      ) : null}
    </Control>
  );
}

/**
 * Captains' Markdown, quieted to a secondary line. Overriding `--foreground`
 * mutes every element bb's renderer colours with it (paragraphs, lists, bold,
 * headings) in one declaration; inline code needs `!` to beat the theme's
 * yellow, which outranks a plugin utility. Thread chips keep their own colour
 * and are held to the line height so they sit in the text. The leading is
 * relative, so two lines stay two lines where touch enlarges the text.
 * Headings are the detail's size open and collapsed, and a leading quote has
 * no top margin in either, so More moves no line.
 */
const DETAIL_BOX =
  "min-w-0 text-xs leading-snug text-muted-foreground [--foreground:var(--muted-foreground)] [&_code]:text-muted-foreground! [&_[data-prompt-mention]]:py-0 [&_[data-prompt-mention]]:leading-3.5 [&_h1]:text-xs [&_h2]:text-xs [&_h3]:text-xs [&_h4]:text-xs [&_h5]:text-xs [&_blockquote:first-child]:mt-0";
/** bb's renderer defaults to body size; the box's size and leading keep its lines the box's lines. */
const READABLE = "min-w-0 text-sm leading-relaxed text-foreground wrap-anywhere";
const DETAIL_TEXT = "min-w-0 text-xs leading-snug text-muted-foreground";
/**
 * Collapsed Markdown fits in a short preview under the fade.
 * Every block is lines of text with no margins between, so two blocks of one
 * line each are the two lines. bb's blocks become text there too, at any
 * depth, rather than show a sliver. bb frames a code block or a diagram in a
 * box whose header holds its buttons: the box and header go, and so do the
 * buttons, so none takes Tab; a code block shows its code, a diagram its
 * header's label. A table shows its rows with cells parted by a dot. Each is
 * summarised, so More shows (see SUMMARISED).
 */
const PREVIEW =
  "block max-h-[5lh] overflow-hidden [&_p]:my-0 [&_ul]:my-0 [&_ol]:my-0 [&_li]:my-0 [&_blockquote]:my-0 [&_h1]:my-0 [&_h2]:my-0 [&_h3]:my-0 [&_h4]:my-0 [&_h5]:my-0 [&_h6]:my-0 [&_hr]:my-0 [&_button]:hidden [&_div:has(>div>div>button)]:contents [&_div:has(>div>button)]:contents [&_div:has(>pre)>div]:hidden [&_div:has(>div>div>button)>div~div]:hidden [&_pre]:m-0 [&_pre]:overflow-visible [&_pre]:bg-transparent! [&_pre]:p-0 [&_pre>code]:leading-snug! [&_pre_span]:leading-snug! [&_pre_span]:text-inherit! [&_div:has(>div>table)]:contents [&_div:has(>table)]:contents [&_table]:block [&_table]:border-0 [&_thead]:contents [&_tbody]:contents [&_tr]:block [&_th]:inline [&_th]:border-0 [&_th]:p-0 [&_th]:font-medium [&_td]:inline [&_td]:border-0 [&_td]:p-0 [&_th+th]:before:content-['_·_'] [&_td+td]:before:content-['_·_']";
/**
 * Blocks the preview shows only in summary: a code block or diagram, found by
 * its frame's buttons (a diagram draws only once visible), or a table.
 */
const SUMMARISED = "button:not([data-captain-open]), table";

/** The fade stays inside the preview. The disclosure has a separate hit area. */
function Detail(props: {
  captainId: string;
  roomy: boolean;
  open: boolean;
  setOpen: (open: boolean) => void;
  content: string;
  onToggleGone: () => void;
  /** The user opened the detail. */
  onExpand?: () => void;
}) {
  const { captainId, roomy, content, onToggleGone, onExpand, open, setOpen } = props;
  const box = useRef<HTMLDivElement>(null);
  const toggle = useDisclosureToggle(
    box,
    open,
    content,
    onToggleGone,
    (node) => {
      const clippedBelow = node.scrollHeight > node.clientHeight + 1;
      const clippedAcross = node.scrollWidth > node.clientWidth + 1;
      node.parentElement?.toggleAttribute("data-preview-fade", clippedBelow);
      return clippedBelow || clippedAcross || node.querySelector(SUMMARISED) !== null;
    },
    (node) => node.parentElement?.removeAttribute("data-preview-fade"),
  );
  const id = useId();
  return (
    <div className="flex min-w-0 flex-col">
      <div className="relative min-w-0 after:pointer-events-none after:absolute after:inset-x-0 after:bottom-0 after:hidden after:h-4 after:max-h-full after:bg-linear-to-b after:from-transparent after:to-popover/70 data-[preview-fade]:after:block">
        <div
          ref={box}
          id={id}
          data-detail-box=""
          data-captain-prose=""
          className={cn(
            roomy ? READABLE : DETAIL_BOX,
            !open && PREVIEW,
            // Open, or with an image, which shows whole, the text scrolls with the panel.
            (roomy || open || hasImages(content, captainId)) && "max-h-none",
          )}
          onScroll={(event) => {
            if (!open) revealFocusedDetail(event.currentTarget, () => setOpen(true));
          }}
        >
          {/* bb's Markdown fills in after mount: `min-h-lh` keeps a line so the reveal measures it. */}
          <ItemText
            captainId={captainId}
            content={content}
            className={cn(roomy ? READABLE : DETAIL_TEXT, content.trim() !== "" && "min-h-lh")}
          />
        </div>
      </div>
      <DisclosureToggle
        ref={toggle}
        open={open}
        // Medium weight sets it apart from the muted detail above it.
        className="font-medium"
        aria-controls={id}
        onClick={() => {
          if (open && box.current) box.current.scrollTop = box.current.scrollLeft = 0;
          if (!open) onExpand?.();
          setOpen(!open);
        }}
      />
    </div>
  );
}

/** Keyboard focus on a clipped link reveals it. Other incidental scrolls snap back. */
function revealFocusedDetail(node: HTMLElement, expand: () => void): void {
  const active = document.activeElement;
  if (active instanceof HTMLElement && node.contains(active) && active.matches(":focus-visible")) {
    expand();
  } else {
    node.scrollTop = 0;
  }
}

function title(item: QueueItem): string {
  if (item.kind === "blocked") {
    const role = item.role ?? "Crew";
    if (item.secret) return secretTitle(role, item.secret);
    if (item.sudo) return `${role} needs sudo: ${item.sudo.command}`;
    if (item.plan) return `${role} plan waits for your review`;
  }
  return itemTitle(item);
}

type ActionContext = {
  retryWake?: (kind: "report" | "routine", id: string) => void;
  /** Answer an ask; without `text`, send its recorded answer again. */
  answer: (askId: string, text?: string) => void;
  navigate: ReturnType<typeof useBbNavigate>;
  sdk: ReturnType<typeof useSdk>;
  fail: (error: unknown) => void;
  shipCaution?: boolean;
  /** Open a plan ask's feedback box; without it the ask offers no Request changes. */
  requestChanges?: () => void;
} & Omit<DirectContext, "navigate" | "sdk">;

function healthActions(item: Extract<QueueItem, { kind: "health" }>, ctx: ActionContext): Action[] {
  const { action } = item;
  if (action === null) return [];
  if (action.kind === "retry-obligation")
    return [
      {
        label: "Retry wake",
        primary: true,
        run: () => ctx.retryWake?.(action.obligationKind, action.obligationId),
      },
    ];
  if (action.kind === "retry-thread") {
    return [
      {
        label: "Retry",
        primary: true,
        run: () => void ctx.sdk.threads.retry({ threadId: action.threadId }).catch(ctx.fail),
      },
    ];
  }
  if (action.kind === "retry-answer") {
    return [{ label: "Retry", primary: true, run: () => ctx.answer(action.askId) }];
  }
  return [
    {
      label: "Open thread",
      primary: true,
      run: () => {
        leaveDeck(action.threadId);
        ctx.navigate.toThread(action.threadId);
      },
    },
  ];
}

export function itemActions(item: QueueItem, ctx: ActionContext): Action[] {
  // A link, browser session or secret form comes first and is the primary
  // button; an item without one keeps exactly its old buttons.
  const direct: Action[] = directActions(item, ctx);
  const leads = direct.length > 0;
  if (item.kind === "ask") return [...direct, ...askActions(item, ctx, leads)];
  if (item.kind === "health") return healthActions(item, ctx);
  // A secret or sudo form's own jump replaces Open thread.
  if (item.kind === "note" || item.secret || item.sudo) return direct;
  // Open a crew thread waiting on an approval, a question or a form: beside the
  // Captain, with its pending form scrolled to and focused.
  return [
    ...direct,
    {
      label: item.plan ? "Review in thread" : "Open thread",
      primary: !leads,
      tooltip: item.plan
        ? "Open the thread beside this one, at its plan form; approve or revise it there"
        : "Open the thread beside this one, at its waiting form",
      run: () =>
        openThreadForm(item.threadId, formTarget(item), ctx.navigate, ctx.layout ?? (() => null)),
    },
  ];
}

function askActions(
  item: AskItem,
  ctx: ActionContext,
  /** A direct action leads, so no option is the primary button. */
  leads: boolean,
): Action[] {
  if (item.askKind === "plan") {
    // A plan ask's fixed answers: Approve sends at once, Request changes opens the
    // feedback box, Hold keeps the plan waiting. None is marked recommended: the
    // Captain wrote the plan, so approving it is the user's call alone.
    return [
      {
        label: PLAN_APPROVE,
        run: () => ctx.answer(item.id, PLAN_APPROVE),
        primary: !leads,
        tooltip: "Approve — the Captain goes ahead with this plan",
      },
      ...(ctx.requestChanges
        ? [
            {
              label: PLAN_CHANGES,
              run: ctx.requestChanges,
              tooltip: "Request changes — say what should change",
              restoresFocus: true,
            },
          ]
        : []),
      {
        label: PLAN_HOLD,
        run: () => ctx.answer(item.id, PLAN_HOLD),
        tooltip: "Hold — the plan waits; nothing starts",
      },
    ];
  }
  return item.options.map((option, index) => {
    const first = index === 0;
    const base = {
      run: () => ctx.answer(item.id, option),
      primary: first && !leads,
      recommended: first,
      ...(item.askKind === "ship" ? { shipAnswer: true } : {}),
    };
    if (item.askKind === "ship" && isShipApproval(option)) {
      const caution = ctx.shipCaution ?? isShipCaution(item.ship);
      const hint =
        item.ship?.path === "direct" || item.shipPath === "direct"
          ? `ships directly to ${item.ship?.targetBranch ?? "target"}, no PR`
          : item.ship?.pr != null
            ? `ships PR #${item.ship.pr.number} into ${item.ship.targetBranch}`
            : "ship this reviewed head";
      return {
        ...base,
        label: SHIP_ANSWER,
        run: () => ctx.answer(item.id, SHIP_ANSWER),
        // Always the filled button: caution only drops the recommendation.
        primary: true,
        recommended: first && !caution,
        tooltip: `Ship — ${hint}`,
      };
    }
    if (item.askKind === "ship" && option === HOLD_ANSWER) {
      return {
        ...base,
        label: "Don’t ship",
        tooltip: `Don’t ship — keep open without shipping`,
        prefill: option,
      };
    }
    const detail = item.optionDetails?.[index] ?? null;
    // A Captain lists its recommendation first.
    return {
      ...base,
      label: option,
      tooltip: `${option}${detail ? ` — ${detail}` : ""}`,
      prefill: option,
      ...(detail ? { detail } : {}),
    };
  });
}

const COUNT_FROM = ASK_ANSWER_MAX / 2;
const COUNT = new Intl.NumberFormat("en-US");

const sendModifier = () =>
  /mac|iphone|ipad|ios/iu.test(
    (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ??
      navigator.platform,
  )
    ? "⌘"
    : "Ctrl";

type AnswerEditorBaseProps = {
  value: string;
  onChange: (value: string) => void;
  onCancel: () => void;
  pending?: boolean;
  className?: string;
};

const PLAN_GHOST_CLASS = cn(BANNER_ACTION, "px-2 max-sm:w-full max-sm:justify-center");

function editorKeyDown(
  event: KeyboardEvent<HTMLElement>,
  onCancel: (() => void) | null,
  onSubmit: (() => void) | null,
  stopEscape = false,
) {
  if (event.key === "Escape") {
    event.preventDefault();
    if (stopEscape) event.stopPropagation();
    onCancel?.();
  } else if (event.key === "Enter" && !event.nativeEvent.isComposing && onSubmit) {
    event.preventDefault();
    onSubmit();
  }
}

export function OtherAnswer(
  p: AnswerEditorBaseProps & { onSubmit: (text: string) => void; showCancel?: boolean },
) {
  const { value, onChange, onCancel, onSubmit, pending = false, showCancel = false } = p;
  const countId = useId();
  const touch = useMediaQuery("(pointer: coarse)");
  const length = answerLength(normalizeAnswer(value));
  const problem = answerProblem(value);
  const over = problem?.kind === "too-long" ? problem.over : 0;
  const blocked = problem !== null || pending;
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) =>
    editorKeyDown(
      event,
      showCancel && pending ? null : onCancel,
      !event.shiftKey && !touch && event.target instanceof HTMLTextAreaElement
        ? () => (event.target as HTMLTextAreaElement).form?.requestSubmit()
        : null,
    );
  const SendButton = showCancel ? CompactButton : Button;
  return (
    <form
      className={cn("flex min-w-0 flex-col gap-1", showCancel && "flex-1", p.className)}
      aria-busy={showCancel && pending}
      onSubmit={(event) => {
        event.preventDefault();
        if (blocked) return;
        const active = document.activeElement;
        if (
          showCancel &&
          (active === document.body ||
            (active instanceof HTMLButtonElement && active.form === event.currentTarget))
        ) {
          event.currentTarget.querySelector("textarea")?.focus({ preventScroll: true });
        }
        onSubmit(value);
      }}
    >
      <div className={cn("flex min-w-0 items-end", showCancel ? "gap-1.5" : "gap-2")}>
        <Textarea
          ref={focusOnMount}
          rows={1}
          aria-label="Your answer"
          placeholder="Your answer"
          aria-invalid={over > 0 || undefined}
          aria-describedby={length > COUNT_FROM ? countId : undefined}
          value={value}
          readOnly={showCancel && pending}
          className={cn(
            TAP,
            showCancel ? "min-h-7 py-1 text-xs" : "min-h-8 py-1",
            "max-h-40 min-w-0 flex-1 resize-none [field-sizing:content]",
          )}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={onKeyDown}
        />
        <SendButton
          type="submit"
          size="sm"
          className={TAP}
          disabled={blocked}
          onKeyDown={onKeyDown}
        >
          Send
        </SendButton>
        {showCancel ? (
          <CompactButton
            type="button"
            size="sm"
            variant="ghost"
            className={cn(TAP, "px-2")}
            disabled={pending}
            onClick={onCancel}
            onKeyDown={onKeyDown}
          >
            Cancel
          </CompactButton>
        ) : null}
      </div>
      {length > COUNT_FROM ? (
        <p
          id={countId}
          aria-live="polite"
          className={cn(
            "text-xs tabular-nums",
            over > 0 ? "text-destructive-text" : "text-muted-foreground",
          )}
        >
          {COUNT.format(length)} / {COUNT.format(ASK_ANSWER_MAX)}
          {over > 0 ? ` · Too long to send: cut ${characters(over)}` : null}
        </p>
      ) : null}
    </form>
  );
}

/** The answer box opens on request, so it takes focus as it mounts. */
function focusOnMount(node: HTMLTextAreaElement | null): void {
  if (node === null) return;
  node.focus({ preventScroll: true });
  // A prefilled or restored draft continues where it ends.
  node.setSelectionRange(node.value.length, node.value.length);
}

/**
 * Why a typed answer cannot go, or null: words on a ship ask never ship, so
 * typing the Ship answer itself is refused; Ship is its button's alone.
 */
export function typedAnswerProblem(item: QueueItem, text: string): string | null {
  if (item.kind !== "ask" || item.askKind !== "ship" || !isShipApproval(text)) return null;
  return "Ship only with the Ship button; a typed answer holds the change";
}

/** The clock for ages and Later: a coarse tick while visible, plus a wake when the next Later ends. */
export function useNow(
  lists: readonly (readonly QueueItem[] | undefined)[],
  active = true,
): number {
  const [now, setNow] = useState(Date.now);
  const wake = nextWake(
    lists.flatMap((list) => list ?? []),
    now,
  );
  useEffect(() => {
    if (!active) return;
    let timer: ReturnType<typeof setInterval> | undefined;
    const sync = (tick: boolean) => {
      if (document.visibilityState === "hidden") {
        clearInterval(timer);
        timer = undefined;
      } else {
        if (tick) setNow(Date.now());
        timer ??= setInterval(() => setNow(Date.now()), TICK_MS);
      }
    };
    sync(false);
    const onVis = () => sync(true);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [active]);
  useEffect(() => {
    if (!active || wake === null) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, wake - Date.now()) + 50);
    return () => clearTimeout(timer);
  }, [active, wake]);
  return now;
}

function useAdvanceAnimation(
  key: string | undefined,
  panel: RefObject<HTMLDivElement | null>,
  direction: RefObject<number>,
) {
  const prev = useRef(key);
  useLayoutEffect(() => {
    const previous = prev.current;
    prev.current = key;
    if (previous === undefined || key === undefined || previous === key) return;
    const node = panel.current;
    if (node) {
      node.querySelector<HTMLElement>("[data-captain-body]")?.scrollTo?.(0, 0);
      node.querySelector<HTMLElement>("[data-captain-footer]")?.scrollTo?.(0, 0);
      if (!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches)
        node.animate?.(
          [
            { transform: `translate3d(${direction.current * 18}px,0,0)`, opacity: 0 },
            { transform: "translate3d(0,0,0)", opacity: 1 },
          ],
          { duration: 180, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
        );
    }
  }, [key, panel, direction]);
}
function useNavigation(
  queue: ReturnType<typeof useReviewQueue>,
  root: HTMLElement | null,
  see: ReturnType<typeof useSeeNote>,
  setSelected: (key: string | null) => void,
  dismissal: ReturnType<typeof useDismiss>,
) {
  const { cards, item, waiting } = queue;
  // Resolve the destination after grouping: removing a parent ask can
  // promote one of its related notes into a standalone card.
  const pendingSeeFrom = useRef<string | null>(null);
  useEffect(() => {
    if (pendingSeeFrom.current === null || pendingSeeFrom.current === item?.key) return;
    pendingSeeFrom.current = null;
    see(item);
  }, [item, see]);
  const index = item ? cards.indexOf(item) : 0;
  const direction = useRef(1);
  useEffect(() => {
    direction.current = 1;
  });

  const neighbor = (delta: number) => cards[(index + delta + cards.length) % cards.length];
  const step = (delta: number) => {
    const next = neighbor(delta);
    if (!next) return;
    if (root?.querySelector("[data-captain-panel]")?.contains(document.activeElement))
      root.focus({ preventScroll: true });
    direction.current = delta;
    if (item && next.key !== item.key) pendingSeeFrom.current = item.key;
    setSelected(next.key);
  };
  const advance = () => {
    if (cards.length > 1) step(1);
    else {
      pendingSeeFrom.current = item?.key ?? null;
      setSelected(null);
    }
  };
  const dismiss = () => {
    if (!item) return;
    const next =
      item.kind === "note" ? noteAfterDismiss(waiting, item.id) : (neighbor(1)?.key ?? null);
    pendingSeeFrom.current = item.key;
    setSelected(next);
    keepFocusIn(root);
    dismissal.dismiss(item);
  };
  return { index, direction, advance, step, dismiss };
}
function TriageHeader({
  control,
  full,
  current,
  count,
  index,
  now,
  step,
  laterChip,
}: {
  current: QueueItem;
  count: number;
  index: number;
  now: number;
  step: (delta: number) => void;
  laterChip: ReactNode;
  control: ReactNode;
  full: boolean;
}) {
  return (
    <div
      data-captain-navigation=""
      className="flex min-h-8 min-w-0 shrink-0 items-center gap-1.5 px-3 py-[clamp(0px,2.2cqh_-_0.4rem,0.25rem)] max-sm:gap-0 max-sm:pr-0 max-sm:pl-2.5 max-sm:[&>button:last-child]:justify-start"
    >
      {count > 1 || full ? (
        <>
          <Icon
            name={BANNER_ICONS[bannerKind(current)]}
            aria-hidden
            className="size-3.5 shrink-0 max-sm:hidden"
          />
          <span
            data-captain-title=""
            className="min-w-0 flex-1 truncate font-medium"
            title={title(current) + " · " + previewMeta(current, now)}
          >
            {full || isShipAsk(current) ? BANNER_KIND_LABEL[bannerKind(current)] : title(current)}
          </span>
          {laterChip}
          <span
            data-captain-position=""
            className="shrink-0 whitespace-nowrap rounded-full bg-(--surface-selected) px-2 py-0.5 text-2xs tabular-nums max-sm:ml-1 max-sm:px-1"
          >
            {index + 1} / {count}
          </span>
          <BannerButton
            disabled={count < 2}
            action
            className="max-sm:justify-end"
            aria-label="Previous item"
            title="Previous item"
            onClick={() => step(-1)}
          >
            <Icon aria-hidden name="ChevronLeft" />
          </BannerButton>
          <BannerButton
            disabled={count < 2}
            action
            aria-label="Next item"
            title="Next item"
            onClick={() => step(1)}
          >
            <Icon aria-hidden name="ChevronRight" />
          </BannerButton>
        </>
      ) : (
        <>
          {current.since !== null ? age(now, current.since) : null}
          {laterChip}
        </>
      )}
      {control}
    </div>
  );
}
function activeCard(item: QueueItem | undefined, model: ReturnType<typeof useAskCardModel>) {
  return item !== undefined && model.kind !== undefined
    ? {
        ...model,
        item,
        kind: model.kind,
      }
    : null;
}
