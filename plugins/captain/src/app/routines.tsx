import { Alert, AlertDescription } from "@bb-plugins/ui/alert";
import { Button } from "@bb-plugins/ui/button";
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
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { Switch } from "@bb-plugins/ui/switch";
import { Textarea } from "@bb-plugins/ui/textarea";
import { cn } from "@bb-plugins/ui/utils";
import {
  experimental_Icon as Icon,
  experimental_useRpcMutation as useRpcMutation,
  experimental_useRpcQuery as useRpcQuery,
} from "@get-bb/plugin-sdk/app";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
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
import {
  captainContract,
  type RoutineDraft,
  type RoutinePreset,
  type RoutineRow,
} from "../contract/rpc.ts";
import { localDateTimeValue } from "../contract/snooze.ts";
import { TAP } from "./banner.tsx";
import { createKeyedStore, NO_INPUT } from "./collapsed-storage.ts";

export type RoutinesListing = { routines: RoutineRow[]; serverTimezone: string };

const PRESET_CRONS = ["0 9 * * 1-5", "0 9 * * *", "0 10 * * 1", "0 16 * * 5", "0 * * * *"];
const CUSTOM = "custom";
const ONCE = "once";
const NEW = "new";

type Field = "name" | "instruction" | "preset" | "cron" | "timezone" | "at";

type Draft = {
  key: number;
  routineId: string | null;
  updatedAt: number | null;
  name: string;
  instruction: string;
  preset: string;
  cron: string;
  timezone: string;
  at: string;
  atMs: number | null;
  saving?: boolean;
  refusal: readonly string[];
  stale: boolean;
};

type RoutineTest = { runId: string; outcome: Pick<RoutineRun, "status" | "reason"> | null };

type RoutinesUi = {
  open: string | null;
  confirm: string | null;
  errors: Readonly<Record<string, string>>;
  tests: Readonly<Record<string, RoutineTest>>;
};
const uiStore = createKeyedStore<RoutinesUi>({ open: null, confirm: null, errors: {}, tests: {} });
const patchUi = (captainId: string, patch: Partial<RoutinesUi>) =>
  uiStore.update(captainId, (current) => ({ ...current, ...patch }));

type FormState = {
  draft: Draft;
  focus: { field: Field; start: number | null; end: number | null } | null;
};
const formStore = createKeyedStore<FormState | null>(null);
let draftKeys = 0;
const setForm = (captainId: string, next: FormState | null) => formStore.set(captainId, next);
function patchDraft(captainId: string, key: number, patch: Partial<Draft>): void {
  const current = formStore.get(captainId);
  if (current === null || current.draft.key !== key) return;
  formStore.set(captainId, { ...current, draft: { ...current.draft, ...patch } });
}
const useFormTarget = (captainId: string): string | null =>
  formStore.useSelect((get) => {
    const draft = get(captainId)?.draft;
    return draft === undefined ? null : (draft.routineId ?? NEW);
  });

const browserTimezone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

const formOpeners = new Map<string, HTMLElement>();
function rememberOpener(captainId: string): void {
  const active = document.activeElement;
  if (active instanceof HTMLElement && active !== document.body) formOpeners.set(captainId, active);
  else formOpeners.delete(captainId);
}

function returnFormFocus(captainId: string, form: HTMLElement | null): void {
  const active = document.activeElement;
  if (form === null || (active !== document.body && !form.contains(active))) return;
  const opener = formOpeners.get(captainId);
  formOpeners.delete(captainId);
  const section = form.closest("section");
  requestAnimationFrame(() => {
    const edit = opener?.dataset.routineEdit;
    const target =
      opener?.isConnected === true
        ? opener
        : ((edit === undefined
            ? null
            : section?.querySelector<HTMLElement>(`[data-routine-edit="${edit}"]`)) ??
          section?.querySelector<HTMLElement>('[aria-label="New routine"]') ??
          section?.querySelector<HTMLElement>("[data-overview-toggle]"));
    target?.focus();
  });
}

function useEscapeCancels(
  root: RefObject<HTMLFormElement | null>,
  saving: boolean,
  close: () => void,
): void {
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

function draftScheduleFields(
  routine: RoutineView | null,
  preset: RoutinePreset | undefined,
): Pick<Draft, "preset" | "cron" | "timezone" | "at" | "atMs"> {
  const defaultCron = PRESET_CRONS[0] as string;
  const schedule = routine?.schedule;
  if (schedule !== undefined && "at" in schedule) {
    return {
      preset: ONCE,
      cron: defaultCron,
      timezone: browserTimezone(),
      at: localDateTimeValue(schedule.at),
      atMs: schedule.at,
    };
  }
  const cron = schedule?.cron ?? preset?.cron ?? defaultCron;
  return {
    preset: PRESET_CRONS.includes(cron) ? cron : CUSTOM,
    cron,
    timezone: schedule?.timezone ?? browserTimezone(),
    at: "",
    atMs: null,
  };
}

function makeDraft(source?: { routine: RoutineView } | { preset?: RoutinePreset }): Draft {
  const routine = source !== undefined && "routine" in source ? source.routine : null;
  const preset = source !== undefined && "preset" in source ? source.preset : undefined;
  return {
    key: ++draftKeys,
    routineId: routine?.id ?? null,
    updatedAt: routine?.updatedAt ?? null,
    name: routine?.name ?? preset?.name ?? "",
    instruction: routine?.instruction ?? preset?.instruction ?? "",
    refusal: [],
    stale: false,
    ...draftScheduleFields(routine, preset),
  };
}

function openForm(captainId: string, draft: Draft): void {
  rememberOpener(captainId);
  patchUi(captainId, { confirm: null });
  setForm(captainId, { draft, focus: { field: "name", start: null, end: null } });
}
const startNew = (captainId: string, preset?: RoutinePreset) =>
  openForm(captainId, makeDraft({ preset }));
const startEdit = (captainId: string, routine: RoutineView) =>
  openForm(captainId, makeDraft({ routine }));

function draftSchedule(draft: Draft): RoutineDraft["schedule"] {
  if (draft.preset === ONCE) {
    if (draft.atMs !== null && draft.at === localDateTimeValue(draft.atMs)) {
      return { at: draft.atMs };
    }
    return { at: draft.at === "" ? Number.NaN : Date.parse(draft.at) };
  }
  return { cron: draft.preset === CUSTOM ? draft.cron : draft.preset, timezone: draft.timezone };
}

function draftWords(draft: Draft, now: number): { text: string; problem: boolean } {
  const schedule = draftSchedule(draft);
  if ("at" in schedule) {
    if (Number.isNaN(schedule.at)) return { text: "Pick a date and time", problem: true };
    const text = describeSchedule(schedule);
    if (schedule.at === draft.atMs && schedule.at <= now)
      return { text: `${text} · already due; pick a new time to run it again`, problem: false };
    return schedule.at <= now
      ? { text: `${text} · that time has passed`, problem: true }
      : { text, problem: false };
  }
  const problem = cronProblem(schedule.cron);
  if (problem !== null) return { text: `Cron ${problem}`, problem: true };
  const zone = schedule.timezone.trim();
  if (!validTimezone(zone))
    return { text: `Unknown time zone ${JSON.stringify(schedule.timezone)}`, problem: true };
  return { text: `${describeCron(schedule.cron)} (${zone})`, problem: false };
}

const WHEN_FORMAT = new Intl.DateTimeFormat("en-US", {
  weekday: "short",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});
const formatWhen = (at: number) => WHEN_FORMAT.format(new Date(at));
const whenOf = (routine: RoutineView) =>
  "at" in routine.schedule ? describeSchedule(routine.schedule) : routine.when;

const RUN_STATUS: Record<RoutineRun["status"], string> = {
  sent: "Sent",
  queued: "Queued behind a turn",
  skipped: "Skipped",
  failed: "Failed",
};

function lastRunLine(routine: RoutineView): { text: string; failed: boolean } | null {
  const run = routine.lastRun;
  if (run === null) return null;
  const reason = run.reason === null ? "" : `: ${run.reason}`;
  return {
    text: `Last run ${formatWhen(run.at)} · ${run.trigger === "test" ? "Test · " : ""}${RUN_STATUS[run.status]}${reason}`,
    failed: run.status === "failed",
  };
}

function rowState(routine: RoutineRow): {
  line: string;
  problem: boolean;
  enabled: boolean | null;
} {
  if (routine.done)
    return { line: whenOf(routine).replace(/^Once/u, "Ran once"), problem: false, enabled: null };
  if (routine.scheduleLoading)
    return { line: `${whenOf(routine)} · loading schedule…`, problem: false, enabled: null };
  if (routine.missed)
    return { line: "Missed its one run · give it a new time", problem: true, enabled: null };
  const automation = routine.automation;
  if (automation === null) return { line: "Schedule unavailable", problem: true, enabled: null };
  if (!automation.enabled)
    return { line: `Paused · ${whenOf(routine)}`, problem: false, enabled: false };
  const next = automation.nextRunAt === null ? "" : ` · next ${formatWhen(automation.nextRunAt)}`;
  return { line: `${whenOf(routine)}${next}`, problem: false, enabled: true };
}

const CONTROL = cn(TAP, "h-8 leading-4");
const ACTION_BTN = cn(CONTROL, "px-3");
const OPTION = "max-md:min-h-11 pointer-coarse:min-h-11";

export function NewRoutineButton({ captainId, onOpen }: { captainId: string; onOpen: () => void }) {
  return (
    <Button
      type="button"
      size="icon"
      variant="ghost"
      aria-label="New routine"
      className={cn(TAP, "size-6 text-muted-foreground")}
      onClick={() => {
        onOpen();
        startNew(captainId);
      }}
    >
      <Icon name="Plus" aria-hidden className="size-4" />
    </Button>
  );
}

export function RoutinesBody({
  captainId,
  listing,
  visible,
  onRetry,
}: {
  captainId: string;
  listing: RoutinesListing;
  visible: boolean;
  onRetry: () => void;
}) {
  const ui = uiStore.use(captainId);
  const target = useFormTarget(captainId);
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
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={cn(ACTION_BTN, "gap-1")}
              onClick={() => startNew(captainId)}
            >
              <Icon name="Plus" aria-hidden className="size-4" />
              New routine
            </Button>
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

const useBlankNewDraft = (captainId: string): boolean =>
  formStore.useSelect((get) => {
    const draft = get(captainId)?.draft;
    return (
      draft !== undefined &&
      draft.routineId === null &&
      draft.name === "" &&
      draft.instruction === ""
    );
  });

function PresetPicker({
  captainId,
  routines,
  visible,
  onlyWhileBlank = false,
}: {
  captainId: string;
  routines: readonly RoutineRow[];
  visible: boolean;
  onlyWhileBlank?: boolean;
}) {
  const blank = useBlankNewDraft(captainId);
  const read = useRpcQuery({
    contract: captainContract,
    method: "routinePresets",
    input: NO_INPUT,
    enabled: visible,
  });
  const taken = new Set(routines.map((routine) => routine.name.trim().toLowerCase()));
  const presets = (read.data?.presets ?? []).filter(
    (preset) => !taken.has(preset.name.toLowerCase()),
  );
  if (presets.length === 0 || (onlyWhileBlank && !blank)) return null;
  return (
    <ul
      aria-label="Start from a preset"
      data-testid="captain-routine-presets"
      className="m-0 grid w-full min-w-0 list-none grid-cols-[repeat(auto-fill,minmax(12rem,1fr))] gap-2 p-0 pb-2"
    >
      {presets.map((preset) => (
        <li key={preset.key} className="flex min-w-0">
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-routine-preset={preset.key}
            className={cn(
              TAP,
              "h-auto min-h-11 w-full min-w-0 flex-col items-start gap-0.5 px-3 py-2 text-start whitespace-normal",
            )}
            onClick={() => startNew(captainId, preset)}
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
          </Button>
        </li>
      ))}
    </ul>
  );
}

function useRoutineAction(captainId: string) {
  return useRpcMutation({
    contract: captainContract,
    method: "routineAction",
    optimistic({ routineId, action }, cache) {
      cache.update("routines", { captainId }, (current) => ({
        ...current,
        routines:
          action === "delete"
            ? current.routines.filter((routine) => routine.id !== routineId)
            : current.routines.map((routine) =>
                routine.id === routineId &&
                routine.automation !== null &&
                (action === "pause" || action === "resume")
                  ? Object.assign({}, routine, {
                      automation: { ...routine.automation, enabled: action === "resume" },
                    })
                  : routine,
              ),
      }));
    },
  });
}

function RoutineRow({
  captainId,
  routine,
  ui,
  editing,
  visible,
  onRetry,
}: {
  captainId: string;
  routine: RoutineRow;
  ui: RoutinesUi;
  editing: boolean;
  visible: boolean;
  onRetry: () => void;
}) {
  const open = ui.open === routine.id;
  const panel = useId();
  const state = rowState(routine);
  const action = useRoutineAction(captainId);
  const error = ui.errors[routine.id] ?? null;
  const setError = (text: string | null) => {
    const { [routine.id]: _, ...rest } = uiStore.get(captainId).errors;
    patchUi(captainId, { errors: text === null ? rest : { ...rest, [routine.id]: text } });
  };
  const last = lastRunLine(routine);
  const run = (kind: RoutineAction) => {
    if (error !== null) setError(null);
    if (kind === "delete") patchUi(captainId, { confirm: null, open: null });
    void action.mutate({ captainId, routineId: routine.id, action: kind }).then(
      ({ runId }) => {
        if (kind === "run" && runId !== null) {
          patchUi(captainId, {
            tests: { ...uiStore.get(captainId).tests, [routine.id]: { runId, outcome: null } },
          });
        }
        return undefined;
      },
      (failure: unknown) => setError((failure as Error).message),
    );
  };
  const pendingAction = action.pendingInputs.find((input) => input.routineId === routine.id);
  return (
    <li className="flex min-w-0 flex-col" data-routine={routine.id}>
      <div className="flex min-w-0 items-start">
        <Item asChild size="xs" className={cn(TAP, "min-w-0 flex-1 flex-nowrap items-start")}>
          <button
            type="button"
            aria-expanded={open}
            aria-controls={panel}
            onClick={() => {
              const { [routine.id]: _, ...tests } = uiStore.get(captainId).tests;
              patchUi(captainId, { open: open ? null : routine.id, confirm: null, tests });
            }}
          >
            <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center">
              <Icon
                name="Clock"
                aria-hidden
                className={cn(
                  "size-4",
                  state.enabled === true ? "text-foreground" : "text-muted-foreground",
                )}
              />
            </span>
            <span className="flex min-w-0 flex-1 flex-col">
              <span
                className="truncate leading-5 font-medium text-foreground [unicode-bidi:plaintext]"
                title={routine.name}
              >
                {routine.name}
              </span>
              <span
                className={cn(
                  "truncate text-xs leading-4",
                  state.problem ? "text-destructive" : "text-muted-foreground",
                )}
                title={state.line}
              >
                {state.line}
              </span>
              {last === null ? null : (
                <span
                  className={cn(
                    "truncate text-xs leading-4",
                    last.failed ? "text-destructive" : "text-muted-foreground",
                  )}
                  title={last.text}
                >
                  {last.text}
                </span>
              )}
            </span>
          </button>
        </Item>
        <span className="me-1 inline-flex size-8 shrink-0 items-center justify-center self-center pointer-coarse:size-11">
          <Switch
            checked={state.enabled === true}
            disabled={state.enabled === null || pendingAction !== undefined}
            aria-label={`${routine.name}: ${state.enabled === true ? "active" : "paused"}`}
            className="relative after:absolute after:-inset-x-0.5 after:-inset-y-2 pointer-coarse:after:-inset-x-2.5 pointer-coarse:after:-inset-y-4"
            onCheckedChange={(checked) => run(checked ? "resume" : "pause")}
          />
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
            <RoutineDetails
              captainId={captainId}
              routine={routine}
              state={state}
              confirming={ui.confirm === routine.id}
              pending={pendingAction}
              test={ui.tests[routine.id] ?? null}
              visible={visible}
              run={run}
              onRetry={onRetry}
            />
          )}
        </div>
      ) : null}
      {error === null ? null : (
        <div className="min-w-0 ps-8 pe-2 pb-2">
          <Alert variant="destructive" role="alert">
            <AlertDescription className="break-words">{error}</AlertDescription>
          </Alert>
        </div>
      )}
    </li>
  );
}

function Detail({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="font-medium text-muted-foreground">{label}</span>
      {children}
    </div>
  );
}

function RoutineActionBar({
  captainId,
  routine,
  enabled,
  confirming,
  pending,
  run,
}: {
  captainId: string;
  routine: RoutineView;
  enabled: boolean | null;
  confirming: boolean;
  pending: { action: RoutineAction } | undefined;
  run: (action: RoutineAction) => void;
}) {
  if (confirming) {
    return (
      <fieldset
        aria-label={`Delete ${routine.name}?`}
        className="m-0 flex min-w-0 flex-wrap items-center gap-2 border-0 p-0"
      >
        <span className="min-w-0 text-foreground">
          Delete this routine? Its schedule stops; the thread keeps its past runs.
        </span>
        <Button
          type="button"
          size="sm"
          variant="destructive"
          className={ACTION_BTN}
          onClick={() => run("delete")}
        >
          Delete routine
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className={ACTION_BTN}
          onClick={() => patchUi(captainId, { confirm: null })}
        >
          Cancel
        </Button>
      </fieldset>
    );
  }
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      {enabled === null ? null : (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className={cn(ACTION_BTN, "gap-1")}
          disabled={pending !== undefined}
          onClick={() => run(enabled ? "pause" : "resume")}
        >
          <Icon name={enabled ? "Pause" : "Play"} aria-hidden className="size-4" />
          {enabled ? "Pause" : "Resume"}
        </Button>
      )}
      <Button
        type="button"
        size="sm"
        variant="outline"
        className={ACTION_BTN}
        disabled={routine.automationId === null || pending !== undefined}
        onClick={() => run("run")}
      >
        {pending?.action === "run" ? "Running…" : "Test run · starts agent"}
      </Button>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className={cn(ACTION_BTN, "gap-1")}
        data-routine-edit={routine.id}
        onClick={() => startEdit(captainId, routine)}
      >
        <Icon name="Edit" aria-hidden className="size-4" />
        Edit
      </Button>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className={cn(ACTION_BTN, "gap-1 text-destructive hover:text-destructive")}
        onClick={() => patchUi(captainId, { confirm: routine.id })}
      >
        <Icon name="Trash2" aria-hidden className="size-4" />
        Delete
      </Button>
    </div>
  );
}

function RoutineDetails({
  captainId,
  routine,
  state,
  confirming,
  pending,
  test,
  visible,
  run,
  onRetry,
}: {
  captainId: string;
  routine: RoutineView;
  state: ReturnType<typeof rowState>;
  confirming: boolean;
  pending: { action: RoutineAction } | undefined;
  test: RoutineTest | null;
  visible: boolean;
  run: (action: RoutineAction) => void;
  onRetry: () => void;
}) {
  const runs = useRpcQuery({
    contract: captainContract,
    method: "routineRuns",
    input: { captainId, routineId: routine.id, limit: 5 },
    enabled: visible,
  });
  const zone = "timezone" in routine.schedule ? routine.schedule.timezone : null;
  const next = routine.automation?.enabled === true ? routine.automation.nextRunAt : null;
  const when = whenOf(routine);
  return (
    <>
      {routine.automationError === null ? null : (
        <div className="flex min-w-0 items-center gap-2">
          <Alert variant="destructive" role="none" className="w-auto min-w-0 flex-1">
            <AlertDescription className="break-words">{routine.automationError}</AlertDescription>
          </Alert>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className={cn(TAP, "h-6 shrink-0 px-2")}
            onClick={onRetry}
          >
            Retry
          </Button>
        </div>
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
        {next === null ? null : (
          <p className="m-0 truncate text-muted-foreground">Next run {formatWhen(next)}</p>
        )}
      </Detail>
      <Detail label="Last runs">
        <RoutineRuns runs={runs} />
      </Detail>
      <RoutineActionBar
        captainId={captainId}
        routine={routine}
        enabled={state.enabled}
        confirming={confirming}
        pending={pending}
        run={run}
      />
      {test === null ? null : (
        <TestOutcome captainId={captainId} routineId={routine.id} test={test} visible={visible} />
      )}
    </>
  );
}

function RoutineRuns({
  runs,
}: {
  runs: { data: { runs: RoutineRun[] } | undefined; error: { message: string } | null };
}) {
  if (runs.data === undefined) {
    return runs.error === null ? (
      <Skeleton aria-busy className="h-4 w-1/2 motion-reduce:animate-none" />
    ) : (
      <Alert variant="destructive" role="none">
        <AlertDescription>Couldn't load runs · {runs.error.message}</AlertDescription>
      </Alert>
    );
  }
  if (runs.data.runs.length === 0)
    return <p className="m-0 text-muted-foreground">None yet · a new routine waits for its time</p>;
  return (
    <ul className="m-0 flex list-none flex-col gap-1 p-0" aria-label="Last runs">
      {runs.data.runs.map((run) => {
        const text = `${formatWhen(run.at)} · ${run.trigger === "test" ? "Test" : "Scheduled"} · ${RUN_STATUS[run.status]}${run.reason === null ? "" : `: ${run.reason}`}`;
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
  sent: "Test sent · the Captain is running it, for real",
  queued: "Test queued · the Captain runs it after its current turn",
  skipped: "Test skipped",
  failed: "Test failed",
};

function TestOutcome({
  captainId,
  routineId,
  test,
  visible,
}: {
  captainId: string;
  routineId: string;
  test: RoutineTest;
  visible: boolean;
}) {
  const { runId, outcome } = test;
  const result = useRpcQuery({
    contract: captainContract,
    method: "routineRuns",
    input: { captainId, routineId, runId },
    enabled: visible && outcome === null,
  }).data?.runs[0];
  const match = result?.automationRunId === runId ? result : undefined;
  useEffect(() => {
    const tests = uiStore.get(captainId).tests;
    const current = tests[routineId];
    if (match === undefined || current?.runId !== runId || current.outcome !== null) return;
    patchUi(captainId, {
      tests: {
        ...tests,
        [routineId]: { runId, outcome: { status: match.status, reason: match.reason } },
      },
    });
  }, [captainId, routineId, runId, match]);
  const run = outcome ?? match;
  const text =
    run === undefined
      ? "Test requested · waiting for it to reach the Captain"
      : `${TEST_OUTCOME[run.status]}${run.reason === null ? "" : `: ${run.reason}`}`;
  const problem = run !== undefined && (run.status === "failed" || run.status === "skipped");
  return (
    <output
      aria-live="polite"
      data-testid="captain-routine-test"
      title={text}
      className={cn(
        "block min-w-0 truncate",
        problem ? "text-destructive" : "text-muted-foreground",
      )}
    >
      {text}
    </output>
  );
}

let timezones: string[] | null = null;
function allTimezones(): string[] {
  timezones ??= (
    Intl as unknown as { supportedValuesOf?: (key: string) => string[] }
  ).supportedValuesOf?.("timeZone") ?? [browserTimezone()];
  return timezones;
}

function useDraftFocus(
  captainId: string,
  draft: Draft,
  root: RefObject<HTMLFormElement | null>,
  set: (patch: Partial<Draft>) => void,
) {
  useLayoutEffect(() => {
    const focus = formStore.get(captainId)?.focus;
    if (focus === null || focus === undefined) return;
    const field = root.current?.querySelector<HTMLElement>(`[data-routine-field="${focus.field}"]`);
    if (field === null || field === undefined) return;
    field.focus();
    if (
      (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) &&
      focus.start !== null &&
      field.type !== "datetime-local"
    ) {
      field.setSelectionRange(focus.start, focus.end ?? focus.start);
    }
  }, [captainId, root]);

  const keepFocus = (focus: FormState["focus"]) => {
    const current = formStore.get(captainId);
    if (current !== null && current.draft.key === draft.key) current.focus = focus;
  };
  const remember = (field: Field, element: HTMLElement) => {
    const text =
      element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement
        ? element
        : null;
    let start: number | null = null;
    let end: number | null = null;
    try {
      start = text?.selectionStart ?? null;
      end = text?.selectionEnd ?? null;
    } catch {
      // Inputs such as datetime-local have no selection.
    }
    keepFocus({ field, start, end });
  };
  const track = (field: Field) => ({
    "data-routine-field": field,
    onFocus: (event: FocusEvent<HTMLElement>) => remember(field, event.currentTarget),
    onSelect: (event: SyntheticEvent<HTMLElement>) => remember(field, event.currentTarget),
    onBlur: (event: FocusEvent<HTMLElement>) => {
      if (event.relatedTarget !== null && formStore.get(captainId)?.focus?.field === field)
        keepFocus(null);
    },
  });
  const bindText = (name: "name" | "instruction" | "cron" | "timezone") => ({
    value: draft[name],
    onChange: (event: { target: { value: string }; currentTarget: HTMLElement }) => {
      set({ [name]: event.target.value });
      remember(name, event.currentTarget);
    },
    ...track(name),
  });
  return { track, bindText };
}

type FocusBind = ReturnType<typeof useDraftFocus>;
const FIELD_CLASS = cn(TAP, "h-8 text-sm");

function FormField({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return (
    <KitField className="min-w-0 gap-1">
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      {children}
    </KitField>
  );
}

function ScheduleFields({
  id,
  draft,
  set,
  focus,
}: {
  id: string;
  draft: Draft;
  set: (patch: Partial<Draft>) => void;
  focus: FocusBind;
}) {
  return (
    <>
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
          <SelectTrigger id={`${id}-preset`} className={FIELD_CLASS} {...focus.track("preset")}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent className="max-w-[min(32rem,calc(100vw-2rem))]">
            <SelectGroup>
              {PRESET_CRONS.map((cron) => (
                <SelectItem key={cron} value={cron} className={OPTION}>
                  {describeCron(cron)}
                </SelectItem>
              ))}
              <SelectItem value={CUSTOM} className={OPTION}>
                Custom cron…
              </SelectItem>
              <SelectItem value={ONCE} className={OPTION}>
                Once, at a time…
              </SelectItem>
            </SelectGroup>
          </SelectContent>
        </Select>
        {draft.preset === CUSTOM ? (
          <Input
            aria-label="Cron"
            placeholder="0 9 * * 1-5"
            spellCheck={false}
            className={cn(FIELD_CLASS, "font-mono")}
            {...focus.bindText("cron")}
          />
        ) : null}
        {draft.preset === ONCE ? (
          <Input
            aria-label="Date and time"
            type="datetime-local"
            value={draft.at}
            className={FIELD_CLASS}
            onChange={(event) => set({ at: event.target.value })}
            {...focus.track("at")}
          />
        ) : null}
      </FormField>
      {draft.preset === ONCE ? null : (
        <FormField id={`${id}-timezone`} label="Time zone">
          <Input
            id={`${id}-timezone`}
            list={`${id}-timezones`}
            spellCheck={false}
            className={FIELD_CLASS}
            {...focus.bindText("timezone")}
          />
          <datalist id={`${id}-timezones`}>
            {allTimezones().map((zone) => (
              <option key={zone} value={zone} aria-label={zone} />
            ))}
          </datalist>
        </FormField>
      )}
    </>
  );
}

function DraftRefusal({
  draft,
  latest,
  onReload,
}: {
  draft: Draft;
  latest: RoutineView | null;
  onReload: () => void;
}) {
  if (draft.refusal.length === 0) return null;
  return (
    <Alert variant="destructive" role="alert" aria-label="Not saved">
      {draft.stale ? (
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <AlertDescription className="min-w-0 break-words">
            Not saved · changed elsewhere since you opened it
          </AlertDescription>
          {latest === null ? null : (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={ACTION_BTN}
              onClick={onReload}
            >
              Reload
            </Button>
          )}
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

function RoutineForm({ captainId, latest }: { captainId: string; latest: RoutineView | null }) {
  const form = formStore.use(captainId);
  if (form === null) return null;
  return <DraftForm captainId={captainId} draft={form.draft} latest={latest} />;
}

function DraftForm({
  captainId,
  draft,
  latest,
}: {
  captainId: string;
  draft: Draft;
  latest: RoutineView | null;
}) {
  const id = useId();
  const root = useRef<HTMLFormElement>(null);
  const save = useRpcMutation({ contract: captainContract, method: "saveRoutine" });
  const set = (patch: Partial<Draft>) =>
    patchDraft(captainId, draft.key, { refusal: [], stale: false, ...patch });
  const focus = useDraftFocus(captainId, draft, root, set);
  const close = () => {
    if (formStore.get(captainId)?.draft.key !== draft.key) return;
    returnFormFocus(captainId, root.current);
    setForm(captainId, null);
  };
  useEscapeCancels(root, draft.saving === true, close);

  const [now] = useState(Date.now);
  const words = draftWords(draft, now);
  const isNew = draft.routineId === null;
  const ready =
    draft.name.trim() !== "" &&
    draft.instruction.trim() !== "" &&
    !(draft.preset === ONCE && Number.isNaN(Date.parse(draft.at)));

  const submit = () => {
    const key = draft.key;
    const current = formStore.get(captainId)?.draft;
    if (current?.key !== key || current.saving) return;
    set({ saving: true, refusal: [], stale: false });
    void save
      .mutate({
        captainId,
        ...(draft.routineId === null ? {} : { routineId: draft.routineId }),
        ...(draft.updatedAt === null ? {} : { updatedAt: draft.updatedAt }),
        routine: {
          name: draft.name,
          instruction: draft.instruction,
          schedule: draftSchedule(draft),
        },
      })
      .then(
        (result) => {
          if (formStore.get(captainId)?.draft.key !== key) return undefined;
          if (!result.ok) {
            patchDraft(captainId, key, {
              saving: false,
              refusal: result.blockers.map((blocker) => blocker.reason),
              stale: result.stale,
            });
            return undefined;
          }
          returnFormFocus(captainId, root.current);
          setForm(captainId, null);
          patchUi(captainId, { open: result.routine.id });
          return undefined;
        },
        (failure: unknown) =>
          patchDraft(captainId, key, {
            saving: false,
            refusal: [(failure as Error).message],
            stale: false,
          }),
      );
  };

  const reload = () => {
    if (latest === null) return;
    setForm(captainId, {
      draft: makeDraft({ routine: latest }),
      focus: { field: "name", start: null, end: null },
    });
  };

  const submitText = draft.saving ? "Saving…" : isNew ? "Create routine" : "Save";
  const form = (
    <form
      ref={root}
      aria-label={isNew ? "New routine" : `Edit ${draft.name}`}
      data-testid="captain-routine-form"
      className="flex min-w-0 flex-col gap-3 text-xs leading-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready && !draft.saving) submit();
      }}
    >
      <fieldset disabled={draft.saving} className="m-0 flex min-w-0 flex-col gap-3 border-0 p-0">
        <FormField id={`${id}-name`} label="Name">
          <Input
            id={`${id}-name`}
            maxLength={ROUTINE_NAME_MAX}
            placeholder="Stalled crew sweep"
            className={FIELD_CLASS}
            {...focus.bindText("name")}
          />
        </FormField>
        <FormField id={`${id}-instruction`} label="Instruction">
          <Textarea
            id={`${id}-instruction`}
            rows={4}
            maxLength={ROUTINE_INSTRUCTION_MAX}
            placeholder="What the Captain does on each run"
            className="min-h-24 resize-y text-sm"
            {...focus.bindText("instruction")}
          />
          <FieldDescription className="self-end tabular-nums">
            {draft.instruction.length} / {ROUTINE_INSTRUCTION_MAX}
          </FieldDescription>
        </FormField>
        <ScheduleFields id={id} draft={draft} set={set} focus={focus} />
      </fieldset>
      <output
        aria-live="polite"
        data-testid="captain-routine-words"
        data-captain-prose={words.problem ? "" : undefined}
        title={words.problem ? undefined : `When to run · ${words.text}`}
        className={cn(
          "block min-w-0",
          words.problem ? "break-words text-destructive" : "truncate text-foreground",
        )}
      >
        {words.problem ? words.text : `When to run · ${words.text}`}
      </output>
      <DraftRefusal draft={draft} latest={latest} onReload={reload} />
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Button type="submit" size="sm" className={ACTION_BTN} disabled={!ready || draft.saving}>
          {submitText}
        </Button>
        <Button type="button" size="sm" variant="ghost" className={ACTION_BTN} onClick={close}>
          Cancel
        </Button>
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
