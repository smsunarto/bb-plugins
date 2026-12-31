/**
 * Guided steps: a steps ask as a list. The step under way is open: its
 * Markdown body and the one control it needs, which is a link to open, a Done
 * button, a choice, or a masked box that fills a pending `bb secret request`.
 * Done and a choice open the next step; a step with something left to do
 * elsewhere, such as a page just opened, waits for Next. A step already done
 * opens again on a click. Finish answers the ask once every step is done.
 * Progress is saved on the server, so a reload or another device resumes at
 * the same step.
 *
 * A secret never touches Captain: the box hands its value straight to the
 * one request the server bound to this step (`bb captain ask bind`), through
 * `threads.interactions.respond`, the call bb's form makes. The step shows
 * what the server last read of that request by its id: the box while it is
 * pending, "checking" until that is known, `sent` once bb shows it submitted
 * (by this box or bb's own form), and "cancelled" when it is gone. The
 * secrets plugin writes the file after; the agent that ran the request reads
 * that result. The value lives in the box's local state, cleared once sent
 * and gone on unmount, and a new binding starts with an empty box.
 *
 * The step reads no data of its own: the banner or Overview that shows it
 * passes its crew read down through `StepRequestsProvider`, so a hidden
 * Overview makes no reads.
 */
import { ItemText } from "./item-text.tsx";
import { useBbNavigate, useSdk } from "@get-bb/plugin-sdk/app";
import { CompactButton } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { Input } from "@bb-plugins/ui/input";
import { cn } from "@bb-plugins/ui/utils";
import {
  createContext,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type FormEvent,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from "react";
import type { AskItem, QueueItem } from "../contract/queue.ts";
import { useCaptainMutation } from "./rpc-hooks.ts";
import {
  checkStepLink,
  linkLabel,
  startProgress,
  destination,
  stepBinding,
  stepsComplete,
  type SecretStepState,
  type SecretStepStatus,
  type Step,
  type StepAction,
  type StepBinding,
  type StepOutcome,
  type StepProgress,
} from "../contract/steps.ts";
import {
  BANNER_PRIMARY,
  FOCUS_OUTLINE,
  IN_VIEW,
  TAP,
  TEXT_ACTION_PRESS,
  TOUCH_ROW,
} from "./banner-tokens.ts";
import { markAnswered, sendAnswer } from "./item-controls.tsx";
import { HELD, HeldFill } from "./loading.tsx";
import { SnoozeMenu } from "./snooze.tsx";
import { BANNER_CONTROL, BannerButton } from "./banner-dismiss.tsx";

export type StepsAsk = AskItem & { steps: Step[] };

export function isStepsAsk(item: QueueItem | undefined): item is StepsAsk {
  return item?.kind === "ask" && item.steps !== undefined && item.steps.length > 0;
}

type SecretAction = Extract<StepAction, { kind: "secret" }>;

/** The crew read of the surface showing the steps: each bound secret step's
 * request status (undefined until it lands), whether it failed, and a
 * refetch. The banner and the Overview provide their own, so a step never
 * starts a read the surface did not.
 */
export type StepRequests = {
  secretSteps: readonly SecretStepState[] | undefined;
  failed: boolean;
  refetch: () => void;
};
const StepRequestsContext = createContext<StepRequests>({
  secretSteps: undefined,
  failed: false,
  refetch: () => {},
});
export const StepRequestsProvider = StepRequestsContext.Provider;

/** Builds the `StepRequests` context value from a surface's `crew` and `asks` queries. */
export const useStepRequests = (
  crew: { data?: { secretSteps?: SecretStepState[] }; error: unknown; refetch: () => unknown },
  asks: { refetch: () => unknown },
): StepRequests =>
  useMemo(
    () => ({
      secretSteps: crew.data === undefined ? undefined : (crew.data.secretSteps ?? []),
      failed: crew.error !== null,
      refetch: () => {
        void crew.refetch();
        void asks.refetch();
      },
    }),
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- refetch is stable per query
    [crew.data, crew.error],
  );

/** A path's tail, so a long one still shows where the value goes on a phone. */
const pathTail = (path: string) => (path.length <= 48 ? path : `…${path.slice(-47)}`);

/** The value rules the secrets plugin applies, checked first: a bad value would spend the request. */
const SECRET_VALUE_MAX = 16 * 1024;
function valueProblem(value: string): string | null {
  if (value === "") return "Enter a value.";
  if (/[\r\n]/u.test(value)) return "A secret is one line.";
  if (value.includes("\0")) return "The value holds a NUL character.";
  if (value.length > SECRET_VALUE_MAX) return "The value is over 16 KB.";
  return null;
}

/**
 * The progress the banner shows: the user's own moves while any is on its way, then the last
 * reply until the server's read changes, which wins from there. Without the first part, a slow
 * reply to one step would undo the next one on screen.
 */
function useProgress(item: StepsAsk) {
  const server = item.stepProgress ?? startProgress(item.steps);
  const serverKey = JSON.stringify(server);
  const read = useRef(serverKey);
  useEffect(() => {
    read.current = serverKey;
  });
  const [own, setOwn] = useState<StepProgress | null>(null);
  const [saved, setSaved] = useState<{ over: string; progress: StepProgress } | null>(null);
  const moves = useRef(0);
  const settled = useRef(0);
  return {
    progress: own ?? (saved?.over === serverKey ? saved.progress : server),
    /** Shows `next` at once, and returns what to call with the reply, or with null when refused. */
    move: (next: StepProgress) => {
      const turn = ++moves.current;
      setOwn(next);
      return (reply: StepProgress | null) => {
        // Replies can land out of order: an older one must not take the list back.
        if (reply !== null && turn > settled.current) {
          settled.current = turn;
          setSaved({ over: read.current, progress: reply });
        }
        // The last move's outcome settles them all: the server refuses to skip a step.
        if (turn === moves.current) setOwn(null);
      };
    },
  };
}

const BUTTON = cn(BANNER_CONTROL, "h-8 px-3 max-sm:justify-center");
const PRIMARY = BANNER_PRIMARY;

function StepButton(
  p: ComponentProps<typeof CompactButton> & { primary?: boolean; icon?: string },
) {
  const { primary, icon, className, children, ...rest } = p;
  return (
    <CompactButton
      size="sm"
      data-captain-answer=""
      className={cn(BUTTON, primary && PRIMARY, className)}
      {...rest}
    >
      {icon ? (
        <Icon name={icon} aria-hidden data-icon="inline-start" className="size-3.5!" />
      ) : null}
      {children}
    </CompactButton>
  );
}

/**
 * Keeps what is worked on clear of the buttons that stay in view: the list scrolls what takes the
 * focus, or is typed in, past their height and the fade above them. A phone's keyboard makes the
 * list shorter under a field that has the focus already, so that one is brought back into view.
 */
function useClearOf(buttons: RefObject<HTMLElement | null>, on: boolean) {
  useEffect(() => {
    const row = buttons.current;
    const list = row?.closest<HTMLElement>("[data-captain-body]");
    if (!on || !row || !list || typeof ResizeObserver === "undefined") return;
    const sizes = new ResizeObserver(() => {
      const sticks = getComputedStyle(row).position === "sticky";
      // The fade is 12px, and a list brings the line that is typed into view, not its whole field.
      list.style.scrollPaddingBottom = `${(sticks ? row.offsetHeight : 0) + 16}px`;
      const field = document.activeElement;
      if (field instanceof HTMLInputElement && list.contains(field))
        field.scrollIntoView({ block: "nearest" });
    });
    sizes.observe(row);
    sizes.observe(list);
    return () => {
      sizes.disconnect();
      list.style.scrollPaddingBottom = "";
    };
  }, [buttons, on]);
}

/** A step's mark: done, under way, or still to come. */
const STEP_MARK = {
  done: { icon: "Check", tone: "text-success-foreground", said: "Done" },
  now: { icon: "Circle", tone: "text-foreground", said: "Now" },
  todo: { icon: "Circle", tone: "text-muted-foreground", said: "To do" },
} as const;
/** The answer shown for a finished list until the server's own line comes. */
const FINISHED = "Finished";
const STEP_LINE = "flex min-h-7 w-full min-w-0 items-center gap-3 text-start text-sm";

/**
 * Whether a finger's press can go on to another step or finish, for `useDropSecondPress` on all
 * that moves with the steps: the next one's button comes to where this one was, or what is around
 * the steps does. A mouse may go through them as fast as it likes. Not every browser says what a
 * click was made with.
 */
export const goesToStep = ({ nativeEvent, target }: MouseEvent) =>
  (nativeEvent as PointerEvent).pointerType !== "mouse" &&
  (target as Element).closest(
    "[data-captain-steps] li > button, [data-captain-steps] [data-captain-answer]:not([data-captain-snooze])",
  ) !== null;

/**
 * The list for one steps ask. `later` is the surface's Remind me later, `home` takes focus when
 * the item leaves, and `onError` shows a refusal under the item (never with a secret in it).
 * `onWarning` says that the Captain could not be reached, and `onAnswered` that the server holds
 * the answer.
 */
export function GuidedSteps(props: {
  item: StepsAsk;
  later: (until?: number) => void;
  captainId: string;
  home: HTMLElement | null;
  onError: (message: string | null) => void;
  onWarning?: (message: string) => void;
  onAnswered?: (askId: string, answer: string) => void;
  /**
   * In the banner the buttons under the list stay in view, as other items' answers do: Dismiss last,
   * and under them what came of the last press.
   */
  banner?: { dismiss: ReactNode; feedback: ReactNode };
}) {
  const { item, later, captainId, home, onError, onWarning = onError, onAnswered, banner } = props;
  const { steps } = item;
  const { progress, move: show } = useProgress(item);
  const at = Math.min(progress.at, steps.length - 1);
  const last = at === steps.length - 1;
  const outcomeOf = (index: number) => progress.outcomes[index] ?? null;
  const ready = outcomeOf(at) !== null;
  const complete = stepsComplete(steps, progress);
  /** The first step not done yet: nothing past it opens, so none is skipped. */
  const reach = steps.findIndex((_, index) => outcomeOf(index) === null);
  const move = useCaptainMutation("moveSteps");
  // The server words the real answer, from what each step came to.
  const finish = useCaptainMutation("finishSteps", ({ askId }, cache) =>
    cache.update("asks", { captainId }, markAnswered(askId, FINISHED)),
  );
  // The user's own move takes focus to the opened step's title; a refresh does not.
  const moved = useRef(false);
  const focusTitle = (node: HTMLElement | null) => {
    if (node === null || !moved.current) return;
    moved.current = false;
    node.focus({ preventScroll: true });
  };
  const root = useRef<HTMLElement>(null);
  const onward = useRef<HTMLButtonElement>(null);
  const buttons = useRef<HTMLDivElement>(null);
  useClearOf(buttons, banner !== undefined);

  const save = async (next: { at: number; mark?: { index: number; outcome: StepOutcome } }) => {
    // Show `progress` after `next` at once, as the server will save it.
    const settle = show({
      ...progress,
      at: next.at,
      outcomes: steps.map((_, index) =>
        next.mark?.index === index ? next.mark.outcome : outcomeOf(index),
      ),
    });
    onError(null);
    try {
      const reply = await move.mutate({ askId: item.id, ...next });
      settle(reply.progress);
      return true;
    } catch (error) {
      // Back on the step before, with focus if the refused one had it.
      if (root.current?.contains(document.activeElement)) moved.current = true;
      settle(null);
      onError((error as Error).message);
      return false;
    }
  };
  /**
   * Record the step's outcome, and open the next step when this one is over:
   * an opened page still has something to do on it. The pressed control may go
   * away, so focus moves on with the user rather than falling to the page.
   */
  const mark = (value: StepOutcome) => {
    const next = value.kind === "opened" || last ? at : at + 1;
    moved.current = next !== at;
    const saving = save({ at: next, mark: { index: at, outcome: value } });
    if (next === at) {
      // After the click's render, which may have removed the pressed control.
      window.setTimeout(() => {
        const a = document.activeElement;
        if (!a || a === document.body || !root.current?.contains(a)) onward.current?.focus();
      }, 0);
    }
    return saving;
  };
  const go = (to: number) => {
    moved.current = true;
    void save({ at: to });
  };
  const onFinish = async () => {
    const held = await sendAnswer(
      () => finish.mutate({ askId: item.id }),
      home,
      onError,
      onWarning,
    );
    if (held) onAnswered?.(item.id, FINISHED);
  };
  // Set when a local submit took focus with it; spent once the step is done.
  const refocus = useRef(false);
  useEffect(() => {
    if (!ready || !refocus.current) return;
    refocus.current = false;
    // Only focus the sent form dropped or still holds: never pull it from where the user went since.
    const a = document.activeElement;
    if (
      !a ||
      a === document.body ||
      ((a instanceof HTMLButtonElement || a instanceof HTMLInputElement) &&
        a.disabled &&
        root.current?.contains(a))
    ) {
      onward.current?.focus();
    }
  }, [ready]);

  const doneCount = progress.outcomes.filter((each) => each != null).length;
  return (
    <section
      ref={root}
      aria-label={`${doneCount} of ${steps.length} steps done`}
      data-captain-steps=""
      className="flex min-w-0 flex-col gap-3"
    >
      <ol className="m-0 flex min-w-0 list-none flex-col p-0">
        {steps.map((step, index) => {
          const now = index === at;
          const state = now ? "now" : outcomeOf(index) === null ? "todo" : "done";
          const { icon, tone, said } = STEP_MARK[state];
          const line = (
            <>
              <span aria-hidden className={cn("relative flex shrink-0", tone)}>
                <Icon name={icon} className="size-3.5" />
                {now ? (
                  <span className="absolute inset-0 m-auto size-1 rounded-full bg-current" />
                ) : null}
              </span>
              <span className="sr-only">{said}: </span>
              <span className="min-w-0 truncate">{step.title}</span>
            </>
          );
          return (
            <li
              // oxlint-disable-next-line react/no-array-index-key -- a step's position in the fixed list is its identity.
              key={`step-${index}`}
              data-step={state}
              aria-current={now ? "step" : undefined}
              className="min-w-0"
            >
              {now ? (
                <h3
                  ref={focusTitle}
                  tabIndex={-1}
                  dir="auto"
                  title={step.title}
                  className={cn(STEP_LINE, "m-0 font-medium text-foreground outline-none")}
                >
                  {line}
                </h3>
              ) : state === "done" || index === reach ? (
                <button
                  type="button"
                  dir="auto"
                  title={`Go to: ${step.title}`}
                  className={cn(
                    STEP_LINE,
                    TOUCH_ROW,
                    FOCUS_OUTLINE,
                    "rounded-sm text-muted-foreground hover:text-foreground",
                  )}
                  onClick={() => go(index)}
                >
                  {line}
                </button>
              ) : (
                <p
                  dir="auto"
                  title={step.title}
                  className={cn(STEP_LINE, "m-0 text-muted-foreground")}
                >
                  {line}
                </p>
              )}
              {now ? (
                <div className="flex min-w-0 flex-col gap-2 ps-6.5 pt-0.5 pb-2">
                  {step.body ? (
                    // The body is a paragraph: it wraps, as the one-line rule allows. A step holds
                    // no images, so no Captain owns any in it.
                    <div data-captain-prose="" className="contents">
                      <ItemText
                        captainId=""
                        content={step.body}
                        className="min-h-lh min-w-0 text-sm leading-relaxed text-foreground [&_ol]:my-0 [&_p]:my-0 [&_ul]:my-0"
                      />
                    </div>
                  ) : null}
                  <StepControl
                    ask={item}
                    index={index}
                    action={step.action}
                    outcome={outcomeOf(index)}
                    onMark={mark}
                    onError={onError}
                    onSubmitted={(hadFocus) => {
                      // The pressed Send goes disabled and the browser drops its focus; once the
                      // step is sent, focus moves to Next or Finish.
                      refocus.current = hadFocus;
                    }}
                  />
                  {ready && !last ? (
                    <StepButton
                      ref={onward}
                      primary
                      className="self-start max-sm:w-full"
                      onClick={() => go(at + 1)}
                    >
                      Next
                    </StepButton>
                  ) : null}
                </div>
              ) : null}
            </li>
          );
        })}
      </ol>
      <div ref={buttons} className={cn("flex min-w-0 flex-col gap-2", banner && IN_VIEW)}>
        <div data-captain-step-nav="" className="flex min-w-0 items-center gap-1.5">
          {complete ? (
            <StepButton
              ref={last ? onward : undefined}
              primary={last}
              variant={last ? "default" : "outline"}
              icon="Check"
              onClick={() => void onFinish()}
            >
              Finish
            </StepButton>
          ) : null}
          <SnoozeMenu
            onSnooze={later}
            trigger={
              <StepButton
                variant="ghost"
                tone="muted"
                icon="Clock"
                className={cn(TEXT_ACTION_PRESS, !complete && "-ms-3")}
                aria-label="Remind me later"
                title="Remind me later"
                data-captain-snooze=""
              >
                Later
              </StepButton>
            }
          />
          {banner?.dismiss}
        </div>
        {banner?.feedback}
      </div>
    </section>
  );
}

/** The one control a step needs, and its done state. */
function StepControl(props: {
  ask: StepsAsk;
  index: number;
  action: StepAction;
  outcome: StepOutcome | null;
  onMark: (outcome: StepOutcome) => Promise<boolean>;
  onError: (message: string | null) => void;
  onSubmitted: (hadFocus: boolean) => void;
}) {
  const { ask, index, action, outcome, onMark, onError, onSubmitted } = props;
  switch (action.kind) {
    case "link":
      return <LinkControl action={action} outcome={outcome} onMark={onMark} onError={onError} />;
    case "confirm": {
      const label = action.label ?? "Done";
      return outcome === null ? (
        <div className="flex min-w-0 max-sm:grid max-sm:grid-cols-1">
          <StepButton
            primary
            icon="Check"
            className="max-w-full min-w-0"
            onClick={() => onMark({ kind: "done" })}
          >
            <span className="min-w-0 truncate" title={label}>
              {label}
            </span>
          </StepButton>
        </div>
      ) : (
        <StepNote icon="CircleCheck" done>
          Done
        </StepNote>
      );
    }
    case "choice":
      return (
        // Options wrap whole: a long one takes its own row rather than squeezing beside
        // another, and its label stays on one line, truncated, with the whole in its tooltip.
        <fieldset className="m-0 flex min-w-0 flex-wrap gap-1.5 border-0 p-0">
          <legend className="sr-only">Choose one</legend>
          {action.options.map((option) => {
            const chosen = outcome?.kind === "chose" && outcome.option === option;
            return (
              <StepButton
                key={option}
                aria-pressed={chosen}
                variant={chosen ? "default" : "outline"}
                primary={chosen}
                icon={chosen ? "Check" : undefined}
                className="max-w-full min-w-0 text-left max-sm:grow"
                onClick={() => onMark({ kind: "chose", option })}
              >
                <span className="min-w-0 truncate" title={option}>
                  {option}
                </span>
              </StepButton>
            );
          })}
        </fieldset>
      );
    case "secret":
      return outcome?.kind === "sent" ? (
        <StepNote icon="CircleCheck" done>
          {SENT_TEXT(action)}
        </StepNote>
      ) : (
        <SecretBox
          ask={ask}
          index={index}
          action={action}
          onError={onError}
          onSubmitted={onSubmitted}
        />
      );
  }
}

const SENT_TEXT = (action: SecretAction) =>
  `Handed ${action.name} to its secret request. The agent that ran the request confirms the write to ${pathTail(action.env)}.`;

/** A link step: open the page (checked as the steps file was), or say it is already done. */
function LinkControl(p: {
  action: Extract<StepAction, { kind: "link" }>;
  outcome: StepOutcome | null;
  onMark: (outcome: StepOutcome) => Promise<boolean>;
  onError: (message: string | null) => void;
}) {
  const { action, outcome, onMark, onError } = p;
  const navigate = useBbNavigate();
  // Why the open could not be confirmed, so Done is the user's to press; null until a click.
  const [unconfirmed, setUnconfirmed] = useState<Unconfirmed | null>(null);
  const label = linkLabel(action);
  const check = checkStepLink(action.url);
  const host = check.ok ? check.host : action.url;
  const open = () => {
    if (!check.ok) return onError(`This link cannot open: ${check.reason}.`);
    // Only a page that observably opened marks the step; otherwise the user confirms with Done.
    const opened = openStepPage(check.url, action.bbBrowser === true, navigate);
    setUnconfirmed(opened === "opened" ? null : opened);
    if (opened === "opened" && outcome === null) void onMark({ kind: "opened" });
  };
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5 max-sm:grid max-sm:grid-cols-1">
      <StepButton
        variant={outcome === null ? "default" : "outline"}
        primary={outcome === null}
        icon={action.bbBrowser ? "Globe" : "ExternalLink"}
        className="max-w-full min-w-0"
        aria-description={`Opens ${host}`}
        title={`Opens ${host}${action.bbBrowser ? " through bb" : ""}`}
        onClick={open}
      >
        {/* The host gives way first, so a narrow panel keeps the label whole; the
            label truncates only past the button, less its icon and gap. */}
        <span className="max-w-[calc(100%-1.25rem)] shrink-0 truncate">{label}</span>
        <span className="min-w-0 truncate font-normal opacity-60">{host}</span>
      </StepButton>
      {outcome !== null ? (
        <StepNote icon="CircleCheck" done>
          {outcome.kind === "opened" ? "Opened" : "Done"}
        </StepNote>
      ) : unconfirmed !== null && check.ok ? (
        // The page may not have opened: offer it as a plain link, and Done for the user to confirm.
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-muted-foreground max-sm:grid max-sm:grid-cols-1">
          <output>{UNCONFIRMED_TEXT[unconfirmed]}</output>
          <a
            href={check.url}
            target="_blank"
            rel="noopener noreferrer"
            className={cn(TAP, "min-w-0 truncate text-foreground underline underline-offset-2")}
          >
            {`Open ${host}`}
          </a>
          <StepButton
            variant="outline"
            className={TEXT_ACTION_PRESS}
            onClick={() => void onMark({ kind: "done" })}
          >
            Done
          </StepButton>
        </div>
      ) : (
        <StepButton
          variant="ghost"
          tone="muted"
          className={TEXT_ACTION_PRESS}
          onClick={() => void onMark({ kind: "done" })}
        >
          Already done
        </StepButton>
      )}
    </div>
  );
}

/** Why a link step cannot confirm its page opened: a blocked pop-up, or bb's own route took it. */
type Unconfirmed = "blocked" | "handed";
const UNCONFIRMED_TEXT: Record<Unconfirmed, string> = {
  blocked: "Pop-up blocked.",
  handed: "Opened through bb; press Done once the page is done.",
};

/**
 * Open a step's page and say whether it observably opened: only
 * `window.open` returning the new page counts. bb's route (`bbBrowser`) and a
 * shell that opens links outside the page cannot say, and a blocked pop-up
 * returns null; then the step asks the user to confirm with Done. The new
 * page gets no handle back to bb.
 */
function openStepPage(
  url: string,
  bbBrowser: boolean,
  navigate: { openUrl: (url: string) => boolean },
): "opened" | Unconfirmed {
  if (bbBrowser && navigate.openUrl(url)) return "handed";
  const page = window.open(url, "_blank");
  if (page === null) return "blocked";
  try {
    page.opener = null;
  } catch {
    // A cross-origin page may refuse the write; it was opened all the same.
  }
  return "opened";
}

/** A muted status under a step, with its glyph: sentences, so they wrap. */
const StepNote = (p: { icon: string; done?: boolean; children: string }) => (
  <p
    data-captain-prose=""
    className={cn(
      "m-0 flex min-w-0 items-start text-xs leading-snug text-muted-foreground",
      p.done ? "gap-1" : "gap-1.5",
    )}
  >
    <Icon
      name={p.icon}
      aria-hidden
      className={cn("mt-px size-3.5 shrink-0", p.done && "text-foreground")}
    />
    <span className="min-w-0 wrap-anywhere">{p.children}</span>
  </p>
);

/**
 * A secret step's state from the server, and the masked box while its bound
 * request is pending. The box is keyed by the bound request, so a new
 * binding starts empty; a value is only ever handed to that request.
 * A live binding the read has not covered yet is `checking`, never `sent`.
 */
function SecretBox(props: {
  ask: StepsAsk;
  index: number;
  action: SecretAction;
  onError: (message: string | null) => void;
  /** A value was handed over; `hadFocus` says the form held focus when the user sent it. */
  onSubmitted: (hadFocus: boolean) => void;
}) {
  const { ask, index, action, onError, onSubmitted } = props;
  const { secretSteps, failed, refetch } = useContext(StepRequestsContext);
  const binding = stepBinding(ask.stepProgress ?? null, index);
  const live = binding !== null && binding.cancelled !== true ? binding : null;
  const status: SecretStepStatus =
    live === null
      ? "checking"
      : (secretSteps?.find(
          (each) =>
            each.askId === ask.id && each.step === index && each.interaction === live.interaction,
        )?.status ?? "checking");
  // The request this box handed a value to; until the server reads it, the step says checking.
  const [handed, setHanded] = useState<string | null>(null);
  // The first read is still out: whether there is a value to ask for is not known.
  const unread = secretSteps === undefined && !failed;
  const checking =
    live !== null && !unread && (status === "checking" || handed === live.interaction);
  const retry = useRecheck(checking, `${live?.interaction}:${status}:${handed}`, refetch);
  if (binding === null)
    return (
      <StepNote icon="Lock">
        {`Waiting for the request. Captain or the task's crew runs bb secret request for ${action.name} into ${pathTail(action.env)}, then binds it to this step.`}
      </StepNote>
    );
  if (live === null || status === "cancelled")
    return (
      <StepNote icon="CircleX">
        {`Request cancelled. Captain or the task's crew runs a new bb secret request for ${action.name} and binds it to this step.`}
      </StepNote>
    );
  if (status === "sent")
    return (
      <StepNote icon="CircleCheck" done>
        {SENT_TEXT(action)}
      </StepNote>
    );
  // Checking keeps the same form, disabled, so nothing under it moves.
  return (
    <SecretForm
      key={`${index}:${live.threadId}:${live.interaction}`}
      action={action}
      binding={live}
      checking={checking}
      unread={unread}
      onRetry={retry}
      onHanded={(hadFocus) => {
        setHanded(live.interaction);
        onSubmitted(hadFocus);
        // The server reads the request by id and records sent; read it now.
        refetch();
      }}
      onError={onError}
    />
  );
}

/** How long a visible step waits before each recheck of a request still unresolved: about a minute in all. */
export const RECHECK_MS = [2_000, 5_000, 15_000, 30_000] as const;

/**
 * While `active`, read the step's request again on a bounded backoff, from
 * the start whenever `key` changes. Returns a Retry that reads now and
 * starts the backoff over.
 */
function useRecheck(active: boolean, key: string, refetch: () => void): () => void {
  const latest = useRef(refetch);
  useEffect(() => {
    latest.current = refetch;
  });
  const [round, setRound] = useState(0);
  // `key` and `round` only restart the backoff: a new request or status, or a Retry.
  useEffect(() => {
    if (!active) return;
    let attempt = 0;
    let timer: number | undefined;
    const schedule = () => {
      const delay = RECHECK_MS[attempt++];
      if (delay !== undefined) {
        timer = window.setTimeout(() => {
          latest.current();
          schedule();
        }, delay);
      }
    };
    schedule();
    return () => window.clearTimeout(timer);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- key and round are restart triggers.
  }, [active, key, round]);
  return () => {
    latest.current();
    setRound((current) => current + 1);
  };
}

/** The masked box for the bound request; its value goes to that request and nowhere else. */
function SecretForm(props: {
  action: SecretAction;
  binding: StepBinding;
  /** The request's status is not known yet: the form shows, disabled, with Retry. */
  checking: boolean;
  /** Nothing is known of the request: the form's place is kept. */
  unread: boolean;
  onRetry: () => void;
  /** The value was handed over; `hadFocus` says the form held focus at submit. */
  onHanded: (hadFocus: boolean) => void;
  onError: (message: string | null) => void;
}) {
  const { action, binding, checking, unread, onRetry, onHanded, onError } = props;
  const sdk = useSdk();
  const formId = useId();
  const [value, setValue] = useState("");
  const [shown, setShown] = useState(false);
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    // Read before Send goes disabled: Chrome then drops focus to the page.
    const hadFocus = event.currentTarget.contains(document.activeElement);
    const refused = valueProblem(value);
    setProblem(refused);
    if (refused !== null) return;
    setSending(true);
    onError(null);
    try {
      await sdk.threads.interactions.respond({
        threadId: binding.threadId,
        interactionId: binding.interaction,
        value: { values: { [action.name]: value } },
      });
      setValue("");
      onHanded(hadFocus);
      setProblem(null);
    } catch {
      // The error may echo the request; say only that it failed.
      setProblem(
        "The secret request did not take it. It may have expired; ask Captain to run a new one and bind it.",
      );
    } finally {
      setSending(false);
    }
  };
  const disabled = sending || checking || unread;
  const fill = <HeldFill held={unread} />;
  const place = unread && HELD;
  const where = destination(binding) || pathTail(action.env);
  return (
    <form
      onSubmit={(event) => void submit(event)}
      data-captain-secret-step=""
      className="flex min-w-0 flex-col gap-1.5"
      autoComplete="off"
    >
      <div data-captain-secret-actions="" className="flex min-w-0 items-center gap-1.5">
        <div aria-hidden={unread} className={cn("relative flex w-full max-w-88 min-w-0", place)}>
          {fill}
          <Input
            type={shown ? "text" : "password"}
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            data-1p-ignore=""
            data-lpignore="true"
            value={value}
            disabled={disabled}
            aria-label={action.name}
            aria-invalid={problem !== null}
            aria-describedby={`${formId}-note`}
            onChange={(event) => {
              setProblem(null);
              setValue(event.target.value);
            }}
            className={cn(TAP, "h-8 min-w-0 flex-1 pe-9 font-mono text-xs max-md:pe-11")}
          />
          <BannerButton
            action
            size="sm"
            tone="muted"
            aria-pressed={shown}
            disabled={unread}
            aria-label={shown ? "Hide value" : "Show value"}
            className="absolute inset-y-0 end-0 h-full w-8 px-0"
            onClick={() => setShown((current) => !current)}
          >
            <Icon name={shown ? "EyeOff" : "Eye"} aria-hidden className="size-3.5!" />
          </BannerButton>
        </div>
        {/* One button either way, so checking moves nothing. */}
        <StepButton
          type={checking ? "button" : "submit"}
          primary={!checking}
          variant={checking ? "outline" : "default"}
          className={cn("shrink-0", place)}
          aria-hidden={unread}
          disabled={sending || unread}
          onClick={checking ? onRetry : undefined}
        >
          {fill}
          {sending ? "Sending…" : checking ? "Retry" : "Send"}
        </StepButton>
      </div>
      <output
        id={`${formId}-note`}
        data-captain-secret-destination=""
        data-captain-prose=""
        className={cn(
          "block min-w-0 text-xs leading-snug wrap-anywhere",
          problem === null ? "text-muted-foreground" : "text-destructive-text",
        )}
      >
        {problem ??
          (checking ? (
            "Checking the secret request…"
          ) : (
            <span aria-hidden={unread} className={cn("inline-block", place)}>
              {fill}
              {`${action.name} goes to ${where}. Captain never sees it.`}
            </span>
          ))}
      </output>
    </form>
  );
}
