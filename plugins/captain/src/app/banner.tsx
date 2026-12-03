/**
 * Needs you: the queue above a Captain's composer, answered with a
 * click or a key. bb mounts composer banners on every thread, so the banner
 * reads one shared, cached list of Captain ids and renders nothing on any
 * other thread, before any other read. bb hides the card while it is empty.
 */
import {
  Markdown,
  experimental_useAppPanel as useAppPanel,
  experimental_useRpcMutation as useRpcMutation,
  experimental_useRpcQuery as useRpcQuery,
  useBbNavigate,
  useComposer,
  useSdk,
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
  collapseNotes,
  isNote,
  isSending,
  needsUser,
  NOTE_TAB_LIMIT,
  nextWake,
  orderQueue,
  type AskItem,
  type BlockedItem,
  type HealthItem,
  type NoteItem,
  type QueueItem,
  type TaskSession,
} from "../contract/queue.ts";
import {
  ASK_ANSWER_MAX,
  answerLength,
  answerLine,
  answerProblem,
  characters,
  normalizeAnswer,
} from "../contract/ask-answer.ts";
import { captainContract, type CaptainTaskItem } from "../contract/rpc.ts";
import { HOLD_ANSWER, isShipApproval, isShipCaution, SHIP_ANSWER } from "../contract/ship.ts";
import { PLAN_APPROVE, PLAN_CHANGES, PLAN_HOLD } from "../contract/plan.ts";
import { PlanFeedback } from "./plan-feedback.tsx";
import { foldClaimedSecrets } from "../contract/steps.ts";
import { surface } from "@bb-plugins/ui/surface";
import {
  BrowserPreview,
  directActions,
  formTarget,
  itemBrowser,
  openThreadForm,
  secretTitle,
  useReopen,
  useSessionState,
  useFormPollOwner,
  useSplitLayoutReader,
  type DirectContext,
  type SessionState,
} from "./banner-actions.tsx";
import { NoteFooter, useSeeNote, useSeeOnFocus } from "./banner-notes.tsx";
import { DismissButton, UndoBar, useDismiss } from "./banner-dismiss.tsx";
import {
  GuidedSteps,
  isStepsAsk,
  StepRequestsProvider,
  type StepRequests,
} from "./banner-steps.tsx";
import {
  BannerLoadingPlaceholder,
  PreConfirmationPlaceholder,
  useBannerLayoutCache,
  useBannerRevealAnimation,
  useRecordBannerLayout,
  type CachedBannerLayout,
  type PlaceholderHeightRecord,
} from "./banner-loading.tsx";
import {
  FOCUS_OUTLINE,
  GROUP_TEXT_ACTION_PRESS,
  HORIZONTAL_SCROLL,
  TAP,
  TEXT_ACTION_PRESS,
} from "./banner-tokens.ts";
export { TAP };
import { Alert, AlertDescription } from "@bb-plugins/ui/alert";
import { Badge } from "@bb-plugins/ui/badge";
import { Button, CompactButton } from "@bb-plugins/ui/button";
import { useMediaQuery } from "@bb-plugins/ui/hooks/use-media-query";
import { Icon } from "@bb-plugins/ui/icon";
import { Textarea } from "@bb-plugins/ui/textarea";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@bb-plugins/ui/tooltip";
import {
  activeTaskNoticeItems,
  CAPTAIN_OVERVIEW_TAB,
  degradedCueOf,
  InProgressBanner,
  InProgressLoadingRow,
  InProgressTaskList,
  InProgressToggle,
  OverviewButton,
  useInProgressBannerState,
  type ActiveTasksDegradedCue,
  type ActiveTasksNotices,
  type InProgressBannerState,
} from "./in-progress-tasks.tsx";
export { CAPTAIN_OVERVIEW_TAB };
import { cn } from "@bb-plugins/ui/utils";
import { useOverviewOnOpen } from "./overview-default.ts";
import { ShipAskBody, ShipTitle } from "./ship-ask.tsx";
import { ShipLinkGroup } from "./ship-links-card.tsx";
import { prefillText, useOtherDraft } from "./other-drafts.ts";
import { revealSnoozed, SnoozeMenu, useDefer } from "./snooze.tsx";
import { activeWorkTasks } from "./task-status.tsx";

const NO_INPUT = {};
const NO_UNAVAILABLE: readonly string[] = [];
/** Matches Tailwind `max-sm` (< 640 px) or touch-primary devices where tall asks cannot expand tasks inline. */
const PHONE_BANNER_QUERY = "(max-width: 639px), (pointer: coarse)";
/** `editing`: Other… is open here; its text is the item's shared draft (see other-drafts.ts). */
type ItemUi = {
  key: string | null;
  editing: boolean;
  error: string | null;
  /** A neutral note on a direct action's outcome, such as a sent reopen request. */
  note: string | null;
  planOpen: boolean;
};
const CLOSED_UI = { editing: false, error: null, note: null, planOpen: false };
const ASKS_UNAVAILABLE = "Couldn’t refresh asks";
const NO_ITEMS: QueueItem[] = [];
/** Ages and Later both read the clock; a minute is fine-grained enough for either. */
const TICK_MS = 30_000;
const MOBILE_ANSWER = "max-sm:h-auto max-sm:px-2 max-sm:py-1 max-sm:leading-4";
const ANSWER_ROW =
  "col-start-2 flex min-w-0 items-start gap-1.5 max-sm:col-span-2 max-sm:col-start-1";

export function NeedsYouBanner() {
  const { scope } = useComposer();
  return scope.kind === "thread" ? <CaptainGate threadId={scope.threadId} /> : null;
}

function CaptainGate({ threadId }: { threadId: string }) {
  const captains = useRpcQuery({ contract: captainContract, method: "captains", input: NO_INPUT });
  const captainsLoading = captains.data === undefined && captains.error === null;
  const isCaptain = captains.data === undefined ? null : captains.data.ids.includes(threadId);
  const { layout, save, clear } = useBannerLayoutCache(threadId, isCaptain !== false);
  const placeholderHeightRef = useRef<PlaceholderHeightRecord>(null);
  const loadingId = useId();
  useEffect(() => {
    if (
      placeholderHeightRef.current !== null &&
      placeholderHeightRef.current.threadId !== threadId
    ) {
      placeholderHeightRef.current = null;
    }
  }, [threadId]);
  useEffect(() => {
    if (isCaptain === false && layout !== null) clear();
  }, [clear, isCaptain, layout]);
  return (
    <>
      <OverviewOnOpen threadId={threadId} isCaptain={isCaptain} />
      {isCaptain === true ? (
        <Banner
          key={threadId}
          captainId={threadId}
          bannerLayout={layout}
          onSaveBannerLayout={save}
          placeholderHeightRef={placeholderHeightRef}
        />
      ) : captainsLoading && layout !== null ? (
        <PreConfirmationPlaceholder
          threadId={threadId}
          id={loadingId}
          layout={layout}
          className={FRAME_CLASS_NAME}
          heightRef={placeholderHeightRef}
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

type ActiveTasksRead = {
  tasks: readonly CaptainTaskItem[];
  loading: boolean;
  initialError: string | null;
  ready: boolean;
  notices: ActiveTasksNotices | undefined;
  degradedCue: ActiveTasksDegradedCue | null;
};

function buildActiveTasksRead(
  tasks: ReturnType<typeof useRpcQuery<typeof captainContract, "activeTasks">>,
  activeTasks: readonly CaptainTaskItem[],
): ActiveTasksRead {
  // External contract harnesses (e.g. prompt-banner-contract) mount this banner with only
  // captains/asks/crew mocked; real server unknown_method errors still show the failed state.
  const unmockedInHarness =
    tasks.error?.code === "unknown_method" &&
    tasks.error.message.includes("renderSlot options.rpc");
  const error = unmockedInHarness ? null : tasks.error;
  const data = tasks.data;
  const initialError = data === undefined && error !== null ? error.message : null;
  const notices: ActiveTasksNotices | undefined =
    data === undefined && error === null
      ? undefined
      : {
          refreshError: data !== undefined && error !== null ? error.message : null,
          crewError: data?.crewError ?? null,
          unavailable: data?.unavailable ?? NO_UNAVAILABLE,
          owners: data?.owners ?? "ready",
          isFetching: tasks.isFetching,
          onRetry: () => void tasks.refetch(),
        };
  return {
    tasks: activeTasks,
    loading: !unmockedInHarness && data === undefined && error === null,
    initialError,
    ready: data !== undefined || unmockedInHarness,
    notices,
    degradedCue: degradedCueOf(initialError, notices),
  };
}

function Banner({
  captainId,
  bannerLayout,
  onSaveBannerLayout,
  placeholderHeightRef,
}: {
  captainId: string;
  bannerLayout: CachedBannerLayout | null;
  onSaveBannerLayout: (next: CachedBannerLayout) => void;
  placeholderHeightRef: RefObject<PlaceholderHeightRecord>;
}) {
  const loadingId = useId();
  const input = useMemo(() => ({ captainId }), [captainId]);
  const asks = useRpcQuery({ contract: captainContract, method: "asks", input });
  const crew = useRpcQuery({ contract: captainContract, method: "crew", input });
  const notes = useRpcQuery({ contract: captainContract, method: "notes", input });
  const tasks = useRpcQuery({ contract: captainContract, method: "activeTasks", input });
  const now = useNow([asks.data?.items, crew.data?.items, notes.data?.items]);
  const allItems = useMemo(() => {
    const sessions = crew.data?.sessions;
    return foldClaimedSecrets(
      [
        ...withTaskSessions(asks.data?.items ?? NO_ITEMS, sessions),
        ...(crew.data?.items ?? NO_ITEMS),
        ...withTaskSessions(notes.data?.items ?? NO_ITEMS, sessions),
      ],
      now,
    );
  }, [asks.data, crew.data, notes.data, now]);
  const items = useMemo(() => orderQueue(allItems, now), [allItems, now]);
  // Steps read their bound secret requests from this crew read, never one of their own.
  const stepRequests = useMemo<StepRequests>(
    () => ({
      // Loaded with none bound is an empty list; not loaded yet is undefined, so a step says checking.
      secretSteps: crew.data === undefined ? undefined : (crew.data.secretSteps ?? []),
      failed: crew.error !== null,
      // A handed-over value settles on the server: read the step's request and its progress again.
      refetch: () => {
        void crew.refetch();
        void asks.refetch();
      },
    }),
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- refetch is stable per query
    [crew.data, crew.error],
  );
  const activeTasks = useMemo(() => activeWorkTasks(tasks.data?.tasks), [tasks.data]);
  const inProgress = useInProgressBannerState(
    captainId,
    tasks.data !== undefined ? activeTasks.length : null,
  );
  if (asks.data === undefined && asks.error === null) {
    return (
      <BannerLoadingPlaceholder
        id={loadingId}
        threadId={captainId}
        layout={bannerLayout}
        inProgress={inProgress}
        className={FRAME_CLASS_NAME}
        heightRef={placeholderHeightRef}
      />
    );
  }
  const tasksRead = buildActiveTasksRead(tasks, activeTasks);
  const notesUnmocked =
    notes.error?.code === "unknown_method" &&
    notes.error.message.includes("renderSlot options.rpc");
  const notesError = notesUnmocked ? undefined : notes.error?.message;
  const notesReady = notes.data !== undefined || notesUnmocked || notesError !== undefined;
  const laterCount = allItems.filter(
    (item) => item.snoozedUntil !== null && item.snoozedUntil > now,
  ).length;
  return (
    <StepRequestsProvider value={stepRequests}>
      <Queue
        captainId={captainId}
        items={items}
        tasksRead={tasksRead}
        inProgress={inProgress}
        bannerLayout={bannerLayout}
        onSaveBannerLayout={onSaveBannerLayout}
        placeholderHeightRef={placeholderHeightRef}
        laterCount={laterCount}
        now={now}
        crewReady={crew.data !== undefined}
        notesReady={notesReady}
        asksError={asks.error?.message}
        crewError={crew.error?.message}
        notesError={notesError}
      />
    </StepRequestsProvider>
  );
}

/**
 * Give an access ask or a blocker note with no browser session, or one whose
 * session has ended, the one its task's crew thread holds open, as the crew
 * read found it. Other items, and
 * every item when nothing was found, are returned as they are.
 */
function withTaskSessions<T extends QueueItem>(
  items: readonly T[],
  sessions: readonly TaskSession[] | undefined,
): readonly T[] {
  if (sessions === undefined || sessions.length === 0) return items;
  const byTask = new Map(sessions.map((each) => [each.task, each]));
  return items.map((item) => {
    if (item.kind !== "ask" && item.kind !== "note") return item;
    if (item.kind === "ask" && (item.askKind !== "access" || isStepsAsk(item))) return item;
    if (item.kind === "note" && item.noteKind !== "blocker") return item;
    const held = item.task === null ? undefined : byTask.get(item.task);
    if (held === undefined) return item;
    // An attached session that has ended counts as none: the crew's new one shows.
    const stale = item.browser != null && held.replaces?.includes(item.browser.sessionId) === true;
    return item.browser == null || stale ? { ...item, browser: held.browser } : item;
  });
}

function QueueStatus({
  id,
  label,
  title,
  degraded,
  onRetry,
  retrying = false,
  extra,
}: {
  id: string;
  label: string;
  title?: string;
  degraded: boolean;
  onRetry?: () => void;
  retrying?: boolean;
  /** A control beside Overview, such as `N later`. */
  extra?: ReactNode;
}) {
  return (
    <div className="flex min-h-8 w-full min-w-0 items-center gap-1.5 px-3 py-1.5 text-xs text-foreground pointer-coarse:py-0 max-sm:px-2.5">
      <Icon
        name={degraded ? "AlertTriangle" : DEFAULT_ICON_GLYPH}
        aria-hidden
        className={cn("size-3.5 shrink-0", degraded ? "text-warning-text" : "text-foreground")}
      />
      <span id={id} title={title} className="min-w-0 flex-1 truncate font-medium text-foreground">
        {label}
      </span>
      {onRetry === undefined ? null : (
        <CompactButton
          type="button"
          size="xs"
          variant="ghost"
          tone="muted"
          className={cn(
            TAP,
            surface.bannerHover,
            "h-5 shrink-0 px-1.5 font-normal focus-visible:ring-inset",
          )}
          disabled={retrying}
          onClick={onRetry}
        >
          {retrying ? "Retrying…" : "Retry"}
        </CompactButton>
      )}
      {extra}
      <OverviewButton className="-mr-1.5" />
    </div>
  );
}

function useShipAskReview(captainId: string, item: QueueItem | undefined) {
  const shipAskId = item?.kind === "ask" && item.askKind === "ship" ? item.id : null;
  const input = useMemo(() => ({ captainId, askId: shipAskId ?? "a0" }), [captainId, shipAskId]);
  const review = useRpcQuery({
    contract: captainContract,
    method: "shipReview",
    input,
    enabled: shipAskId !== null,
  });
  const preview = review.data?.summary ?? (item?.kind === "ask" ? item.ship : null);
  const errorReason = review.error?.message ?? review.data?.unavailableReason ?? null;
  const caution = shipAskId !== null && isShipCaution(preview, errorReason);
  return { review, caution };
}

/** The collapsed plan's clamp, on its Markdown text. */
const PLAN_CLAMP = "line-clamp-5";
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
  let start = 0;
  let budget = PLAN_RESERVE_CHARS;
  while (shown.length < lines && start < content.length && budget > 0) {
    const newline = content.indexOf("\n", start);
    const end =
      newline === -1 || newline - start > budget
        ? Math.min(content.length, start + budget)
        : newline;
    const at = start;
    const line = content.slice(start, end);
    start = end + 1;
    budget -= line.length + 1;
    const text = line.trim();
    if (text === "") continue;
    const marker = /^#{1,6}\s+/u.exec(text);
    shown.push(
      marker
        ? { at, text: text.slice(marker[0].length), heading: true }
        : { at, text, heading: false },
    );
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
    if (active instanceof HTMLElement && box.current?.contains(active)) {
      active.scrollIntoView({ block: "nearest" });
    }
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
          ? "max-h-[12lh] overflow-y-auto"
          : "[&_li]:my-0 [&_li+li]:mt-1 [&_ol]:my-0 [&_p]:my-0 [&_ul]:my-0",
      )}
      // The clamp sits on the Markdown text, not this box, and scroll does not
      // bubble: catch its scroll on the way down. Only the clamp's own scroll
      // means focus went past the shown lines; a wide table or code block
      // scrolling sideways inside it does not.
      onScrollCapture={(event) => {
        const clamp = event.target;
        if (open || !(clamp instanceof HTMLElement) || !clamp.classList.contains(PLAN_CLAMP)) {
          return;
        }
        revealFocusedDetail(clamp, () => {
          revealing.current = true;
          onOpen();
        });
      }}
    >
      <Markdown
        content={content}
        className={cn(DETAIL_TEXT, !open && `${PLAN_CLAMP} sm:line-clamp-6`)}
      />
      {/* Holds the plan's height only while bb's Markdown before it is still loading.
          The clamp sets its own display, so the show/hide sits on this wrapper. */}
      <div aria-hidden data-plan-reserve="" className="invisible hidden [[aria-busy=true]+&]:block">
        <div
          className={cn(
            DETAIL_TEXT,
            "break-words whitespace-pre-wrap",
            open ? "line-clamp-12" : `${PLAN_CLAMP} sm:line-clamp-6`,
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

function QueueBody({
  captainId,
  id,
  item,
  model,
  onToggleGone,
}: {
  captainId: string;
  id: string;
  item: QueueItem;
  model: AskCardModel;
  onToggleGone: () => void;
}) {
  if (model.kind === "ship" && item.kind === "ask") {
    return (
      <ShipAskBody
        key={item.key}
        captainId={captainId}
        item={item}
        review={model.shipReview}
        caution={model.shipCaution}
        disabled={model.disabled}
        onAnswer={(choice) => {
          void model.answer(item.id, choice);
        }}
      />
    );
  }
  const preview = <SessionView item={item} model={model} />;
  if (item.kind === "blocked" && (item.secret || item.sudo)) return <FormRequestBody item={item} />;
  if (!model.detail) {
    return itemBrowser(item) !== null ? (
      <div className="col-start-2 min-w-0 max-sm:col-span-2 max-sm:col-start-1">{preview}</div>
    ) : null;
  }
  return (
    <div className="col-start-2 flex min-w-0 flex-col gap-2 max-sm:col-span-2 max-sm:col-start-1">
      {model.plan ? (
        <PlanPreview
          key={item.key}
          id={`${id}-plan`}
          content={model.detail}
          open={model.planOpen}
          onOpen={model.onOpenPlan}
        />
      ) : (
        <Detail
          key={item.key}
          content={model.detail}
          onToggleGone={onToggleGone}
          onExpand={() => model.see(item)}
        />
      )}
      {item.kind === "blocked" && item.plan ? (
        <p data-captain-prose="" className="m-0 text-2xs leading-4 text-muted-foreground">
          Approve or revise it in the thread’s own plan form; Captain never answers it.
        </p>
      ) : null}
      {preview}
    </div>
  );
}

/** A pending secret or sudo request's purpose, and where its value goes: never to Captain. */
function FormRequestBody({ item }: { item: BlockedItem }) {
  const purpose = item.secret?.purpose ?? item.sudo?.purpose ?? null;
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
      <p className="m-0">
        {item.sudo
          ? "Approve it in the secure form; Captain never sees the password."
          : `Enter ${item.secret?.names.length === 1 ? "it" : "them"} in the secure form; Captain never sees the value.`}
      </p>
    </div>
  );
}

/**
 * The item's browser session: a headless one's live view, and a line once
 * the session has ended, so a dead session never looks actionable.
 */
function SessionView({ item, model }: { item: QueueItem; model: AskCardModel }) {
  const browser = itemBrowser(item);
  if (browser === null) return null;
  const ended = model.sessionState === "ended";
  return (
    <>
      {browser.backend === "local" ? (
        <BrowserPreview
          key={browser.sessionId}
          session={browser}
          ended={ended}
          compact={model.isPhone}
        />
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

/**
 * The final editor can hand focus to the same frame after All clear mounts.
 * workaround:captain/composer-banner-clip
 * Host `chrome: "card"` owns the outer PromptStackCard frame and edge; keep
 * overflow-hidden + rounded-lg here so expanded popover surfaces clip cleanly
 * until core's PluginComposerBanners wrapper adds overflow-hidden.
 */
// A size container, so the counts row stacks by the banner's width (`@max-lg`).
const FRAME_CLASS_NAME = `@container flex min-w-0 flex-col overflow-hidden rounded-lg text-xs text-foreground ${FOCUS_OUTLINE}`;

function QueueEmptyContent({
  id,
  tasksRead,
  inProgress,
  crewReady,
  notesReady,
  asksError,
  crewError,
  focusReturnRef,
  later,
}: {
  id: string;
  tasksRead: ActiveTasksRead;
  inProgress: InProgressBannerState;
  crewReady: boolean;
  notesReady: boolean;
  asksError: string | undefined;
  crewError: string | undefined;
  focusReturnRef: RefCallback<HTMLElement>;
  /** `N later`, when anything is snoozed. */
  later: ReactNode;
}) {
  if (asksError !== undefined) return <QueueStatus id={id} label={ASKS_UNAVAILABLE} degraded />;
  if (crewError !== undefined) {
    return <QueueStatus id={id} label="Crew status unavailable" degraded extra={later} />;
  }
  if (!crewReady || !notesReady) return null;
  if (tasksRead.loading) {
    return <InProgressLoadingRow id={id} open={inProgress.open} lastCount={inProgress.lastCount} />;
  }
  if (tasksRead.initialError !== null) {
    return (
      <QueueStatus
        id={id}
        label="Couldn’t load tasks"
        title={tasksRead.initialError}
        degraded
        onRetry={tasksRead.notices?.onRetry}
        retrying={tasksRead.notices?.isFetching}
        extra={later}
      />
    );
  }
  if (tasksRead.tasks.length > 0) {
    return (
      <InProgressBanner
        id={id}
        tasks={tasksRead.tasks}
        open={inProgress.open}
        onToggleOpen={inProgress.onToggleOpen}
        notices={tasksRead.notices}
        focusReturnRef={focusReturnRef}
        extra={later}
      />
    );
  }
  const incomplete = activeTaskNoticeItems(tasksRead.notices);
  if (incomplete.length > 0) {
    const first = incomplete[0]!;
    return (
      <QueueStatus
        id={id}
        label={first.text}
        title={incomplete.map((entry) => entry.title).join(" · ")}
        degraded={first.retryable}
        onRetry={first.retryable ? tasksRead.notices?.onRetry : undefined}
        retrying={tasksRead.notices?.isFetching}
        extra={later}
      />
    );
  }
  if (!tasksRead.ready) return null;
  return <QueueStatus id={id} label="All clear" degraded={false} extra={later} />;
}

/** Tracks the desktop inline task drawer under an open ask; closes when asks clear or on phone. */
function useInlineTasksOpen(canExpand: boolean, onOpenOverview: () => void) {
  const [tasksOpen, setTasksOpen] = useState(false);
  if (!canExpand && tasksOpen) setTasksOpen(false);
  const onToggleTasks = () => {
    if (canExpand) {
      setTasksOpen((open) => !open);
    } else {
      onOpenOverview();
    }
  };
  return { tasksOpen, onToggleTasks };
}

function useAskCardModel({
  captainId,
  id,
  tabs,
  item,
  hasTasksToggle,
  isPhone,
  laterCount,
  root,
  consumeShortcutEvent,
  onClearSelected,
  onSee,
  onDismissed,
  onRestored,
}: {
  captainId: string;
  id: string;
  tabs: readonly QueueItem[];
  item: QueueItem | undefined;
  hasTasksToggle: boolean;
  isPhone: boolean;
  laterCount: number;
  root: HTMLElement | null;
  consumeShortcutEvent: (event: KeyboardEvent<HTMLElement>) => "skip" | "swallow" | "run";
  onClearSelected: () => void;
  /** The user acted on this item; a note counts as seen. */
  onSee: (item: QueueItem | undefined) => void;
  /** An item was dismissed: pick what shows next. */
  onDismissed: (item: QueueItem) => void;
  /** Undo put dismissed items back: show the first. */
  onRestored: (items: readonly QueueItem[]) => void;
}) {
  const navigate = useBbNavigate();
  const panel = useAppPanel();
  const sdk = useSdk();
  const { tasksOpen, onToggleTasks } = useInlineTasksOpen(item !== undefined && !isPhone, () =>
    panel.openTab({ tab: CAPTAIN_OVERVIEW_TAB }),
  );
  const sending = item !== undefined && isSending(item);
  const { editing, error, note, planOpen, patchUi } = useItemUi(item?.key ?? null);
  const [draft, setDraft] = useOtherDraft(captainId, item?.key ?? null);
  const other = editing ? (draft ?? "") : null;
  /** Open Other… on `value`, or cancel it with null, which drops its draft. */
  const setOther = (value: string | null) => {
    setDraft(value);
    patchUi({ editing: value !== null });
  };
  const { answer, later, skip, fail, pending } = useItemCommands(
    captainId,
    item?.key ?? null,
    root,
    (value) => patchUi({ error: value }),
    other !== null,
  );
  const restoreOtherFocus = useRef(false);
  const focusOther = useCallback((node: HTMLButtonElement | null) => {
    if (node && restoreOtherFocus.current) {
      restoreOtherFocus.current = false;
      node.focus();
    }
  }, []);
  const { review: shipReview, caution: shipCaution } = useShipAskReview(captainId, item);
  const dismissal = useBannerDismiss(captainId, {
    item,
    root,
    setError: (value) => patchUi({ error: value }),
    onDismissed,
    onRestored,
  });
  const disabled = sending || pending;
  const direct = useDirectContext(captainId, item, root, patchUi);
  const actions =
    item === undefined || disabled
      ? []
      : itemActions(item, {
          answer,
          navigate,
          sdk,
          fail,
          shipCaution,
          requestChanges: () => setOther(draft ?? ""),
          ...direct,
        });
  const kind = item === undefined ? undefined : bannerKind(item);
  const showTabStrip = tabs.length > 1;
  const showHeader = showTabStrip || kind !== "plan" || laterCount > 0 || hasTasksToggle;
  const detail = itemDetail(item);
  const plan = kind === "plan" && detail;
  const onKeyDown =
    kind === undefined
      ? undefined
      : createAskKeyDown({
          other,
          disabled,
          enterAnswers: answersOnEnter(item, kind),
          actions,
          later,
          skip,
          deferrable: item?.kind !== "note",
          consumeShortcutEvent,
          onClearSelected,
        });
  const onTogglePlan = () => {
    const content = document.getElementById(`${id}-plan`);
    if (planOpen && content) content.scrollTop = 0;
    patchUi({ planOpen: !planOpen });
  };
  return {
    tasksOpen,
    onToggleTasks,
    sending,
    other,
    draft,
    error,
    note,
    setError: (value: string | null) => patchUi({ error: value }),
    planOpen,
    setOther,
    /** The server took the typed answer: close Other… and drop its draft. */
    sent: () => {
      setDraft(null);
      patchUi({ editing: false });
    },
    onOpenPlan: () => patchUi({ planOpen: true }),
    answer,
    later,
    /** Dismiss the given items, or the item on show; `dismissed` is what Undo offers back. */
    ...dismissal,
    see: onSee,
    pending,
    focusOther,
    markRestoreOtherFocus: () => {
      restoreOtherFocus.current = true;
    },
    shipReview,
    shipCaution,
    disabled,
    actions,
    kind,
    showTabStrip,
    showHeader,
    detail,
    plan,
    onKeyDown,
    onTogglePlan,
    captainId,
    isPhone,
    sessionState: direct.session.state as SessionState,
  };
}

/**
 * Dismiss and Undo as the banner offers them: Dismiss takes the given items
 * (the item on show when omitted) and lets the queue pick what shows next;
 * both keep focus in the banner, since the button pressed goes away.
 */
function useBannerDismiss(
  captainId: string,
  {
    item,
    root,
    setError,
    onDismissed,
    onRestored,
  }: {
    item: QueueItem | undefined;
    root: HTMLElement | null;
    setError: (value: string | null) => void;
    onDismissed: (item: QueueItem) => void;
    onRestored: (items: readonly QueueItem[]) => void;
  },
) {
  const dismissal = useDismiss(captainId, { setError, labelOf: title, onRestored });
  const keepFocus = () => {
    if (root?.contains(document.activeElement)) root.focus();
  };
  return {
    dismiss: (items: readonly QueueItem[] = item === undefined ? [] : [item]) => {
      if (items.length === 0) return;
      for (const each of items) onDismissed(each);
      keepFocus();
      dismissal.dismiss(items);
    },
    dismissed: dismissal.dismissed,
    undo: () => {
      keepFocus();
      dismissal.undo();
    },
  };
}

/**
 * What the queue shows after a Dismiss and after its Undo: the next note
 * after a dismissed note, else the queue's first item; the restored item.
 */
function dismissSelection(
  waiting: readonly QueueItem[],
  tabs: readonly QueueItem[],
  setSelected: (key: string | null) => void,
  scrollTo: (key: string) => void,
) {
  return {
    onDismissed: (gone: QueueItem) => {
      const next = gone.kind === "note" ? noteAfterDismiss(waiting, gone.id) : null;
      setSelected(next);
      // With no note left, the queue's first item shows; bring its tab into view too.
      const shown = next ?? tabs.find((entry) => entry.key !== gone.key)?.key;
      if (shown !== undefined) scrollTo(shown);
    },
    onRestored: (back: readonly QueueItem[]) => {
      const first = back[0];
      if (first === undefined) return;
      setSelected(first.key);
      scrollTo(first.key);
    },
  };
}

/**
 * What an item's direct actions need beyond navigation: the banner's place,
 * the split layout, its browser session's state, and the ask-crew-to-reopen
 * call for an ended one.
 */
function useDirectContext(
  captainId: string,
  item: QueueItem | undefined,
  root: HTMLElement | null,
  patchUi: (patch: { error?: string | null; note?: string | null }) => void,
) {
  const tell = (message: string) => patchUi({ note: message, error: null });
  const fail = (message: string) => patchUi({ error: message, note: null });
  const browser = itemBrowser(item);
  const session = useSessionState(browser);
  const reopen = useReopen(captainId, browser, tell, fail);
  const layout = useSplitLayoutReader();
  useFormPollOwner();
  return {
    captainId,
    root,
    layout,
    session,
    tell,
    ...(reopen === undefined ? {} : { reopen }),
  };
}

type AskCardModel = Omit<ReturnType<typeof useAskCardModel>, "kind"> & { kind: BannerKind };

function useBannerFocusHandlers(root: HTMLElement | null) {
  const toggleGone = useRef(false);
  const keyboardFocus = useRef(false);
  const frameHandlers = {
    "data-bb-plugin": "captain",
    "data-bb-plugin-scope-captain": "",
    onFocus: (event: FocusEvent<HTMLElement>) => {
      if (!event.currentTarget.contains(event.target as Node)) return;
      keyboardFocus.current = event.target.matches(":focus-visible");
    },
    onPointerDownCapture: () => {
      keyboardFocus.current = false;
    },
    onBlur: () => {
      keyboardFocus.current = false;
      toggleGone.current = false;
    },
  };
  const onToggleGone = useCallback(() => {
    root?.focus();
    toggleGone.current = true;
  }, [root]);
  const consumeShortcutEvent = useCallback(
    (event: KeyboardEvent<HTMLElement>): "skip" | "swallow" | "run" => {
      if (!event.currentTarget.contains(event.target as Node)) return "skip";
      if (!keyboardFocus.current) return "skip";
      const swallow = toggleGone.current && event.key === "Enter";
      toggleGone.current = false;
      return swallow ? "swallow" : "run";
    },
    [],
  );
  return { frameHandlers, onToggleGone, consumeShortcutEvent };
}

function Queue({
  captainId,
  items,
  tasksRead,
  inProgress,
  bannerLayout,
  onSaveBannerLayout,
  placeholderHeightRef,
  laterCount,
  now,
  crewReady,
  notesReady,
  asksError,
  crewError,
  notesError,
}: {
  captainId: string;
  items: readonly QueueItem[];
  tasksRead: ActiveTasksRead;
  inProgress: InProgressBannerState;
  bannerLayout: CachedBannerLayout | null;
  onSaveBannerLayout: (next: CachedBannerLayout) => void;
  placeholderHeightRef: RefObject<PlaceholderHeightRecord>;
  laterCount: number;
  now: number;
  crewReady: boolean;
  notesReady: boolean;
  asksError: string | undefined;
  crewError: string | undefined;
  notesError: string | undefined;
}) {
  const id = useId();
  const [root, setRoot] = useState<HTMLElement | null>(null);
  const [selected, setSelected] = useSelectedKey(captainId);
  const isPhone = useMediaQuery(PHONE_BANNER_QUERY);
  const queue = useQueueTabs(items, selected);
  const { recordAnswer, waiting, tabs, item } = queue;
  const see = useSeeNote(captainId);
  useSeeOnFocus(root, item, see);
  const scrollTo = useScrollTabIntoView(id, item?.key ?? null);
  const { frameHandlers, onToggleGone, consumeShortcutEvent } = useBannerFocusHandlers(root);
  // Only a plan's header depends on this. While Tasks loads, keep the header
  // the settled banner last had, and none on a first visit, so the header
  // does not show and then drop when an empty read lands.
  const hasTasksToggle =
    (tasksRead.loading && (bannerLayout?.hasHeader ?? false)) ||
    tasksRead.tasks.length > 0 ||
    tasksRead.degradedCue !== null;
  const model = useAskCardModel({
    captainId,
    id,
    tabs,
    item,
    hasTasksToggle,
    isPhone,
    laterCount,
    root,
    consumeShortcutEvent,
    onClearSelected: () => setSelected(null),
    onSee: see,
    ...dismissSelection(waiting, tabs, setSelected, scrollTo),
  });
  const focusReturnRef = useQueueFocusReturn(root, !model.sending);
  // Answers and results only inform; with two or more, one click clears them.
  const informing = queue.waiting.filter(
    (entry): entry is NoteItem => entry.kind === "note" && entry.noteKind !== "blocker",
  );
  const dismissAll =
    informing.length >= 2
      ? () => {
          model.dismiss(informing);
          setSelected(null);
        }
      : null;
  const undoBar = <UndoBar dismissed={model.dismissed} onUndo={model.undo} />;
  const hasItem = item !== undefined && model.kind !== undefined;
  const emptyReady =
    asksError !== undefined ||
    crewError !== undefined ||
    (crewReady && notesReady && !tasksRead.loading);
  useRecordBannerLayout({
    root,
    hasItem,
    waitingCount: waiting.length,
    showHeader: model.showHeader,
    inProgressOpen: inProgress.open,
    asksError,
    crewError,
    notesError,
    crewReady,
    notesReady,
    tasksReady: tasksRead.ready,
    layout: bannerLayout,
    save: onSaveBannerLayout,
    // The Undo bar lasts seconds; a loading placeholder never reserves its row.
    paused: model.dismissed !== null,
  });
  useBannerRevealAnimation(root, captainId, hasItem || emptyReady, placeholderHeightRef);
  if (item === undefined || model.kind === undefined) {
    if (!emptyReady && !root) {
      return (
        <BannerLoadingPlaceholder
          id={id}
          threadId={captainId}
          layout={bannerLayout}
          inProgress={inProgress}
          className={FRAME_CLASS_NAME}
          heightRef={placeholderHeightRef}
        />
      );
    }
    const describedBy = emptyReady ? id : undefined;
    return (
      <div
        ref={setRoot}
        {...frameHandlers}
        tabIndex={-1}
        aria-describedby={describedBy}
        className={cn(FRAME_CLASS_NAME, "empty:hidden")}
      >
        <QueueEmptyContent
          id={id}
          tasksRead={tasksRead}
          inProgress={inProgress}
          crewReady={crewReady}
          notesReady={notesReady}
          asksError={asksError}
          crewError={crewError}
          focusReturnRef={focusReturnRef}
          later={<LaterChip captainId={captainId} count={laterCount} />}
        />
        {undoBar}
      </div>
    );
  }
  const activeModel: AskCardModel = { ...model, kind: model.kind };
  const itemLabel = queueLabel(queue.needsCount, queue.updatesCount);
  const shortcuts = queueShortcuts(item, activeModel.kind);
  return (
    <div
      ref={setRoot}
      {...frameHandlers}
      className={FRAME_CLASS_NAME}
      role="toolbar"
      tabIndex={0}
      aria-label={`Needs you, ${itemLabel}`}
      aria-keyshortcuts={shortcuts}
      data-testid="captain-needs-you"
      onKeyDown={activeModel.onKeyDown}
    >
      <QueueAskSections
        captainId={captainId}
        id={id}
        tabs={tabs}
        needsCount={queue.needsCount}
        updatesCount={queue.updatesCount}
        hiddenNotes={queue.hiddenNotes}
        notesExpanded={queue.notesExpanded}
        onToggleNotes={queue.toggleNotes}
        onDismissAll={dismissAll}
        item={item}
        tasksRead={tasksRead}
        placeholderTaskCount={inProgress.lastCount}
        isPhone={isPhone}
        laterCount={laterCount}
        now={now}
        asksError={asksError}
        crewError={crewError}
        model={activeModel}
        focusReturnRef={focusReturnRef}
        onToggleGone={onToggleGone}
        onSelect={(entry) => {
          see(entry);
          if (entry.key !== item.key) setSelected(entry.key);
        }}
        recordAnswer={recordAnswer}
      />
      {undoBar}
    </div>
  );
}

/**
 * The tabs the banner walks: answers still sending go behind the rest, and
 * notes past `NOTE_TAB_LIMIT` collapse into `+N more` until expanded.
 */
const selectedStorageKey = (captainId: string) => `captain.banner.selected.${captainId}`;

function readSelected(captainId: string): string | null {
  try {
    return window.sessionStorage.getItem(selectedStorageKey(captainId));
  } catch {
    return null;
  }
}

function writeSelected(captainId: string, key: string | null): void {
  try {
    const storageKey = selectedStorageKey(captainId);
    if (key === null) window.sessionStorage.removeItem(storageKey);
    else window.sessionStorage.setItem(storageKey, key);
  } catch {
    // Storage off or full: the selection lasts as long as this pane.
  }
}

/**
 * The banner's selected item, kept per Captain in session storage: opening a
 * split remounts the Captain's pane, and the next click must act on the item
 * the user picked, not the queue's first.
 */
function useSelectedKey(captainId: string): [string | null, (key: string | null) => void] {
  const [state, setState] = useState(() => ({ captainId, key: readSelected(captainId) }));
  if (state.captainId !== captainId) setState({ captainId, key: readSelected(captainId) });
  const select = useCallback(
    (key: string | null) => {
      setState({ captainId, key });
      writeSelected(captainId, key);
    },
    [captainId],
  );
  return [state.captainId === captainId ? state.key : readSelected(captainId), select];
}

function useQueueTabs(items: readonly QueueItem[], selected: string | null) {
  const [notesExpanded, setNotesExpanded] = useState(false);
  const { queueItems, recordAnswer } = useRecordedAnswers(items);
  const waiting = queueItems.filter((entry) => !isSending(entry));
  const collapsed = collapseNotes(waiting.length > 0 ? waiting : queueItems, {
    expanded: notesExpanded,
    selected,
  });
  // Back under the limit, the next overflow starts collapsed again.
  if (notesExpanded && collapsed.notes <= NOTE_TAB_LIMIT) setNotesExpanded(false);
  const tabs = collapsed.shown;
  const needsCount = waiting.filter(needsUser).length;
  return {
    recordAnswer,
    waiting,
    tabs,
    item: tabs.find((entry) => entry.key === selected) ?? tabs[0],
    needsCount,
    updatesCount: waiting.length - needsCount,
    hiddenNotes: collapsed.hidden,
    notesExpanded: notesExpanded && collapsed.notes > NOTE_TAB_LIMIT,
    toggleNotes: () => setNotesExpanded((open) => !open),
  };
}

/**
 * The note to show after one is dismissed: the next note, else the one
 * before, else null, so the queue's first item shows.
 */
function noteAfterDismiss(waiting: readonly QueueItem[], noteId: string): string | null {
  const notes = waiting.filter(isNote);
  const index = notes.findIndex((note) => note.id === noteId);
  if (index === -1) return null;
  return (notes[index + 1] ?? notes[index - 1])?.key ?? null;
}

/** Scroll the tab the banner picked for the user into the strip's view, once it shows. */
function useScrollTabIntoView(id: string, shown: string | null) {
  const pending = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (pending.current === null || pending.current !== shown) return;
    pending.current = null;
    document
      .getElementById(`${id}-${shown}`)
      ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [id, shown]);
  return (key: string) => {
    pending.current = key;
  };
}

/** The toolbar's name, from the counts the banner shows: what needs the user, then the updates. */
function queueLabel(needs: number, updates: number): string {
  const head = needs === 1 ? "1 item" : `${needs} items`;
  return updates === 0 ? head : `${head}, ${updates} ${updates === 1 ? "update" : "updates"}`;
}

/** The banner's key shortcuts for the item on show; a note takes none. */
function queueShortcuts(item: QueueItem, kind: BannerKind): string | undefined {
  if (item.kind === "note") return undefined;
  if (isPlanAsk(item)) return "1 2 3 L";
  return kind === "ship" ? "1 2 L" : "1 2 3 4 5 6 7 8 9 Enter L";
}

/** The Markdown an item shows: an ask's or note's detail, a crew plan-mode request's plan. */
function itemDetail(item: QueueItem | undefined): string | null | undefined {
  return item?.kind === "blocked" ? (item.plan ?? null) : item?.detail;
}

/** Whether Enter on the banner gives the first answer: never Ship, and never a plan's Approve. */
function answersOnEnter(item: QueueItem | undefined, kind: BannerKind): boolean {
  return kind !== "ship" && !isPlanAsk(item);
}

/** A first-class plan ask, with fixed answers; a decision named like a plan keeps its own. */
export function isPlanAsk(item: QueueItem | undefined): item is AskItem & { askKind: "plan" } {
  return item?.kind === "ask" && item.askKind === "plan";
}

function QueueAskSections({
  captainId,
  id,
  tabs,
  needsCount,
  updatesCount,
  hiddenNotes,
  notesExpanded,
  onToggleNotes,
  onDismissAll,
  item,
  tasksRead,
  placeholderTaskCount,
  isPhone,
  laterCount,
  now,
  asksError,
  crewError,
  model,
  focusReturnRef,
  onToggleGone,
  onSelect,
  recordAnswer,
}: {
  captainId: string;
  id: string;
  tabs: readonly QueueItem[];
  needsCount: number;
  updatesCount: number;
  hiddenNotes: number;
  notesExpanded: boolean;
  onToggleNotes: () => void;
  /** Dismiss every answer and result note; null with fewer than two. */
  onDismissAll: (() => void) | null;
  item: QueueItem;
  tasksRead: ActiveTasksRead;
  placeholderTaskCount: number;
  isPhone: boolean;
  laterCount: number;
  now: number;
  asksError: string | undefined;
  crewError: string | undefined;
  model: AskCardModel;
  focusReturnRef: RefCallback<HTMLElement>;
  onToggleGone: () => void;
  onSelect: (entry: QueueItem) => void;
  recordAnswer: (askId: string, answer: string) => void;
}) {
  const inProgressControlsId = `${id}-in-progress`;
  const panelRole = model.showTabStrip ? "tabpanel" : undefined;
  const panelLabelledBy = model.showTabStrip ? `${id}-${item.key}` : undefined;
  const showInProgressList =
    !isPhone && (tasksRead.tasks.length > 0 || tasksRead.degradedCue !== null) && model.tasksOpen;
  return (
    <>
      {model.showHeader ? (
        <QueueTabs
          captainId={captainId}
          id={id}
          tabs={tabs}
          showTabStrip={model.showTabStrip}
          needsCount={needsCount}
          updatesCount={updatesCount}
          hiddenNotes={hiddenNotes}
          notesExpanded={notesExpanded}
          onToggleNotes={onToggleNotes}
          onDismissAll={onDismissAll}
          selected={item}
          laterCount={laterCount}
          now={now}
          activeTaskCount={tasksRead.tasks.length}
          tasksLoading={tasksRead.loading}
          placeholderTaskCount={placeholderTaskCount}
          tasksDegraded={tasksRead.degradedCue}
          tasksOpen={model.tasksOpen}
          opensOverview={isPhone}
          inProgressControlsId={inProgressControlsId}
          onToggleTasks={model.onToggleTasks}
          onSelect={onSelect}
          tabRef={focusReturnRef}
        />
      ) : null}
      <div
        id={`${id}-panel`}
        role={panelRole}
        aria-labelledby={panelLabelledBy}
        className={cn(
          model.showHeader && surface.divider,
          "grid min-w-0 grid-cols-[14px_minmax(0,1fr)] gap-x-1.5 gap-y-2 bg-popover px-3 py-2.5 max-sm:gap-y-1 max-sm:px-2.5 max-sm:py-1.5",
        )}
      >
        <Icon
          name={BANNER_ICONS[model.kind]}
          aria-hidden
          className={cn("mt-px size-3.5 shrink-0", bannerIcon(item).tone)}
        />
        <Heading
          item={item}
          asksError={asksError}
          crewError={crewError}
          ship={
            model.kind === "ship"
              ? {
                  captainId,
                  activeTitle: tasksRead.tasks.find((task) => task.key === item.task)?.title,
                  onToggleGone,
                }
              : undefined
          }
        />
        <QueueBody
          captainId={captainId}
          id={id}
          item={item}
          model={model}
          onToggleGone={onToggleGone}
        />
        <QueueAskFooter
          captainId={captainId}
          id={id}
          item={item}
          model={model}
          recordAnswer={recordAnswer}
          focusReturnRef={focusReturnRef}
        />
      </div>
      {showInProgressList ? (
        <InProgressTaskList
          id={inProgressControlsId}
          tasks={tasksRead.tasks}
          notices={tasksRead.notices}
          initialError={tasksRead.initialError}
          rowRef={focusReturnRef}
        />
      ) : null}
    </>
  );
}

/**
 * The banner's open answer box: a plan ask's Request changes feedback, else
 * Other…. Cancel gives focus back to the button that opened it; a sent answer
 * shows as Sending… once the server takes it.
 */
function BannerAnswerEditor({
  item,
  model,
  recordAnswer,
  plan,
}: {
  item: AskItem;
  model: AskCardModel;
  recordAnswer: (askId: string, answer: string) => void;
  plan: { id: string; open: boolean; toggle: () => void } | null;
}) {
  const cancel = () => {
    model.markRestoreOtherFocus();
    model.setOther(null);
  };
  const send = (text: string, feedback?: string) => {
    void model.answer(item.id, text, feedback).then((accepted) => {
      if (accepted) {
        recordAnswer(item.id, text);
        model.sent();
      }
      return accepted;
    });
  };
  if (isPlanAsk(item)) {
    return (
      <PlanFeedback
        value={model.other ?? ""}
        pending={model.pending}
        onChange={model.setOther}
        onCancel={cancel}
        onSubmit={(feedback) => send(PLAN_CHANGES, feedback)}
        plan={plan}
      />
    );
  }
  return (
    <OtherAnswer
      value={model.other ?? ""}
      pending={model.pending}
      showCancel
      onChange={model.setOther}
      onCancel={cancel}
      onSubmit={(text) => {
        const refused = typedAnswerProblem(item, text);
        if (refused === null) send(text);
        else model.setError(refused);
      }}
    />
  );
}

/**
 * A ship ask's footer: its answer area (the row, the answer box, or Sending…)
 * and then its Source Control and review links, which stay mounted while the
 * answer area swaps. The links read the same review as the ask's body. Other
 * asks' footers are the answer area alone.
 */
function ShipFooterFrame({
  captainId,
  item,
  model,
  children,
}: {
  captainId: string;
  item: QueueItem;
  model: AskCardModel;
  children: ReactNode;
}) {
  if (model.kind !== "ship" || item.kind !== "ask") return children;
  return (
    <div
      data-captain-ship-footer=""
      className="col-start-2 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 max-sm:col-span-2 max-sm:col-start-1"
    >
      {children}
      <ShipLinkGroup
        captainId={captainId}
        item={item}
        preview={model.shipReview.data?.summary ?? item.ship ?? null}
        liveLinks={model.shipReview.data?.links}
      />
    </div>
  );
}

function QueueAskFooter({
  captainId,
  id,
  item,
  model,
  recordAnswer,
  focusReturnRef,
}: {
  captainId: string;
  id: string;
  item: QueueItem;
  model: AskCardModel;
  recordAnswer: (askId: string, answer: string) => void;
  focusReturnRef: RefCallback<HTMLElement>;
}) {
  const editing = model.other !== null && item.kind === "ask" && !model.sending;
  const planControl = model.plan
    ? { id: `${id}-plan`, open: model.planOpen, toggle: model.onTogglePlan }
    : null;
  return (
    <>
      {item.kind === "note" ? (
        <NoteFooter
          captainId={captainId}
          item={item}
          onDismiss={() => model.dismiss()}
          onJump={() => model.see(item)}
          leading={model.actions.map((action, index) => (
            <ActionButton
              key={actionKey(action)}
              action={action}
              index={index}
              bannerKind={model.kind}
              className={action.direct ? DIRECT_OWN_ROW : "max-sm:col-span-full"}
            />
          ))}
        />
      ) : isStepsAsk(item) && item.answer === null && !model.pending && !editing ? (
        <GuidedSteps
          key={item.key}
          item={item}
          later={model.later}
          onDismiss={() => model.dismiss()}
          onError={model.setError}
        />
      ) : (
        <ShipFooterFrame captainId={captainId} item={item} model={model}>
          {editing ? (
            <div
              key={item.key}
              ref={focusReturnRef}
              data-captain-answer-row=""
              // In a ship footer the answer box takes the whole line; the links wrap below.
              className={cn(ANSWER_ROW, "basis-full")}
            >
              <BannerAnswerEditor
                item={item}
                model={model}
                recordAnswer={recordAnswer}
                plan={planControl}
              />
            </div>
          ) : (
            <AnswerRow
              item={item}
              kind={model.kind}
              actions={model.actions}
              pending={model.pending}
              later={model.later}
              onDismiss={() => model.dismiss()}
              openOther={(prefill) => model.setOther(prefill ?? model.draft ?? "")}
              hasDraft={model.draft !== null}
              focusOther={model.focusOther}
              plan={planControl}
            />
          )}
        </ShipFooterFrame>
      )}
      {model.error ? (
        <Alert variant="destructive" role="none" className="col-start-2 min-w-0">
          <AlertDescription className="break-words">{model.error}</AlertDescription>
        </Alert>
      ) : model.note ? (
        <Alert role="none" className="col-start-2 min-w-0">
          <AlertDescription className="break-words">{model.note}</AlertDescription>
        </Alert>
      ) : null}
    </>
  );
}

function createAskKeyDown({
  other,
  disabled,
  enterAnswers,
  actions,
  later,
  skip,
  deferrable,
  consumeShortcutEvent,
  onClearSelected,
}: {
  other: string | null;
  disabled: boolean;
  /** Enter on the banner gives the first answer; never Ship, and never a plan's Approve. */
  enterAnswers: boolean;
  actions: Action[];
  later: (until?: number) => void;
  skip: () => void;
  /** Notes take no Later or Skip; they are dismissed. */
  deferrable: boolean;
  consumeShortcutEvent: (event: KeyboardEvent<HTMLElement>) => "skip" | "swallow" | "run";
  onClearSelected: () => void;
}) {
  return (event: KeyboardEvent<HTMLElement>) => {
    if (other !== null) return;
    const verdict = consumeShortcutEvent(event);
    if (verdict === "skip") return;
    if (verdict === "swallow") {
      event.preventDefault();
      return;
    }
    const defer =
      disabled || !deferrable
        ? null
        : {
            later: () => later(),
            skip: () => {
              onClearSelected();
              skip();
            },
          };
    const run = shortcut(event, actions, defer, enterAnswers);
    if (run === undefined) return;
    event.preventDefault();
    run();
  };
}

/** An acknowledgement can arrive before the refreshed asks list. */
function useRecordedAnswers(items: readonly QueueItem[]) {
  const [recorded, setRecorded] = useState<ReadonlyMap<string, string>>(() => new Map());
  const recordAnswer = (id: string, answer: string) =>
    setRecorded((previous) => new Map(previous).set(id, answer));
  if (recorded.size === 0) return { queueItems: items, recordAnswer };

  const current = new Map<string, string>();
  const queueItems = items.map((item) => {
    if (item.kind !== "ask" || item.answer !== null) return item;
    const answer = recorded.get(item.id);
    if (answer === undefined) return item;
    current.set(item.id, answer);
    return { ...item, answer };
  });
  if (current.size < recorded.size) setRecorded(current);
  return { queueItems, recordAnswer };
}

const ANSWERS_BASE = "-m-0.5 flex items-center gap-1.5 p-0.5";
/**
 * Answers wrap rather than scroll: in a thread column narrowed by a wide side
 * panel, a scroller beside Later and Other… shrank to nothing.
 */
const ANSWERS_WRAP = "min-w-0 flex-wrap";

/** A direct action's own row: on a phone, and in a pane too narrow for it beside the answers. */
const DIRECT_OWN_ROW = "max-sm:col-span-full sm:@max-2xl:basis-full sm:@max-2xl:justify-center";

/** A button's React key: a direct action's label can equal an answer's. */
function actionKey(action: Action): string {
  return `${action.direct ? "direct" : "answer"}:${action.label}`;
}
const ANSWERS_MOBILE_GRID =
  "max-sm:m-0 max-sm:grid max-sm:w-full max-sm:grid-cols-2 max-sm:items-stretch max-sm:gap-1 max-sm:overflow-visible max-sm:p-0";

function AnswerChoices({
  kind,
  actions,
  plan,
  singleInlineRow,
  compactShipRow,
  onPrefill,
  focusOther,
}: {
  kind: BannerKind;
  actions: Action[];
  plan: { id: string; open: boolean; toggle: () => void } | null;
  singleInlineRow: boolean;
  compactShipRow: boolean;
  onPrefill: (text: string) => void;
  /** Takes focus back from a closed answer box: Other…, or a plan's Request changes. */
  focusOther: (node: HTMLButtonElement | null) => void;
}) {
  if (actions.length === 0 && !plan) return null;
  const directCount = actions.filter((each) => each.direct).length;
  // A direct action takes its own row on a phone, so the answers pair up below it.
  const oddLastAction =
    !singleInlineRow && !compactShipRow && (actions.length - directCount) % 2 === 1 && !plan;
  const layoutClass = compactShipRow
    ? `${ANSWERS_BASE} min-w-0`
    : singleInlineRow
      ? `${ANSWERS_BASE} ${ANSWERS_WRAP} max-sm:contents`
      : `${ANSWERS_BASE} ${ANSWERS_WRAP} ${ANSWERS_MOBILE_GRID}`;
  return (
    <div
      data-captain-answers=""
      className={cn(
        layoutClass,
        // In a narrow pane the direct action takes its own row, the answers wrap below.
        directCount > 0 && "sm:@max-2xl:basis-full",
      )}
    >
      {actions.map((action, index) => (
        <ActionButton
          key={actionKey(action)}
          action={action}
          index={action.direct ? index : index - directCount}
          bannerKind={kind}
          onPrefill={onPrefill}
          controlRef={action.restoresFocus ? focusOther : undefined}
          className={
            action.direct
              ? DIRECT_OWN_ROW
              : oddLastAction && index === actions.length - 1
                ? "max-sm:col-span-full"
                : undefined
          }
        />
      ))}
      {plan ? (
        <CompactButton
          type="button"
          size="sm"
          variant="outline"
          className={cn(
            TAP,
            MOBILE_ANSWER,
            surface.bannerHover,
            "max-sm:w-full max-sm:justify-center",
            actions.length % 2 === 0 && "max-sm:col-span-full",
          )}
          aria-expanded={plan.open}
          aria-controls={plan.id}
          onClick={plan.toggle}
        >
          <Icon name="FileText" aria-hidden data-icon="inline-start" className="size-3.5!" />
          {plan.open ? "Close plan" : "Read plan"}
        </CompactButton>
      ) : null}
    </div>
  );
}

/**
 * Remind me later. A ship ask's Later is the quiet third action: its short
 * label keeps Ship and Don't ship the row's weight, and the full name stays
 * its accessible name.
 */
const LATER_LOOK = {
  quiet: {
    variant: "ghost",
    tone: "muted",
    width: "max-sm:w-full max-sm:justify-center",
    ariaLabel: "Remind me later",
    label: "Later",
  },
  plain: {
    variant: "outline",
    tone: undefined,
    width: "max-sm:w-full max-sm:justify-center",
    ariaLabel: undefined,
    label: "Remind me later",
  },
} as const;

function LaterButton({ later, quiet }: { later: (until?: number) => void; quiet: boolean }) {
  const look = LATER_LOOK[quiet ? "quiet" : "plain"];
  return (
    <SnoozeMenu
      onSnooze={later}
      trigger={
        <CompactButton
          type="button"
          size="sm"
          variant={look.variant}
          tone={look.tone}
          className={cn(
            TAP,
            surface.bannerHover,
            TEXT_ACTION_PRESS,
            "shrink-0 whitespace-nowrap text-muted-foreground hover:text-foreground max-sm:px-2",
            look.width,
          )}
          aria-label={look.ariaLabel}
          aria-keyshortcuts="L"
          aria-description="Hide without answering until a time you pick; L hides it for an hour"
          title="Remind me later — pick when it comes back (L: in 1 hour)"
          data-captain-snooze=""
        >
          <Icon name="Clock" aria-hidden data-icon="inline-start" className="size-3.5!" />
          <span>{look.label}</span>
        </CompactButton>
      }
    />
  );
}

function SecondaryActions({
  showOther,
  hasDraft,
  compactShipRow,
  later,
  onDismiss,
  openOther,
  focusOther,
}: {
  showOther: boolean;
  /** Other… holds a typed answer, from here or the Overview. */
  hasDraft: boolean;
  compactShipRow: boolean;
  later: (until?: number) => void;
  onDismiss: () => void;
  openOther: () => void;
  focusOther: (node: HTMLButtonElement | null) => void;
}) {
  const laterButton = <LaterButton later={later} quiet={compactShipRow} />;
  const dismissButton = <DismissButton onDismiss={onDismiss} className="max-sm:px-2" />;
  // The ship row's quiet actions sit at its end; on a phone they take the row below.
  if (compactShipRow) {
    return (
      <div
        data-captain-secondary-actions=""
        className="ml-auto flex shrink-0 items-center gap-1 max-sm:ml-0 max-sm:grid max-sm:w-full max-sm:grid-cols-2"
      >
        {laterButton}
        {dismissButton}
      </div>
    );
  }
  // On a phone Later and Dismiss share a row; Other… takes the row below.
  return (
    <div
      data-captain-secondary-actions=""
      className="flex min-w-0 flex-wrap items-center gap-1.5 max-sm:grid max-sm:w-full max-sm:grid-cols-2 max-sm:gap-1"
    >
      {laterButton}
      {dismissButton}
      {showOther ? (
        <CompactButton
          ref={focusOther}
          type="button"
          size="sm"
          variant="ghost"
          tone="muted"
          aria-label="Other…"
          aria-description={hasDraft ? "Your draft answer is kept" : undefined}
          data-captain-other-draft={hasDraft ? "" : undefined}
          className={cn(
            TAP,
            surface.bannerHover,
            "px-2 max-sm:col-span-full max-sm:w-full max-sm:justify-center max-sm:border-input max-sm:bg-(--control-background,transparent)",
          )}
          onClick={openOther}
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
        </CompactButton>
      ) : null}
    </div>
  );
}

function AnswerRow({
  item,
  kind,
  actions,
  pending,
  later,
  onDismiss,
  openOther,
  hasDraft,
  focusOther,
  plan,
}: {
  item: QueueItem;
  kind: BannerKind;
  actions: Action[];
  pending: boolean;
  later: (until?: number) => void;
  onDismiss: () => void;
  /** Open Other…, on `prefill` when an option was Alt- or Shift-clicked. */
  openOther: (prefill?: string) => void;
  hasDraft: boolean;
  focusOther: (node: HTMLButtonElement | null) => void;
  plan: { id: string; open: boolean; toggle: () => void } | null;
}) {
  if (item.kind === "ask" && (item.answer !== null || pending)) {
    const status = sendingText(item.answer);
    return (
      <output className="col-start-2 block min-w-0 truncate text-muted-foreground" title={status}>
        {status}
      </output>
    );
  }
  const showOther = item.kind === "ask" && kind !== "ship" && !isPlanAsk(item);
  const compactShipRow = kind === "ship";
  const singleInlineRow = !compactShipRow && actions.length === 1 && !plan && !showOther;
  // Ship's quiet actions wrap below the answers when the row is too narrow for all four.
  const rowLayout = compactShipRow
    ? "flex-wrap items-center gap-y-1"
    : singleInlineRow
      ? "sm:flex-wrap sm:items-center max-sm:grid max-sm:w-full max-sm:grid-cols-2 max-sm:items-stretch max-sm:gap-1"
      : "sm:flex-wrap sm:items-center max-sm:flex-col max-sm:items-stretch max-sm:gap-1";
  return (
    <div
      data-captain-answer-row=""
      className={cn(
        ANSWER_ROW,
        rowLayout,
        // In a narrow pane the direct action's row spans the card; Later and Other wrap below.
        actions.some((action) => action.direct) && "sm:@max-2xl:flex-wrap",
      )}
    >
      <AnswerChoices
        kind={kind}
        actions={actions}
        plan={plan}
        singleInlineRow={singleInlineRow}
        compactShipRow={compactShipRow}
        onPrefill={openOther}
        focusOther={focusOther}
      />
      <SecondaryActions
        showOther={showOther}
        hasDraft={hasDraft}
        compactShipRow={compactShipRow}
        later={later}
        onDismiss={onDismiss}
        openOther={() => openOther()}
        focusOther={focusOther}
      />
    </div>
  );
}

/** Editors and tabs give focus back to the queue when they unmount with focus. */
function useQueueFocusReturn(root: HTMLElement | null, preferSelectedTab: boolean) {
  const lostFocus = useRef(false);
  const focusReturnRef = useCallback((node: HTMLElement | null) => {
    if (!node) return;
    return () => {
      if (node.contains(document.activeElement)) lostFocus.current = true;
    };
  }, []);
  useLayoutEffect(() => {
    if (!lostFocus.current) return;
    lostFocus.current = false;
    // Cancel can already have focused Other. A reply must never steal focus.
    if (document.activeElement !== document.body || !root) return;
    const selectedTab = preferSelectedTab
      ? root.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
      : null;
    (selectedTab ?? root).focus({ preventScroll: true });
  });
  return focusReturnRef;
}

/** Key local UI to the item so async updates from previous items are ignored. */
function useItemUi(key: string | null) {
  const [ui, setUi] = useState<ItemUi>(() => ({ key, ...CLOSED_UI }));
  if (ui.key !== key) setUi({ key, ...CLOSED_UI });
  const patchUi = (patch: Partial<Omit<ItemUi, "key">>) =>
    setUi((current) => (current.key === key ? { ...current, ...patch } : current));
  return { ...ui, patchUi };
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
  const resolve = useResolveMutation(captainId, editInPlace);
  const defer = useDefer(captainId);
  const keepFocus = () => {
    if (root?.contains(document.activeElement)) root.focus();
  };
  const fail = (failure: unknown) => setError((failure as Error).message);
  /** True once the server holds the answer, even if sending it on failed. */
  const deliver = async (
    askId: string,
    text: string | undefined,
    feedback?: string,
  ): Promise<boolean> => {
    try {
      const input =
        text === undefined
          ? { askId }
          : feedback === undefined
            ? { askId, answer: text }
            : { askId, answer: text, feedback };
      const result = await resolve.mutate(input);
      if (result.state === "undelivered") setError(result.warnings.join("; "));
      return true;
    } catch (failure) {
      fail(failure);
      return false;
    }
  };
  /**
   * Answer an ask; without `text`, send its recorded answer again. A plan
   * ask's Request changes carries `feedback`.
   */
  const answer = (askId: string, text?: string, feedback?: string): Promise<boolean> => {
    if (!editInPlace) keepFocus();
    setError(null);
    return deliver(askId, text, feedback);
  };
  return {
    answer,
    /** Snooze the item on show until `until`; an hour when omitted. */
    later: (until?: number) => {
      if (key === null) return;
      keepFocus();
      void defer.later(key, until).catch(fail);
    },
    skip: () => {
      if (key === null) return;
      keepFocus();
      void defer.skip(key).catch(fail);
    },
    fail,
    /** An answer is on its way to the server. */
    pending: resolve.pendingInputs.some(({ askId }) => key === `ask:${askId}`),
  };
}

/** The answer mutation, marking the cached ask answered before the server replies. */
function useResolveMutation(captainId: string, editInPlace: boolean) {
  return useRpcMutation({
    contract: captainContract,
    method: "resolveAsk",
    optimistic({ askId, answer }, cache) {
      // Keep a typed answer in its row until the server accepts it, so a
      // rejected send leaves both the input and the draft in place.
      // A retry sends the recorded answer by id; there is nothing new to show.
      if (editInPlace || answer === undefined) return;
      cache.update("asks", { captainId }, (current) => ({
        items: current.items.map((item) =>
          item.kind === "ask" && item.id === askId ? { ...item, answer } : item,
        ),
      }));
    },
  });
}

/** What a key on the banner runs, if anything; typing in a field is never a shortcut. */
function shortcut(
  event: KeyboardEvent<HTMLElement>,
  actions: Action[],
  defer: { later: () => void; skip: () => void } | null,
  enterAnswers: boolean,
): (() => void) | undefined {
  if (event.metaKey || event.ctrlKey || event.altKey) return undefined;
  const target = event.target as HTMLElement;
  if (!event.currentTarget.contains(target)) return undefined;
  if (document.activeElement !== target) return undefined;
  if (target.matches("input, textarea, select, [contenteditable]")) return undefined;
  const key = event.key.toLowerCase();
  // Numbers answer; a direct action (a link, a browser, a form) opens with O.
  if (/^[1-9]$/u.test(key)) return actions.filter((each) => !each.direct)[Number(key) - 1]?.run;
  if (key === "o") return actions.find((each) => each.direct && !each.disabled)?.run;
  // Enter on a focused button is that button's own click. A held Enter repeats
  // onto the banner when the button it pressed goes away; that is no answer.
  if (key === "enter") {
    return enterAnswers && target === event.currentTarget && !event.repeat
      ? actions[0]?.run
      : undefined;
  }
  if (key === "l") return defer?.later;
  if (key === "s") return defer?.skip;
  return undefined;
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
export function bannerIcon(item: QueueItem): {
  name: (typeof BANNER_ICONS)[BannerKind];
  tone: string;
} {
  const kind = bannerKind(item);
  return {
    name: BANNER_ICONS[kind],
    tone:
      item.kind === "note" && item.noteKind !== "blocker"
        ? "text-muted-foreground"
        : "text-warning-text",
  };
}

/**
 * The banner template an item uses. A plan ask, a crew thread's plan-mode
 * request, and an older decision whose text asks to approve a plan all show
 * as a plan; only the plan ask has the fixed answers (see `isPlanAsk`).
 */
export function bannerKind(item: QueueItem): BannerKind {
  if (item.kind === "note") return item.noteKind;
  if (item.kind === "blocked" && item.plan) return "plan";
  if (item.kind !== "ask") return item.kind;
  if (
    item.askKind === "decision" &&
    /^(?:approve|review) (?:the |this )?plan\b/iu.test(item.text)
  ) {
    return "plan";
  }
  return item.askKind;
}

function tabTitle(item: QueueItem): string {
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

function QueueTabs({
  captainId,
  id,
  tabs,
  showTabStrip,
  needsCount,
  updatesCount,
  hiddenNotes,
  notesExpanded,
  onToggleNotes,
  onDismissAll,
  selected,
  laterCount,
  now,
  activeTaskCount,
  tasksLoading,
  placeholderTaskCount,
  tasksDegraded,
  tasksOpen,
  opensOverview,
  inProgressControlsId,
  onToggleTasks,
  onSelect,
  tabRef,
}: {
  captainId: string;
  id: string;
  tabs: readonly QueueItem[];
  showTabStrip: boolean;
  needsCount: number;
  updatesCount: number;
  hiddenNotes: number;
  notesExpanded: boolean;
  onToggleNotes: () => void;
  onDismissAll: (() => void) | null;
  selected: QueueItem;
  laterCount: number;
  now: number;
  activeTaskCount: number;
  tasksLoading: boolean;
  placeholderTaskCount: number;
  tasksDegraded: ActiveTasksDegradedCue | null;
  tasksOpen: boolean;
  opensOverview: boolean;
  inProgressControlsId: string;
  onToggleTasks: () => void;
  onSelect: (item: QueueItem) => void;
  tabRef: RefCallback<HTMLButtonElement>;
}) {
  return (
    <div
      className={cn(
        "flex min-h-8 min-w-0 items-center gap-x-1.5 px-3 py-1 max-sm:px-2.5",
        showTabStrip
          ? "flex-wrap pointer-coarse:pt-1"
          : "pointer-coarse:py-0 max-sm:min-h-7 max-sm:py-0.5",
      )}
    >
      <QueueCounts needsCount={needsCount} updatesCount={updatesCount} />
      <MoreNotes hidden={hiddenNotes} expanded={notesExpanded} onToggle={onToggleNotes} />
      {onDismissAll === null ? null : (
        <Button
          type="button"
          size="xs"
          variant="ghost"
          tone="muted"
          data-testid="captain-dismiss-all"
          aria-label={`Dismiss all ${updatesCount} updates`}
          className={cn(TAP, surface.bannerHover, "shrink-0 font-normal")}
          onClick={onDismissAll}
        >
          Dismiss all
        </Button>
      )}
      {!showTabStrip && selected.since !== null ? (
        <span className="flex shrink-0 items-center gap-1.5 text-muted-foreground">
          <span aria-hidden className="shrink-0 opacity-60">
            ·
          </span>
          <span className="shrink-0 tabular-nums">{age(now, selected.since)}</span>
        </span>
      ) : null}
      {!showTabStrip ? <LaterChip captainId={captainId} count={laterCount} /> : null}
      {tasksLoading || activeTaskCount > 0 || tasksDegraded !== null ? (
        <InProgressToggle
          count={activeTaskCount}
          loading={tasksLoading}
          placeholderCount={placeholderTaskCount}
          open={tasksOpen}
          opensOverview={opensOverview}
          controlsId={inProgressControlsId}
          onToggle={onToggleTasks}
          degraded={tasksDegraded}
          buttonRef={tabRef}
          className={showTabStrip ? "@max-lg:ml-auto" : "ml-auto"}
        />
      ) : null}
      {showTabStrip ? (
        <TooltipProvider delayDuration={500}>
          <div
            role="tablist"
            tabIndex={-1}
            aria-label="Captain queue"
            className={cn(
              HORIZONTAL_SCROLL,
              // Stacked under the counts when the banner, not the window, is narrow.
              "-m-0.5 flex min-w-0 flex-1 items-center gap-0.5 p-0.5 @max-lg:mt-1 @max-lg:w-full @max-lg:flex-none max-sm:items-stretch max-sm:gap-1 pointer-coarse:mt-0",
            )}
            onKeyDown={(event) => {
              const index = tabs.indexOf(selected);
              const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
              if (step === 0 || index === -1) return;
              event.preventDefault();
              const next = tabs[(index + step + tabs.length) % tabs.length]!;
              onSelect(next);
              document.getElementById(`${id}-${next.key}`)?.focus();
            }}
          >
            {tabs.map((entry) => {
              const active = entry.key === selected.key;
              const title = tabTitle(entry);
              return (
                <TabPreview key={entry.key} item={entry} now={now}>
                  <Button
                    ref={tabRef}
                    id={`${id}-${entry.key}`}
                    role="tab"
                    type="button"
                    size="xs"
                    variant="ghost"
                    tone={active ? "default" : "muted"}
                    aria-controls={`${id}-panel`}
                    aria-selected={active}
                    tabIndex={active ? 0 : -1}
                    className={cn(
                      TAP,
                      !active && surface.bannerHover,
                      "max-w-42 gap-1.5 @3xl:max-w-64 max-sm:h-auto max-sm:max-w-52 max-sm:py-1.5 max-sm:leading-4",
                      active && "bg-(--surface-selected) text-foreground",
                    )}
                    onClick={() => onSelect(entry)}
                  >
                    <Icon
                      name={BANNER_ICONS[bannerKind(entry)]}
                      aria-hidden
                      data-icon="inline-start"
                    />
                    <span
                      data-tab-title=""
                      title={title}
                      className="min-w-0 truncate [unicode-bidi:plaintext]"
                    >
                      {title}
                    </span>
                    {entry.since === null ? null : (
                      <span className="shrink-0 font-normal">{age(now, entry.since)}</span>
                    )}
                  </Button>
                </TabPreview>
              );
            })}
            <LaterChip captainId={captainId} count={laterCount} />
          </div>
        </TooltipProvider>
      ) : null}
    </div>
  );
}

/**
 * `N later`: what is snoozed. It opens the Overview with its Snoozed list
 * expanded, where each comes back with one click.
 */
function LaterChip({ captainId, count }: { captainId: string; count: number }) {
  const panel = useAppPanel();
  if (count === 0) return null;
  return (
    <Button
      type="button"
      size="xs"
      variant="outline"
      tone="muted"
      data-testid="captain-later-chip"
      aria-description="Opens the Overview's Snoozed list to bring items back"
      className={cn(TAP, surface.bannerHover, "h-5 shrink-0 gap-1 px-1.5 font-normal tabular-nums")}
      onClick={() => {
        revealSnoozed(captainId);
        panel.openTab({ tab: CAPTAIN_OVERVIEW_TAB });
      }}
    >
      <Icon name="Clock" aria-hidden data-icon="inline-start" className="size-3!" />
      {count} later
    </Button>
  );
}

/** What a tab's kind reads as in its preview. */
function kindLabel(item: QueueItem): string {
  switch (item.kind) {
    case "ask":
      return item.askKind === "ship" ? "ship" : `${item.askKind} ask`;
    case "blocked":
      return "paused crew";
    case "health":
      return "health";
    case "note":
      return item.noteKind;
  }
}

/**
 * A tab's preview on hover or keyboard focus: its whole line, which the tab
 * truncates, and its task, kind and age, so a long queue triages at a glance.
 */
function TabPreview({
  item,
  now,
  children,
}: {
  item: QueueItem;
  now: number;
  children: ReactNode;
}) {
  const meta = [
    item.task,
    kindLabel(item),
    item.since === null ? null : `${age(now, item.since)} ago`,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent
        side="bottom"
        align="start"
        data-testid="captain-tab-preview"
        className="max-w-[min(24rem,var(--radix-tooltip-content-available-width))] flex-col items-start gap-0.5"
      >
        <span className="text-xs leading-4 font-medium [unicode-bidi:plaintext]">
          {title(item)}
        </span>
        <span className="text-2xs leading-3.5 opacity-75 tabular-nums">{meta}</span>
      </TooltipContent>
    </Tooltip>
  );
}

/** `N waiting` for what needs the user; notes count apart, as `M updates`. */
function QueueCounts({ needsCount, updatesCount }: { needsCount: number; updatesCount: number }) {
  return (
    <span className="flex shrink-0 items-center gap-1.5 text-muted-foreground" aria-live="polite">
      {needsCount > 0 || updatesCount === 0 ? (
        <>
          <Badge variant="warning" size="sm" className="min-w-4.5 tabular-nums">
            {needsCount}
          </Badge>
          <span className="shrink-0">waiting</span>
        </>
      ) : null}
      {updatesCount > 0 ? (
        <>
          <Badge variant="outline" size="sm" className="min-w-4.5 tabular-nums">
            {updatesCount}
          </Badge>
          <span className="shrink-0">{updatesCount === 1 ? "update" : "updates"}</span>
        </>
      ) : null}
    </span>
  );
}

/**
 * The notes past the tab limit, as one chip beside the counts, outside the
 * scrolling strip so it is always in view: `+N more` shows them, Show less
 * collapses them again.
 */
function MoreNotes({
  hidden,
  expanded,
  onToggle,
}: {
  hidden: number;
  expanded: boolean;
  onToggle: () => void;
}) {
  if (hidden === 0 && !expanded) return null;
  return (
    <Button
      type="button"
      size="xs"
      variant="ghost"
      tone="muted"
      data-testid="captain-more-notes"
      className={cn(TAP, surface.bannerHover, "shrink-0 tabular-nums")}
      aria-expanded={expanded}
      aria-label={
        expanded
          ? "Show fewer updates"
          : `Show ${hidden} more ${hidden === 1 ? "update" : "updates"}`
      }
      onClick={onToggle}
    >
      {expanded ? "Show less" : `+${hidden} more`}
    </Button>
  );
}

function Heading({
  item,
  asksError,
  crewError,
  ship,
}: {
  item: QueueItem;
  asksError: string | undefined;
  crewError: string | undefined;
  /** A ship ask's title reads whole and clamps to two lines (see `ShipTitle`). */
  ship?:
    | { captainId: string; activeTitle: string | undefined; onToggleGone: () => void }
    | undefined;
}) {
  const text = title(item);
  return (
    <div className="flex min-w-0 flex-col gap-0.5 max-sm:gap-0">
      {ship !== undefined && item.kind === "ask" ? (
        <ShipTitle
          key={item.key}
          captainId={ship.captainId}
          askId={item.id}
          text={item.text}
          taskKey={item.task}
          activeTitle={ship.activeTitle}
          onToggleGone={ship.onToggleGone}
        />
      ) : (
        <p
          dir="auto"
          title={text}
          className="m-0 truncate text-xs leading-snug font-medium text-foreground"
        >
          {text}
        </p>
      )}
      {item.task && !text.includes(item.task) ? (
        <span
          className="min-w-0 truncate font-mono text-2xs text-muted-foreground"
          title={item.task}
        >
          {item.task}
        </span>
      ) : null}
      {asksError !== undefined ? (
        <span className="text-muted-foreground" title={asksError}>
          {ASKS_UNAVAILABLE}
        </span>
      ) : null}
      {crewError ? (
        <span className="text-destructive" title={crewError}>
          crew not read
        </span>
      ) : null}
    </div>
  );
}

/** An ask's status while its answer is on the way to the Captain. */
export function sendingText(answer: string | null): string {
  return answer === null
    ? "Sending…"
    : `Answered ${JSON.stringify(answerLine(answer).text)} · Sending…`;
}

/** A direct action opens with O; an answer takes its number among the answers. */
function actionShortcut(action: Action, index: number): string | undefined {
  if (action.direct) return "O";
  return index < 9 ? String(index + 1) : undefined;
}

/** A direct action's leading icon; nothing for an answer. */
function DirectIcon({ name }: { name: string | undefined }) {
  if (name === undefined) return null;
  return (
    <Icon
      name={name}
      className="size-3.5!"
      aria-hidden
      data-icon="inline-start"
      fallback="ExternalLink"
    />
  );
}

/**
 * The host a link opens, on its button, so the destination is never hidden
 * behind a label. It clips from the left, so the end of the host, its TLD
 * included, always shows: the subdomains in front of the registrable domain
 * go first (`linear.app.evil.com` cannot pass for `linear.app`), then the
 * domain itself. The chip takes at most 60% of the button; the full host is
 * its title.
 */
function LinkHost({ host }: { host: string | undefined }) {
  if (host === undefined) return null;
  return (
    <span
      data-captain-link-host=""
      title={host}
      className="max-w-[60%] min-w-0 shrink truncate font-normal whitespace-nowrap opacity-70 [direction:rtl]"
    >
      <bdi dir="ltr">{host}</bdi>
    </span>
  );
}

/** An answer button's classes: a banner's, or the Overview's plain ones. */
function actionButtonClass(
  action: Action,
  bannerKind: BannerKind | undefined,
  className: string | undefined,
): string {
  if (!bannerKind) {
    return cn(TAP, "h-auto min-h-8 max-w-full py-1.5 text-start", className);
  }
  return cn(
    TAP,
    MOBILE_ANSWER,
    surface.bannerHover,
    bannerKind !== "ship" && "max-sm:w-full max-sm:min-w-0 max-sm:justify-center",
    action.primary &&
      // The theme insets every focus outline (`.dark :focus-visible`); on a white
      // button that hides it, so this one sits outside.
      "bg-(--foreground) text-background focus-visible:outline-2 focus-visible:outline-offset-1! focus-visible:outline-(--foreground) focus-visible:outline-solid",
    // A link's button is capped beside the answers, so a long host never pushes
    // them out; in a narrow pane it takes its own row instead.
    action.host !== undefined && "max-w-full min-w-0 @2xl:max-w-80 @2xl:shrink-0",
    className,
  );
}

/**
 * One answer; the recommended one says so. A long answer stays on one line
 * and truncates, its whole label in the tooltip (a new ask's options are
 * capped at 12 columns, but older asks may be longer). The Overview keeps
 * "Recommended" whole.
 */
export function ActionButton({
  action,
  index,
  shortcuts = true,
  bannerKind,
  className,
  onPrefill,
  controlRef,
}: {
  action: Action;
  index: number;
  /** False where no key handler answers by number, as outside the banner. */
  shortcuts?: boolean;
  bannerKind?: BannerKind;
  /** The caller's spacing, such as the Overview's grid; the banner keeps its own. */
  className?: string;
  /** Alt- or Shift-click on an action with a `prefill` opens Other… on it instead. */
  onPrefill?: (text: string) => void;
  /** The button's node, for an action that `restoresFocus`. */
  controlRef?: (node: HTMLButtonElement | null) => void;
}) {
  const Control = bannerKind ? CompactButton : Button;
  const prefill = onPrefill === undefined ? undefined : action.prefill;
  const tooltip =
    action.tooltip === undefined || prefill === undefined
      ? action.tooltip
      : `${action.tooltip} · Alt- or Shift-click to add a note first`;
  // The label's own tooltip, unless the button's tooltip already covers it.
  const labelTitle = bannerKind && tooltip !== undefined ? undefined : action.label;
  return (
    <Control
      ref={controlRef}
      type="button"
      size="sm"
      variant={action.primary ? "default" : "outline"}
      className={actionButtonClass(action, bannerKind, className)}
      aria-keyshortcuts={shortcuts ? actionShortcut(action, index) : undefined}
      {...(bannerKind && tooltip !== undefined ? { title: tooltip } : {})}
      aria-description={
        [
          action.host === undefined ? null : `Opens ${action.host}`,
          action.detail,
          prefill === undefined ? null : "Alt- or Shift-click to add a note first",
        ]
          .filter(Boolean)
          .join(". ") || undefined
      }
      disabled={action.disabled}
      onClick={(event) => {
        if (prefill !== undefined && (event.altKey || event.shiftKey)) {
          onPrefill?.(prefillText(prefill));
          return;
        }
        action.run();
      }}
    >
      <DirectIcon name={action.icon} />
      {action.recommended ? (
        <Icon
          name={bannerKind === "ship" ? "GitMerge" : "Star"}
          className={cn("size-3! shrink-0", bannerKind !== "ship" && "fill-current")}
          aria-hidden
          data-icon="inline-start"
        />
      ) : null}
      {/* Outside the banner there is room to say what each answer means. */}
      {!bannerKind && action.detail !== undefined ? (
        <span className="flex min-w-0 flex-col text-start [unicode-bidi:plaintext]">
          <span className="truncate" title={labelTitle}>
            {action.label}
          </span>
          {/* The explanation is a sentence, so it wraps; only the name truncates. */}
          <span
            aria-hidden
            data-captain-prose=""
            className="text-xs leading-4 font-normal whitespace-normal opacity-70"
          >
            {action.detail}
          </span>
        </span>
      ) : (
        <span
          title={labelTitle}
          className={cn(
            "min-w-0 truncate text-start [unicode-bidi:plaintext]",
            action.host !== undefined && "shrink",
          )}
        >
          {action.label}
        </span>
      )}
      <LinkHost host={action.host} />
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
  "block max-h-[84px] overflow-hidden [&_p]:my-0 [&_ul]:my-0 [&_ol]:my-0 [&_li]:my-0 [&_li+li]:mt-1.5 [&_p+ul]:mt-1.5 [&_ul+p]:mt-1.5 [&_blockquote]:my-0 [&_h1]:my-0 [&_h2]:my-0 [&_h3]:my-0 [&_h4]:my-0 [&_h5]:my-0 [&_h6]:my-0 [&_hr]:my-0 [&_button]:hidden [&_div:has(>div>div>button)]:contents [&_div:has(>div>button)]:contents [&_div:has(>pre)>div]:hidden [&_div:has(>div>div>button)>div~div]:hidden [&_pre]:m-0 [&_pre]:overflow-visible [&_pre]:bg-transparent! [&_pre]:p-0 [&_pre>code]:leading-snug! [&_pre_span]:leading-snug! [&_pre_span]:text-inherit! [&_div:has(>div>table)]:contents [&_div:has(>table)]:contents [&_table]:block [&_table]:border-0 [&_thead]:contents [&_tbody]:contents [&_tr]:block [&_th]:inline [&_th]:border-0 [&_th]:p-0 [&_th]:font-medium [&_td]:inline [&_td]:border-0 [&_td]:p-0 [&_th+th]:before:content-['_·_'] [&_td+td]:before:content-['_·_'] [&_img]:my-0! [&_img]:inline [&_img]:h-[1lh] [&_img]:w-auto [&_img]:align-top!";
/**
 * Blocks the preview shows only in summary: a code block or diagram, found by
 * its frame's buttons (a diagram draws only once visible), a table, an image.
 */
const SUMMARISED = "button, table, img";

/** The fade stays inside the preview. The disclosure has a separate hit area. */
function Detail({
  content,
  onToggleGone,
  onExpand,
}: {
  content: string;
  onToggleGone: () => void;
  /** The user opened the detail. */
  onExpand?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const toggle = useToggleShown({ box, onToggleGone, open, content });
  const id = useId();
  return (
    <div className="min-w-0">
      <div className="relative min-w-0 after:pointer-events-none after:absolute after:inset-x-0 after:bottom-0 after:hidden after:h-6 after:max-h-full after:bg-linear-to-b after:from-transparent after:to-popover data-[preview-fade]:after:block">
        <div
          ref={box}
          id={id}
          data-detail-box=""
          data-captain-prose=""
          className={cn(DETAIL_BOX, open ? "max-h-[10lh] overflow-y-auto" : PREVIEW)}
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
      <Button
        ref={toggle}
        type="button"
        size="xs"
        variant="ghost"
        tone="muted"
        hidden
        className={cn(
          TAP,
          "group flex w-full justify-center rounded-none px-1 hover:bg-transparent [&[hidden]]:hidden",
        )}
        aria-controls={id}
        aria-expanded={open}
        onClick={() => {
          if (open && box.current !== null) {
            box.current.scrollTop = 0;
            box.current.scrollLeft = 0;
          }
          if (!open) onExpand?.();
          setOpen(!open);
        }}
      >
        <span
          className={cn(
            surface.edge,
            surface.bannerHover,
            GROUP_TEXT_ACTION_PRESS,
            "flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs group-hover:text-foreground",
          )}
        >
          {open ? "Less" : "More"}
          <Icon name={open ? "ChevronUp" : "ChevronDown"} aria-hidden />
        </span>
      </Button>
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

/**
 * Clipping in either direction or a summarised block shows More. Vertical
 * clipping gets the noninteractive fade. The ResizeObserver callback measures
 * after layout and, being before paint, sets the toggle's `hidden`
 * there, so More paints with the text it belongs to; a state update would
 * paint a frame later. The box's size changes as bb's renderer adds its
 * content after the first commit, so summarised blocks are found then too.
 * Measured only while collapsed, so Less stays shown (and focused) through
 * the collapse until measured. Should the preview turn out to fit, the toggle
 * goes; if it held focus, `onToggleGone` first keeps focus in the banner
 * rather than letting it fall to the page. New content under a box that stays
 * fixed height changes no size, so it observes afresh. React sets `hidden`
 * only as the toggle mounts, so with nothing to measure it stays hidden.
 */
function useToggleShown({
  box,
  onToggleGone,
  open,
  content,
}: {
  box: RefObject<HTMLElement | null>;
  onToggleGone: () => void;
  open: boolean;
  content: string;
}): RefObject<HTMLButtonElement | null> {
  const toggle = useRef<HTMLButtonElement>(null);
  // A layout effect, so the first measure lands before the first paint; it reads no layout itself.
  useLayoutEffect(() => {
    const node = box.current;
    const button = toggle.current;
    const preview = node?.parentElement;
    if (preview == null || node === null || button === null) return;
    if (open) {
      preview.removeAttribute("data-preview-fade");
      return;
    }
    if (typeof ResizeObserver === "undefined") return;
    const sizes = new ResizeObserver(() => {
      const clippedBelow = node.scrollHeight > node.clientHeight + 1;
      const clippedAcross = node.scrollWidth > node.clientWidth + 1;
      const showMore = clippedBelow || clippedAcross || node.querySelector(SUMMARISED) !== null;
      preview.toggleAttribute("data-preview-fade", clippedBelow);
      if (!showMore && button.contains(document.activeElement)) onToggleGone();
      button.hidden = !showMore;
    });
    sizes.observe(node);
    return () => sizes.disconnect();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- see above: new content is observed afresh.
  }, [box, onToggleGone, open, content]);
  return toggle;
}

function title(item: QueueItem): string {
  if (item.kind === "blocked") {
    if (item.secret) return secretTitle(item.role ?? "Crew", item.secret);
    if (item.sudo) return `${item.role ?? "Crew"} needs sudo: ${item.sudo.command}`;
    if (item.plan) return `${item.role ?? "Crew"} plan waits for your review`;
    return `${item.role ?? "Crew"} needs you: ${item.title}`;
  }
  return item.kind === "ask" || item.kind === "note" ? item.text : item.title;
}

export function itemActions(
  item: QueueItem,
  ctx: {
    /** Answer an ask; without `text`, send its recorded answer again. */
    answer: (askId: string, text?: string) => void;
    navigate: ReturnType<typeof useBbNavigate>;
    sdk: ReturnType<typeof useSdk>;
    fail: (error: unknown) => void;
    shipCaution?: boolean;
    /** Open a plan ask's feedback box; without it the ask offers no Request changes. */
    requestChanges?: () => void;
  } & Omit<DirectContext, "navigate" | "sdk">,
): Action[] {
  // A link, browser session or secret form comes first and is the primary
  // button; an item without one keeps exactly its old buttons.
  const direct: Action[] = directActions(item, ctx);
  const leads = direct.length > 0;
  switch (item.kind) {
    case "ask":
      return [...direct, ...askActions(item, ctx, leads)];
    case "blocked":
      // A secret or sudo form's own jump replaces Open thread.
      return item.secret || item.sudo ? direct : [...direct, openThreadAction(item, ctx, leads)];
    case "health":
      return healthActions(item, ctx);
    case "note":
      return direct;
  }
}

/**
 * Open a crew thread waiting on an approval, a question or a form: beside the
 * Captain, with its pending form scrolled to and focused.
 */
function openThreadAction(
  item: BlockedItem,
  ctx: Parameters<typeof itemActions>[1],
  leads: boolean,
): Action {
  return {
    label: item.plan ? "Review in thread" : "Open thread",
    primary: !leads,
    tooltip: item.plan
      ? "Open the thread beside this one, at its plan form; approve or revise it there (1)"
      : "Open the thread beside this one, at its waiting form (1)",
    run: () =>
      openThreadForm(item.threadId, formTarget(item), ctx.navigate, ctx.layout ?? (() => null)),
  };
}

function askActions(
  item: AskItem,
  ctx: Parameters<typeof itemActions>[1],
  /** A direct action leads, so no option is the primary button. */
  leads: boolean,
): Action[] {
  if (item.askKind === "plan") return planActions(item, ctx, leads);
  return item.options.map((option, index) => {
    const keyHint = index < 9 ? ` (${index + 1})` : "";
    if (item.askKind === "ship" && isShipApproval(option)) {
      const caution = ctx.shipCaution ?? isShipCaution(item.ship);
      const shipHint =
        item.ship?.path === "direct" || item.shipPath === "direct"
          ? `ships directly to ${item.ship?.targetBranch ?? "target"}, no PR`
          : item.ship?.pr != null
            ? `ships PR #${item.ship.pr.number} into ${item.ship.targetBranch}`
            : "ship this reviewed head";
      return {
        label: SHIP_ANSWER,
        run: () => ctx.answer(item.id, SHIP_ANSWER),
        primary: index === 0 && !caution && !leads,
        recommended: index === 0 && !caution,
        tooltip: `Ship — ${shipHint}${keyHint}`,
      };
    }
    if (item.askKind === "ship" && option === HOLD_ANSWER) {
      return {
        label: "Don’t ship",
        run: () => ctx.answer(item.id, option),
        primary: index === 0 && !leads,
        recommended: index === 0,
        tooltip: `Don’t ship — keep open without shipping${keyHint}`,
        prefill: option,
      };
    }
    const detail = item.optionDetails?.[index] ?? null;
    return {
      label: option,
      run: () => ctx.answer(item.id, option),
      primary: index === 0 && !leads,
      // A Captain lists its recommendation first.
      recommended: index === 0,
      tooltip: `${option}${detail === null ? "" : ` — ${detail}`}${keyHint}`,
      prefill: option,
      ...(detail === null ? {} : { detail }),
    };
  });
}

/**
 * A plan ask's fixed answers: Approve sends at once, Request changes opens the
 * feedback box, Hold keeps the plan waiting. None is marked recommended: the
 * Captain wrote the plan, so approving it is the user's call alone.
 */
function planActions(
  item: AskItem,
  ctx: Parameters<typeof itemActions>[1],
  leads: boolean,
): Action[] {
  const approve: Action = {
    label: PLAN_APPROVE,
    run: () => ctx.answer(item.id, PLAN_APPROVE),
    primary: !leads,
    tooltip: "Approve — the Captain goes ahead with this plan (1)",
  };
  const hold: Action = {
    label: PLAN_HOLD,
    run: () => ctx.answer(item.id, PLAN_HOLD),
    tooltip: `Hold — the plan waits; nothing starts (${ctx.requestChanges ? 3 : 2})`,
  };
  if (ctx.requestChanges === undefined) return [approve, hold];
  const requestChanges = ctx.requestChanges;
  return [
    approve,
    {
      label: PLAN_CHANGES,
      run: requestChanges,
      tooltip: "Request changes — say what should change (2)",
      restoresFocus: true,
    },
    hold,
  ];
}

function healthActions(item: HealthItem, ctx: Parameters<typeof itemActions>[1]): Action[] {
  const action = item.action;
  if (action === null) return [];
  switch (action.kind) {
    case "retry-thread":
      return [
        {
          label: "Retry",
          primary: true,
          run: () => void ctx.sdk.threads.retry({ threadId: action.threadId }).catch(ctx.fail),
        },
      ];
    case "retry-answer":
      return [
        {
          label: "Retry",
          primary: true,
          run: () => ctx.answer(action.askId),
        },
      ];
    case "open-thread":
      return [
        { label: "Open thread", primary: true, run: () => ctx.navigate.toThread(action.threadId) },
      ];
  }
}

/** Past this many characters, Other… counts them up to `ASK_ANSWER_MAX`. */
const COUNT_FROM = ASK_ANSWER_MAX / 2;
const COUNT = new Intl.NumberFormat("en-US");

export function OtherAnswer({
  value,
  onChange,
  onCancel,
  onSubmit,
  pending = false,
  showCancel = false,
  className,
}: {
  value: string;
  onChange: (value: string) => void;
  onCancel: () => void;
  onSubmit: (text: string) => void;
  /** An answer is sending: Send waits, so one answer goes once. */
  pending?: boolean;
  showCancel?: boolean;
  /** The caller's spacing, such as the Overview's grid; the banner keeps its own. */
  className?: string;
}) {
  const countId = useId();
  const touch = useMediaQuery("(pointer: coarse)");
  // The server's rule and count (ask-answer.ts). Nothing is cut: an answer
  // over the limit stays as typed and Send refuses it.
  const length = answerLength(normalizeAnswer(value));
  const problem = answerProblem(value);
  const over = problem?.kind === "too-long" ? problem.over : 0;
  const blocked = problem !== null || pending;
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      if (!showCancel || !pending) onCancel();
      return;
    }
    if (sendsOnEnter(event, touch)) {
      event.preventDefault();
      (event.target as HTMLTextAreaElement).form?.requestSubmit();
    }
  };
  const SendButton = showCancel ? CompactButton : Button;
  return (
    <form
      className={cn("flex min-w-0 flex-col gap-1", showCancel && "flex-1", className)}
      aria-busy={showCancel && pending}
      onSubmit={(event) => {
        event.preventDefault();
        if (blocked) return;
        // Send is about to be disabled. The read-only box can keep focus.
        if (showCancel) keepFocusInForm(event.currentTarget);
        // Sent as typed: the server keeps leading spaces and a final newline.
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
      {length > COUNT_FROM ? <AnswerCount id={countId} length={length} over={over} /> : null}
    </form>
  );
}

/**
 * Whether a keydown in the answer box sends: Enter, as a one-line field did,
 * while Shift+Enter starts a new line. A touch keyboard has no Shift+Enter,
 * so there Return is a new line and Send sends.
 */
function sendsOnEnter(event: KeyboardEvent<HTMLElement>, touch: boolean): boolean {
  return (
    event.key === "Enter" &&
    !event.shiftKey &&
    !touch &&
    !event.nativeEvent.isComposing &&
    event.target instanceof HTMLTextAreaElement
  );
}

/** Before Send is disabled, move focus that would fall to the page back into the box. */
function keepFocusInForm(form: HTMLFormElement): void {
  const active = document.activeElement;
  if (active === document.body || (active instanceof HTMLButtonElement && active.form === form)) {
    form.querySelector("textarea")?.focus({ preventScroll: true });
  }
}

/** The live count under Other…, and why Send refuses once it is `over` the limit. */
function AnswerCount({ id, length, over }: { id: string; length: number; over: number }) {
  return (
    <p
      id={id}
      aria-live="polite"
      className={cn(
        "text-xs tabular-nums",
        over > 0 ? "text-destructive-text" : "text-muted-foreground",
      )}
    >
      {COUNT.format(length)} / {COUNT.format(ASK_ANSWER_MAX)}
      {over > 0 ? ` · Too long to send: cut ${characters(over)}` : null}
    </p>
  );
}

/** The answer box opens on request, so it takes focus as it mounts. */
function focusOnMount(node: HTMLTextAreaElement | null): void {
  if (node === null) return;
  node.focus();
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
  const tick = useCallback(() => setNow(Date.now()), []);
  useEffect(() => {
    if (!active) return;
    let timer: ReturnType<typeof setInterval> | null = null;
    const stop = () => {
      if (timer === null) return;
      clearInterval(timer);
      timer = null;
    };
    const start = () => {
      if (timer !== null) return;
      timer = setInterval(tick, TICK_MS);
    };
    const sync = () => {
      if (document.visibilityState === "hidden") {
        stop();
        return;
      }
      tick();
      start();
    };
    if (document.visibilityState !== "hidden") start();
    document.addEventListener("visibilitychange", sync);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", sync);
    };
  }, [active, tick]);
  useEffect(() => {
    if (!active || wake === null) return;
    const timer = setTimeout(tick, Math.max(0, wake - Date.now()) + 50);
    return () => clearTimeout(timer);
  }, [active, wake, tick]);
  return now;
}
