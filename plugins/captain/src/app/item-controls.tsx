/**
 * What the banner and the Overview share for one item: its kind, icon and title, the
 * buttons it offers and what they do, the boxes that take a typed answer, and its related
 * notes. Each surface lays these out its own way.
 */
import { useBbNavigate, useSdk } from "@get-bb/plugin-sdk/app";
import {
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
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
} from "../core/ask-answer.ts";
import {
  deliveryLabel,
  isSending,
  nextWake,
  type AskItem,
  type NoteItem,
  type QueueItem,
} from "../core/queue.ts";
import { HOLD_ANSWER, isShipApproval, SHIP_ANSWER, type ShipHold } from "../core/ship.ts";
import {
  directActions,
  formTarget,
  openThreadForm,
  secretTitle,
  usePageVisible,
  type DirectContext,
} from "./banner-actions.tsx";
import { BANNER_ACTION, BANNER_CONTROL, type Press } from "./banner-dismiss.tsx";
import { NoteFooter, useSeeNote } from "./banner-notes.tsx";
import { BANNER_PRIMARY, TAP } from "./banner-tokens.ts";
import { SurfaceLive } from "./elapsed.tsx";
import { ItemText } from "./item-text.tsx";
import { HELD, HeldFill, useMeant, useSteadyRead } from "./loading.tsx";
import { prefillText } from "./other-drafts.ts";
import { useCaptainMutation, useCaptainQuery } from "./rpc-hooks.ts";
import { isShipAsk, offersRetry, readHold, shipAskTitle, shipOpener } from "./ship-ask.tsx";
import { useShipPress, type SendShip, type ShipState } from "./ship-check.ts";
import { useCaptainUi } from "./captain-ui.ts";
import { itemTitle, useDefer } from "./snooze.tsx";
import { TASK_TONE_CLASS } from "./task-tone.ts";
import { Button, CompactButton } from "@bb-plugins/ui/button";
import { useMediaQuery } from "@bb-plugins/ui/hooks/use-media-query";
import { Icon } from "@bb-plugins/ui/icon";
import { Kbd } from "@bb-plugins/ui/kbd";
import { surface } from "@bb-plugins/ui/surface";
import { Textarea } from "@bb-plugins/ui/textarea";
import { cn } from "@bb-plugins/ui/utils";

/** Ages and Later both read the clock; a minute is fine-grained enough for either. */
const TICK_MS = 30_000;

/** Keep keyboard focus on the banner when the pressed control is about to leave it. */
export const keepFocusIn = (root: HTMLElement | null): void => {
  if (root?.contains(document.activeElement)) root.focus();
};

export type Action = {
  label: string;
  run: (press: MouseEvent) => void;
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
  /** Not known to be right yet: its place is kept, and nothing is offered. */
  held?: boolean;
  /** Set on Ship: whether the server is looking at the change because of a press (see `ShipWord`). */
  checking?: boolean;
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

/** Ship and Review are one button, which keeps its focus as the one becomes the other. */
export const answerKey = ({ checking, label }: Action): string =>
  checking === undefined ? label : SHIP_ANSWER;

/** What an opened ship question's answers go by. */
export type ShipLive = Pick<ShipState, "step"> & {
  /** Whether Ship has its mark: the change is known to pass. */
  ready: boolean;
  hold: ShipHold | null | undefined;
  press: (press: MouseEvent) => void;
  /** Opens the change, where that is known: all there is to do once it can no longer ship. */
  look: (() => void) | undefined;
};

/**
 * How a ship question stands: its live review, what speaks against shipping it (see `readHold`),
 * and what came of the last press on Ship. For another item there is none of these.
 */
export function useShipAskReview(captainId: string, item: QueueItem | undefined) {
  const ask = item?.kind === "ask" && item.askKind === "ship" ? item : null;
  const askId = ask?.id ?? "a0";
  const input = useMemo(() => ({ captainId, askId }), [captainId, askId]);
  const live = useContext(SurfaceLive);
  const read = useSteadyRead(useCaptainQuery("shipReview", input, ask !== null && live), askId);
  const ships = useCaptainUi(captainId, "ships");
  const pressed = ask ? ships.get(askId) : undefined;
  // The newer of the two stands: what the server found at the press, or a review it read after it.
  // Of one read both can come, and then the server's word does: it knew of a blocker, too.
  const stop = pressed?.stop;
  const later = (stop?.at ?? 0) - (read.data?.readAt ?? 0);
  const stopped = later >= 0 ? stop : undefined;
  // An older review is not said beside the server's word, nor in what words it could not be read.
  const error = read.error && { ...read.error, message: "" };
  const review =
    ask && later > 0 ? { ...read, data: undefined, error, offered: offersRetry(ask, read) } : read;
  const hold = stopped ?? (ask ? readHold(ask, review) : undefined);
  const { step, failed } = pressed ?? {};
  return {
    ask,
    review,
    hold,
    failed,
    step,
    sending: (item && isSending(item)) || step === "shipping" || step === "sent",
    /** It is known to pass. */
    ready: hold === null && !failed,
    preview: review.data?.summary ?? ask?.ship ?? null,
  };
}

/** An opened ship question: how it stands, and what its answers do. */
export function useOpenShip(captainId: string, item: QueueItem, ship: SendShip | undefined) {
  const { openUrl } = useBbNavigate();
  const stands = useShipAskReview(captainId, item);
  const pressing = useShipPress(stands, ship);
  return { ...stands, ...pressing, look: shipOpener(captainId, stands.preview, openUrl) };
}

/** How often a ship question whose checks still run is read again while it shows. */
const CHECKS_POLL_MS = 60_000;

/** How a ship question stands (see `useShipAskReview`), read again while its checks run. */
export function useShipHold(captainId: string, item: QueueItem | undefined) {
  const stands = useShipAskReview(captainId, item);
  const { data, refetch } = stands.review;
  const pending = data?.summary?.checks.status === "pending";
  const visible = usePageVisible();
  const reread = useRef(refetch);
  useEffect(() => {
    reread.current = refetch;
  });
  useEffect(() => {
    if (!pending || !visible) return;
    const timer = setInterval(() => void reread.current(), CHECKS_POLL_MS);
    return () => clearInterval(timer);
  }, [pending, visible]);
  return stands;
}

type RelatedNotesProps = {
  captainId: string;
  item: QueueItem;
  dismiss: (note: QueueItem, press: Press) => void;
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
        if (event.currentTarget.open) see(...notes);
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
                onDismiss={(_, press) => dismiss(note, press)}
                onJump={() => see(note)}
              />
            </div>
          ))
        : null}
    </details>
  );
}

function approvalLabel(label: string | undefined) {
  return label?.trim().toLowerCase() === PLAN_APPROVE.toLowerCase() || isShipApproval(label);
}

/** A first-class plan ask, with fixed answers; a decision named like a plan keeps its own. */
export const isPlanAsk = (item: QueueItem | undefined): item is AskItem & { askKind: "plan" } =>
  item?.kind === "ask" && item.askKind === "plan";

/**
 * The open answer box shared by Banner and Overview: what should change, for a plan or a change to
 * ship, else OtherAnswer.
 */
export function ItemAnswerEditor(
  props: AnswerEditorBaseProps & {
    item: AskItem;
    pending: boolean;
    compact?: boolean;
    onSend: (text: string, feedback?: string) => void;
  },
) {
  const { item, compact = true, onSend, ...base } = props;
  const { value, onChange, onCancel, pending, className } = base;
  const hintId = useId();
  const [refused, setRefused] = useState(false);
  if (!isPlanAsk(item) && !isShipAsk(item)) {
    return <OtherAnswer {...base} showCancel={compact} onSubmit={(text) => onSend(text)} />;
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
        aria-label={`What should change ${isPlanAsk(item) ? "in the plan" : "before it ships"}`}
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
            refused ? "text-destructive-text" : "text-muted-foreground pointer-coarse:hidden",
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

/**
 * An item's buttons in order. A ship ask's answers share one row that never
 * wraps: equal columns when `equal`, else each as wide as its label. There,
 * Ship and Request changes take their width first and any further option truncates.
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
            "grid max-w-full min-w-0 auto-cols-[1fr] grid-flow-col gap-2 max-sm:gap-1.5 @max-2xs:gap-1",
            !equal && "grid-cols-[minmax(0,max-content)_minmax(0,max-content)]",
          )}
        >
          {ship.map(render)}
        </div>
      ) : null}
    </>
  );
}

/** Marks an ask answered in the cached list, before the server replies. */
export const markAnswered =
  (askId: string, answer: string) =>
  <T extends QueueItem>(cur: { items: T[] }) => ({
    items: cur.items.map((i) => (i.kind === "ask" && i.id === askId ? { ...i, answer } : i)),
  });

/**
 * Sends one answer. True once the server holds it, even if the Captain could not be reached:
 * `warn` says so, since the item has moved on by then. `setError` tells of a refusal.
 */
export async function sendAnswer(
  send: () => Promise<{ state: string; warnings: string[] }>,
  root: HTMLElement | null,
  setError: (value: string | null) => void,
  warn: (value: string) => void,
): Promise<boolean> {
  keepFocusIn(root);
  setError(null);
  try {
    const { state, warnings } = await send();
    if (state === "undelivered") warn(warnings.join("; "));
    return true;
  } catch (failure) {
    setError((failure as Error).message);
    return false;
  }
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
  /** Shows that an answer the server holds did not reach the Captain. */
  warn: (value: string) => void = setError,
) {
  // Mark the cached ask answered before the server replies, except when retrying. A refused
  // answer opens again as it was: a typed one is kept as the item's draft.
  const retry = useCaptainMutation("retryObligation");
  const resolve = useCaptainMutation("resolveAsk", ({ askId, answer }, cache) => {
    if (answer !== undefined) cache.update("asks", { captainId }, markAnswered(askId, answer));
  });
  const defer = useDefer(captainId);
  const fail = (failure: unknown) => setError((failure as Error).message);
  /**
   * Answer an ask; without `text`, send its recorded answer again. A plan
   * ask's Request changes carries `feedback`. Returns true once the server
   * holds the answer, even if sending it on failed.
   */
  const answer = (askId: string, text?: string, feedback?: string): Promise<boolean> =>
    sendAnswer(
      () =>
        resolve.mutate(
          text === undefined
            ? { askId }
            : { askId, answer: text, ...(feedback === undefined ? {} : { feedback }) },
        ),
      root,
      setError,
      warn,
    );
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

/** bb draws any name it does not have as a lightning bolt, so take these from its own set. */
export const BANNER_ICONS = {
  decision: "GitBranch",
  ship: "GitMerge",
  access: "Lock",
  improve: "SlidersHorizontal",
  plan: "ListTodo",
  blocked: "MessageQuestion",
  health: "AlertTriangle",
  answer: "MessageSquare",
  result: "CircleCheck",
  blocker: "AlertCircle",
} as const;

export type BannerKind = keyof typeof BANNER_ICONS;

/** Each kind in the words a person uses, for a row that names it. A change's row says how it stands. */
export const BANNER_KIND_LABEL: Record<Exclude<BannerKind, "ship">, string> = {
  decision: "Decision",
  access: "Access request",
  improve: "Suggestion",
  plan: "Plan review",
  blocked: "Crew blocked",
  health: "Captain problem",
  answer: "Answer",
  result: "Result",
  blocker: "Blocker",
};

/** Something is stuck until the user acts, rather than waiting for a choice. */
const isTrouble = (item: QueueItem) =>
  item.kind === "blocked" ||
  item.kind === "health" ||
  (item.kind === "note" && item.noteKind === "blocker");

/** The item's glyph and tone, shared by the banner and the Overview: amber only for trouble. */
export const bannerIcon = (item: QueueItem) => ({
  name: BANNER_ICONS[bannerKind(item)],
  tone: isTrouble(item) ? "text-warning-text" : "text-muted-foreground",
});

/**
 * The colour of a ship question's icon. Its answer on the way comes first, then a Ship that failed.
 * Else green ships in one click, amber needs a look first, and neither is known until its review
 * loads.
 */
export function shipTone(
  stands: Pick<ReturnType<typeof useShipAskReview>, "hold" | "failed" | "sending">,
): string | undefined {
  const { hold, failed, sending } = stands;
  if (sending) return TASK_TONE_CLASS.muted;
  if (failed) return TASK_TONE_CLASS.destructive;
  return hold === undefined ? undefined : TASK_TONE_CLASS[hold === null ? "success" : "warning"];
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
  return item.askKind === "decision" &&
    approvalLabel(item.options[0]) &&
    /^(?:approve|review) (?:the |this )?plan\b/iu.test(item.text)
    ? "plan"
    : item.askKind;
}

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
          action.primary && BANNER_PRIMARY,
          action.host !== undefined && "max-w-full min-w-0 @2xl:max-w-80 @2xl:shrink-0",
          className,
        )
      : cn(
          TAP,
          "h-auto min-h-8 max-w-full py-1.5 text-start",
          // Where the row is short, its two labels come before their padding.
          action.shipAnswer && "min-w-0 @max-2xs:px-1",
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

function usePress(
  action: Action,
  prefill: string | undefined,
  onPrefill: ((text: string) => void) | undefined,
) {
  // Ship can take the place of Review, and must not take its press.
  const meant = useMeant(action.label);
  return (event: MouseEvent) => {
    if (prefill !== undefined && (event.altKey || event.shiftKey))
      onPrefill?.(prefillText(prefill));
    else if (meant(event)) action.run(event);
  };
}

/**
 * Ship's word, or what it says while the server looks at the change. The button is as wide as the
 * longer of the two from the start, and holds its recommended mark within that. Beside Request
 * changes on the narrowest phone it has less, and "Checking…" ends sooner.
 */
export const ShipWord = ({ checking, children }: { checking: boolean; children: ReactNode }) => (
  <span className="grid min-w-0 grid-cols-[minmax(0,1fr)] justify-items-center after:invisible after:h-0 after:max-w-full after:overflow-hidden after:content-['Checking…']">
    <span className="flex max-w-full min-w-0 items-center gap-1.5">
      {checking ? <span className="min-w-0 truncate">Checking…</span> : children}
    </span>
  </span>
);

/** What a button says: its icon, its label, and where it leads or what it means. */
function ActionWord(props: {
  action: Action;
  bannerKind: BannerKind | undefined;
  title: string | undefined;
}) {
  const { action, bannerKind } = props;
  // The banner writes the detail beside the button.
  const showDetail = action.detail !== undefined && bannerKind === undefined;
  const label = (
    <span
      title={props.title}
      className={cn(
        showDetail ? "truncate" : "min-w-0 truncate text-start [unicode-bidi:plaintext]",
        !showDetail && action.host !== undefined && "shrink",
      )}
    >
      {action.label}
    </span>
  );
  const inside = (
    <>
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
          // Beside three more buttons on the narrowest phone, Ship keeps its word alone.
          className={cn(
            "size-3! shrink-0",
            bannerKind === "ship" ? "@max-xs:hidden" : "fill-current",
          )}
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
    </>
  );
  return action.checking === undefined ? (
    inside
  ) : (
    <ShipWord checking={action.checking}>{inside}</ShipWord>
  );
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
  const meta = actionButtonMeta(action, bannerKind, prefill, cn(className, action.held && HELD));
  const onClick = usePress(action, prefill, onPrefill);
  return (
    <Control
      ref={controlRef}
      type="button"
      data-captain-answer=""
      size="sm"
      variant={action.primary ? "default" : "outline"}
      className={meta.classes}
      onKeyDown={(event) => {
        if (event.key === "Enter" && !action.direct && approvalLabel(action.label))
          event.preventDefault();
      }}
      title={meta.title}
      aria-description={meta.description}
      aria-hidden={action.held}
      disabled={action.disabled || action.held}
      // Not `disabled`, which would drop the focus of whoever just pressed it.
      aria-disabled={action.checking || undefined}
      onClick={onClick}
    >
      <HeldFill held={action.held} />
      <ActionWord {...{ action, bannerKind }} title={meta.labelTitle} />
    </Control>
  );
}

/** An item's one line as the banner shows it. */
export function bannerTitle(item: QueueItem): string {
  if (item.kind === "ask" && item.askKind === "ship")
    return shipAskTitle(item.text, item.task, item.ship?.taskTitle);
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
  /** What a ship question's answers go by; every surface that opens one has it. */
  ship?: ShipLive;
  /** Open a plan or ship ask's feedback box; without it the ask offers no Request changes. */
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
      run: () => ctx.navigate.toThread(action.threadId, { split: true }),
    },
  ];
}

export function itemActions(item: QueueItem, ctx: ActionContext): Action[] {
  // A link, browser session or secret form comes first. It is the one primary button where it is
  // the step to take; beside a question it is something to read, and the answer is.
  const direct: Action[] = directActions(item, ctx);
  const leads = direct.length > 0;
  if (item.kind === "ask") {
    if (leads && (item.askKind === "access" || item.options.length === 0))
      return [...direct, ...askActions(item, ctx, true)];
    return [
      ...direct.map((action) => ({ ...action, primary: false })),
      ...askActions(item, ctx, false),
    ];
  }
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

/** On a plan and on a change to ship: it sends nothing itself, but opens the feedback box. */
const requestChanges = (open: () => void): Action => ({
  label: PLAN_CHANGES,
  run: () => open(),
  tooltip: "Request changes — say what should change",
  restoresFocus: true,
});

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
      ...(ctx.requestChanges ? [requestChanges(ctx.requestChanges)] : []),
      {
        label: PLAN_HOLD,
        run: () => ctx.answer(item.id, PLAN_HOLD),
        tooltip: "Hold — the plan waits; nothing starts",
      },
    ];
  }
  const { ready = false, step, hold, press, look } = ctx.ship ?? {};
  const checking = step === "checking";
  return item.options.map((option, index) => {
    const first = index === 0;
    const base = {
      run: () => ctx.answer(item.id, option),
      primary: first && !leads,
      recommended: first,
      // A ship ask's box takes what should change, not an answer.
      ...(item.askKind === "ship" ? { shipAnswer: true } : { prefill: option }),
    };
    if (item.askKind === "ship" && isShipApproval(option)) {
      const hint =
        item.ship?.path === "direct" || item.shipPath === "direct"
          ? `ships directly to ${item.ship?.targetBranch ?? "target"}, no PR`
          : item.ship?.pr != null
            ? `ships PR #${item.ship.pr.number} into ${item.ship.targetBranch}`
            : "ship this reviewed head";
      const ship = {
        ...base,
        // Always the filled button: what speaks against it only drops the recommendation.
        primary: true,
        recommended: first && ready,
        checking,
      };
      return hold?.over && !checking
        ? { ...ship, label: "Review", run: () => look?.(), disabled: !look, tooltip: hold.reason }
        : {
            ...ship,
            label: SHIP_ANSWER,
            run: (event) => press?.(event),
            tooltip: `Ship — ${hint}`,
          };
    }
    // Every ship ask is stored with Hold. Not to ship is to say what should change, or to put the
    // question away with Dismiss or Remind me later.
    if (item.askKind === "ship" && option === HOLD_ANSWER && ctx.requestChanges)
      return { ...base, ...requestChanges(ctx.requestChanges) };
    const detail = item.optionDetails?.[index] ?? null;
    // A Captain lists its recommendation first.
    return {
      ...base,
      label: option,
      tooltip: `${option}${detail ? ` — ${detail}` : ""}`,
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
