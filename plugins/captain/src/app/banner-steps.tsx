/**
 * Guided steps: a steps ask walked one step at a time in the banner. Each
 * step shows its title, its Markdown body and the one control it needs: a
 * link to open, a Done button, a choice, or a masked box that fills a pending
 * `bb secret request`. Next unlocks once the step is done; the last step's
 * Finish answers the ask. Progress is saved on the server, so a reload or
 * another device resumes at the same step.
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
import {
  Markdown,
  experimental_useRpcMutation as useRpcMutation,
  useBbNavigate,
  useSdk,
} from "@get-bb/plugin-sdk/app";
import { CompactButton } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { Input } from "@bb-plugins/ui/input";
import { surface } from "@bb-plugins/ui/surface";
import { cn } from "@bb-plugins/ui/utils";
import {
  createContext,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type RefObject,
} from "react";
import type { AskItem, QueueItem } from "../contract/queue.ts";
import { captainContract } from "../contract/rpc.ts";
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
import { TAP, TEXT_ACTION_PRESS } from "./banner-tokens.ts";
import { SnoozeMenu } from "./snooze.tsx";
import { DismissButton } from "./banner-dismiss.tsx";

export type StepsAsk = AskItem & { steps: Step[] };

export function isStepsAsk(item: QueueItem | undefined): item is StepsAsk {
  return item?.kind === "ask" && item.steps !== undefined && item.steps.length > 0;
}

type SecretAction = Extract<StepAction, { kind: "secret" }>;

/**
 * The crew read of the surface showing the steps: each bound secret step's
 * request status (undefined until it lands), whether it failed, and a
 * refetch. The banner and the Overview provide their own, so a step never
 * starts a read the surface did not.
 */
export type StepRequests = {
  secretSteps: readonly SecretStepState[] | undefined;
  failed: boolean;
  refetch: () => void;
};
const NO_REQUESTS: StepRequests = { secretSteps: undefined, failed: false, refetch: () => {} };
const StepRequestsContext = createContext<StepRequests>(NO_REQUESTS);
export const StepRequestsProvider = StepRequestsContext.Provider;

/** Builds the `StepRequests` context value from a surface's `crew` and `asks` queries. */
export function useStepRequests(
  crew: { data?: { secretSteps?: SecretStepState[] }; error: unknown; refetch: () => unknown },
  asks: { refetch: () => unknown },
): StepRequests {
  return useMemo<StepRequests>(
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
}

/**
 * What a secret step shows: no binding yet, a cancelled one, or a live one
 * with the server's last word on it. A live binding the read has not
 * covered yet is `checking`, never `sent`.
 */
type SecretView =
  | { kind: "unbound" }
  | { kind: "cancelled" }
  | { kind: "bound"; binding: StepBinding; status: SecretStepStatus };

function useSecretView(ask: StepsAsk, index: number): SecretView & { refetch: () => void } {
  const { secretSteps, refetch } = useContext(StepRequestsContext);
  const binding = stepBinding(ask.stepProgress ?? null, index);
  if (binding === null) return { kind: "unbound", refetch };
  if (binding.cancelled === true) return { kind: "cancelled", refetch };
  const read = secretSteps?.find(
    (each) =>
      each.askId === ask.id && each.step === index && each.interaction === binding.interaction,
  );
  return { kind: "bound", binding, status: read?.status ?? "checking", refetch };
}

/** A path's tail, so a long one still shows where the value goes on a phone. */
function pathTail(path: string): string {
  const MAX = 48;
  return path.length <= MAX ? path : `…${path.slice(-(MAX - 1))}`;
}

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
 * The progress the banner shows: the last move it made, until the server's
 * read changes, which then wins. `saved` is the last progress a move's reply
 * returned, which a failed move rolls back to.
 */
function useProgress(item: StepsAsk) {
  const server = item.stepProgress ?? startProgress(item.steps);
  const serverKey = JSON.stringify(server);
  const [local, setLocalState] = useState<{ progress: StepProgress; over: string } | null>(null);
  const [saved, setSavedState] = useState<{ progress: StepProgress; over: string } | null>(null);
  const setLocal = (progress: StepProgress | null) =>
    setLocalState(progress === null ? null : { progress, over: serverKey });
  const setSaved = (progress: StepProgress) => setSavedState({ progress, over: serverKey });
  const last = saved?.over === serverKey ? saved.progress : null;
  return {
    progress: local?.over === serverKey ? local.progress : (last ?? server),
    setLocal,
    setSaved,
    rollback: () => setLocal(last),
  };
}

type Move = { at: number; mark?: { index: number; outcome: StepOutcome } };

/** `progress` after `move`, as the server will save it, for the banner to show at once. */
function applyMove(steps: readonly Step[], progress: StepProgress, move: Move): StepProgress {
  const outcomes = steps.map((_, index) =>
    move.mark?.index === index ? move.mark.outcome : (progress.outcomes[index] ?? null),
  );
  return { ...progress, at: move.at, outcomes };
}

const STEP_ROW = "col-start-2 flex min-w-0 flex-col gap-2 max-sm:col-span-2 max-sm:col-start-1";
const BUTTON = cn(TAP, surface.bannerHover, "max-sm:justify-center");
const PRIMARY =
  "bg-(--foreground) text-background focus-visible:outline-2 focus-visible:outline-offset-1! focus-visible:outline-(--foreground) focus-visible:outline-solid";

/**
 * The stepper for one steps ask. `later` is the banner's Remind me later and
 * `onDismiss` its Dismiss (none in the Overview); `onError` shows a refusal
 * under the item (never with a secret in it).
 */
export function GuidedSteps({
  item,
  later,
  onDismiss,
  onError,
}: {
  item: StepsAsk;
  later: (until?: number) => void;
  onDismiss?: () => void;
  onError: (message: string | null) => void;
}) {
  const id = useId();
  const { steps } = item;
  const { progress, setLocal, setSaved, rollback } = useProgress(item);
  const at = Math.min(progress.at, steps.length - 1);
  const step = steps[at] as Step;
  const outcome = progress.outcomes[at] ?? null;
  const last = at === steps.length - 1;
  const move = useRpcMutation({ contract: captainContract, method: "moveSteps" });
  const finish = useRpcMutation({ contract: captainContract, method: "finishSteps" });
  const [busy, setBusy] = useState<"move" | "finish" | null>(null);
  // Which way the last move went, so the step slides in from where it came.
  const [direction, setDirection] = useState<"forward" | "back">("forward");
  // A move by Back or Next takes focus to the new step's title; a first render does not.
  const moved = useRef(false);
  const focusTitle = (node: HTMLHeadingElement | null) => {
    if (node === null || !moved.current) return;
    moved.current = false;
    node.focus({ preventScroll: true });
  };

  const root = useRef<HTMLElement>(null);
  const nextButton = useRef<HTMLButtonElement>(null);
  const save = async (next: Move) => {
    setLocal(applyMove(steps, progress, next));
    onError(null);
    try {
      const reply = await move.mutate({ askId: item.id, ...next });
      setSaved(reply.progress);
      setLocal(reply.progress);
      return true;
    } catch (error) {
      rollback();
      onError((error as Error).message);
      return false;
    }
  };
  /**
   * Record the step's outcome. The control the user pressed may go away with
   * it (Done becomes a done line), so focus moves on to Next or Finish rather
   * than falling to the page.
   */
  const mark = (value: StepOutcome) => {
    const saving = save({ at, mark: { index: at, outcome: value } });
    // After the click's render, which may have removed the pressed control.
    window.setTimeout(() => {
      const active = document.activeElement;
      if (active === null || active === document.body || !root.current?.contains(active)) {
        nextButton.current?.focus();
      }
    }, 0);
    return saving;
  };
  const go = (to: number) => {
    setDirection(to < at ? "back" : "forward");
    moved.current = true;
    setBusy("move");
    void save({ at: to }).finally(() => setBusy(null));
  };
  const done = (from: StepProgress) => stepsComplete(steps, from);
  const onFinish = async () => {
    setBusy("finish");
    onError(null);
    try {
      await finish.mutate({ askId: item.id });
    } catch (error) {
      onError((error as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const ready = outcome !== null;
  // Set when a local submit took focus with it; spent once the step is done.
  const refocus = useRef(false);
  useEffect(() => {
    if (!ready || !refocus.current) return;
    refocus.current = false;
    // Only focus the sent form dropped or still holds: never pull it from where the user went since.
    const active = document.activeElement;
    const dropped = active === null || active === document.body;
    const stuck =
      (active instanceof HTMLButtonElement || active instanceof HTMLInputElement) &&
      active.disabled &&
      root.current?.contains(active) === true;
    if (dropped || stuck) nextButton.current?.focus();
  }, [ready]);

  return (
    <section
      ref={root}
      aria-labelledby={`${id}-title`}
      data-captain-steps=""
      className={cn(STEP_ROW, "gap-2.5")}
    >
      <StepMeter steps={steps} progress={progress} at={at} />
      <div
        key={at}
        data-step-direction={direction}
        className={cn(
          // Reserved height: short steps keep the card still as you move through.
          "flex min-h-16 min-w-0 flex-col gap-1.5 transition-[opacity,translate] duration-200 ease-out starting:opacity-0 motion-reduce:transition-opacity motion-reduce:starting:translate-x-0",
          direction === "forward" ? "starting:translate-x-2" : "starting:-translate-x-2",
        )}
      >
        <h3
          id={`${id}-title`}
          ref={focusTitle}
          tabIndex={-1}
          dir="auto"
          title={step.title}
          className="m-0 truncate text-xs leading-snug font-medium text-foreground outline-none"
        >
          {step.title}
        </h3>
        {/* bb's Markdown fills in after mount: `min-h-lh` keeps a line so the reveal measures it. */}
        {step.body ? (
          // The body is a paragraph: it wraps, as the one-line rule allows.
          <div data-captain-prose="" className="contents">
            <Markdown
              content={step.body}
              className="min-h-lh min-w-0 text-xs leading-snug text-muted-foreground [--foreground:var(--muted-foreground)] [&_p]:my-0 [&_ol]:my-0 [&_ul]:my-0"
            />
          </div>
        ) : null}
        <StepControl
          key={at}
          ask={item}
          index={at}
          action={step.action}
          outcome={outcome}
          onMark={mark}
          onError={onError}
          onSubmitted={(hadFocus) => {
            // The pressed Send goes disabled and the browser drops its focus; once the step
            // is sent, focus moves to Next or Finish.
            refocus.current = hadFocus;
          }}
        />
      </div>
      <StepNav
        nextRef={nextButton}
        canBack={at > 0 && busy === null}
        next={
          last
            ? {
                label: busy === "finish" ? "Finishing…" : "Finish",
                icon: "Check",
                lit: ready,
                enabled: done(progress) && busy === null,
                locked: "Unlocks once every step is done",
                run: () => void onFinish(),
              }
            : {
                label: "Next",
                icon: "ChevronRight",
                lit: ready,
                enabled: ready && busy === null,
                locked: "Unlocks once this step is done",
                run: () => go(at + 1),
              }
        }
        onBack={() => go(at - 1)}
        later={later}
        onDismiss={onDismiss}
      />
    </section>
  );
}

/** "Step 2 of 4" and one segment per step: the current one solid, done ones dimmer. */
function StepMeter({
  steps,
  progress,
  at,
}: {
  steps: readonly Step[];
  progress: StepProgress;
  at: number;
}) {
  const doneCount = progress.outcomes.filter((each) => each != null).length;
  return (
    <div className="flex min-w-0 items-center gap-2">
      <span className="shrink-0 text-2xs font-medium text-muted-foreground tabular-nums">
        Step {at + 1} of {steps.length}
        <span className="sr-only">, {doneCount} done</span>
      </span>
      <div aria-hidden className="flex min-w-0 flex-1 items-center gap-0.5">
        {steps
          .map((each, index) => ({ each, index, id: `step-${index}` }))
          .map(({ each, index, id }) => {
            const state =
              index === at ? "current" : progress.outcomes[index] != null ? "done" : "todo";
            return (
              <span
                key={id}
                title={each.title}
                data-step-segment={state}
                className={cn(
                  "h-1 min-w-1 flex-1 rounded-full transition-colors duration-200 motion-reduce:transition-none",
                  SEGMENT[state],
                )}
              />
            );
          })}
      </div>
    </div>
  );
}

const SEGMENT = { current: "bg-foreground", done: "bg-foreground/45", todo: "bg-border" } as const;

type NavAction = {
  label: string;
  icon: string;
  /** The step is done, so Next or Finish is the primary button. */
  lit: boolean;
  enabled: boolean;
  /** Why it is locked, read to a screen reader. */
  locked: string;
  run: () => void;
};

/** Back, Next or Finish, then Remind me later and Dismiss. */
function StepNav({
  nextRef,
  canBack,
  next,
  onBack,
  later,
  onDismiss,
}: {
  nextRef: RefObject<HTMLButtonElement | null>;
  canBack: boolean;
  next: NavAction;
  onBack: () => void;
  later: (until?: number) => void;
  onDismiss: (() => void) | undefined;
}) {
  return (
    <div
      data-captain-step-nav=""
      className="flex min-w-0 flex-wrap items-center gap-1.5 max-sm:grid max-sm:grid-cols-2"
    >
      <CompactButton
        type="button"
        size="sm"
        variant="outline"
        className={cn(BUTTON, TEXT_ACTION_PRESS)}
        disabled={!canBack}
        onClick={onBack}
      >
        <Icon name="ChevronLeft" aria-hidden data-icon="inline-start" className="size-3.5!" />
        Back
      </CompactButton>
      <CompactButton
        ref={nextRef}
        type="button"
        size="sm"
        variant={next.lit ? "default" : "outline"}
        className={cn(BUTTON, next.lit && PRIMARY)}
        disabled={!next.enabled}
        aria-description={next.lit ? undefined : next.locked}
        onClick={next.run}
      >
        {next.label}
        <Icon name={next.icon} aria-hidden data-icon="inline-end" className="size-3.5!" />
      </CompactButton>
      <SnoozeMenu
        onSnooze={later}
        trigger={
          <CompactButton
            type="button"
            size="sm"
            variant="ghost"
            tone="muted"
            className={cn(
              BUTTON,
              TEXT_ACTION_PRESS,
              "ml-auto shrink-0 whitespace-nowrap max-sm:ml-0",
              onDismiss === undefined && "max-sm:col-span-full",
            )}
            aria-keyshortcuts="L"
            title="Remind me later — pick when it comes back (L: in 1 hour)"
            data-captain-snooze=""
          >
            <Icon name="Clock" aria-hidden data-icon="inline-start" className="size-3.5!" />
            <span>Remind me later</span>
          </CompactButton>
        }
      />
      {onDismiss === undefined ? null : <DismissButton onDismiss={onDismiss} />}
    </div>
  );
}

/** The one control a step needs, and its done state. */
function StepControl({
  ask,
  index,
  action,
  outcome,
  onMark,
  onError,
  onSubmitted,
}: {
  ask: StepsAsk;
  index: number;
  action: StepAction;
  outcome: StepOutcome | null;
  onMark: (outcome: StepOutcome) => Promise<boolean>;
  onError: (message: string | null) => void;
  /** A value was handed over; `hadFocus` says the form held focus when the user sent it. */
  onSubmitted: (hadFocus: boolean) => void;
}) {
  switch (action.kind) {
    case "link":
      return <LinkControl action={action} outcome={outcome} onMark={onMark} onError={onError} />;
    case "confirm": {
      const label = action.label ?? "Done";
      return outcome === null ? (
        <div className="flex min-w-0 max-sm:grid max-sm:grid-cols-1">
          <CompactButton
            type="button"
            size="sm"
            className={cn(BUTTON, PRIMARY, "max-w-full min-w-0")}
            onClick={() => onMark({ kind: "done" })}
          >
            <Icon name="Check" aria-hidden data-icon="inline-start" className="size-3.5!" />
            <span className="min-w-0 truncate" title={label}>
              {label}
            </span>
          </CompactButton>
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
              <CompactButton
                key={option}
                type="button"
                size="sm"
                aria-pressed={chosen}
                variant={chosen ? "default" : "outline"}
                className={cn(
                  BUTTON,
                  chosen && PRIMARY,
                  "h-auto min-h-7 max-w-full min-w-0 py-1 text-left max-sm:grow",
                )}
                onClick={() => onMark({ kind: "chose", option })}
              >
                {chosen ? (
                  <Icon name="Check" aria-hidden data-icon="inline-start" className="size-3.5!" />
                ) : null}
                <span className="min-w-0 truncate" title={option}>
                  {option}
                </span>
              </CompactButton>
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
function LinkControl({
  action,
  outcome,
  onMark,
  onError,
}: {
  action: Extract<StepAction, { kind: "link" }>;
  outcome: StepOutcome | null;
  onMark: (outcome: StepOutcome) => Promise<boolean>;
  onError: (message: string | null) => void;
}) {
  const navigate = useBbNavigate();
  // Why the open could not be confirmed, so Done is the user's to press; null until a click.
  const [unconfirmed, setUnconfirmed] = useState<Unconfirmed | null>(null);
  const label = linkLabel(action);
  const check = checkStepLink(action.url);
  const host = check.ok ? check.host : action.url;
  const open = () => {
    if (!check.ok) {
      onError(`This link cannot open: ${check.reason}.`);
      return;
    }
    // Only a page that observably opened marks the step; otherwise the user confirms with Done.
    const opened = openStepPage(check.url, action.bbBrowser === true, navigate);
    setUnconfirmed(opened === "opened" ? null : opened);
    if (opened === "opened" && outcome === null) void onMark({ kind: "opened" });
  };
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5 max-sm:grid max-sm:grid-cols-1">
      <CompactButton
        type="button"
        size="sm"
        variant={outcome === null ? "default" : "outline"}
        className={cn(BUTTON, outcome === null && PRIMARY, "max-w-full min-w-0")}
        aria-description={`Opens ${host}`}
        title={`Opens ${host}${action.bbBrowser ? " through bb" : ""}`}
        onClick={open}
      >
        <Icon
          name={action.bbBrowser ? "Globe" : "ExternalLink"}
          aria-hidden
          data-icon="inline-start"
          className="size-3.5!"
        />
        {/* The host gives way first, so a narrow panel keeps the label whole; the
            label truncates only past the button, less its icon and gap. */}
        <span className="max-w-[calc(100%-1.25rem)] shrink-0 truncate">{label}</span>
        <span className="min-w-0 truncate font-normal opacity-60">{host}</span>
      </CompactButton>
      {outcome !== null ? (
        <StepNote icon="CircleCheck" done>
          {outcome.kind === "opened" ? "Opened" : "Done"}
        </StepNote>
      ) : unconfirmed !== null && check.ok ? (
        <ConfirmOpen
          why={unconfirmed}
          url={check.url}
          host={host}
          onDone={() => void onMark({ kind: "done" })}
        />
      ) : (
        <CompactButton
          type="button"
          size="sm"
          variant="ghost"
          tone="muted"
          className={cn(BUTTON, TEXT_ACTION_PRESS)}
          onClick={() => void onMark({ kind: "done" })}
        >
          Already done
        </CompactButton>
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

/** The page may not have opened: offer it as a plain link, and Done for the user to confirm. */
function ConfirmOpen({
  why,
  url,
  host,
  onDone,
}: {
  why: Unconfirmed;
  url: string;
  host: string;
  onDone: () => void;
}) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-muted-foreground max-sm:grid max-sm:grid-cols-1">
      <output>{UNCONFIRMED_TEXT[why]}</output>
      <a
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        className={cn(TAP, "min-w-0 truncate text-foreground underline underline-offset-2")}
      >
        {`Open ${host}`}
      </a>
      <CompactButton
        type="button"
        size="sm"
        variant="outline"
        className={cn(BUTTON, TEXT_ACTION_PRESS)}
        onClick={onDone}
      >
        Done
      </CompactButton>
    </div>
  );
}

/** What a secret step says when it has no box to show. */
const SECRET_NOTE = {
  unbound: (action: SecretAction) =>
    `Waiting for the request. Captain or the task's crew runs bb secret request for ${action.name} into ${pathTail(action.env)}, then binds it to this step.`,
  cancelled: (action: SecretAction) =>
    `Request cancelled. Captain or the task's crew runs a new bb secret request for ${action.name} and binds it to this step.`,
  checking: () => "Checking the secret request…",
} as const;

/** A muted status under a step, with its glyph: sentences, so they wrap. */
function StepNote({
  icon,
  done = false,
  children,
}: {
  icon: string;
  done?: boolean;
  children: string;
}) {
  return (
    <p
      data-captain-prose=""
      className={cn(
        "m-0 flex min-w-0 items-start text-xs leading-snug text-muted-foreground",
        done ? "gap-1" : "gap-1.5",
      )}
    >
      <Icon
        name={icon}
        aria-hidden
        className={cn("mt-px size-3.5 shrink-0", done && "text-foreground")}
      />
      <span className="min-w-0 wrap-anywhere">{children}</span>
    </p>
  );
}

/**
 * A secret step's state from the server, and the masked box while its bound
 * request is pending. The box is keyed by the bound request, so a new
 * binding starts empty; a value is only ever handed to that request.
 */
function SecretBox({
  ask,
  index,
  action,
  onError,
  onSubmitted,
}: {
  ask: StepsAsk;
  index: number;
  action: SecretAction;
  onError: (message: string | null) => void;
  /** This box handed its value over; the stepper moves focus on once the step is sent. */
  /** A value was handed over; `hadFocus` says the form held focus when the user sent it. */
  onSubmitted: (hadFocus: boolean) => void;
}) {
  const view = useSecretView(ask, index);
  // The request this box handed a value to; until the server reads it, the step says checking.
  const [handed, setHanded] = useState<string | null>(null);
  const bound = view.kind === "bound" ? view : null;
  const checking =
    bound !== null && (bound.status === "checking" || handed === bound.binding.interaction);
  const retry = useRecheck(
    checking,
    `${bound?.binding.interaction}:${bound?.status}:${handed}`,
    view.refetch,
  );
  if (view.kind === "unbound")
    return <StepNote icon="Lock">{SECRET_NOTE.unbound(action)}</StepNote>;
  if (view.kind === "cancelled" || bound?.status === "cancelled") {
    return <StepNote icon="CircleX">{SECRET_NOTE.cancelled(action)}</StepNote>;
  }
  if (bound === null) return null;
  if (bound.status === "sent")
    return (
      <StepNote icon="CircleCheck" done>
        {SENT_TEXT(action)}
      </StepNote>
    );
  // Checking keeps the same form, disabled, so the card holds its height and Back and Finish stay put.
  return (
    <SecretForm
      key={`${index}:${bound.binding.threadId}:${bound.binding.interaction}`}
      action={action}
      binding={bound.binding}
      checking={checking}
      onRetry={retry}
      onHanded={(hadFocus) => {
        setHanded(bound.binding.interaction);
        onSubmitted(hadFocus);
        // The server reads the request by id and records sent; read it now.
        view.refetch();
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
      const delay = RECHECK_MS[attempt];
      if (delay === undefined) return;
      timer = window.setTimeout(() => {
        attempt += 1;
        latest.current();
        schedule();
      }, delay);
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
function SecretForm({
  action,
  binding,
  checking,
  onRetry,
  onHanded,
  onError,
}: {
  action: SecretAction;
  binding: StepBinding;
  /** The request's status is not known yet: the form shows, disabled, with Retry. */
  checking: boolean;
  onRetry: () => void;
  /** The value was handed over; `hadFocus` says the form held focus at submit. */
  onHanded: (hadFocus: boolean) => void;
  onError: (message: string | null) => void;
}) {
  const sdk = useSdk();
  const formId = useId();
  const [value, setValue] = useState("");
  const [shown, setShown] = useState(false);
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const send = async (hadFocus: boolean) => {
    try {
      await sdk.threads.interactions.respond({
        threadId: binding.threadId,
        interactionId: binding.interaction,
        value: { values: { [action.name]: value } },
      });
    } catch {
      // The error may echo the request; say only that it failed.
      return "The secret request did not take it. It may have expired; ask Captain to run a new one and bind it.";
    }
    setValue("");
    onHanded(hadFocus);
    return null;
  };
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
      setProblem(await send(hadFocus));
    } finally {
      setSending(false);
    }
  };
  const disabled = sending || checking;
  const where = destination(binding) || pathTail(action.env);
  return (
    <form
      onSubmit={(event) => void submit(event)}
      data-captain-secret-step=""
      className="flex min-w-0 flex-col gap-1.5"
      autoComplete="off"
    >
      <label htmlFor={`${formId}-value`} className="text-2xs font-medium text-muted-foreground">
        {action.name}
      </label>
      <div className="flex min-w-0 items-center gap-1.5 max-sm:grid max-sm:grid-cols-[minmax(0,1fr)_auto]">
        <Input
          id={`${formId}-value`}
          type={shown ? "text" : "password"}
          autoComplete="off"
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          data-1p-ignore=""
          data-lpignore="true"
          value={value}
          disabled={disabled}
          aria-invalid={problem !== null}
          aria-describedby={`${formId}-note`}
          onChange={(event) => setValue(event.target.value)}
          className={cn(TAP, "h-7 min-w-0 flex-1 font-mono text-xs")}
        />
        <CompactButton
          type="button"
          size="sm"
          variant="ghost"
          tone="muted"
          aria-pressed={shown}
          aria-label={shown ? "Hide value" : "Show value"}
          className={cn(TAP, surface.bannerHover, "shrink-0 px-1.5")}
          onClick={() => setShown((current) => !current)}
        >
          <Icon name={shown ? "EyeOff" : "Eye"} aria-hidden className="size-3.5!" />
        </CompactButton>
      </div>
      <p
        id={`${formId}-note`}
        data-captain-secret-destination=""
        data-captain-prose=""
        className="m-0 min-w-0 text-2xs leading-snug wrap-anywhere text-muted-foreground"
      >
        {`Goes to ${where}. Captain never sees it.`}
      </p>
      {/* Send and Retry share one row at every width, so checking adds no line and
          Back and Finish below stay put. */}
      <div
        data-captain-secret-actions=""
        className="flex min-w-0 flex-wrap items-center gap-1.5 max-sm:grid max-sm:grid-cols-[minmax(0,1fr)_auto]"
      >
        <CompactButton
          type="submit"
          size="sm"
          className={cn(BUTTON, PRIMARY, "min-w-0")}
          disabled={disabled}
        >
          <Icon name="Lock" aria-hidden data-icon="inline-start" className="size-3.5!" />
          <span className="min-w-0 truncate">
            {sending ? "Sending…" : checking ? "Checking…" : "Send to secret request"}
          </span>
        </CompactButton>
        {checking ? (
          <>
            <output className="sr-only">{SECRET_NOTE.checking()}</output>
            <CompactButton
              type="button"
              size="sm"
              variant="ghost"
              tone="muted"
              className={cn(BUTTON, TEXT_ACTION_PRESS)}
              onClick={onRetry}
            >
              Retry
            </CompactButton>
          </>
        ) : problem === null ? null : (
          <span className="min-w-0 text-2xs text-destructive max-sm:col-span-2">{problem}</span>
        )}
      </div>
    </form>
  );
}
