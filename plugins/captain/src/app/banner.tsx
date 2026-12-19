import { createPortal } from "react-dom";
import { openDeck, closeDeck, useDeck, leaveDeck } from "./triage-deck.tsx";
/**
 * Needs you: the queue above a Captain's composer, answered with a
 * click or a key. bb mounts composer banners on every thread, so the banner
 * reads one shared, cached list of Captain ids and renders nothing on any
 * other thread, before any other read. bb hides the card while it is empty.
 */
import {
  Markdown,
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
  type FocusEvent,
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
  UndoBar,
  useDismiss,
  type ItemRead,
} from "./banner-dismiss.tsx";
import { GuidedSteps, isStepsAsk, StepRequestsProvider, useStepRequests } from "./banner-steps.tsx";
import {
  BannerLoadingPlaceholder,
  PreConfirmationPlaceholder,
  useBannerLayoutCache,
  useBannerRevealAnimation,
  useRecordBannerLayout,
  type CachedBannerLayout,
  type PlaceholderHeightRecord,
} from "./banner-loading.tsx";
import { BANNER_PRIMARY, FOCUS_OUTLINE, TAP, useDisclosureToggle } from "./banner-tokens.ts";
export { TAP };
import { Alert, AlertDescription } from "@bb-plugins/ui/alert";
import { Button, CompactButton } from "@bb-plugins/ui/button";
import { useMediaQuery } from "@bb-plugins/ui/hooks/use-media-query";
import { Icon } from "@bb-plugins/ui/icon";
import { Kbd } from "@bb-plugins/ui/kbd";
import { Textarea } from "@bb-plugins/ui/textarea";
import { triageKey, swipeIntent } from "./triage.ts";
import { useAnswerHolds, clearAnswerFailure } from "./triage-hold.ts";
import { useTriageSwipe } from "./triage-swipe.ts";
import {
  activeTaskNoticeItems,
  BannerRetryButton,
  CAPTAIN_OVERVIEW_TAB,
  InProgressBanner,
  InProgressLoadingRow,
  OverviewButton,
  useInProgressBannerState,
  type ActiveTasksNotices,
  type InProgressBannerState,
} from "./in-progress-tasks.tsx";
export { CAPTAIN_OVERVIEW_TAB };
import { cn } from "@bb-plugins/ui/utils";
import { NO_INPUT } from "./collapsed-storage.ts";
import { useOverviewOnOpen } from "./overview-default.ts";
import { plural, useCaptainMutation, useCaptainQuery } from "./rpc-hooks.ts";
import { ShipAskBody, ShipTitle, TitleWithTaskKey } from "./ship-ask.tsx";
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
type LayoutCache = {
  layout: CachedBannerLayout | null;
  save: (next: CachedBannerLayout) => void;
  heightRef: RefObject<PlaceholderHeightRecord>;
};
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

const renderLoading = (
  id: string,
  threadId: string,
  cache: LayoutCache,
  inProgress: InProgressBannerState,
) => (
  <BannerLoadingPlaceholder
    id={id}
    threadId={threadId}
    layout={cache.layout}
    inProgress={inProgress}
    className={FRAME_CLASS_NAME}
    heightRef={cache.heightRef}
  />
);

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
  const captainsLoading = captains.data === undefined && captains.error === null;
  const isCaptain = captains.data === undefined ? null : captains.data.ids.includes(threadId);
  const { layout, save, clear } = useBannerLayoutCache(threadId, isCaptain !== false);
  const heightRef = useRef<PlaceholderHeightRecord>(null);
  const loadingId = useId();
  useEffect(() => {
    if (heightRef.current?.threadId !== threadId) heightRef.current = null;
  }, [threadId]);
  useEffect(() => {
    if (isCaptain === false && layout !== null) clear();
  }, [clear, isCaptain, layout]);
  return (
    <>
      {isCaptain && captains.data?.maintenance && <MaintenanceBanner />}
      <OverviewOnOpen threadId={threadId} isCaptain={isCaptain} />
      {isCaptain === true ? (
        <Banner key={threadId} captainId={threadId} layoutCache={{ layout, save, heightRef }} />
      ) : captainsLoading && layout !== null ? (
        <PreConfirmationPlaceholder
          threadId={threadId}
          id={loadingId}
          layout={layout}
          className={FRAME_CLASS_NAME}
          heightRef={heightRef}
        />
      ) : null}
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
  /** Hover tooltip describing what the action does and its shortcut when applicable. */
  tooltip?: string;
  /** Opens the manual step (a link, a browser, a form) rather than answering: key `O`, not a number. */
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
  const inProgress = useInProgressBannerState(captainId, hasTasks ? activeTasks.length : null);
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
    loading: asks.data === undefined && asks.error === null,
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
      crewReady: crew.data !== undefined,
      notesReady: notes.data !== undefined || notes.error !== null,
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

function Banner({ captainId, layoutCache }: { captainId: string; layoutCache: LayoutCache }) {
  const loadingId = useId();
  const { loading, prepared, now, stepRequests, reads } = useBannerReads(captainId);
  if (loading) return renderLoading(loadingId, captainId, layoutCache, reads.inProgress);
  return (
    <StepRequestsProvider value={stepRequests}>
      <Queue
        key={captainId}
        captainId={captainId}
        prepared={prepared}
        reads={reads}
        layoutCache={layoutCache}
        now={now}
      />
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

/** The collapsed plan's clamp, on its Markdown text. */
const PLAN_CLAMP = "line-clamp-5";
const PLAN_CLAMP_CLASS = `${PLAN_CLAMP} sm:line-clamp-6`;
/** Lines the collapsed plan shows from the `sm` width, and the open plan's box before it scrolls. */
const PLAN_CLAMP_LINES_SM = 6;
const PLAN_OPEN_LINES = 12;
/** The most of a plan the loading reserve reads: more than its box can show at any width. */
const PLAN_RESERVE_CHARS = 4000;

/** One line of a plan's loading reserve: where it starts in the plan, its text, and whether it is a heading. */
type PlanReserveLine = { at: number; text: string; heading: boolean };

/**
 * The lines that hold the plan's height while bb's Markdown loads (it renders
 * an empty `aria-busy` box first), so the banner does not shrink and grow back
 * as the plan arrives: the plan's first `lines` non-empty source lines. The
 * box sets them as bb's collapsed Markdown sets its blocks, one block per line
 * with headings keeping their margins, under the same clamp, so the browser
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

function PlanPreview({
  id,
  content,
  open,
  onOpen,
}: {
  id: string;
  content: string;
  open: boolean;
  onOpen: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const revealing = useRef(false);
  const reserve = useMemo(
    () => planReserve(content, open ? PLAN_OPEN_LINES : PLAN_CLAMP_LINES_SM),
    [content, open],
  );
  // Opening moves the scroll from the clamped text to this box, which starts
  // at its top: bring the link Tab revealed back into view once it lays out.
  useLayoutEffect(() => {
    if (!open || !revealing.current) return;
    revealing.current = false;
    const active = document.activeElement;
    if (active instanceof HTMLElement && box.current?.contains(active))
      active.scrollIntoView({ block: "nearest" });
  }, [open]);
  return (
    <div
      ref={box}
      id={id}
      data-plan-preview=""
      data-captain-prose=""
      className={cn(
        DETAIL_BOX,
        open
          ? "max-h-[12lh] touch-pan-y overflow-y-auto"
          : "[&_li]:my-0 [&_li+li]:mt-1 [&_ol]:my-0 [&_p]:my-0 [&_ul]:my-0",
      )}
      // The clamp sits on the Markdown text, not this box, and scroll does not
      // bubble: catch its scroll on the way down. Only the clamp's own scroll
      // means focus went past the shown lines; a wide table or code block
      // scrolling sideways inside it does not.
      onScrollCapture={(event) => {
        const clamp = event.target;
        if (!open && clamp instanceof HTMLElement && clamp.classList.contains(PLAN_CLAMP)) {
          revealFocusedDetail(clamp, () => {
            revealing.current = true;
            onOpen();
          });
        }
      }}
    >
      <Markdown content={content} className={cn(DETAIL_TEXT, !open && PLAN_CLAMP_CLASS)} />
      {/* Holds the plan's height only while bb's Markdown before it is still loading.
          The clamp sets its own display, so the show/hide sits on this wrapper. */}
      <div aria-hidden data-plan-reserve="" className="invisible hidden [[aria-busy=true]+&]:block">
        <div
          className={cn(
            DETAIL_TEXT,
            "break-words whitespace-pre-wrap",
            open ? "line-clamp-12" : PLAN_CLAMP_CLASS,
          )}
        >
          {reserve.map((line) => (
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
      className="col-start-2 flex min-w-0 flex-col gap-0.5 text-xs leading-snug text-muted-foreground max-sm:col-span-2 max-sm:col-start-1"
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
      className="min-w-0 text-sm leading-relaxed"
    >
      <Markdown content={content} />
    </div>
  ) : model.plan ? (
    <PlanPreview
      key={item.key}
      id={model.plan.id}
      content={content}
      open={model.plan.open}
      onOpen={() => model.patchUi({ planOpen: true })}
    />
  ) : (
    <Detail
      key={item.key}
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
  if (model.kind === "ship" && item.kind === "ask") {
    return (
      <ShipAskBody
        key={item.key}
        captainId={model.captainId}
        item={item}
        review={model.shipReview}
      />
    );
  }
  if (item.kind === "blocked" && (item.secret || item.sudo)) return renderFormRequestBody(item);
  const preview = renderSessionView(item, model, isPhone);
  if (!model.detail && !preview) return null;
  return (
    <div
      className={cn(
        "col-start-2 min-w-0 max-sm:col-span-2 max-sm:col-start-1",
        model.detail && "flex flex-col gap-2",
      )}
    >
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
const FRAME_CLASS_NAME = `@container [anchor-name:--captain-banner] [anchor-scope:--captain-banner] flex min-w-0 flex-col overflow-hidden rounded-lg text-xs text-foreground ${FOCUS_OUTLINE}`;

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
  const {
    tasks,
    tasksLoading,
    tasksError,
    notices,
    inProgress,
    crewReady,
    notesReady,
    asksError,
    crewError,
  } = reads;
  if (asksError === undefined && crewError === undefined) {
    if (!crewReady || !notesReady) return null;
    if (tasksLoading) {
      return (
        <InProgressLoadingRow id={id} open={inProgress.open} lastCount={inProgress.lastCount} />
      );
    }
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
  undelivered?: boolean;
};

function useBannerFocusHandlers(root: HTMLElement | null) {
  const returnTo = useRef<HTMLElement | null>(null);
  const focus = useRef({ toggleGone: false, keyboard: false });
  const frameHandlers = {
    "data-bb-plugin": "captain",
    "data-bb-plugin-scope-captain": "",
    onFocus: (e: FocusEvent<HTMLElement>) => {
      if (e.relatedTarget instanceof HTMLElement && !e.currentTarget.contains(e.relatedTarget))
        returnTo.current = e.relatedTarget;
      if (e.currentTarget.contains(e.target as Node))
        focus.current.keyboard = e.target.matches(":focus-visible");
    },
    onPointerDownCapture: () => {
      focus.current.keyboard = false;
    },
    onBlur: () => {
      focus.current.keyboard = focus.current.toggleGone = false;
    },
  };
  const onToggleGone = useCallback(() => {
    root?.focus();
    focus.current.toggleGone = true;
  }, [root]);
  const consumeShortcutEvent = useCallback((e: KeyboardEvent<HTMLElement>) => {
    if (
      !e.currentTarget.contains(e.target as Node) ||
      (!focus.current.keyboard && e.target !== e.currentTarget)
    )
      return "skip" as const;
    const swallow = focus.current.toggleGone && e.key === "Enter";
    focus.current.toggleGone = false;
    return swallow ? ("swallow" as const) : ("run" as const);
  }, []);
  const leave = () => {
    if (returnTo.current?.isConnected) returnTo.current.focus({ preventScroll: true });
    else if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  };
  return { frameHandlers, onToggleGone, consumeShortcutEvent, leave };
}

const isQueueEmptyReady = (r: QueueReads) =>
  r.asksError !== undefined ||
  r.crewError !== undefined ||
  (r.crewReady && r.notesReady && !r.tasksLoading);

export function RelatedNotes({
  captainId,
  item,
  dismiss,
}: {
  captainId: string;
  item: QueueItem;
  dismiss: (note: QueueItem) => void;
}) {
  const see = useSeeNote(captainId);
  const [mountedKey, setMountedKey] = useState<string | null>(null);
  const notes = item.related;
  if (!notes?.length) return null;
  return (
    <details
      key={item.key}
      className="col-span-full min-w-0 text-xs"
      onToggle={(event) => {
        if (event.currentTarget.open) {
          setMountedKey(item.key);
          notes.forEach(see);
        }
      }}
    >
      <summary className="min-h-11 cursor-pointer truncate leading-[44px]">
        {deliveryLabel(item)} · {notes.length} related {notes.length === 1 ? "note" : "notes"}
      </summary>
      {mountedKey === item.key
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
                  <Markdown content={note.detail} className="min-w-0 text-muted-foreground" />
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
const SCROLL_BODY =
  "min-h-0 overflow-y-auto touch-pan-y [scrollbar-width:none] [&::-webkit-scrollbar]:hidden";

type QueueProps = {
  captainId: string;
  prepared: ReturnType<typeof prepareQueue>;
  reads: QueueReads;
  layoutCache: LayoutCache;
  now: number;
};
function useQueue(props: QueueProps) {
  const { captainId, prepared, reads, layoutCache } = props;
  const id = useId();
  const [root, setRoot] = useState<HTMLElement | null>(null);
  const deck = useDeck(captainId);
  const [selected, setSelected] = useSelectedKey(captainId);
  const dismissal = useDismiss(captainId, prepared.items, {
    labelOf: title,
    refetch: reads.refetch,
  });
  const held = useAnswerHolds(
    captainId,
    reads.asksError ? undefined : dismissal.shown,
    dismissal.lastDismissal,
  );
  const visible = useMemo(
    () => dismissal.shown.filter((i) => !held.holds.some((h) => h.key === i.key)),
    [dismissal.shown, held.holds],
  );
  const queue = useReviewQueue(
    useMemo(() => prepared.group(visible), [prepared, visible]),
    selected,
  );
  const { recordAnswer, waiting, cards, item } = queue;
  const see = useSeeNote(captainId);
  useSeeOnFocus(root, item, see);
  const { frameHandlers, onToggleGone, consumeShortcutEvent, leave } = useBannerFocusHandlers(root);
  const { index, direction, advance, step, dismiss, undo, undoDismiss, undoHold } = useNavigation(
    queue,
    root,
    see,
    setSelected,
    dismissal,
    held,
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
  const undoBar = (
    <UndoBar
      inline={!!deck}
      answers={{
        holds: held.holds,
        onUndoHold: undoHold,
        failures: held.failures,
        items: dismissal.shown,
        onJump: (key, review) => {
          keepFocusIn(root);
          held.dismissFailure(key);
          if (review) setSelected(key);
        },
      }}
      key="undo"
      dismissed={dismissal.dismissed}
      refused={dismissal.refused}
      onUndo={undoDismiss}
    />
  );
  const activeModel = activeCard(item, model, held.failures);
  const hasItem = activeModel !== null;
  const multiple = cards.length > 1;
  const showHeader = !!deck || multiple || reads.laterCount > 0;
  const emptyReady = isQueueEmptyReady(reads);
  useRecordBannerLayout({
    root,
    hasItem,
    waitingCount: waiting.length,
    showHeader,
    inProgressOpen: reads.inProgress.open,
    ...reads,
    ...layoutCache,
    // The Undo bar lasts seconds; a loading placeholder never reserves its row.
    paused: !!deck || dismissal.showing || !!held.latest,
  });
  useBannerRevealAnimation(root, captainId, hasItem || emptyReady, layoutCache.heightRef);
  const laterChip = <LaterChip captainId={captainId} count={reads.laterCount} />;

  const skip = () => {
    if (multiple) advance();
    if (item?.kind !== "note") model.skip();
  };
  const { panel, pill, handlers } = useCardSwipe({
    model,
    item,
    root,
    advance,
    skip,
    held,
  });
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
    <BannerButton
      action
      title="Open review deck (F)"
      aria-label="Open review deck"
      onClick={expand}
    >
      <Icon name="Expand" aria-hidden />
    </BannerButton>
  );
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const verdict = deck ? "run" : consumeShortcutEvent(event);
    if (verdict === "swallow") event.preventDefault();
    if (verdict !== "run" || model.other !== null) return;
    triageKey(event, {
      step,
      actions: isStepsAsk(item) ? [] : model.actions,
      undo: held.latest || dismissal.dismissed ? undo : undefined,
      exit: deck ? closeDeck : leave,
      ...cardKeys(root, model, item, skip, dismiss),
      ...(deck
        ? {
            enter: undefined,
            collapse: undefined,
            detail: () => {
              const body = root?.querySelector("[data-captain-body]");
              body?.scrollBy({ top: body.clientHeight * 0.85, behavior: "smooth" });
            },
          }
        : { expand }),
    });
  };
  return {
    deck,
    root,
    setRoot,
    frameHandlers,
    activeModel,
    emptyReady,
    onKeyDown,
    id,
    undoBar,
    focusReturnRef,
    laterChip,
    multiple,
    showHeader,
    queue,
    index,
    step,
    opener,
    handlers,
    panel,
    pill,
    onToggleGone,
    dismissal,
    recordAnswer,
  };
}
type QueueState = ReturnType<typeof useQueue>;
function Queue(props: QueueProps) {
  const state = useQueue(props);
  const { reads, captainId, layoutCache } = props;
  const {
    deck,
    root,
    setRoot,
    frameHandlers,
    activeModel,
    emptyReady,
    onKeyDown,
    id,
    undoBar,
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
        onKeyDown={onKeyDown}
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
        <div className={cn(SCROLL_BODY, "max-h-[28dvh]")}>{undoBar}</div>
      </div>,
      deck,
    );
  }
  if (!hasItem && !emptyReady && !root) {
    return renderLoading(id, captainId, layoutCache, reads.inProgress);
  }
  if (!hasItem) {
    return (
      <div
        ref={setRoot}
        {...frameHandlers}
        role="toolbar"
        onKeyDown={onKeyDown}
        tabIndex={-1}
        data-captain-empty={captainId}
        aria-describedby={emptyReady ? id : undefined}
        className={cn(FRAME_CLASS_NAME, "empty:hidden")}
      >
        {renderQueueEmpty(id, reads, focusReturnRef, laterChip)}
        {undoBar}
      </div>
    );
  }
  const content = renderCard(state, props, activeModel);
  return deck ? createPortal(content, deck) : content;
}
function renderCard(state: QueueState, props: QueueProps, activeModel: AskCardModel) {
  const { captainId, now } = props;
  const {
    deck,
    setRoot,
    frameHandlers,
    onKeyDown,
    undoBar,
    laterChip,
    multiple,
    showHeader,
    queue,
    index,
    step,
    opener,
    handlers,
    pill,
  } = state;
  const { cards } = queue;

  const hints = triageHints(activeModel, multiple);
  const current = activeModel.item;
  const card = deck ? { ...activeModel, full: true } : activeModel;
  const fixed = fixedDeck(activeModel, multiple);
  const content = (
    <div
      ref={setRoot}
      {...frameHandlers}
      data-captain-fixed={!deck && fixed}
      data-item={current.key}
      data-captain-deck={deck ? "" : undefined}
      className={cn(
        FRAME_CLASS_NAME,
        deck
          ? "min-h-0 flex-1 rounded-none bg-popover focus-visible:outline-none"
          : "max-h-[55dvh] data-[captain-fixed=true]:h-[min(360px,52dvh)] max-sm:data-[captain-fixed=true]:[--captain-preview:2lh] sm:pointer-fine:data-[captain-fixed=true]:h-[220px]",
      )}
      role="toolbar"
      tabIndex={0}
      aria-label={`Needs you, ${queueLabel(queue.needsCount, queue.updatesCount)}`}
      aria-keyshortcuts={queueShortcuts(card)}
      data-testid="captain-needs-you"
      onKeyDown={onKeyDown}
      data-captain-review={captainId}
      {...handlers}
      data-no-sidebar-swipe=""
      data-no-secondary-panel-swipe=""
      style={{ touchAction: "pan-y", position: "relative" }}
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
                title="Close review deck (Esc)"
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
      <span
        hidden
        ref={pill}
        data-captain-intent=""
        className="pointer-events-none absolute top-1/2 max-w-[60%] -translate-y-1/2 truncate rounded-full bg-(--surface-selected) px-2 py-1 font-medium shadow-sm"
      />
      <div
        data-captain-hints=""
        title={hints}
        className="hidden shrink-0 truncate px-3 pb-2 text-2xs text-muted-foreground sm:[@media(not_(pointer:coarse))]:block"
      >
        {hints}
      </div>
      {deck ? <div className={cn(SCROLL_BODY, "max-h-[20%] shrink-0")}>{undoBar}</div> : undoBar}
    </div>
  );
  return content;
}
function renderOptions(card: AskCardModel) {
  return (
    card.actions.some((a) => a.detail) && (
      <div className="col-start-2 flex min-w-0 flex-col gap-4 max-sm:col-span-full">
        {card.actions
          .filter((a) => !a.direct)
          .map((a, i) => (
            <div key={a.label} className="min-w-0">
              <div className="truncate text-sm font-medium" title={a.label}>
                {i + 1} · {a.label}
              </div>
              <p
                data-captain-prose=""
                className="text-sm leading-relaxed break-words text-muted-foreground"
              >
                {a.detail}
              </p>
            </div>
          ))}
      </div>
    )
  );
}
function renderPanel(state: QueueState, props: QueueProps, card: AskCardModel) {
  const { captainId, reads } = props;
  const {
    deck,
    showHeader,
    multiple,
    id,
    panel,
    opener,
    onToggleGone,
    dismissal,
    recordAnswer,
    focusReturnRef,
  } = state;
  const isShip = card.kind === "ship";
  return (
    <div
      id={`${id}-panel`}
      ref={panel}
      data-captain-panel=""
      className={cn(
        state.showHeader && !deck && surface.divider,
        "flex min-h-0 min-w-0 flex-auto flex-col gap-2 bg-popover px-3 py-2.5 max-sm:gap-1 max-sm:px-2.5 max-sm:py-1.5",
        isShip && "max-sm:gap-0",
        deck && "gap-4 px-6 py-4 max-sm:px-4 max-sm:py-2",
      )}
    >
      <div
        data-captain-body=""
        className={cn(
          CARD_GRID,
          SCROLL_BODY,
          deck && "gap-y-4 max-sm:gap-y-3",
          // Reserve the question and disclosure when the keyboard shortens
          // the viewport. The action list scrolls in the remaining space.
          "flex-auto content-start [@media(max-height:640px)]:min-h-[min(5.5rem,50%)]",
          isShip && "max-sm:gap-y-0",
        )}
      >
        <Icon
          name={BANNER_ICONS[card.kind]}
          aria-hidden
          className={cn(
            "mt-px size-3.5 shrink-0",
            (multiple || deck) && "invisible max-sm:hidden",
            bannerIcon(card.item).tone,
            isShip && "max-sm:hidden",
          )}
        />
        <div
          className={cn(
            "flex min-w-0 items-center gap-1",
            (isShip || deck) && "max-sm:col-span-full",
          )}
        >
          <Heading
            compact={!deck && multiple}
            model={card}
            reads={reads}
            onToggleGone={onToggleGone}
          />
          {!showHeader && opener}
        </div>
        <RelatedNotes captainId={captainId} item={card.item} dismiss={dismissal.dismiss} />
        <QueueBody model={card} onToggleGone={onToggleGone} />
        {deck && renderOptions(card)}
      </div>
      <div
        data-captain-footer=""
        className={cn(
          CARD_GRID,
          "shrink-0 max-h-full overflow-y-auto [@media(max-height:640px)]:min-h-0 [@media(max-height:640px)]:shrink [@media(max-height:640px)]:auto-rows-max [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
          isShip && "max-sm:gap-y-0",
          deck &&
            "[@media(max-height:640px)]:shrink-0 max-h-[calc(100%-min(5.5rem,50%)-0.25rem)] border-t border-border pt-3 max-sm:pt-2",
        )}
      >
        <QueueAskFooter model={card} recordAnswer={recordAnswer} focusReturnRef={focusReturnRef} />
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
function allowsEnter(kind: BannerKind | undefined, label: string | undefined) {
  return kind !== "plan" && kind !== "ship" && !approvalLabel(label);
}
function implicitAction(item: QueueItem, kind: BannerKind | undefined, actions: Action[]) {
  if (isStepsAsk(item) || !allowsEnter(kind, actions.find((a) => !a.direct)?.label))
    return undefined;
  return actions[0]?.run;
}
function queueShortcuts({ item, kind, actions, full }: AskCardModel) {
  if (full) {
    const options = isStepsAsk(item) ? [] : actions.filter((a) => !a.direct).slice(0, 9);
    const keys = options.flatMap((a, i) => (a.disabled ? [] : [String(i + 1)]));
    if (item.kind !== "note") keys.push("H", "L", "S");
    if (reviseAction(item, actions)) keys.push("R");
    return [...keys, "J", "K", "ArrowLeft", "ArrowRight", "Space", "E", "Backspace", "Escape"].join(
      " ",
    );
  }
  if (item.kind === "note") return undefined;
  if (isPlanAsk(item)) return "1 2 3 L";
  if (kind === "ship") return "1 2 L";
  return implicitAction(item, kind, actions) ? "1 2 3 4 5 6 7 8 9 Enter L" : "1 2 3 4 5 6 7 8 9 L";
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
          ? cn(PLAN_GHOST_CLASS, "max-sm:col-span-2")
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
        leading={model.actions.map((action, index) => (
          <ActionButton
            key={`${action.direct ? "direct" : "answer"}:${action.label}`}
            action={action}
            index={index}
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

const ANSWERS_BASE = "-m-0.5 flex items-center gap-1.5 p-0.5";
const DIRECT_OWN_ROW = "max-sm:col-span-full sm:@max-2xl:basis-full sm:@max-2xl:justify-center";
const ANSWERS_MOBILE_GRID =
  "max-sm:m-0 max-sm:grid max-sm:w-full max-sm:grid-cols-2 max-sm:items-stretch max-sm:gap-1 max-sm:overflow-visible max-sm:p-0";

const renderSnoozeTrigger = (ship: boolean) => (
  <BannerButton
    action
    size="sm"
    variant={ship ? "ghost" : "outline"}
    tone={ship ? "muted" : undefined}
    className={cn(
      "shrink-0 whitespace-nowrap text-muted-foreground hover:text-foreground max-sm:px-2",
      !ship && "max-sm:w-full max-sm:justify-center",
    )}
    aria-label={ship ? "Remind me later" : undefined}
    aria-keyshortcuts="L"
    aria-description="Hide without answering until a time you pick; L hides it for an hour"
    title="Remind me later — pick when it comes back (L: in 1 hour)"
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
    className="px-2 max-sm:col-span-full max-sm:w-full max-sm:justify-center max-sm:border-input max-sm:bg-(--control-background,transparent)"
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

const answersGrid = (
  ship: boolean,
  actions: readonly Action[],
  hasPlan: boolean,
  showOther: boolean,
) => {
  const directCount = actions.filter((each) => each.direct).length;
  const single = !ship && !hasPlan && !showOther && actions.length === 1;
  const wrap = ship
    ? "max-sm:contents"
    : single
      ? "flex-wrap max-sm:contents"
      : `flex-wrap ${ANSWERS_MOBILE_GRID}`;
  return {
    directCount,
    oddLast: !ship && !hasPlan && !single && (actions.length - directCount) % 2 === 1,
    gridClass: `${ANSWERS_BASE} min-w-0 ${wrap}`,
  };
};

function AnswerRow({ model }: { model: AskCardModel }) {
  const { item, kind, actions, focusOther, later, dismiss, draft, setOther, pending } = model;
  const plan = footerPlan(model);
  if (item.kind === "ask" && (item.answer !== null || pending)) {
    const status = sendingText(item.answer, model.undelivered);
    return (
      <output className="col-start-2 block min-w-0 truncate text-muted-foreground" title={status}>
        {status}
      </output>
    );
  }
  const openOther = (prefill?: string) => setOther(prefill ?? draft ?? "");
  const ship = kind === "ship";
  const showOther = item.kind === "ask" && !ship && !isPlanAsk(item);
  const { directCount, oddLast, gridClass } = answersGrid(ship, actions, plan !== null, showOther);
  return (
    <div
      data-captain-answer-row=""
      className={cn(
        ANSWER_ROW,
        ship
          ? "flex-wrap items-center gap-y-1 max-sm:contents"
          : "sm:flex-wrap sm:items-center max-sm:flex-col max-sm:items-stretch max-sm:gap-1",
        directCount > 0 && "sm:@max-2xl:flex-wrap",
      )}
    >
      {actions.length > 0 || plan ? (
        <div
          data-captain-answers=""
          className={cn(gridClass, directCount > 0 && "sm:@max-2xl:basis-full")}
        >
          {actions.map((action, index) => (
            <ActionButton
              key={`${action.direct ? "direct" : "answer"}:${action.label}`}
              action={action}
              index={action.direct ? index : index - directCount}
              bannerKind={kind}
              onPrefill={openOther}
              controlRef={action.restoresFocus ? focusOther : undefined}
              className={
                action.direct
                  ? DIRECT_OWN_ROW
                  : oddLast && index === actions.length - 1
                    ? "max-sm:col-span-full"
                    : undefined
              }
            />
          ))}
          {plan ? <PlanToggleButton plan={plan} spanFull={actions.length % 2 === 0} /> : null}
        </div>
      ) : null}
      <div
        data-captain-secondary-actions=""
        className={
          ship
            ? "ml-auto flex shrink-0 items-center gap-1 max-sm:contents"
            : "flex min-w-0 flex-wrap items-center gap-1.5 max-sm:grid max-sm:w-full max-sm:grid-cols-2 max-sm:gap-1"
        }
      >
        <SnoozeMenu onSnooze={later} trigger={renderSnoozeTrigger(ship)} />
        <DismissButton
          onDismiss={() => dismiss()}
          quiet={ship}
          className={cn("max-sm:px-2", ship && "max-sm:w-auto")}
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
 * Answer, Later and Skip for the item on show. Each keeps keyboard focus on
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
      else clearAnswerFailure(captainId, `ask:${askId}`);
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
    sendHeldAnswer: resolve.mutate,
    retryWake: (obligationKind: "report" | "routine", obligationId: string) =>
      void retry.mutate({ captainId, obligationKind, obligationId }).catch(fail),
    answer,
    /** Snooze the item on show until `until`; an hour when omitted. */
    later: (until?: number) => runDefer((itemKey) => defer.later(itemKey, until)),
    skip: () => runDefer(defer.skip),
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

function headerTitle(item: QueueItem): string {
  const text = title(item);
  if (item.kind === "ask" && item.askKind === "ship" && item.task !== null) {
    const escapedTask = item.task.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const taskPrefixRe = new RegExp(`^(?:Ship|Merge) ${escapedTask}: `, "u");
    if (taskPrefixRe.test(text)) return text.replace(taskPrefixRe, "");
    const pr = /^(?:Ship|Merge) PR #\d+\s+·\s+(.+)$/u.exec(text);
    if (pr?.[1]) return pr[1];
  }
  return text;
}

const previewKind = (item: QueueItem) =>
  item.kind === "ask"
    ? item.askKind === "ship"
      ? "ship"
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
function Heading({
  compact,
  model,
  reads,
  onToggleGone,
}: {
  compact: boolean;
  model: AskCardModel;
  reads: QueueReads;
  onToggleGone: () => void;
}) {
  const { item, captainId, kind } = model;
  const text = title(item);
  const taskKey = item.task && !text.includes(item.task) ? item.task : null;
  const shipAsk = kind === "ship" && item.kind === "ask";
  if (compact && !shipAsk && !reads.asksError && !reads.crewError) {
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
  const headingText = compact ? null : renderHeadingText(text, taskKey, model.full);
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
          keyAfter={taskKey}
        />
      ) : taskKey ? (
        // One line: the title truncates first, and the key after it keeps up to
        // 40% of the row before it truncates too. Each holds its full text in `title`.
        <TitleWithTaskKey taskKey={taskKey}>{headingText}</TitleWithTaskKey>
      ) : (
        headingText
      )}
      {!item.related?.length ? (
        <span className="truncate text-xs text-muted-foreground">{deliveryLabel(item)}</span>
      ) : null}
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
    </div>
  );
}

/** An ask's status while its answer is on the way to the Captain. */
export function sendingText(answer: string | null, undelivered = false): string {
  if (undelivered) return "Answer saved · Not delivered";
  return answer === null
    ? "Sending…"
    : `Answered ${JSON.stringify(answerLine(answer).text)} · Sending…`;
}

const PREFILL_HINT = "Alt- or Shift-click to add a note first";

/** An answer button's classes (a banner's, or the Overview's plain ones) and tooltip/shortcut metadata. */
function actionButtonMeta(
  action: Action,
  index: number,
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
      : cn(TAP, "h-auto min-h-8 max-w-full py-1.5 text-start", className),
    title: bannerKind ? tooltip : undefined,
    labelTitle: bannerKind && tooltip !== undefined ? undefined : action.label,
    keyShortcut: action.direct ? "O" : index < 9 ? String(index + 1) : undefined,
    description:
      [action.host && `Opens ${action.host}`, action.detail, prefill !== undefined && PREFILL_HINT]
        .filter(Boolean)
        .join(". ") || undefined,
  };
}

export function ActionButton(props: {
  action: Action;
  index: number;
  shortcuts?: boolean;
  bannerKind?: BannerKind;
  className?: string;
  onPrefill?: (text: string) => void;
  controlRef?: (node: HTMLButtonElement | null) => void;
}) {
  const { action, index, shortcuts = true, bannerKind, className, onPrefill, controlRef } = props;
  const Control = bannerKind ? CompactButton : Button;
  const prefill = onPrefill === undefined ? undefined : action.prefill;
  const meta = actionButtonMeta(action, index, bannerKind, prefill, className);
  const showDetail = !bannerKind && action.detail !== undefined;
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
      aria-keyshortcuts={shortcuts ? meta.keyShortcut : undefined}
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
            className="text-xs leading-4 font-normal whitespace-normal opacity-70"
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
          className={bannerKind ? "sr-only" : "shrink-0 font-normal whitespace-nowrap opacity-70"}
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
const DETAIL_TEXT = "min-w-0 text-xs leading-snug text-muted-foreground";
/**
 * Collapsed Markdown fits in a short preview under the fade.
 * Every block is lines of text with no margins between, so two blocks of one
 * line each are the two lines. bb's blocks become text there too, at any
 * depth, rather than show a sliver. bb frames a code block or a diagram in a
 * box whose header holds its buttons: the box and header go, and so do the
 * buttons, so none takes Tab; a code block shows its code, a diagram its
 * header's label. A table shows its rows with cells parted by a dot, and an
 * image a thumbnail one line tall. Each is summarised, so More shows (see
 * SUMMARISED).
 */
const PREVIEW =
  "block max-h-[var(--captain-preview,84px)] overflow-hidden [&_p]:my-0 [&_ul]:my-0 [&_ol]:my-0 [&_li]:my-0 [&_li+li]:mt-1.5 [&_p+ul]:mt-1.5 [&_ul+p]:mt-1.5 [&_blockquote]:my-0 [&_h1]:my-0 [&_h2]:my-0 [&_h3]:my-0 [&_h4]:my-0 [&_h5]:my-0 [&_h6]:my-0 [&_hr]:my-0 [&_button]:hidden [&_div:has(>div>div>button)]:contents [&_div:has(>div>button)]:contents [&_div:has(>pre)>div]:hidden [&_div:has(>div>div>button)>div~div]:hidden [&_pre]:m-0 [&_pre]:overflow-visible [&_pre]:bg-transparent! [&_pre]:p-0 [&_pre>code]:leading-snug! [&_pre_span]:leading-snug! [&_pre_span]:text-inherit! [&_div:has(>div>table)]:contents [&_div:has(>table)]:contents [&_table]:block [&_table]:border-0 [&_thead]:contents [&_tbody]:contents [&_tr]:block [&_th]:inline [&_th]:border-0 [&_th]:p-0 [&_th]:font-medium [&_td]:inline [&_td]:border-0 [&_td]:p-0 [&_th+th]:before:content-['_·_'] [&_td+td]:before:content-['_·_'] [&_img]:my-0! [&_img]:inline [&_img]:h-[1lh] [&_img]:w-auto [&_img]:align-top!";
/**
 * Blocks the preview shows only in summary: a code block or diagram, found by
 * its frame's buttons (a diagram draws only once visible), a table, an image.
 */
const SUMMARISED = "button, table, img";

/** The fade stays inside the preview. The disclosure has a separate hit area. */
function Detail(props: {
  open: boolean;
  setOpen: (open: boolean) => void;
  content: string;
  onToggleGone: () => void;
  /** The user opened the detail. */
  onExpand?: () => void;
}) {
  const { content, onToggleGone, onExpand, open, setOpen } = props;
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
      <div className="relative min-w-0 after:pointer-events-none after:absolute after:inset-x-0 after:bottom-0 after:hidden after:h-6 after:max-h-full after:bg-linear-to-b after:from-transparent after:to-popover data-[preview-fade]:after:block">
        <div
          ref={box}
          id={id}
          data-detail-box=""
          data-captain-prose=""
          className={cn(DETAIL_BOX, open ? "max-h-[10lh] touch-pan-y overflow-y-auto" : PREVIEW)}
          onScroll={(event) => {
            if (!open) revealFocusedDetail(event.currentTarget, () => setOpen(true));
          }}
        >
          {/* bb's Markdown fills in after mount: `min-h-lh` keeps a line so the reveal measures it. */}
          <Markdown
            content={content}
            className={cn(DETAIL_TEXT, content.trim() !== "" && "min-h-lh")}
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
        ? "Open the thread beside this one, at its plan form; approve or revise it there (1)"
        : "Open the thread beside this one, at its waiting form (1)",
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
        tooltip: "Approve — the Captain goes ahead with this plan (1)",
      },
      ...(ctx.requestChanges
        ? [
            {
              label: PLAN_CHANGES,
              run: ctx.requestChanges,
              tooltip: "Request changes — say what should change (2)",
              restoresFocus: true,
            },
          ]
        : []),
      {
        label: PLAN_HOLD,
        run: () => ctx.answer(item.id, PLAN_HOLD),
        tooltip: `Hold — the plan waits; nothing starts (${ctx.requestChanges ? 3 : 2})`,
      },
    ];
  }
  return item.options.map((option, index) => {
    const keyHint = index < 9 ? ` (${index + 1})` : "";
    const first = index === 0;
    const base = {
      run: () => ctx.answer(item.id, option),
      primary: first && !leads,
      recommended: first,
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
        label: SHIP_ANSWER,
        run: () => ctx.answer(item.id, SHIP_ANSWER),
        primary: first && !caution && !leads,
        recommended: first && !caution,
        tooltip: `Ship — ${hint}${keyHint}`,
      };
    }
    if (item.askKind === "ship" && option === HOLD_ANSWER) {
      return {
        ...base,
        label: "Don’t ship",
        tooltip: `Don’t ship — keep open without shipping${keyHint}`,
        prefill: option,
      };
    }
    const detail = item.optionDetails?.[index] ?? null;
    // A Captain lists its recommendation first.
    return {
      ...base,
      label: option,
      tooltip: `${option}${detail ? ` — ${detail}` : ""}${keyHint}`,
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

function reviseAction(item: QueueItem, actions: Action[]) {
  return isPlanAsk(item) ? actions.find((a) => a.restoresFocus)?.run : undefined;
}
function triageHints(model: AskCardModel, multiple: boolean) {
  const { item } = model;
  const isShip = model.kind === "ship";
  const count = isStepsAsk(item) ? 0 : model.actions.filter((a) => !a.direct).length;
  const hints = [
    multiple && "J/K next",
    count > 0 && `${count === 1 ? "1" : "1–" + count} answer`,
    reviseAction(item, model.actions) && "R revise",
    model.detail && "Space detail",
    model.actions.some((a) => a.direct) || isShip || item?.kind === "blocked" ? "O open" : null,
    item?.kind !== "note" && "H snooze · S skip",
    "E dismiss",
    "Z undo",
  ]
    .filter(Boolean)
    .join(" · ");
  return hints;
}

function disclosureKeys(root: HTMLElement | null, model: ReturnType<typeof useAskCardModel>) {
  const toggle = root?.querySelector<HTMLButtonElement>(
    "button[aria-expanded]:not([hidden]):not([aria-haspopup])",
  );
  const detail = model.plan?.toggle ?? (toggle ? () => toggle.click() : undefined);
  return {
    detail,
    collapse:
      model.plan?.open || toggle?.getAttribute("aria-expanded") === "true" ? detail : undefined,
  };
}
function cardKeys(
  root: HTMLElement | null,
  model: ReturnType<typeof useAskCardModel>,
  item: QueueItem | undefined,
  skip: () => void,
  dismiss: () => void,
) {
  if (!item || model.disabled) return {};
  return {
    ...disclosureKeys(root, model),
    ...(item.kind === "note" ? {} : { later: () => model.later(), skip }),
    dismiss,
    revise: reviseAction(item, model.actions),
    enter: implicitAction(item, model.kind, model.actions),
    open:
      item.kind === "blocked"
        ? model.actions[0]?.run
        : () =>
            (
              root?.querySelector<HTMLElement>('[data-testid="ship-source-control-link"]') ??
              root?.querySelector<HTMLElement>("a[href]")
            )?.click(),
  };
}

function useCardSwipe({
  model,
  item,
  root,
  advance,
  skip,
  held,
}: {
  model: ReturnType<typeof useAskCardModel>;
  item: QueueItem | undefined;
  root: HTMLElement | null;
  advance: () => void;
  skip: () => void;
  held: ReturnType<typeof useAnswerHolds>;
}) {
  const send = model.sendHeldAnswer;
  const left = item ? swipeIntent(item, false) : null;
  const right = item ? swipeIntent(item, true) : null;
  return useTriageSwipe(
    item && !model.disabled && model.other === null
      ? JSON.stringify([item.key, right?.type, right?.label])
      : "",
    left?.label ?? "",
    right?.label ?? "",
    (positive) => {
      const intent = positive ? right : left;
      if (!intent || !item) return;
      keepFocusIn(root);
      switch (intent.type) {
        case "dismiss":
          model.dismiss();
          break;
        case "later":
          model.later();
          break;
        case "skip":
          skip();
          break;
        case "answer":
          advance();
          held.hold(
            {
              key: item.key,
              id: intent.id,
              task: item.task,
              label: `${intent.receipt} · ${title(item)}`,
            },
            () => send({ askId: intent.id, answer: intent.answer }),
          );
          break;
      }
    },
  );
}
function useAdvanceAnimation(
  key: string | undefined,
  panel: RefObject<HTMLDivElement | null>,
  direction: RefObject<number>,
) {
  const prev = useRef(key);
  useLayoutEffect(() => {
    if (prev.current === key) return;
    prev.current = key;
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
  held: ReturnType<typeof useAnswerHolds>,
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
  const undoHold = (key: string) => {
    if (held.cancel(key)) {
      keepFocusIn(root);
      setSelected(key);
    }
  };
  const undoDismiss = () => {
    keepFocusIn(root);
    const first = dismissal.undo()[0];
    if (!first) return;
    setSelected(first.key);
  };
  const undo = () => (held.latest ? undoHold(held.latest.key) : undoDismiss());
  return { index, direction, advance, step, dismiss, undo, undoDismiss, undoHold };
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
      className="flex min-h-8 min-w-0 shrink-0 items-center gap-1.5 px-3 py-1 max-sm:px-2.5"
    >
      {count > 1 || full ? (
        <>
          <Icon
            name={BANNER_ICONS[bannerKind(current)]}
            aria-hidden
            className="size-3.5 shrink-0"
          />
          <span
            data-captain-title=""
            className="min-w-0 flex-1 truncate font-medium"
            title={title(current) + " · " + previewMeta(current, now)}
          >
            {full ? BANNER_KIND_LABEL[bannerKind(current)] : headerTitle(current)}
          </span>
          {laterChip}
          <span
            data-captain-position=""
            className="shrink-0 whitespace-nowrap rounded-full bg-(--surface-selected) px-2 py-0.5 text-2xs tabular-nums"
          >
            {index + 1} / {count}
          </span>
          <BannerButton
            disabled={count < 2}
            action
            aria-label="Previous item"
            title="Previous item (K)"
            onClick={() => step(-1)}
          >
            <Icon aria-hidden name="ChevronLeft" />
          </BannerButton>
          <BannerButton
            disabled={count < 2}
            action
            aria-label="Next item"
            title="Next item (J)"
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
function activeCard(
  item: QueueItem | undefined,
  model: ReturnType<typeof useAskCardModel>,
  failures: ReturnType<typeof useAnswerHolds>["failures"],
) {
  return item !== undefined && model.kind !== undefined
    ? {
        ...model,
        item,
        kind: model.kind,
        undelivered: failures.get(item.key)?.undelivered === true,
      }
    : null;
}
