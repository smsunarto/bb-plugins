import type { BbPluginApi, ExperimentalPluginRpcHandlersWithContext } from "@get-bb/plugin-sdk";
import { LADDER_ROLES, type LadderRole } from "../contract/ladder.ts";
import {
  describeSchedule,
  routinesTag,
  type Routine,
  type RoutineFields,
  type RoutineView,
} from "../contract/routines.ts";
import {
  activeTasksTag,
  captainContract,
  crewOfTag,
  crewTag,
  driveTag,
  HIDDEN_CAPTAINS_TAG,
  LADDERS_TAG,
  type RoutineDraft,
  type RoutineRow,
  type SaveRoutineResult,
} from "../contract/rpc.ts";
import { adoptFromMenu, adoptOptions, crewOf } from "./adopt.ts";
import { routinePresets } from "./default-routines.ts";
import { dismissAsk, finishSteps, moveSteps, resolveAsk } from "./asks.ts";
import { createIdleLinker } from "./ship-links.ts";
import { dismissNote, noteItems, seeNote } from "./notes.ts";
import type { CommandDeps } from "./commands/deps.ts";
import { isActive, listChildren } from "./crew.ts";
import { askToReopen } from "./links.ts";
import { errorMessage, pollSignature, withDeadline } from "./deadline.ts";
import { DEFAULT_LADDERS, roleLadder } from "./ladder.ts";
import type { Captain } from "./registry.ts";
import { ROLE_SPECS } from "./roles.ts";
import { Refusal, refuseWith } from "./output.ts";
import { StaleRoutine } from "./routines.ts";
import { startCaptain } from "./commands/new.ts";
import { captainIcons, setCaptainIcon } from "./icon.ts";
import {
  activeTasksSignature,
  captainActiveTasks,
  captainTasks,
  createPrimaryHost,
  openTasksSignature,
  driveFiles,
  driveSignature,
  watchDrive,
} from "./overview.ts";
import {
  askItems,
  createCrewReads,
  crewRead,
  crewRoster,
  deferItem,
  dismissRow,
  needsYouCount,
  type CrewReads,
  type CrewSnapshot,
} from "./queue.ts";

/** How often a watched banner rechecks the crew for a new or answered interaction. */
export const CREW_POLL_MS = 10_000;
/** How often a watched Overview rechecks Tasks for a change made outside the crew. */
export const TASKS_POLL_MS = 30_000;
/** Runs an opened routine shows. */
const ROUTINE_RUNS_SHOWN = 5;

/** Run a user-only RPC handler, converting `Refusal` errors to plain `Error`s. */
async function asUser<T>(
  caller: { kind: string },
  reason: string,
  run: () => T | Promise<T>,
  fix = "use the Captain's banner",
): Promise<T> {
  if (caller.kind !== "client") throw new Error(`${reason}; ${fix}`);
  try {
    return await run();
  } catch (error) {
    if (error instanceof Refusal) throw new Error(error.message, { cause: error });
    throw error;
  }
}

async function refusalAsResult<T>(
  run: () => Promise<T>,
): Promise<T | { ok: false; blockers: Refusal["blockers"] }> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Refusal) return { ok: false as const, blockers: error.blockers };
    throw error;
  }
}

/**
 * The banner's RPCs. Logic lives in `queue.ts` and `asks.ts`, shared with the
 * CLI; this file maps it onto the contract and keeps the reads fresh.
 */
export function registerRpc(
  deps: CommandDeps,
  crewPollMs: number = CREW_POLL_MS,
  driveScanMs?: number,
  tasksPollMs: number = TASKS_POLL_MS,
): void {
  const { bb } = deps;
  const live = (captainId: string): Captain => {
    const captain = deps.registry.get(captainId);
    if (captain === null) throw new Error(`${captainId} is not a live Captain`);
    return captain;
  };
  const crewReads = createCrewReads(deps);
  const readCrew = (captainId: string) => crewReads.read(captainId);
  const crewUnavailable = new Set<string>();
  const crewRecovered = (captainId: string) => {
    if (crewUnavailable.delete(captainId)) bb.rpc.experimental_invalidate([crewTag(captainId)]);
  };
  const primaryHost = createPrimaryHost(deps);
  const trackCrew = (captainId: string, crewError: string | null) => {
    if (crewError === null) crewRecovered(captainId);
    else crewUnavailable.add(captainId);
  };
  const handlers: ExperimentalPluginRpcHandlersWithContext<typeof captainContract> = {
    ...routineHandlers(deps, live),
    ...settingsHandlers(deps, live),
    ...askHandlers(deps, live),
    tasks: async ({ captainId }) => {
      live(captainId);
      const listing = await captainTasks(deps, readCrew, captainId);
      trackCrew(captainId, listing.crewError);
      return listing;
    },
    activeTasks: async ({ captainId }) => {
      live(captainId);
      const listing = await captainActiveTasks(deps, readCrew, captainId);
      trackCrew(captainId, listing.crewError);
      return listing;
    },
    crew: async ({ captainId }) => {
      live(captainId);
      const { items, sessions, secretSteps } = await crewRead(deps, captainId, readCrew);
      return {
        items,
        ...(sessions.length === 0 ? {} : { sessions }),
        ...(secretSteps.length === 0 ? {} : { secretSteps }),
      };
    },
    crewRoster: async ({ captainId }) => {
      live(captainId);
      return crewRoster(deps, captainId, readCrew);
    },
    drive: ({ captainId }) => {
      live(captainId);
      return driveFiles(deps, primaryHost, captainId);
    },
    needsYou: async ({ keys }) => {
      const ids = [...new Set(keys)];
      const counts = await Promise.all(ids.map((id) => needsYouCount(deps, id, readCrew)));
      return Object.fromEntries(ids.map((id, index) => [id, counts[index] ?? 0]));
    },
    crewOf: ({ keys }) => crewOf(deps, keys),
    adoptOptions: ({ threadId }) => adoptOptions(deps, threadId),
    adopt: (input) =>
      refusalAsResult(async () => {
        const result = await adoptFromMenu(deps, input);
        crewReads.changed(input.captainId);
        bb.rpc.experimental_invalidate([crewTag(input.captainId), crewOfTag(input.threadId)]);
        return result;
      }),
    newCaptain: ({ name, repos }) =>
      refusalAsResult(async () => {
        const started = await startCaptain(deps, { name, repos });
        if (!started.ok) return started;
        const { threadId, state, warnings } = started.captain;
        return { ok: true as const, threadId, state, warnings };
      }),
  };
  const wrapped = Object.fromEntries(
    Object.entries(handlers).map(([key, run]) => [
      key,
      (...args: never[]) =>
        deps.store.guarded(rpcPolicies[key as keyof typeof handlers], () =>
          (run as (...args: never[]) => unknown)(...args),
        ),
    ]),
  );
  bb.rpc.register(captainContract, wrapped as typeof handlers);
  const captainOf = (read: object) => captainOfRead(deps.registry, read);
  // Every watch loop ends with the plugin instance, even one bb never tells to stop.
  const lifetime = new AbortController();
  bb.onDispose(() => lifetime.abort());
  const within = (signal: AbortSignal) => AbortSignal.any([signal, lifetime.signal]);
  registerCrewWatch(
    deps,
    captainOf,
    within,
    createCrewWatch(deps, crewPollMs, crewReads.changed, lifetime),
    { crewReads, crewUnavailable, crewRecovered, tasksPollMs },
  );
  registerDriveScan(deps, captainOf, within, driveScanMs);

  registerEvents(deps, crewReads.changed, lifetime.signal);
}

type CaptainHandlers = Partial<ExperimentalPluginRpcHandlersWithContext<typeof captainContract>>;
type LiveCaptain = (captainId: string) => Captain;

function settingsHandlers(deps: CommandDeps, live: LiveCaptain) {
  const { bb } = deps;
  const ladderOf = (role: LadderRole) => ({
    role,
    label: ROLE_SPECS[role].label,
    ...roleLadder(deps.store, role),
    defaults: [...DEFAULT_LADDERS[role]],
  });
  return {
    ladders: () => ({ roles: LADDER_ROLES.map(ladderOf) }),
    setLadder: ({ role, rungs }) => {
      deps.store.setLadderJson(role, rungs === null ? null : JSON.stringify(rungs), deps.now());
      bb.rpc.experimental_invalidate([LADDERS_TAG]);
      return ladderOf(role);
    },
    captains: () => ({
      ...(deps.store.maintenance().enabled ? { maintenance: true } : {}),
      ids: deps.store.liveCaptainIdentities().map((captain) => captain.threadId),
    }),
    hiddenCaptains: () => ({ ids: deps.store.hiddenCaptainIds() }),
    setHidden: ({ captainId, hidden }) => {
      live(captainId);
      deps.store.setCaptainHidden(captainId, hidden ? deps.now() : null);
      bb.rpc.experimental_invalidate([HIDDEN_CAPTAINS_TAG]);
      return { hidden };
    },
    homeProjects: () => ({
      projectIds: [
        ...new Set(deps.store.liveCaptainIdentities().map((captain) => captain.homeProjectId)),
      ],
    }),
    icons: ({ keys }) => captainIcons(deps, keys),
    captainIcons: () => ({
      captains: deps.store.liveCaptainIdentities().map((captain) => ({
        threadId: captain.threadId,
        name: captain.name,
        icon: deps.store.captainIcon(captain.threadId),
      })),
    }),
    setIcon: ({ captainId, icon }) => setCaptainIcon(deps, captainId, icon),
  } satisfies CaptainHandlers;
}

function askHandlers(deps: CommandDeps, live: LiveCaptain) {
  const ownedAsk = (captainId: string, askId: string) => {
    const ask = deps.store.ask(askId);
    return ask !== null && ask.captainId === captainId ? ask : null;
  };
  return {
    asks: ({ captainId }) => ({ items: askItems(deps, captainId) }),
    notes: ({ captainId }) => ({
      items: noteItems(deps, captainId, deps.store.captain(captainId)?.homeProjectId ?? null),
    }),
    reopenBrowser: (input, { experimental_caller: caller }) =>
      asUser(caller, "only the user can ask crew to reopen a browser", () =>
        askToReopen(deps, input.captainId, input.threadId, input.sessionId),
      ),
    seeNote: ({ captainId, noteId }, { experimental_caller: caller }) =>
      asUser(caller, "only the user can see a note", () => ({
        seenAt: seeNote(deps, captainId, noteId).seenAt,
      })),
    dismiss: ({ captainId, key, threadId }, { experimental_caller: caller }) =>
      asUser(caller, "only the user can dismiss a banner item", async () => {
        if (key.startsWith("note:")) {
          const noteId = key.slice("note:".length);
          return {
            dismissedAt:
              dismissNote(deps, captainId, noteId, "user").note.dismissedAt ?? deps.now(),
          };
        }
        live(captainId);
        if (!key.startsWith("ask:")) {
          await dismissRow(deps, captainId, key, threadId);
          return { dismissedAt: deps.now() };
        }
        const ask = ownedAsk(captainId, key.slice("ask:".length));
        if (ask === null) {
          refuseWith(`no ${key} on ${captainId}`, "reload the banner");
        }
        const { ask: dismissed, warning } = await dismissAsk(deps, ask.id);
        // The Dismiss holds; the background check retries the wake.
        if (warning !== null) deps.bb.log.warn(`${ask.id} dismissal: ${warning}`);
        return { dismissedAt: dismissed.dismissedAt ?? deps.now() };
      }),
    resolveAsk: ({ askId, answer, feedback }, { experimental_caller: caller }) =>
      asUser(
        caller,
        "only the user answers an ask",
        async () => {
          const { state, notes } = await resolveAsk(
            deps,
            askId,
            answer ?? null,
            null,
            feedback ?? null,
          );
          return { state, warnings: notes };
        },
        "answer it in the banner",
      ),
    moveSteps: ({ askId, at, mark }, { experimental_caller: caller }) =>
      asUser(caller, "only the user walks a steps ask", () => ({
        progress: moveSteps(deps, askId, { at, mark }),
      })),
    finishSteps: ({ askId }, { experimental_caller: caller }) =>
      asUser(caller, "only the user walks a steps ask", async () => {
        const { state, notes } = await finishSteps(deps, askId);
        return { state, warnings: notes };
      }),
    defer: ({ captainId, key, action, until }) => {
      live(captainId);
      return deferItem(deps, captainId, key, action, until);
    },
    shipReview: async ({ captainId, askId }) => {
      const captain = live(captainId);
      const ask = ownedAsk(captainId, askId);
      return ask === null
        ? { summary: null, unavailableReason: `no ask ${askId} on ${captainId}` }
        : deps.ship.review(deps, captain, ask);
    },
    shipTaskTitle: async ({ captainId, askId }) => {
      live(captainId);
      const ask = ownedAsk(captainId, askId);
      if (ask === null || ask.kind !== "ship" || ask.taskKey === null) return { title: null };
      const task = await deps.tasks.getTaskByKey(ask.taskKey).catch(() => null);
      return { title: task?.title ?? null };
    },
  } satisfies CaptainHandlers;
}

/**
 * A watched banner or Overview: bb's thread events cover run states; a new or
 * answered interaction has no event, so the crew list is rechecked while
 * watched. Both reads share one loop per Captain. The Overview's tasks and the
 * banner's narrow activeTasks each recheck Tasks with their own signature.
 */
const TASK_WATCH_POLICIES = {
  tasks: { signature: openTasksSignature, tag: crewTag },
  activeTasks: { signature: activeTasksSignature, tag: activeTasksTag },
} as const;

function registerCrewWatch(
  deps: CommandDeps,
  captainOf: (read: object) => string | null,
  within: (signal: AbortSignal) => AbortSignal,
  crewWatch: (captainId: string, signal: AbortSignal) => Promise<void>,
  tasksState: {
    crewReads: CrewReads;
    crewUnavailable: ReadonlySet<string>;
    crewRecovered: (id: string) => void;
    tasksPollMs: number;
  },
): void {
  for (const method of ["crew", "crewRoster", "tasks", "activeTasks"] as const) {
    deps.bb.rpc.experimental_whileWatched(method, async (read, watched) => {
      const captainId = captainOf(read);
      if (captainId === null) return;
      const signal = within(watched);
      if (method === "tasks" || method === "activeTasks") {
        await Promise.all([
          crewWatch(captainId, signal),
          watchTasks(deps, captainId, signal, tasksState.tasksPollMs, {
            ...tasksState,
            ...TASK_WATCH_POLICIES[method],
          }),
        ]);
        return;
      }
      return crewWatch(captainId, signal);
    });
  }
}

/**
 * While a Captain's tasks or activeTasks read is watched, compare its tasks
 * signature every `pollMs` and refresh its tag when they changed. A check that
 * starts or stops failing refreshes it too: the read then labels its rows as
 * not refreshed, and later replaces them, even when nothing else changed. If a
 * read had missing crew, also check whether that lookup has recovered.
 */
async function watchTasks(
  deps: CommandDeps,
  captainId: string,
  signal: AbortSignal,
  pollMs: number,
  {
    crewReads,
    crewUnavailable,
    crewRecovered,
    signature,
    tag,
  }: {
    crewReads: CrewReads;
    crewUnavailable: ReadonlySet<string>;
    crewRecovered: (id: string) => void;
    signature: (
      deps: Pick<CommandDeps, "registry" | "store" | "tasks">,
      captainId: string,
    ) => Promise<string>;
    tag: (captainId: string) => string;
  },
): Promise<void> {
  let recovery: CrewSnapshot | undefined;
  await pollSignature(
    pollMs,
    signal,
    async () => {
      if (recovery === undefined && crewUnavailable.has(captainId)) {
        recovery = crewReads.read(captainId);
        void recovery.rowsError.then(
          (error) => {
            recovery = undefined;
            if (!signal.aborted && error === null) crewRecovered(captainId);
            return undefined;
          },
          () => {
            recovery = undefined;
          },
        );
      }
      return signature(deps, captainId).then(
        (value) => `ok:${value}`,
        () => "err",
      );
    },
    () => {
      crewReads.changed(captainId, recovery);
      deps.bb.rpc.experimental_invalidate([tag(captainId)]);
    },
  );
}

/** While a `drive` read is watched, scan its Drive and refresh it when it changed. */
function registerDriveScan(
  deps: CommandDeps,
  captainOf: (read: object) => string | null,
  within: (signal: AbortSignal) => AbortSignal,
  driveScanMs: number | undefined,
): void {
  const { bb } = deps;
  bb.rpc.experimental_whileWatched("drive", (read, watched) => {
    const captainId = captainOf(read);
    if (captainId === null) return Promise.resolve();
    const signal = within(watched);
    return watchDrive({
      scan: () => driveSignature(deps, captainId),
      baseline: () => deps.registry.driveBaseline(captainId),
      setBaseline: (signature) => deps.registry.setDriveBaseline(captainId, signature),
      signal,
      onChange: () => bb.rpc.experimental_invalidate([driveTag(captainId)]),
      ...(driveScanMs === undefined ? {} : { scanMs: driveScanMs }),
    });
  });
}

/** The live Captain a watched read names, or null. */
function captainOfRead(registry: CommandDeps["registry"], read: object): string | null {
  if (!("input" in read)) return null;
  const captainId = (read.input as { captainId?: unknown } | null)?.captainId;
  return typeof captainId === "string" && registry.get(captainId) !== null ? captainId : null;
}

/** Bound on each read of the Captain's own state in the crew watch. */
const OWN_READ_DEADLINE_MS = 8_000;

/**
 * The Captain's pending interaction ids, as part of the crew watch's shape:
 * `""` while idle, so its turns starting and ending raise no event (the
 * thread events do that), while a form appearing or being answered does. A
 * form waits only in a running turn, so an idle Captain costs one thread read
 * and no interaction read. Null when either read fails or times out.
 */
export async function ownPendingShape(
  bb: Pick<BbPluginApi, "sdk">,
  captainId: string,
  signal: AbortSignal,
): Promise<string | null> {
  try {
    const thread = await withDeadline(
      (bounded) => bb.sdk.threads.get({ threadId: captainId, signal: bounded }),
      OWN_READ_DEADLINE_MS,
      signal,
    );
    if (!isActive(thread.status)) return "";
    const list = await withDeadline(
      (bounded) => bb.sdk.threads.interactions.list({ threadId: captainId, signal: bounded }),
      OWN_READ_DEADLINE_MS,
      signal,
    );
    const pending = list.filter((each) => each.status === "pending").map((each) => each.id);
    return pending.join("+");
  } catch {
    return null;
  }
}

/**
 * One crew poll per Captain however many of its reads are watched: the first
 * watcher starts it, the last one to leave stops it. Resolves for each
 * watcher when its own `signal` aborts. A read that finds the plugin context
 * gone (a reload or disable) ends `lifetime`, which stops every loop at once
 * instead of failing on every tick.
 */
function createCrewWatch(
  deps: CommandDeps,
  crewPollMs: number,
  changed: (captainId: string) => void,
  lifetime: AbortController,
) {
  const { bb } = deps;
  const loops = new Map<string, { watchers: number; stop: AbortController }>();
  lifetime.signal.addEventListener(
    "abort",
    () => {
      for (const loop of loops.values()) loop.stop.abort();
      loops.clear();
    },
    { once: true },
  );

  function poll(captainId: string, signal: AbortSignal): Promise<void> {
    let own = "";
    return pollSignature(
      crewPollMs,
      signal,
      async () => {
        try {
          const [threads, pending] = await Promise.all([
            listChildren(bb, captainId, false, signal),
            ownPendingShape(bb, captainId, signal),
          ]);
          if (signal.aborted) return null;
          if (pending !== null) own = pending;
          return [
            own,
            ...threads.map(
              (thread) =>
                `${thread.id}:${thread.title ?? ""}:${thread.status}:${thread.hasPendingInteraction}`,
            ),
          ].join(",");
        } catch (error) {
          if (signal.aborted) return null;
          if (isContextGone(error)) {
            lifetime.abort();
            return null;
          }
          try {
            bb.log.warn(`crew watch for ${captainId}: ${errorMessage(error)}`);
          } catch {
            lifetime.abort();
          }
          return null;
        }
      },
      () => {
        changed(captainId);
        bb.rpc.experimental_invalidate([crewTag(captainId)]);
      },
    );
  }

  return (captainId: string, signal: AbortSignal): Promise<void> =>
    new Promise((resolve) => {
      if (signal.aborted || lifetime.signal.aborted) return resolve();
      let loop = loops.get(captainId);
      if (loop === undefined) {
        loop = { watchers: 0, stop: new AbortController() };
        loops.set(captainId, loop);
        void poll(captainId, loop.stop.signal);
      }
      loop.watchers += 1;
      const own = loop;
      signal.addEventListener(
        "abort",
        () => {
          own.watchers -= 1;
          if (own.watchers === 0) {
            own.stop.abort();
            if (loops.get(captainId) === own) loops.delete(captainId);
          }
          resolve();
        },
        { once: true },
      );
    });
}

/**
 * Refresh a Captain's crew read when it or one of its children changes run
 * state, or a child starts waiting on an interaction. A thread's crew record
 * is written as it is attached, before its run state or parent next changes,
 * so the same events refresh its row in the thread menus.
 */
function registerEvents(
  deps: CommandDeps,
  changed: (captainId: string) => void,
  signal: AbortSignal,
): void {
  const { bb } = deps;
  const captainOf = (thread: { id: string; parentThreadId: string | null }) =>
    deps.registry.get(thread.id) ?? deps.registry.get(thread.parentThreadId);
  const refresh = ({ thread }: { thread: { id: string; parentThreadId: string | null } }) => {
    const captain = captainOf(thread);
    if (captain !== null) changed(captain.threadId);
    bb.rpc.experimental_invalidate(
      captain === null ? [crewOfTag(thread.id)] : [crewTag(captain.threadId), crewOfTag(thread.id)],
    );
  };
  const linkOnIdle = createIdleLinker(deps, signal);
  for (const event of [
    "thread.created",
    "thread.active",
    "thread.idle",
    "thread.failed",
    "thread.archived",
    "thread.unarchived",
    "experimental_thread.parentChanged",
    "interaction.pending",
  ] as const) {
    bb.events.on(event, (payload) => {
      refresh(payload);
      if (event !== "thread.idle") return;
      const ownCaptain = deps.registry.get(payload.thread.id);
      if (ownCaptain === null) return;
      if (deps.store.maintenance().enabled) return;
      return deps.store.guarded("freeze", () => linkOnIdle(ownCaptain.threadId));
    });
  }
}

/** A routine's live schedule as Automations last gave it. */
type LiveSchedule = Pick<RoutineView, "automation" | "automationError" | "done" | "missed">;

const liveOf = (view: RoutineView): LiveSchedule => ({
  automation: view.automation,
  automationError: view.automationError,
  done: view.done,
  missed: view.missed,
});

/**
 * The Overview's Routines RPCs over the routine service the CLI uses. Every
 * call names its Captain and is refused for a routine of another one.
 *
 * The list never waits on Automations: it answers from `data.db` with the
 * live schedule last read for each routine, then reads Automations in the
 * background and refreshes the list's tag when that read changed anything.
 */
function routineHandlers(deps: CommandDeps, live: LiveCaptain) {
  const serverTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const schedules = new Map<string, Map<string, LiveSchedule>>();
  const reading = new Map<string, { again: boolean }>();
  const known = (captainId: string) => {
    let map = schedules.get(captainId);
    if (map === undefined) schedules.set(captainId, (map = new Map()));
    return map;
  };
  const publish = (captainId: string) =>
    deps.bb.rpc.experimental_invalidate([routinesTag(captainId)]);
  const pendingPublish = new Map<string, ReturnType<typeof setImmediate>>();
  const publishSoon = (captainId: string) => {
    if (pendingPublish.has(captainId)) return;
    pendingPublish.set(
      captainId,
      setImmediate(() => {
        pendingPublish.delete(captainId);
        publish(captainId);
      }),
    );
  };
  deps.bb.onDispose(() => {
    for (const handle of pendingPublish.values()) clearImmediate(handle);
    pendingPublish.clear();
  });

  const rememberWrite = (view: RoutineView) => {
    const map = known(view.captainId);
    const next = liveOf(view);
    const changed = JSON.stringify(map.get(view.id)) !== JSON.stringify(next);
    map.set(view.id, next);
    if (changed) publish(view.captainId);
  };
  const owned = (captainId: string, routineId: string): Routine => {
    live(captainId);
    const routine = deps.store.routine(routineId);
    if (routine === null || routine.captainId !== captainId)
      throw new Error(`${captainId} has no routine ${routineId}`);
    return routine;
  };
  const row = (routine: Routine): RoutineRow => {
    const last = schedules.get(routine.captainId)?.get(routine.id);
    return {
      ...routine,
      when: describeSchedule(
        routine.schedule,
        "at" in routine.schedule ? serverTimezone : undefined,
      ),
      lastRun: deps.store.routineRuns(routine.id, 1)[0] ?? null,
      ...(last ?? { automation: null, automationError: null, done: false, missed: false }),
      scheduleLoading: last === undefined,
    };
  };
  const readSchedules = (captainId: string): void => {
    const running = reading.get(captainId);
    if (running !== undefined) {
      running.again = true;
      return;
    }
    const pass = { again: false };
    reading.set(captainId, pass);
    void (async () => {
      try {
        do {
          pass.again = false;
          const routines = deps.store.routinesOf(captainId);
          const map = known(captainId);
          for (const id of map.keys()) {
            if (!routines.some((routine) => routine.id === id)) map.delete(id);
          }
          await Promise.all(
            routines.map(async (routine) => {
              const previous = map.get(routine.id);
              const view = await deps.routines.view(routine).catch(() => null);
              if (view === null || map.get(routine.id) !== previous) return;
              const next = liveOf(view);
              if (JSON.stringify(previous) === JSON.stringify(next)) return;
              if (deps.store.routine(routine.id)?.updatedAt !== routine.updatedAt) return;
              map.set(routine.id, next);
              publishSoon(captainId);
            }),
          );
        } while (pass.again);
      } finally {
        reading.delete(captainId);
      }
    })().catch((error: unknown) =>
      deps.bb.log.warn(`routine schedules of ${captainId}: ${errorMessage(error)}`),
    );
  };
  return {
    routinePresets: () => ({ presets: routinePresets(deps.files) }),
    routines: ({ captainId }: { captainId: string }) => {
      live(captainId);
      const rows = deps.store.routinesOf(captainId).map(row);
      readSchedules(captainId);
      return { routines: rows, serverTimezone };
    },
    routineRuns: ({
      captainId,
      routineId,
      limit,
      runId,
    }: {
      captainId: string;
      routineId: string;
      limit?: number | undefined;
      runId?: string | undefined;
    }) => {
      const routine = owned(captainId, routineId);
      if (runId !== undefined) {
        const found = deps.store.routineTestResult(routine.id, runId);
        return { runs: found === null ? [] : [found] };
      }
      return { runs: deps.store.routineRuns(routine.id, limit ?? ROUTINE_RUNS_SHOWN) };
    },
    routineAction: async ({
      captainId,
      routineId,
      action,
    }: {
      captainId: string;
      routineId: string;
      action: "pause" | "resume" | "run" | "delete";
    }) => {
      const routine = owned(captainId, routineId);
      const requestedAt = deps.now();
      try {
        const result = await deps.routines.act(routine, action);
        if (result.view === null) schedules.get(captainId)?.delete(routineId);
        else rememberWrite(result.view);
        return { runId: result.runId, requestedAt };
      } catch (error) {
        if (error instanceof Refusal) throw new Error(error.message, { cause: error });
        throw error;
      }
    },
    saveRoutine: async ({
      captainId,
      routineId,
      updatedAt,
      routine: draft,
    }: {
      captainId: string;
      routineId?: string | undefined;
      updatedAt?: number | undefined;
      routine: RoutineDraft;
    }): Promise<SaveRoutineResult> => {
      try {
        if (routineId === undefined) {
          const { threadId, name, homeProjectId } = live(captainId);
          const created = await deps.routines.create({ threadId, name, homeProjectId }, draft);
          rememberWrite(created);
          return { ok: true, routine: created };
        }
        const routine = owned(captainId, routineId);
        const updated = await deps.routines.update(
          routine,
          (committed) => changes(committed, draft),
          updatedAt,
        );
        rememberWrite(updated);
        return { ok: true, routine: updated };
      } catch (error) {
        if (error instanceof Refusal)
          return { ok: false, blockers: error.blockers, stale: error instanceof StaleRoutine };
        throw error;
      }
    },
  };
}

/**
 * The fields a form save changes. `update` treats any schedule it is given as
 * new, so an unchanged one is left out: a one-shot that already ran stays
 * editable by name or instruction.
 */
function changes(before: Routine, draft: RoutineDraft): Partial<RoutineFields> {
  const words = (text: string) => text.trim().split(/\s+/u).join(" ");
  const sameSchedule =
    "at" in draft.schedule
      ? "at" in before.schedule && before.schedule.at === draft.schedule.at
      : "cron" in before.schedule &&
        words(draft.schedule.cron) === before.schedule.cron &&
        draft.schedule.timezone.trim() === before.schedule.timezone;
  return {
    ...(draft.name.trim() === before.name ? {} : { name: draft.name }),
    ...(draft.instruction.trim() === before.instruction ? {} : { instruction: draft.instruction }),
    ...(sameSchedule ? {} : { schedule: draft.schedule }),
  };
}

/**
 * An error that no retry of the same call can fix, because this plugin
 * instance is finished: bb's stale-context error after a reload or disable,
 * or its closed database.
 */
export function isContextGone(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.name === "PluginContextStaleError" ||
    /database connection is not open|database is closed/iu.test(error.message)
  );
}
export const rpcPolicies = {
  ladders: "allow",
  setLadder: "allow",
  captains: "allow",
  hiddenCaptains: "allow",
  setHidden: "allow",
  homeProjects: "allow",
  asks: "allow",
  notes: "allow",
  crew: "allow",
  crewRoster: "allow",
  tasks: "allow",
  activeTasks: "allow",
  drive: "allow",
  resolveAsk: "record",
  moveSteps: "allow",
  finishSteps: "record",
  defer: "allow",
  dismiss: "record",
  reopenBrowser: "freeze",
  seeNote: "allow",
  needsYou: "allow",
  newCaptain: "freeze",
  crewOf: "allow",
  adoptOptions: "allow",
  adopt: "freeze",
  icons: "allow",
  captainIcons: "allow",
  routines: "allow",
  routinePresets: "allow",
  routineRuns: "allow",
  routineAction: "freeze",
  saveRoutine: "freeze",
  setIcon: "allow",
  shipReview: "allow",
  shipTaskTitle: "allow",
} satisfies Record<
  keyof ExperimentalPluginRpcHandlersWithContext<typeof captainContract>,
  import("./maintenance.ts").Policy
>;
