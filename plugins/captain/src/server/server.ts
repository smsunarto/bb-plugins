import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { instructionFiles } from "@bb-plugins/instructions";
import { homedir } from "node:os";
import { join } from "node:path";
import { createAutomationsClient } from "./automations-client.ts";
import { createCheck, type CheckOptions } from "./check.ts";
import { captainCli } from "./cli.ts";
import { ensureStorageRoot, type CommandDeps } from "./commands/deps.ts";
import { configure } from "./configure.ts";
import { createDrive } from "./drive.ts";
import { createIssues } from "./issues.ts";
import { createRegistry } from "./registry.ts";
import { createRoutines } from "./routines.ts";
import { registerRpc } from "./rpc.ts";
import { createShipDataProvider, createShipService, type ShipDataProvider } from "./ship-data.ts";
import { createTaskGuard } from "./spawn.ts";
import { openNotes } from "./notes.ts";
import { openStore } from "./store.ts";
import { selectTasksClient } from "./tasks-v2.ts";
import { bindings } from "./native-bindings.ts";
import { nativeTasks } from "./native-tasks.ts";

export type StartOptions = {
  expectedActorId?: string;
  tasksMode?: "v1" | "v2";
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
  const store = openStore(
    bb,
    options.tasksMode === undefined ? undefined : options.tasksMode === "v2",
  );
  const tasksMode = store.native ? "v2" : "v1";
  // BB queues assignment notices even for muted children. Hold ordinary dispatch
  // through delivery. Explicit Send-now of the verified continuation bypasses hooks.
  bb.experimental_hooks.on("message.dispatch", ({ thread }) =>
    store.holdsDispatch(thread.id)
      ? { action: "wait", reason: "Waiting for Captain handoff", recheckAt: Date.now() + 30000 }
      : { action: "proceed" },
  );
  const notes = openNotes(bb, tasksMode === "v2");
  const registry = createRegistry(store);
  const drive = createDrive();
  const files = instructionFiles(import.meta.url);
  const client = tasksMode === "v2" ? selectTasksClient(bb, "v2") : null;
  const native = client && bindings(client, store, registry, (message) => bb.log.warn(message));
  const tasks =
    client && native
      ? nativeTasks(client, native, store, {
          expectedActorId: options.expectedActorId,
          now: options.now ?? Date.now,
          warn: (message) => bb.log.warn(message),
        })
      : selectTasksClient(bb, "v1", options.tasksDeadlineMs);
  const now = options.now ?? Date.now;
  const issues = createIssues({ bb, store, tasks, now });
  const routines = createRoutines(buildRoutineConfig(bb, store, files, now, options));
  const deps: CommandDeps = {
    tasksMode,
    ...(native ? { native, client: client! } : {}),
    bb,
    registry,
    store,
    notes,
    drive,
    tasks,
    issues,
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
  bb.cli.register(captainCli(deps));
  registerRpc(deps, options.crewPollMs, options.driveScanMs, options.tasksPollMs);
  issues.register(bb);
  check.register(bb);
  routines.register(bb);

  // `configure` is synchronous, so the Drive root is read once here and cached.
  const ready = ensureStorageRoot(deps).then(
    () => undefined,
    (error: unknown) =>
      bb.log.warn(`thread-storage root not read yet: ${(error as Error).message}`),
  );
  // Retry unseeded defaults and refresh unedited defaults whose prompt changed.
  const defaultsReady = (
    store.maintenance().enabled
      ? Promise.resolve()
      : store.guarded("freeze", () => routines.backfillDefaults())
  ).then(
    () => undefined,
    (error: unknown) => bb.log.warn(`default routines not synced yet: ${(error as Error).message}`),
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
    defaultsReady,
  };
}

const CAPTAINS_FOLDER = "Captains";

export default async function plugin(bb: BbPluginApi): Promise<void> {
  await start(bb);
}
