/**
 * The Overview's Routines section: each routine as a row with its schedule in
 * words and a switch, opening to its instruction, last runs and actions, and
 * the inline form that creates or edits one. The section's read lives in
 * `overview.tsx`; this file renders it and owns the writes.
 */
import { experimental_Icon as Icon } from "@get-bb/plugin-sdk/app";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type FocusEvent,
  type ReactNode,
  type RefObject,
  type SyntheticEvent,
} from "react";
import {
  cronProblem,
  describeCron,
  describeSchedule,
  ROUTINE_INSTRUCTION_MAX,
  ROUTINE_NAME_MAX,
  validTimezone,
  type RoutineAction,
  type RoutineRun,
  type RoutineView,
} from "../contract/routines.ts";
import { localDateTimeValue } from "../contract/snooze.ts";
import type { RoutineDraft, RoutinePreset, RoutineRow } from "../contract/rpc.ts";
import { ErrorAlert, StillSkeleton, TapButton } from "./banner-dismiss.tsx";
import { TAP, TOUCH_ROW as OPTION } from "./banner-tokens.ts";
import { createKeyedStore, NO_INPUT } from "./collapsed-storage.ts";
import { useCaptainMutation, useCaptainQuery } from "./rpc-hooks.ts";
import { Alert, AlertDescription } from "@bb-plugins/ui/alert";
import { Card, CardContent } from "@bb-plugins/ui/card";
import { FieldDescription, FieldLabel, Field as KitField } from "@bb-plugins/ui/field";
import { Input } from "@bb-plugins/ui/input";
import { Item } from "@bb-plugins/ui/item";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@bb-plugins/ui/select";
import { Switch } from "@bb-plugins/ui/switch";
import { Textarea } from "@bb-plugins/ui/textarea";
import { cn } from "@bb-plugins/ui/utils";

export type RoutinesListing = { routines: RoutineRow[]; serverTimezone: string };

/** Schedules the form offers by name; anything else is a custom cron. */
const PRESET_CRONS = ["0 9 * * 1-5", "0 9 * * *", "0 10 * * 1", "0 16 * * 5", "0 * * * *"];
const CUSTOM = "custom";
const ONCE = "once";
const SCHEDULE_OPTIONS: readonly (readonly [string, string])[] = [
  ...PRESET_CRONS.map((cron) => [cron, describeCron(cron)] as const),
  [CUSTOM, "Custom cron…"],
  [ONCE, "Once, at a time…"],
];

/** A form field, by the name its focus is kept under. */
type Field = "name" | "instruction" | "preset" | "cron" | "timezone" | "at";

/** What the form holds while it is open: text as typed, not yet parsed. */
type Draft = {
  /** Tells drafts apart, so a save that finishes late lands only on its own draft. */
  key: number;
  /** Null for a new routine. */
  routineId: string | null;
  /** The routine's `updatedAt` this edit opened from; null for a new routine. */
  updatedAt: number | null;
  name: string;
  instruction: string;
  /** A preset cron, `custom` or `once`. */
  preset: string;
  cron: string;
  timezone: string;
  /** A `datetime-local` value in the browser's zone. */
  at: string;
  /**
   * The stored one-shot time, to the millisecond. `at` drops the seconds, so
   * the stored time is sent back unchanged until the date field is edited.
   */
  atMs: number | null;
  /** The draft owns its save lock across section remounts. */
  saving?: boolean;
  /** Why the last save of this draft was refused, kept with it through a remount. */
  refusal: readonly string[];
  /** The last save was refused because the routine changed elsewhere. */
  stale: boolean;
};

/**
 * One Captain's Routines list state: the open row, a pending delete
 * confirmation, each row's last failed action and Test requests. Kept outside
 * the components: bb remounts a panel tab when its width crosses a
 * breakpoint, and none of this may reset under the user.
 */
type RoutineTest = {
  runId: string;
  outcome: RoutineRun | null;
};

type RoutinesUi = {
  open: string | null;
  confirm: string | null;
  /** The last failed action per routine, so a row restored after a failed delete shows it. */
  errors: Readonly<Record<string, string>>;
  /** The most recent Test this client requested for each routine. */
  tests: Readonly<Record<string, RoutineTest>>;
};
const CLOSED: RoutinesUi = { open: null, confirm: null, errors: {}, tests: {} };
const uiStore = createKeyedStore<RoutinesUi>(CLOSED);
const patchUi = (captainId: string, patch: Partial<RoutinesUi>) =>
  uiStore.update(captainId, (current) => ({ ...current, ...patch }));
function patchUiRecord<K extends "errors" | "tests">(
  captainId: string,
  key: K,
  id: string,
  value: RoutinesUi[K][string] | null,
  extra?: Partial<RoutinesUi>,
): void {
  const { [id]: _, ...rest } = uiStore.get(captainId)[key];
  patchUi(captainId, { ...extra, [key]: value === null ? rest : { ...rest, [id]: value } });
}

type FormState = {
  draft: Draft;
  focus: { field: Field; start: number | null; end: number | null } | null;
};
const formStore = createKeyedStore<FormState | null>(null);
let draftKeys = 0;
function patchDraft(captainId: string, key: number, patch: Partial<Draft>): void {
  const current = formStore.get(captainId);
  if (current === null || current.draft.key !== key) return;
  formStore.set(captainId, { ...current, draft: { ...current.draft, ...patch } });
}
const NEW = "new";

const browserTimezone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

/**
 * The control that opened each Captain's form, focused again when the form
 * closes with focus inside it; else the section's own New routine button.
 */
const formOpeners = new Map<string, HTMLElement>();
/**
 * Called as the form closes, while it is still in the document. Only a
 * deliberate close: bb remounting the tab keeps the form and its focus.
 */
function returnFormFocus(captainId: string, form: HTMLElement | null): void {
  const active = document.activeElement;
  if (form === null || (active !== document.body && !form.contains(active))) return;
  const opener = formOpeners.get(captainId);
  formOpeners.delete(captainId);
  const section = form.closest("section");
  requestAnimationFrame(() => {
    // An Edit is redrawn when its row comes back, so find it again by its routine id (r<digits>).
    const edit = opener?.dataset.routineEdit;
    (
      (opener?.isConnected ? opener : null) ??
      (edit ? section?.querySelector<HTMLElement>(`[data-routine-edit="${edit}"]`) : null) ??
      // Prefer the header New routine button over the section collapse toggle, which precedes it in DOM order.
      section?.querySelector<HTMLElement>('[aria-label="New routine"]') ??
      section?.querySelector<HTMLElement>("[data-overview-toggle]")
    )?.focus();
  });
}

function scheduleFields(
  schedule: RoutineView["schedule"] | undefined,
  preset: RoutinePreset | undefined,
) {
  const defaultCron = PRESET_CRONS[0]!;
  if (schedule && "at" in schedule) {
    return {
      preset: ONCE,
      cron: defaultCron,
      timezone: browserTimezone(),
      at: localDateTimeValue(schedule.at),
      atMs: schedule.at,
    };
  }
  const cron = schedule ? schedule.cron : (preset?.cron ?? defaultCron);
  return {
    preset: PRESET_CRONS.includes(cron) ? cron : CUSTOM,
    cron,
    timezone: schedule ? schedule.timezone : browserTimezone(),
    at: "",
    atMs: null,
  };
}

function makeDraft(source?: { routine: RoutineView } | { preset?: RoutinePreset }): Draft {
  const routine = source && "routine" in source ? source.routine : null;
  const preset = source && "preset" in source ? source.preset : undefined;
  return {
    key: ++draftKeys,
    routineId: routine?.id ?? null,
    updatedAt: routine?.updatedAt ?? null,
    name: routine?.name ?? preset?.name ?? "",
    instruction: routine?.instruction ?? preset?.instruction ?? "",
    ...scheduleFields(routine?.schedule, preset),
    refusal: [],
    stale: false,
  };
}

function openForm(
  captainId: string,
  source?: { routine: RoutineView } | { preset?: RoutinePreset },
): void {
  const active = document.activeElement;
  if (active instanceof HTMLElement && active !== document.body) formOpeners.set(captainId, active);
  else formOpeners.delete(captainId);
  patchUi(captainId, { confirm: null });
  formStore.set(captainId, {
    draft: makeDraft(source),
    focus: { field: "name", start: null, end: null },
  });
}

/** The schedule a draft names, as the server takes it. */
function draftSchedule(draft: Draft): RoutineDraft["schedule"] {
  if (draft.preset !== ONCE) {
    return { cron: draft.preset === CUSTOM ? draft.cron : draft.preset, timezone: draft.timezone };
  }
  if (draft.atMs !== null && draft.at === localDateTimeValue(draft.atMs)) return { at: draft.atMs };
  return { at: draft.at === "" ? Number.NaN : Date.parse(draft.at) };
}

/** The draft's schedule in words, or why it cannot run; the server has the last word. */
function draftWords(draft: Draft, now: number): { text: string; problem: boolean } {
  const schedule = draftSchedule(draft);
  if ("at" in schedule) {
    if (Number.isNaN(schedule.at)) return { text: "Pick a date and time", problem: true };
    const text = describeSchedule(schedule);
    // Its own stored time: renaming a one-shot that ran keeps it as it is.
    if (schedule.at === draft.atMs && schedule.at <= now)
      return { text: `${text} · already due; pick a new time to run it again`, problem: false };
    return schedule.at <= now
      ? { text: `${text} · that time has passed`, problem: true }
      : { text, problem: false };
  }
  const problem = cronProblem(schedule.cron);
  if (problem !== null) return { text: `Cron ${problem}`, problem: true };
  const tz = schedule.timezone.trim();
  if (!validTimezone(tz))
    return { text: `Unknown time zone ${JSON.stringify(schedule.timezone)}`, problem: true };
  return { text: `${describeCron(schedule.cron)} (${tz})`, problem: false };
}

/** A time as rows show it, in the browser's zone. */
const WHEN_FORMAT = new Intl.DateTimeFormat("en-US", {
  weekday: "short",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});
const formatWhen = (at: number) => WHEN_FORMAT.format(new Date(at));

/** The schedule in words; a one-shot in the browser's zone, as the form takes it. */
const whenOf = (routine: RoutineView) =>
  "at" in routine.schedule ? describeSchedule(routine.schedule) : routine.when;

/** The newest run as the closed row's second line, or null before the first. */
function outcomeText(run: RoutineRun) {
  if (run.status === "failed" || run.status === "skipped") return "";
  return " · " + (run.outcomeDetail || run.outcomeAction || run.outcomeState || "pending");
}
function lastRunLine(routine: RoutineView): { text: string; failed: boolean } | null {
  const run = routine.lastRun;
  if (run === null) return null;
  const reason = run.reason === null ? "" : `: ${run.reason}`;
  return {
    text: `Last run ${formatWhen(run.at)} · ${run.trigger === "test" ? "Test · " : ""}${RUN_STATUS[run.status]}${outcomeText(run)}${reason}`,
    failed: run.status === "failed",
  };
}

/** What a row's subline says, and whether its switch applies. */
function rowState(routine: RoutineRow): {
  line: string;
  problem: boolean;
  enabled: boolean | null;
  /** The live schedule is still being read: whether it runs, and when next, are not known. */
  loading?: boolean;
} {
  const when = whenOf(routine);
  // A one-shot's words start "Once, …"; one that ran reads "Ran once, …".
  if (routine.done)
    return { line: when.replace(/^Once/u, "Ran once"), problem: false, enabled: null };
  if (routine.scheduleLoading) return { line: when, problem: false, enabled: null, loading: true };
  if (routine.missed)
    return { line: "Missed its one run · give it a new time", problem: true, enabled: null };
  const { automation } = routine;
  if (automation === null) return { line: "Schedule unavailable", problem: true, enabled: null };
  if (!automation.enabled) return { line: `Paused · ${when}`, problem: false, enabled: false };
  const next = automation.nextRunAt === null ? "" : ` · next ${formatWhen(automation.nextRunAt)}`;
  return { line: `${when}${next}`, problem: false, enabled: true };
}

const RUN_STATUS: Record<RoutineRun["status"], string> = {
  sent: "Sent",
  queued: "Queued behind a turn",
  skipped: "Skipped",
  failed: "Failed",
};

/** The Overview's controls on its 4px grid: 32px tall, 44px under a coarse pointer. */

const ActionButton = ({
  icon,
  className,
  variant = "default",
  children,
  ...rest
}: ComponentProps<typeof TapButton> & { icon?: string }) => (
  <TapButton
    variant={variant}
    className={cn("h-8 leading-4", icon ? "gap-1 px-3" : "px-3", className)}
    {...rest}
  >
    {icon ? <Icon name={icon} aria-hidden className="size-4" /> : null}
    {children}
  </TapButton>
);

/** + in the section header: opens the form for a new routine. */
export const NewRoutineButton = (p: {
  captainId: string;
  /** Expand the section, when it is collapsed. */
  onOpen: () => void;
}) => (
  <TapButton
    size="icon"
    aria-label="New routine"
    className="size-6 text-muted-foreground"
    onClick={() => {
      p.onOpen();
      openForm(p.captainId);
    }}
  >
    <Icon name="Plus" aria-hidden className="size-4" />
  </TapButton>
);

/** The routine rows, the new-routine form above them, or the empty state. */
export function RoutinesBody(props: {
  captainId: string;
  listing: RoutinesListing;
  visible: boolean;
  /** Read the list again, for a row whose schedule did not load. */
  onRetry: () => void;
}) {
  const { captainId, listing, visible, onRetry } = props;
  const ui = uiStore.use(captainId);
  /** Which form is open: `new`, a routine id, or null. A string, so typing changes nothing here. */
  const target = formStore.useSelect((get) => {
    const draft = get(captainId)?.draft;
    return draft === undefined ? null : (draft.routineId ?? NEW);
  });
  const creating = target === NEW;
  return (
    <div className="flex min-w-0 flex-col">
      {creating ? (
        <>
          <PresetPicker
            captainId={captainId}
            routines={listing.routines}
            visible={visible}
            onlyWhileBlank
          />
          <RoutineForm captainId={captainId} latest={null} />
        </>
      ) : null}
      {listing.routines.length === 0 ? (
        creating ? null : (
          <div className="flex min-w-0 flex-col items-start gap-2 px-2 py-2">
            <p data-captain-prose="" className="m-0 text-xs leading-4 text-muted-foreground">
              Ask the Captain to set a routine, such as “every weekday at 9, sweep stalled crew”, or
              start from one of these.
            </p>
            <PresetPicker captainId={captainId} routines={listing.routines} visible={visible} />
            <ActionButton variant="outline" icon="Plus" onClick={() => openForm(captainId)}>
              New routine
            </ActionButton>
          </div>
        )
      ) : (
        <ul className="m-0 flex list-none flex-col p-0" aria-label="Routines">
          {listing.routines.map((routine) => (
            <RoutineRow
              key={routine.id}
              captainId={captainId}
              routine={routine}
              ui={ui}
              editing={target === routine.id}
              visible={visible}
              onRetry={onRetry}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * Curated routines to start from, as cards: one fills the New routine form
 * for the user to review and save; nothing is created until Save. A preset
 * whose name a routine already has is left out.
 */
function PresetPicker(props: {
  captainId: string;
  routines: readonly RoutineRow[];
  visible: boolean;
  /** Over the New routine form: gone once anything is typed, so a keystroke re-renders only this. */
  onlyWhileBlank?: boolean;
}) {
  const { captainId, routines, visible, onlyWhileBlank = false } = props;
  // The open form is a new routine nothing has been typed into yet.
  const blank = formStore.useSelect((get) => {
    const d = get(captainId)?.draft;
    return d !== undefined && d.routineId === null && d.name === "" && d.instruction === "";
  });
  const read = useCaptainQuery("routinePresets", NO_INPUT, visible);
  const taken = new Set(routines.map((r) => r.name.trim().toLowerCase()));
  if (onlyWhileBlank && !blank) return null;
  if (read.data === undefined) return read.error === null ? <LoadingPresets /> : null;
  const presets = read.data.presets.filter((p) => !taken.has(p.name.toLowerCase()));
  if (presets.length === 0) return null;
  return (
    <ul
      aria-label="Start from a preset"
      data-testid="captain-routine-presets"
      className={PRESET_GRID}
    >
      {presets.map((preset) => (
        <li key={preset.key} className="flex min-w-0">
          <TapButton
            variant="outline"
            data-routine-preset={preset.key}
            className="h-auto min-h-11 w-full min-w-0 flex-col items-start gap-0.5 px-3 py-2 text-start whitespace-normal"
            onClick={() => openForm(captainId, { preset })}
          >
            <span className="max-w-full truncate text-xs leading-4 font-medium" title={preset.name}>
              {preset.name}
            </span>
            <span
              data-captain-prose=""
              className="text-xs leading-4 font-normal text-muted-foreground"
            >
              {preset.description}
            </span>
          </TapButton>
        </li>
      ))}
    </ul>
  );
}

const PRESET_GRID =
  "m-0 grid w-full min-w-0 list-none grid-cols-[repeat(auto-fill,minmax(12rem,1fr))] gap-2 p-0 pb-2";

/** The preset cards before they are read: as many as Captain has, a name over two lines each. */
const LoadingPresets = () => (
  <div aria-busy data-testid="captain-routine-presets-loading" className={PRESET_GRID}>
    {[0, 1, 2, 3].map((card) => (
      <span
        key={card}
        className="flex min-h-11 min-w-0 flex-col gap-0.5 rounded-md border border-border px-3 py-2"
      >
        {["w-3/5", "w-full", "w-2/3"].map((width) => (
          // The gap is between the name and the description only.
          <span key={width} className="flex h-4 items-center last:-mt-0.5">
            <StillSkeleton className={cn("h-3 rounded", width)} />
          </span>
        ))}
      </span>
    ))}
  </div>
);

/** Pause, resume, test and delete, each updating the cached list before the server replies. */
function useRoutineAction(captainId: string) {
  return useCaptainMutation("routineAction", ({ routineId, action }, cache) => {
    cache.update("routines", { captainId }, (current) => ({
      ...current,
      routines:
        action === "delete"
          ? current.routines.filter((routine) => routine.id !== routineId)
          : current.routines.map((routine) =>
              routine.id === routineId &&
              routine.automation !== null &&
              (action === "pause" || action === "resume")
                ? {
                    ...routine,
                    automation: { ...routine.automation, enabled: action === "resume" },
                  }
                : routine,
            ),
    }));
  });
}

type RoutineRowProps = {
  captainId: string;
  routine: RoutineRow;
  ui: RoutinesUi;
  /** This routine's edit form is open. */
  editing: boolean;
  visible: boolean;
  onRetry: () => void;
};

function RoutineRow(props: RoutineRowProps) {
  const { captainId, routine, ui, editing } = props;
  const open = ui.open === routine.id;
  const panel = useId();
  const state = rowState(routine);
  const action = useRoutineAction(captainId);
  const error = ui.errors[routine.id] ?? null;
  const last = lastRunLine(routine);
  const run = async (kind: RoutineAction) => {
    if (error !== null) patchUiRecord(captainId, "errors", routine.id, null);
    if (kind === "delete") patchUi(captainId, { confirm: null, open: null });
    try {
      const { runId } = await action.mutate({ captainId, routineId: routine.id, action: kind });
      if (kind === "run" && runId !== null)
        patchUiRecord(captainId, "tests", routine.id, { runId, outcome: null });
    } catch (failure) {
      patchUiRecord(captainId, "errors", routine.id, (failure as Error).message);
    }
  };
  const pendingAction = action.pendingInputs.find((input) => input.routineId === routine.id);
  const runAction = (kind: RoutineAction) => void run(kind);
  return (
    <li className="flex min-w-0 flex-col" data-routine={routine.id}>
      <div className="flex min-w-0 items-start">
        <Item asChild size="xs" className={cn(TAP, "min-w-0 flex-1 flex-nowrap items-start")}>
          <button
            type="button"
            aria-expanded={open}
            aria-controls={panel}
            onClick={() =>
              // Closing a row forgets its Test request; its runs stay listed.
              patchUiRecord(captainId, "tests", routine.id, null, {
                open: open ? null : routine.id,
                confirm: null,
              })
            }
          >
            <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center">
              <RoutineClock {...state} />
            </span>
            <span className="flex min-w-0 flex-1 flex-col">
              <span
                className="truncate leading-5 font-medium text-foreground [unicode-bidi:plaintext]"
                title={routine.name}
              >
                {routine.name}
              </span>
              {[
                {
                  id: "source",
                  text:
                    routine.source === "default"
                      ? routine.edited
                        ? "Default · edited"
                        : "Default"
                      : "Custom",
                  danger: false,
                },
                { id: "state", text: state.line, danger: state.problem },
                ...(last === null ? [] : [{ id: "last", text: last.text, danger: last.failed }]),
              ].map((sub) => (
                <span
                  key={sub.id}
                  className={cn(
                    "truncate text-xs leading-4",
                    sub.danger ? "text-destructive" : "text-muted-foreground",
                  )}
                  title={sub.text}
                >
                  {sub.id === "state" && state.loading ? (
                    // In a narrow panel the shimmer gives way first, then the words end in "…".
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate">{sub.text}</span>
                      <StillSkeleton aria-hidden className="h-3 w-20 min-w-8 shrink-[99] rounded" />
                    </span>
                  ) : (
                    sub.text
                  )}
                </span>
              ))}
            </span>
          </button>
        </Item>
        {/* The track sits in a 32px cell on the Overview's grid; the switch's
            ::after grows its hit area to that cell, and to 44px on a coarse pointer. */}
        <span className="me-1 inline-flex size-8 shrink-0 items-center justify-center self-center pointer-coarse:size-11">
          {state.loading ? (
            <StillSkeleton aria-hidden className="h-4 w-7 rounded-full" />
          ) : (
            <Switch
              checked={state.enabled === true}
              disabled={state.enabled === null || pendingAction !== undefined}
              aria-label={`${routine.name}: ${state.enabled === true ? "active" : "paused"}`}
              className="relative after:absolute after:-inset-x-0.5 after:-inset-y-2 pointer-coarse:after:-inset-x-2.5 pointer-coarse:after:-inset-y-4"
              onCheckedChange={(checked) => runAction(checked ? "resume" : "pause")}
            />
          )}
        </span>
      </div>
      {open ? (
        <div
          id={panel}
          className="flex min-w-0 flex-col gap-3 ps-8 pe-2 pb-2 text-xs leading-4"
          data-testid="captain-routine-panel"
        >
          {editing ? (
            <RoutineForm captainId={captainId} latest={routine} />
          ) : (
            renderRoutineDetails(props, state, pendingAction, runAction)
          )}
        </div>
      ) : null}
      {error === null ? null : (
        <div className="min-w-0 ps-8 pe-2 pb-2">
          <ErrorAlert role="alert">{error}</ErrorAlert>
        </div>
      )}
    </li>
  );
}

/** The row's clock, lit while the routine runs. */
const RoutineClock = ({ loading, enabled }: ReturnType<typeof rowState>) =>
  loading ? (
    <StillSkeleton aria-hidden className="size-4 rounded" />
  ) : (
    <Icon
      name="Clock"
      aria-hidden
      className={cn("size-4", enabled === true ? "text-foreground" : "text-muted-foreground")}
    />
  );

/** Pause or Resume, or nothing where the schedule is missing. */
function RunToggle(props: {
  loading: boolean;
  enabled: boolean | null;
  disabled: boolean;
  run: (action: RoutineAction) => void;
}) {
  const { loading, enabled, disabled, run } = props;
  // Pause unseen, which most routines show, so the buttons after it wrap where they will.
  if (loading)
    return (
      <StillSkeleton aria-hidden className="flex rounded-md">
        <ActionButton variant="outline" icon="Pause" disabled className="invisible">
          Pause
        </ActionButton>
      </StillSkeleton>
    );
  if (enabled === null) return null;
  const [action, icon, label] = enabled
    ? (["pause", "Pause", "Pause"] as const)
    : (["resume", "Play", "Resume"] as const);
  return (
    <ActionButton variant="outline" icon={icon} disabled={disabled} onClick={() => run(action)}>
      {label}
    </ActionButton>
  );
}

/** An opened routine: why its schedule is missing, its instruction, when it runs, its runs and actions. */
function renderRoutineDetails(
  { captainId, routine, ui, visible, onRetry }: RoutineRowProps,
  { enabled, loading = false }: ReturnType<typeof rowState>,
  pending: { action: RoutineAction } | undefined,
  run: (action: RoutineAction) => void,
) {
  // An opened routine's schedule and next run, each one line with its whole text in its tooltip.
  const zone = "timezone" in routine.schedule ? routine.schedule.timezone : null;
  const next = routine.automation?.enabled === true ? routine.automation.nextRunAt : null;
  const when = whenOf(routine);
  const testLabel = pending?.action === "run" ? "Running…" : "Test run · starts agent";
  const testDisabled = routine.automationId === null || pending !== undefined;
  const test = ui.tests[routine.id] ?? null;
  return (
    <>
      {routine.automationError === null ? null : (
        <div className="flex min-w-0 items-center gap-2">
          <ErrorAlert className="w-auto min-w-0 flex-1">{routine.automationError}</ErrorAlert>
          <TapButton className="h-6 shrink-0 px-2" onClick={onRetry}>
            Retry
          </TapButton>
        </div>
      )}
      {routine.drivePreview && (
        <Detail label="Drive path">
          <p className="m-0 text-muted-foreground">
            This path can point to the wrong Drive after a move. Review this edit before saving.
          </p>
          <p
            data-captain-prose=""
            className="m-0 min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]"
          >
            {routine.drivePreview}
          </p>
        </Detail>
      )}
      <Detail label="Instruction">
        <p
          data-captain-prose=""
          className="m-0 min-w-0 break-words whitespace-pre-wrap text-foreground [unicode-bidi:plaintext]"
        >
          {routine.instruction}
        </p>
      </Detail>
      <Detail label="When to run">
        <p
          className="m-0 truncate text-foreground"
          title={zone === null ? when : `${when} · ${zone}`}
        >
          {when}
          {zone === null ? null : <span className="text-muted-foreground"> · {zone}</span>}
        </p>
        {loading ? (
          <StillSkeleton aria-hidden className="h-4 w-40 max-w-full rounded" />
        ) : next === null ? null : (
          <p className="m-0 truncate text-muted-foreground">Next run {formatWhen(next)}</p>
        )}
      </Detail>
      <Detail label="Last runs">
        <RoutineRuns captainId={captainId} routineId={routine.id} visible={visible} />
      </Detail>
      {ui.confirm === routine.id ? (
        <fieldset
          aria-label={`Delete ${routine.name}?`}
          className="m-0 flex min-w-0 flex-wrap items-center gap-2 border-0 p-0"
        >
          <span className="min-w-0 text-foreground">
            Delete this routine? Its schedule stops; the thread keeps its past runs.
          </span>
          <ActionButton variant="destructive" onClick={() => run("delete")}>
            Delete routine
          </ActionButton>
          <ActionButton variant="ghost" onClick={() => patchUi(captainId, { confirm: null })}>
            Cancel
          </ActionButton>
        </fieldset>
      ) : (
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <RunToggle
            loading={loading}
            enabled={enabled}
            disabled={pending !== undefined}
            run={run}
          />
          <ActionButton variant="outline" disabled={testDisabled} onClick={() => run("run")}>
            {testLabel}
          </ActionButton>
          <ActionButton
            variant="outline"
            icon="Edit"
            data-routine-edit={routine.id}
            onClick={() => openForm(captainId, { routine })}
          >
            Edit
          </ActionButton>
          <ActionButton
            variant="ghost"
            icon="Trash2"
            className="text-destructive hover:text-destructive"
            onClick={() => patchUi(captainId, { confirm: routine.id })}
          >
            Delete
          </ActionButton>
        </div>
      )}
      {test === null ? null : (
        <TestOutcome captainId={captainId} routineId={routine.id} test={test} visible={visible} />
      )}
    </>
  );
}

const Detail = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="flex min-w-0 flex-col gap-1">
    <span className="font-medium text-muted-foreground">{label}</span>
    {children}
  </div>
);

/** An opened routine's last five runs, newest first, each one line with its whole text in its tooltip. */
function RoutineRuns({
  captainId,
  routineId,
  visible,
}: {
  captainId: string;
  routineId: string;
  visible: boolean;
}) {
  const { data, error } = useCaptainQuery(
    "routineRuns",
    { captainId, routineId, limit: 5 },
    visible,
  );
  if (data === undefined) {
    return error === null ? (
      <StillSkeleton aria-busy className="h-4 w-1/2" />
    ) : (
      <ErrorAlert descriptionClassName="">Couldn't load runs · {error.message}</ErrorAlert>
    );
  }
  if (data.runs.length === 0)
    return <p className="m-0 text-muted-foreground">None yet · a new routine waits for its time</p>;
  return (
    <ul className="m-0 flex list-none flex-col gap-1 p-0" aria-label="Last runs">
      {data.runs.map((run) => {
        const text = `${formatWhen(run.at)} · ${run.trigger === "test" ? "Test" : "Scheduled"} · ${RUN_STATUS[run.status]}${outcomeText(run)}${run.reason === null ? "" : `: ${run.reason}`}`;
        return (
          <li
            key={run.id}
            title={text}
            className={cn(
              "min-w-0 truncate tabular-nums",
              run.status === "failed" ? "text-destructive" : "text-foreground",
            )}
          >
            {text}
          </li>
        );
      })}
    </ul>
  );
}

const TEST_OUTCOME: Record<RoutineRun["status"], string> = {
  sent: "Test sent",
  queued: "Test queued",
  skipped: "Test skipped",
  failed: "Test failed",
};

/**
 * What became of the panel's last Test: requested until fire records a test
 * run with the matching Automations ID, then delivery and the durable result for that same run.
 */
function TestOutcome(p: {
  captainId: string;
  routineId: string;
  test: RoutineTest;
  visible: boolean;
}) {
  const { captainId, routineId, visible } = p;
  const { runId, outcome } = p.test;
  const result = useCaptainQuery(
    "routineRuns",
    { captainId, routineId, runId },
    visible && outcome === null,
  ).data?.runs[0];
  const match = result?.automationRunId === runId ? result : undefined;
  useEffect(() => {
    const current = uiStore.get(captainId).tests[routineId];
    if (
      match === undefined ||
      ((match.outcomeState === "pending" ||
        (match.outcomeState === "handled" && !match.outcomeDetail)) &&
        (match.status === "queued" || match.status === "sent")) ||
      current?.runId !== runId ||
      current.outcome !== null
    )
      return;
    patchUiRecord(captainId, "tests", routineId, {
      runId,
      outcome: match,
    });
  }, [captainId, routineId, runId, match]);
  const run = outcome ?? match;
  const text = run
    ? `${TEST_OUTCOME[run.status]}${outcomeText(run)}${run.reason === null ? "" : `: ${run.reason}`}`
    : "Test requested · waiting for it to reach the Captain";
  return (
    <output
      aria-live="polite"
      data-testid="captain-routine-test"
      title={text}
      className={cn(
        "block min-w-0 truncate",
        run && (run.status === "failed" || run.status === "skipped")
          ? "text-destructive"
          : "text-muted-foreground",
      )}
    >
      {text}
    </output>
  );
}

let timezones: string[] | null = null;
const allTimezones = () =>
  (timezones ??= (
    Intl as unknown as { supportedValuesOf?: (key: string) => string[] }
  ).supportedValuesOf?.("timeZone") ?? [browserTimezone()]);

/**
 * Restore focus and caret after a tab remount, and cancel the form on Escape
 * (a native listener on the form itself: a Select's list is portalled out of
 * the form's DOM, so its own Escape closes the list and never reaches here).
 */
function useFormFocusAndEscape(
  captainId: string,
  root: RefObject<HTMLFormElement | null>,
  saving: boolean,
  close: () => void,
): void {
  // Put focus back where it was when bb remounted the tab, caret and all.
  useLayoutEffect(() => {
    const focus = formStore.get(captainId)?.focus;
    const el = focus
      ? root.current?.querySelector<HTMLElement>(`[data-routine-field="${focus.field}"]`)
      : null;
    if (!focus || !el) return;
    el.focus();
    if (
      (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) &&
      focus.start !== null &&
      el.type !== "datetime-local"
    ) {
      el.setSelectionRange(focus.start, focus.end ?? focus.start);
    }
  }, [captainId, root]);
  const latest = useRef({ saving, close });
  useLayoutEffect(() => {
    latest.current = { saving, close };
  });
  useEffect(() => {
    const form = root.current;
    if (form === null) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || latest.current.saving) return;
      event.preventDefault();
      event.stopPropagation();
      latest.current.close();
    };
    form.addEventListener("keydown", onKeyDown);
    return () => form.removeEventListener("keydown", onKeyDown);
  }, [root]);
}

/** The draft's schedule in words: a label, on one line; a problem is a sentence, so it wraps. */
function RoutineWords({ words }: { words: { text: string; problem: boolean } }) {
  const text = words.problem ? words.text : `When to run · ${words.text}`;
  return (
    <output
      aria-live="polite"
      data-testid="captain-routine-words"
      data-captain-prose={words.problem ? "" : undefined}
      title={words.problem ? undefined : text}
      className={
        words.problem
          ? "block min-w-0 break-words text-destructive"
          : "block min-w-0 truncate text-foreground"
      }
    >
      {text}
    </output>
  );
}

function RefusalAlert({
  captainId,
  draft,
  latest,
}: {
  captainId: string;
  draft: Draft;
  latest: RoutineView | null;
}) {
  if (draft.refusal.length === 0) return null;
  return (
    <Alert variant="destructive" role="alert" aria-label="Not saved">
      {draft.stale ? (
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <AlertDescription className="min-w-0 break-words">
            Not saved · changed elsewhere since you opened it
          </AlertDescription>
          {latest ? (
            <ActionButton
              variant="outline"
              onClick={() =>
                formStore.set(captainId, {
                  draft: makeDraft({ routine: latest }),
                  focus: { field: "name", start: null, end: null },
                })
              }
            >
              Reload
            </ActionButton>
          ) : null}
        </div>
      ) : (
        draft.refusal.map((reason) => (
          <AlertDescription key={reason} className="min-w-0 break-words">
            Not saved · {reason}
          </AlertDescription>
        ))
      )}
    </Alert>
  );
}

/** Record the focused field without notifying: focus alone re-renders nothing. */
function keepFormFocus(captainId: string, key: number, focus: FormState["focus"]): void {
  const current = formStore.get(captainId);
  if (current?.draft.key === key) current.focus = focus;
}

function rememberField(captainId: string, key: number, field: Field, el: HTMLElement): void {
  let start: number | null = null;
  let end: number | null = null;
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    try {
      ({ selectionStart: start, selectionEnd: end } = el);
    } catch {
      // Inputs such as datetime-local have no selection.
    }
  }
  keepFormFocus(captainId, key, { field, start, end });
}

function trackField(captainId: string, key: number, field: Field) {
  const remember = (event: SyntheticEvent<HTMLElement>) =>
    rememberField(captainId, key, field, event.currentTarget);
  return {
    "data-routine-field": field,
    onFocus: remember,
    onSelect: remember,
    // Focus moving to another element forgets the field; an unmount has no related target.
    onBlur: (event: FocusEvent<HTMLElement>) => {
      if (event.relatedTarget !== null && formStore.get(captainId)?.focus?.field === field)
        keepFormFocus(captainId, key, null);
    },
  };
}

const draftReady = (d: Draft) =>
  d.name.trim() !== "" &&
  d.instruction.trim() !== "" &&
  !(d.preset === ONCE && Number.isNaN(Date.parse(d.at)));

const FormField = ({ id, label, children }: { id: string; label: string; children: ReactNode }) => (
  <KitField className="min-w-0 gap-1">
    <FieldLabel htmlFor={id}>{label}</FieldLabel>
    {children}
  </KitField>
);

/**
 * Create or edit one routine: Name, Instruction, Schedule and Time zone, with
 * the schedule in words as it is typed and the server's reasons when a save
 * is refused. Its draft, refusal and focus live in `formStates`, so a remount
 * keeps them; a save lands only on the draft it was made from.
 */
function RoutineForm({
  captainId,
  latest,
}: {
  captainId: string;
  /** The routine as the list has it now, for Reload after a stale save; null for a new one. */
  latest: RoutineView | null;
}) {
  const draft = formStore.use(captainId)?.draft;
  const id = useId();
  const root = useRef<HTMLFormElement>(null);
  const save = useCaptainMutation("saveRoutine");
  // When the form opened is near enough for "that time has passed".
  const [now] = useState(Date.now);
  const close = () => {
    if (draft === undefined || formStore.get(captainId)?.draft.key !== draft.key) return;
    returnFormFocus(captainId, root.current);
    formStore.set(captainId, null);
  };
  useFormFocusAndEscape(captainId, root, draft?.saving === true, close);
  if (draft === undefined) return null;
  // An edit answers the last refusal; until then it stays, through remounts too.
  const set = (patch: Partial<Draft>) =>
    patchDraft(captainId, draft.key, { refusal: [], stale: false, ...patch });
  const ready = draftReady(draft);
  const submit = async () => {
    const { key } = draft;
    const current = formStore.get(captainId)?.draft;
    if (current?.key !== key || current.saving) return;
    set({ saving: true });
    const fail = (refusal: readonly string[], stale = false) =>
      patchDraft(captainId, key, { saving: false, refusal, stale });
    try {
      const result = await save.mutate({
        captainId,
        ...(draft.routineId ? { routineId: draft.routineId } : {}),
        ...(draft.updatedAt !== null ? { updatedAt: draft.updatedAt } : {}),
        routine: {
          name: draft.name,
          instruction: draft.instruction,
          schedule: draftSchedule(draft),
        },
      });
      // Only the draft this save came from: a later draft keeps its own text.
      if (formStore.get(captainId)?.draft.key !== key) return;
      if (!result.ok) {
        fail(
          result.blockers.map((b) => b.reason),
          result.stale,
        );
        return;
      }
      returnFormFocus(captainId, root.current);
      formStore.set(captainId, null);
      patchUi(captainId, { open: result.routine.id });
    } catch (failure) {
      fail([(failure as Error).message]);
    }
  };
  const bindText = (name: "name" | "instruction" | "cron" | "timezone") => ({
    value: draft[name],
    onChange: (event: { target: { value: string }; currentTarget: HTMLElement }) => {
      set({ [name]: event.target.value });
      rememberField(captainId, draft.key, name, event.currentTarget);
    },
    ...trackField(captainId, draft.key, name),
  });
  const field = cn(TAP, "h-8 text-sm");
  const isNew = draft.routineId === null;
  const saveLabel = draft.saving ? "Saving…" : isNew ? "Create routine" : "Save";
  const form = (
    <form
      ref={root}
      aria-label={isNew ? "New routine" : `Edit ${draft.name}`}
      data-testid="captain-routine-form"
      className="flex min-w-0 flex-col gap-3 text-xs leading-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready && !draft.saving) void submit();
      }}
    >
      <fieldset disabled={draft.saving} className="m-0 flex min-w-0 flex-col gap-3 border-0 p-0">
        <FormField id={`${id}-name`} label="Name">
          <Input
            id={`${id}-name`}
            maxLength={ROUTINE_NAME_MAX}
            placeholder="Stalled crew sweep"
            className={field}
            {...bindText("name")}
          />
        </FormField>
        <FormField id={`${id}-instruction`} label="Instruction">
          <Textarea
            id={`${id}-instruction`}
            rows={4}
            maxLength={ROUTINE_INSTRUCTION_MAX}
            placeholder="What to do each run. Use drive:<path> for Drive files."
            className="min-h-24 resize-y text-sm"
            {...bindText("instruction")}
          />
          <FieldDescription className="self-end tabular-nums">
            {draft.instruction.length} / {ROUTINE_INSTRUCTION_MAX}
          </FieldDescription>
        </FormField>
        <FormField id={`${id}-preset`} label="Schedule">
          <Select
            value={draft.preset}
            onValueChange={(preset) =>
              set(
                preset === CUSTOM && PRESET_CRONS.includes(draft.preset)
                  ? { preset, cron: draft.preset }
                  : { preset },
              )
            }
          >
            <SelectTrigger
              id={`${id}-preset`}
              className={field}
              {...trackField(captainId, draft.key, "preset")}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent className="max-w-[min(32rem,calc(100vw-2rem))]">
              <SelectGroup>
                {SCHEDULE_OPTIONS.map(([value, label]) => (
                  <SelectItem key={value} value={value} className={OPTION}>
                    {label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
          {draft.preset === CUSTOM ? (
            <Input
              aria-label="Cron"
              placeholder="0 9 * * 1-5"
              spellCheck={false}
              className={cn(field, "font-mono")}
              {...bindText("cron")}
            />
          ) : null}
          {draft.preset === ONCE ? (
            <Input
              aria-label="Date and time"
              type="datetime-local"
              value={draft.at}
              className={field}
              onChange={(event) => set({ at: event.target.value })}
              {...trackField(captainId, draft.key, "at")}
            />
          ) : null}
        </FormField>
        {draft.preset === ONCE ? null : (
          <FormField id={`${id}-timezone`} label="Time zone">
            <Input
              id={`${id}-timezone`}
              list={`${id}-timezones`}
              spellCheck={false}
              className={field}
              {...bindText("timezone")}
            />
            <datalist id={`${id}-timezones`}>
              {allTimezones().map((zone) => (
                <option key={zone} value={zone} aria-label={zone} />
              ))}
            </datalist>
          </FormField>
        )}
      </fieldset>
      <RoutineWords words={draftWords(draft, now)} />
      <RefusalAlert captainId={captainId} draft={draft} latest={latest} />
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <ActionButton type="submit" disabled={!ready || draft.saving}>
          {saveLabel}
        </ActionButton>
        <ActionButton variant="ghost" onClick={close}>
          Cancel
        </ActionButton>
        {isNew ? (
          <span className="min-w-0 text-muted-foreground">
            It waits for its first time; Test run starts it now.
          </span>
        ) : null}
      </div>
    </form>
  );
  return isNew ? (
    <Card size="xs" className="mx-2 my-1">
      <CardContent>{form}</CardContent>
    </Card>
  ) : (
    form
  );
}
