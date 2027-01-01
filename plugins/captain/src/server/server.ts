import { registerEvidence } from "./evidence-store.ts";
import { registerItemImages } from "./item-images.ts";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { instructionFiles } from "@bb-plugins/instructions";
import { Effect } from "effect";
import { homedir } from "node:os";
import { join } from "node:path";
import { createAutomationsClient } from "./automations-client.ts";
import { createCheck, type CheckOptions } from "./check.ts";
import { captainCli } from "./cli.ts";
import { ensureStorageRoot, type CommandDeps } from "./commands/deps.ts";
import { configure } from "./configure.ts";
import { createDrive } from "./drive.ts";
import { call, supervised } from "./effects.ts";
import { registerDailyPurge } from "./drive-purge.ts";
import { createIssues } from "./issues.ts";
import { leased } from "./locks.ts";
import { createRegistry } from "./registry.ts";
import { createRoutines } from "./routines.ts";
import { registerRpc } from "./rpc.ts";
import { captainRuntime } from "./runtime.ts";
import { createShipDataProvider, type ShipDataProvider } from "./forge.ts";
import { createShipService } from "./ship-data.ts";
import { createTaskGuard } from "./spawn.ts";
import { holdStopped } from "./stopped.ts";
import { openNotes } from "./notes.ts";
import { openStore } from "./store.ts";
import { onLocalTasks } from "./store/local-tasks.ts";
import { registerNeedsLinear } from "./needs-linear.ts";
import { selectTasksClient } from "./tasks-v2.ts";
import { bindings } from "./native-bindings.ts";
import { nativeTasks } from "./native-tasks.ts";

export type StartOptions = {
  expectedActorId?: string;
  captainsDir?: string;
  now?: () => number;
  /** The server machine's time zone for default routines and one-shots; tests override it. */
  defaultTimezone?: string;
  /** How long a Tasks call may take; tests shorten it. */
  tasksDeadlineMs?: number;
  /** How long dispatch waits for bb to create a thread; tests shorten it. */
  spawnDeadlineMs?: number;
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
  obligationOverdueMs?: number;
  captainDeadlineMs?: number;
  /** Override fallback check deadlines/budget; tests shorten them. */
  fallbackCheck?: CheckOptions["fallback"];
  /** How often a watched Overview rechecks Tasks; tests shorten it. */
  tasksPollMs?: number;
  /** Override GitHub/git ship-data reads; tests inject a fake or local git provider. */
  shipData?: ShipDataProvider;
};

function buildTasks(
  bb: BbPluginApi,
  store: ReturnType<typeof openStore>,
  registry: ReturnType<typeof createRegistry>,
  now: () => number,
  warn: (message: string) => void,
  options: StartOptions,
) {
  const client = selectTasksClient(bb, "v2", options.tasksDeadlineMs);
  bb.onDispose(() => client.invalidate());
  const native = bindings(client, store, registry, warn, now);
  const tasks = nativeTasks(client, native, store, {
    expectedActorId: options.expectedActorId,
    now,
    warn,
  });
  return { tasks, native, client };
}

/** Wires the plugin; holds no logic of its own. Returns the parts tests drive. */
export async function start(bb: BbPluginApi, options: StartOptions = {}) {
  const runtime = await captainRuntime(bb);
  const { entry, service, run, fork } = runtime;
  const store = openStore(bb);
  registerEvidence(bb, store);
  registerItemImages(bb, store);
  const warn = (message: string) => bb.log.warn(message);
  const notes = openNotes(bb);
  const registry = createRegistry(store);
  const drive = createDrive();
  const files = instructionFiles(import.meta.url);
  const now = options.now ?? Date.now;
  const { tasks, native, client } = buildTasks(bb, store, registry, now, warn, options);
  const issues = createIssues({ bb, store, tasks, now });
  const routines = createRoutines({
    fork,
    driveDir: registry.driveDir,
    issues,
    bb,
    store,
    files,
    now,
    automations: createAutomationsClient(bb),
    maintenanceDeadlineMs: options.maintenanceDeadlineMs,
    threadDeadlineMs: options.threadDeadlineMs,
    defaultTimezone: options.defaultTimezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
  });
  const deps: CommandDeps = {
    run,
    fork,
    native,
    client,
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
    obligationOverdueMs: options.obligationOverdueMs,
    wakeCheck: () => check.poke(),
    spawnDeadlineMs: options.spawnDeadlineMs,
    taskGuard: createTaskGuard(),
    routines,
    ship: createShipService(options.shipData ?? createShipDataProvider(bb)),
  };
  // BB queues assignment notices even for muted children. Hold ordinary dispatch
  // through delivery. Explicit Send-now of the verified continuation bypasses hooks.
  bb.experimental_hooks.on("message.dispatch", (message) =>
    store.holdsDispatch(message.thread.id)
      ? { action: "wait", reason: "Waiting for Captain handoff", recheckAt: Date.now() + 30000 }
      : entry(holdStopped(deps, message)),
  );
  const check = createCheck(deps, {
    pokeDebounceMs: options.pokeDebounceMs,
    obligationOverdueMs: options.obligationOverdueMs,
    captainDeadlineMs: options.captainDeadlineMs,
    fallback: options.fallbackCheck,
  });

  bb.agents.configure((context) => {
    // A thread bb is building a session for can take an instruction notice it refused before.
    check.rearm(context.thread.id);
    try {
      return configure(context, { registry, store, drive, files, now: deps.now, warn });
    } catch (error) {
      warn(`configure failed for ${context.thread.id}: ${(error as Error).message}`);
      return { tools: [], skills: [] };
    }
  });
  bb.cli.register(captainCli(deps));
  registerRpc(deps, runtime, options);
  issues.register(bb);
  check.register(bb, service);
  routines.register(bb, service);
  const purges = registerDailyPurge(deps, service);

  // `configure` is synchronous, so the Drive root is read once here and cached.
  const ready = run(
    call(() => ensureStorageRoot(deps)).pipe(
      supervised((error) => warn(`thread-storage root not read yet: ${error.message}`)),
    ),
  );
  // Retry unseeded defaults and refresh unedited defaults whose prompt changed.
  const defaultsReady = run(
    (store.maintenance().enabled
      ? Effect.void
      : leased(() => store.admit("freeze"))(routines.backfillDefaults())
    ).pipe(supervised((error) => warn(`default routines not synced yet: ${error.message}`))),
  );
  return {
    store,
    tasks,
    registry,
    drive,
    files,
    check,
    routines,
    purges,
    issues,
    ship: deps.ship,
    ready,
    defaultsReady,
  };
}

const CAPTAINS_FOLDER = "Captains";

export default async function plugin(bb: BbPluginApi): Promise<void> {
  // Before anything that writes: this install's data is not this version's to touch.
  if (onLocalTasks(bb.storage.database())) registerNeedsLinear(bb);
  else await start(bb);
}
