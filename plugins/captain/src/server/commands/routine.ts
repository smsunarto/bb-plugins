import { cliCommand, type PluginCliContext, type PluginCliResult } from "@get-bb/plugin-sdk";
import type { Routine, RoutineRun, RoutineView, Schedule } from "../../core/routines.ts";
import { actingFor, readCallerFile } from "../caller.ts";
import { render, type Item, refuseWith } from "../output.ts";
import { CAPTAIN_JSON_OPTIONS, runCaptainCommand, type CommandDeps } from "./deps.ts";

/**
 * `bb captain routine …`: scheduled messages to a Captain. The user, or the
 * Captain on the user's request, manages them; crew threads are refused.
 */

const ROUTINE = {
  name: "routine",
  required: true,
  description: "The routine's id, such as r3, or its name",
} as const;

const SCHEDULE_OPTIONS = {
  cron: {
    type: "string",
    placeholder: "cron",
    description:
      'Five-field cron, such as "0 9 * * 1-5" for weekdays at 9:00; at most every 15 minutes',
  },
  timezone: {
    type: "string",
    placeholder: "iana",
    description: "The cron's IANA time zone, such as Europe/Berlin; defaults to the bb server's",
  },
  in: {
    type: "string",
    placeholder: "duration",
    description: "Run once after this long, such as 90m, 2h or 1d",
  },
  at: {
    type: "string",
    placeholder: "iso-time",
    description: "Run once at this ISO 8601 time, such as 2026-11-20T09:00:00Z",
  },
} as const;

const DURATION = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/u;

/** `90m`, `2h`, `1h30m`, `1d` in milliseconds, or null. */
export function parseDuration(text: string): number | null {
  const match = DURATION.exec(text.trim());
  if (match === null || match.slice(1).every((part) => part === undefined)) return null;
  const [d = 0, h = 0, m = 0, s = 0] = match.slice(1).map((part) => Number(part ?? 0));
  const ms = (((d * 24 + h) * 60 + m) * 60 + s) * 1000;
  return ms > 0 ? ms : null;
}

/** The schedule the options name, or null when they name none. */
function scheduleFrom(
  deps: CommandDeps,
  options: { cron?: string; timezone?: string; in?: string; at?: string },
  fallbackTimezone: string | null,
): Schedule | null {
  if ([options.cron, options.in, options.at].filter((v) => v !== undefined).length > 1)
    refuseWith("--cron, --in and --at each set the schedule", "pass one of them");
  if (options.in !== undefined) {
    const ms = parseDuration(options.in);
    if (ms === null)
      refuseWith(`cannot read --in ${options.in}`, "pass a duration such as 90m, 2h or 1d");
    return { at: deps.now() + ms };
  }
  if (options.at !== undefined) {
    const at = Date.parse(options.at);
    if (Number.isNaN(at))
      refuseWith(`cannot read --at ${options.at}`, "pass an ISO 8601 time with its offset");
    return { at };
  }
  if (options.cron !== undefined) {
    return {
      cron: options.cron,
      timezone:
        options.timezone ?? fallbackTimezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    };
  }
  if (options.timezone !== undefined)
    refuseWith("--timezone sets a cron's zone", "pass --cron with it");
  return null;
}

/**
 * The routine a command names: by id or name within the calling Captain. From
 * a shell with no thread and no `--captain`, a bare id still finds it.
 */
async function named(
  deps: CommandDeps,
  ctx: PluginCliContext,
  address: string,
  captainOption: string | undefined,
): Promise<Routine> {
  if (ctx.threadId === undefined && captainOption === undefined) {
    const routine = deps.store.routine(address);
    if (routine !== null) return routine;
  }
  const { captain } = await actingFor(deps, ctx, {
    captain: captainOption,
    action: "manage routines",
  });
  const routine = deps.store.findRoutine(captain.threadId, address);
  if (routine !== null) return routine;
  refuseWith(
    `${captain.name} Captain has no routine ${JSON.stringify(address)}`,
    "bb captain routine list",
  );
}

const runNamedRoutine = async (
  deps: CommandDeps,
  ctx: PluginCliContext,
  input: { positionals: { routine: string }; options: { captain?: string; json: boolean } },
  run: (routine: Routine) => Promise<PluginCliResult>,
) => run(await named(deps, ctx, input.positionals.routine, input.options.captain));

/** A time in the routine's zone, as the Captain repeats it to the user. */
export function formatAt(at: number, timezone: string | undefined): string {
  return new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
    ...(timezone === undefined ? {} : { timeZone: timezone }),
  }).format(new Date(at));
}

const zoneOf = (view: RoutineView) =>
  "timezone" in view.schedule ? view.schedule.timezone : undefined;

/** A one-shot whose time came: Automations disables it after its run. */
const state = (v: RoutineView) =>
  v.done
    ? "done"
    : v.missed
      ? "missed"
      : v.automation === null
        ? "unavailable"
        : v.automation.enabled
          ? "active"
          : "paused";

function next(v: RoutineView): string {
  if (v.done) return "ran once";
  if (v.missed)
    return `its one run was ${v.lastRun?.reason ?? "not delivered"}; give it a new time`;
  if (v.automation === null) return v.automationError ?? "schedule unavailable";
  if (!v.automation.enabled) return "paused";
  return v.automation.nextRunAt === null
    ? "no next run"
    : `next ${formatAt(v.automation.nextRunAt, zoneOf(v))}`;
}

const when = (v: RoutineView) => {
  const zone = zoneOf(v);
  return zone === undefined ? v.when : `${v.when} (${zone})`;
};

const runLine = (run: RoutineRun, timezone: string | undefined) => {
  const delivered = run.status === "sent" || run.status === "queued";
  const outcome = delivered
    ? [run.outcomeState, run.outcomeAction, run.outcomeDetail].filter(Boolean).join(" ")
    : run.reason;
  return [
    formatAt(run.at, timezone),
    run.trigger,
    run.status,
    `run ${run.wakeId ?? run.id}`,
    outcome?.replace(/\s+/gu, " "),
  ]
    .filter(Boolean)
    .join("  ");
};

const viewItem = (v: RoutineView, itemState: string, ok = true, listing = false): Item => ({
  id: v.id,
  ok,
  state: itemState,
  detail: [
    JSON.stringify(v.name),
    when(v),
    next(v),
    ...(listing
      ? [v.source, v.edited ? "edited" : "", v.lastRun ? runLine(v.lastRun, zoneOf(v)) : ""]
      : []),
  ]
    .filter(Boolean)
    .join("  "),
  data: {
    name: v.name,
    source: v.source ?? "custom",
    edited: v.edited ?? false,
    when: v.when,
    schedule: v.schedule,
    enabled: v.automation?.enabled ?? null,
    nextRunAt: v.automation?.nextRunAt ?? null,
    automationId: v.automationId,
    automationError: v.automationError,
    lastRun: v.lastRun,
  },
});

export function routineAddCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "Add a routine: a message the Captain gets on a schedule",
    description:
      "Prints the schedule in words and the next run. A new routine waits for its next time; run it now with bb captain routine run.",
    options: {
      name: {
        type: "string",
        required: true,
        placeholder: "name",
        description: "At most 80 characters, unique per Captain",
      },
      ...SCHEDULE_OPTIONS,
      "prompt-file": {
        type: "string",
        required: true,
        placeholder: "path",
        description:
          "The instruction for each run: a UTF-8 file on the invoking machine, at most 4000 characters",
      },
      paused: { type: "boolean", description: "Create it paused" },
      ...CAPTAIN_JSON_OPTIONS,
    },
    run: ({ options }, ctx) =>
      runCaptainCommand(
        deps,
        "captain routine add",
        ctx,
        { ...options, action: "manage routines" },
        async ({ captain }) => {
          const schedule = scheduleFrom(deps, options, null);
          if (schedule === null)
            refuseWith("a routine needs a schedule", "pass --cron, --in or --at");
          const instruction = await readCallerFile(deps.bb, ctx, options["prompt-file"]);
          const view = await deps.run(
            deps.routines.create(
              captain,
              { name: options.name, instruction, schedule },
              { paused: options.paused === true },
            ),
          );
          return render([viewItem(view, "added")], options.json);
        },
      ),
  });
}

export function routineUpdateCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "Change a routine's name, schedule or instruction",
    positionals: [ROUTINE],
    options: {
      name: { type: "string", placeholder: "name", description: "A new name" },
      ...SCHEDULE_OPTIONS,
      "prompt-file": {
        type: "string",
        placeholder: "path",
        description: "A new instruction, from this file",
      },
      ...CAPTAIN_JSON_OPTIONS,
    },
    run: (input, ctx) =>
      runNamedRoutine(deps, ctx, input, async (routine) => {
        const { options } = input;
        const current = "timezone" in routine.schedule ? routine.schedule : null;
        // A new --timezone alone moves the current cron to that zone.
        const scheduleInput =
          options.timezone !== undefined && options.cron === undefined && current !== null
            ? { ...options, cron: current.cron }
            : options;
        const schedule = scheduleFrom(deps, scheduleInput, current?.timezone ?? null);
        const instruction =
          options["prompt-file"] === undefined
            ? undefined
            : await readCallerFile(deps.bb, ctx, options["prompt-file"]);
        if (options.name === undefined && schedule === null && instruction === undefined)
          refuseWith(
            "nothing to change",
            "pass --name, --cron, --in, --at, --timezone or --prompt-file",
          );
        const view = await deps.run(
          deps.routines.update(routine, {
            ...(options.name === undefined ? {} : { name: options.name }),
            ...(schedule === null ? {} : { schedule }),
            ...(instruction === undefined ? {} : { instruction }),
          }),
        );
        return render([viewItem(view, "updated")], options.json);
      }),
  });
}

export function routineListCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "List the Captain's routines with their schedule and next run",
    options: CAPTAIN_JSON_OPTIONS,
    run: ({ options }, ctx) =>
      runCaptainCommand(
        deps,
        "captain routine list",
        ctx,
        { ...options, action: "manage routines" },
        async ({ captain }) => {
          const views = await deps.run(deps.routines.list(captain.threadId));
          if (views.length === 0 && !options.json)
            return { exitCode: 0, stdout: `${captain.name} Captain has no routines\n` };
          return render(
            views.map((view) => viewItem(view, state(view), true, true)),
            options.json,
          );
        },
      ),
  });
}

export function routineShowCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "Show one routine: its instruction, when it runs and, with --runs, its last runs",
    positionals: [ROUTINE],
    options: {
      runs: { type: "boolean", description: "Add its last 20 runs, newest first" },
      ...CAPTAIN_JSON_OPTIONS,
    },
    run: (input, ctx) =>
      runNamedRoutine(deps, ctx, input, async (routine) => {
        const view = await deps.run(deps.routines.view(routine));
        const runs = input.options.runs === true ? deps.store.routineRuns(routine.id) : [];
        if (input.options.json) {
          const item = viewItem(view, state(view));
          return render(
            [{ ...item, data: { ...item.data, instruction: view.instruction, runs } }],
            true,
          );
        }
        const zone = zoneOf(view);
        const lines = [
          `${view.id}  ${state(view)}  ${JSON.stringify(view.name)}`,
          `${view.source}${view.edited ? " · edited" : ""}`,
          `When to run: ${when(view)}; ${next(view)}`,
          `Last run: ${view.lastRun === null ? "none yet" : runLine(view.lastRun, zone)}`,
          "Instruction:",
          view.instruction,
          ...(input.options.runs === true
            ? ["Runs:", ...(runs.length === 0 ? ["none yet"] : runs.map((r) => runLine(r, zone)))]
            : []),
        ];
        return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
      }),
  });
}

function actionCommand(
  deps: CommandDeps,
  action: "pause" | "resume" | "run" | "remove",
  summary: string,
) {
  return cliCommand({
    summary,
    positionals: [ROUTINE],
    options: CAPTAIN_JSON_OPTIONS,
    run: (input, ctx) =>
      runNamedRoutine(deps, ctx, input, async (routine) => {
        const result = await deps.run(
          deps.routines.act(routine, action === "remove" ? "delete" : action),
        );
        if (result.view === null)
          return render(
            [{ id: routine.id, ok: true, state: "removed", detail: JSON.stringify(routine.name) }],
            input.options.json,
          );
        const item = viewItem(
          result.view,
          action === "run" ? "running" : action === "pause" ? "paused" : "active",
        );
        return render(
          [
            action === "run"
              ? {
                  ...item,
                  detail: `${JSON.stringify(routine.name)}  test run ${result.runId ?? ""} started; the Captain gets it in a few seconds`,
                  data: { ...item.data, runId: result.runId },
                }
              : item,
          ],
          input.options.json,
        );
      }),
  });
}

export const routinePauseCommand = (deps: CommandDeps) =>
  actionCommand(deps, "pause", "Pause a routine; it keeps its schedule");
export const routineResumeCommand = (deps: CommandDeps) =>
  actionCommand(deps, "resume", "Resume a paused routine from its next time");
export const routineRunCommand = (deps: CommandDeps) =>
  actionCommand(deps, "run", "Run a routine now, as a test; a test run does real work");
export const routineRemoveCommand = (deps: CommandDeps) =>
  actionCommand(deps, "remove", "Delete a routine and its schedule");

export function routineFireCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "Deliver one routine run to its Captain (called by the routine's automation)",
    description:
      "Each routine's automation calls this. To run a routine yourself, use bb captain routine run.",
    hidden: true,
    positionals: [{ name: "routine", required: true, description: "The routine id" }],
    options: {
      automation: {
        type: "string",
        required: true,
        placeholder: "id",
        description: "The calling automation's id",
      },
      run: { type: "string", placeholder: "id", description: "The calling automation run's id" },
      ...CAPTAIN_JSON_OPTIONS,
    },
    async run({ positionals, options }, ctx) {
      const routine = deps.store.routine(positionals.routine);
      // A thread-bound call is refused unless it is the routine's own Captain.
      if (ctx.threadId !== undefined) {
        await actingFor(deps, ctx, {
          captain: routine?.captainId ?? "",
          action: "manage routines",
        });
      }
      if (routine !== null) {
        const target = options.captain?.trim();
        const owner = deps.store.captain(routine.captainId);
        if (
          target !== undefined &&
          target !== routine.captainId &&
          target.toLowerCase() !== owner?.name.toLowerCase()
        ) {
          refuseWith(
            `${routine.id} belongs to ${owner?.name ?? routine.captainId} Captain, not ${JSON.stringify(target)}`,
            "drop --captain or pass the routine's Captain",
          );
        }
      }
      const result = await deps.run(
        deps.routines.fire(positionals.routine, {
          automationId: options.automation,
          runId: options.run || null,
        }),
      );
      const detail = `${result.run.trigger}${result.run.reason === null ? "" : `  ${result.run.reason}`}`;
      return render(
        [
          {
            id: positionals.routine,
            ok: true,
            state: result.state,
            detail,
            data: { run: result.run },
          },
        ],
        options.json,
      );
    },
  });
}
