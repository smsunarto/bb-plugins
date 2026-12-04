import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { instructionFiles } from "@bb-plugins/instructions";
import { homedir } from "node:os";
import { join } from "node:path";
import { markCaptainsPersonFacing } from "./audience.ts";
import { createAutomationsClient } from "./automations-client.ts";
import { createCheck, type CheckOptions } from "./check.ts";
import { captainCli } from "./cli.ts";
import { ensureStorageRoot, type CommandDeps } from "./commands/deps.ts";
import { configure } from "./configure.ts";
import { createDrive } from "./drive.ts";
import { createFields } from "./fields.ts";
import { registerMigrationFence } from "./fence.ts";
import { createIssues } from "./issues.ts";
import { createRegistry } from "./registry.ts";
import { createRoutines } from "./routines.ts";
import { registerRpc } from "./rpc.ts";
import { createOwnerBackfill } from "./owners.ts";
import { createShipDataProvider, createShipService, type ShipDataProvider } from "./ship-data.ts";
import { createTaskGuard } from "./spawn.ts";
import { openNotes } from "./notes.ts";
import { openStore } from "./store.ts";
import { dropTitleSuffixes } from "./title.ts";
import { createTasksClient } from "./tasks-client.ts";
import { TasksTrackerBackend } from "./tracker.ts";

export type StartOptions = {
  captainsDir?: string;
  now?: () => number;
  /** The server machine's time zone for default routines and one-shots; tests override it. */
  defaultTimezone?: string;
  /** How long a Tasks call may take; tests shorten it. */
  tasksDeadlineMs?: number;
  /** How long one routine maintenance item runs before Captain warns; tests shorten it. */
  maintenanceDeadlineMs?: number;
  /** How long a routine fire waits on one bb thread call; tests shorten it. */
  threadDeadlineMs?: number;
  /** How often a watched banner rechecks the crew; tests shorten it. */
  crewPollMs?: number;
  /** How often a watched Drive is scanned; tests shorten it. */
  driveScanMs?: number;
  /** How long the background check gathers pokes before one pass; tests shorten it. */
  pokeDebounceMs?: number;
  /** Override one Captain's background check deadline; tests shorten it. */
  captainDeadlineMs?: number;
  /** Override fallback check deadlines/budget; tests shorten them. */
  fallbackCheck?: CheckOptions["fallback"];
  /** How often a watched Overview rechecks Tasks; tests shorten it. */
  tasksPollMs?: number;
  /** Override GitHub/git ship-data reads; tests inject a fake or local git provider. */
  shipData?: ShipDataProvider;
};

function buildRoutineConfig(
  bb: BbPluginApi,
  store: ReturnType<typeof openStore>,
  files: ReturnType<typeof instructionFiles>,
  now: () => number,
  options: StartOptions,
) {
  return {
    bb,
    store,
    files,
    now,
    automations: createAutomationsClient(bb),
    ...(options.maintenanceDeadlineMs === undefined
      ? {}
      : { maintenanceDeadlineMs: options.maintenanceDeadlineMs }),
    ...(options.threadDeadlineMs === undefined
      ? {}
      : { threadDeadlineMs: options.threadDeadlineMs }),
    defaultTimezone: options.defaultTimezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
}

function buildCheckOptions(options: StartOptions): CheckOptions {
  return {
    ...(options.pokeDebounceMs === undefined ? {} : { pokeDebounceMs: options.pokeDebounceMs }),
    ...(options.captainDeadlineMs === undefined
      ? {}
      : { captainDeadlineMs: options.captainDeadlineMs }),
    ...(options.fallbackCheck === undefined ? {} : { fallback: options.fallbackCheck }),
  };
}

/** Wires the plugin; holds no logic of its own. Returns the parts tests drive. */
export async function start(bb: BbPluginApi, options: StartOptions = {}) {
  const store = openStore(bb);
  const notes = openNotes(bb);
  const registry = createRegistry(store);
  const drive = createDrive();
  const files = instructionFiles(import.meta.url);
  const tasks = createTasksClient(bb, options.tasksDeadlineMs);
  const tracker = new TasksTrackerBackend(tasks);
  const fields = createFields(tracker);
  const now = options.now ?? Date.now;
  const issues = createIssues({ bb, store, tasks, tracker, fields, now });
  const routines = createRoutines(buildRoutineConfig(bb, store, files, now, options));
  const deps: CommandDeps = {
    bb,
    registry,
    store,
    notes,
    drive,
    tracker,
    tasks,
    issues,
    fields,
    files,
    now,
    captainsDir: options.captainsDir ?? join(homedir(), CAPTAINS_FOLDER),
    wakeCheck: () => check.poke(),
    taskGuard: createTaskGuard(),
    routines,
    ship: createShipService(options.shipData ?? createShipDataProvider()),
  };
  const check = createCheck(deps, buildCheckOptions(options));

  bb.agents.configure((context) => {
    // A thread bb is building a session for can take an instruction notice it refused before.
    check.rearm(context.thread.id);
    try {
      return configure(context, {
        registry,
        store,
        drive,
        files,
        now: deps.now,
        warn: (line) => bb.log.warn(line),
      });
    } catch (error) {
      bb.log.warn(`configure failed for ${context.thread.id}: ${(error as Error).message}`);
      return { tools: [], skills: [] };
    }
  });
  const owners = createOwnerBackfill(deps);
  // Started now so the first Overview or `task list` read rarely waits; each read awaits it too.
  const ownersReady = owners.ensure();
  bb.cli.register(captainCli(deps, owners));
  registerRpc(deps, owners, options.crewPollMs, options.driveScanMs, options.tasksPollMs);
  check.register(bb);
  routines.register(bb);
  // Holds turns to a Captain `bb captain migrate` is moving, and to its successor until its first turn.
  registerMigrationFence(bb, store, now);

  // `configure` is synchronous, so the Drive root is read once here and cached.
  const ready = ensureStorageRoot(deps).then(
    () => undefined,
    (error: unknown) =>
      bb.log.warn(`thread-storage root not read yet: ${(error as Error).message}`),
  );
  // Crew bindings, verdicts and reports carried once from Tasks; a failure is retried by the next read.
  const issuesReady = issues.ensure();
  // Tasks may load after Captain: a failure here is retried by the next `verdict`.
  const fieldsReady = fields.ensure().then(
    () => undefined,
    (error: unknown) => bb.log.warn(`verdict fields not defined yet: ${(error as Error).message}`),
  );
  // Captains started before the GenUI mark existed get it on every start, so a
  // reload fixes them with no rerun of `new`.
  const audienceReady = markCaptainsPersonFacing(bb, store).then(
    (warnings) => void warnings.forEach((warning) => bb.log.warn(warning)),
    (error: unknown) =>
      bb.log.warn(`Captains not marked person-facing: ${(error as Error).message}`),
  );
  // Captains started as "<name> Captain" lose the suffix once; the sidebar icon marks them now.
  const titlesReady = dropTitleSuffixes(bb, store, deps.now).then(
    (warnings) => void warnings.forEach((warning) => bb.log.warn(warning)),
    (error: unknown) => bb.log.warn(`Captain titles not checked: ${(error as Error).message}`),
  );
  // Existing Captains without built-in daily routines get them once; maintenance coalesces/retries if Automations is not up yet.
  const defaultsReady = routines.backfillDefaults().then(
    () => undefined,
    (error: unknown) => bb.log.warn(`default routines not seeded yet: ${(error as Error).message}`),
  );
  return {
    store,
    registry,
    drive,
    files,
    check,
    routines,
    issues,
    ship: deps.ship,
    ready,
    fieldsReady,
    audienceReady,
    titlesReady,
    defaultsReady,
    /** The one-time task-owner backfill; it logs its own failure and never rejects. */
    ownersReady,
    /** The one-time issue backfill from Tasks; it logs its own failure and never rejects. */
    issuesReady,
  };
}

const CAPTAINS_FOLDER = "Captains";

export default async function plugin(bb: BbPluginApi): Promise<void> {
  await start(bb);
}
