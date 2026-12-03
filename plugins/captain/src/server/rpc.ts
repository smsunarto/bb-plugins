import type { BbPluginApi } from "@get-bb/plugin-sdk";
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
  LADDERS_TAG,
  type RoutineDraft,
  type RoutineRow,
  type SaveRoutineResult,
} from "../contract/rpc.ts";
import { adoptFromMenu, adoptOptions, crewOf } from "./adopt.ts";
import { routinePresets } from "./routine-presets.ts";
import {
  dismissAsk,
  finishSteps,
  moveSteps,
  resolveAsk,
  sendDismissWake,
  undismissAsk,
} from "./asks.ts";
import { DISMISS_WAKE_DELAY_MS } from "../contract/queue.ts";
import { createIdleLinker } from "./idle-links.ts";
import { dismissNote, noteItems, seeNote, undismissNote } from "./notes.ts";
import type { CommandDeps } from "./commands/deps.ts";
import { isActive, listChildren } from "./crew.ts";
import { askToReopen } from "./links.ts";
import { withDeadline } from "./deadline.ts";
import { DEFAULT_LADDERS, roleLadder } from "./ladder.ts";
import type { OwnerBackfill } from "./owners.ts";
import { ROLE_SPECS } from "./roles.ts";
import { Refusal } from "./output.ts";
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
  markSeen,
  needsYouCount,
  sinceYouLeft,
  type CrewReads,
  type CrewSnapshot,
  undismissRow,
} from "./queue.ts";

/** How often a watched banner rechecks the crew for a new or answered interaction. */
export const CREW_POLL_MS = 10_000;
/** How often a watched Overview rechecks Tasks for a change made outside the crew. */
export const TASKS_POLL_MS = 30_000;
/** Runs an opened routine shows. */
const ROUTINE_RUNS_SHOWN = 5;

/**
 * A banner write only the user makes, from a bb client; another plugin never
 * acts for them. A refusal reaches the app as its message.
 */
function asUserOnly<T>(caller: { kind: string }, verb: string, run: () => T): T {
  try {
    if (caller.kind !== "client") {
      throw new Refusal([{ reason: `only the user can ${verb}`, fix: "use the Captain's banner" }]);
    }
    return run();
  } catch (error) {
    if (error instanceof Refusal) throw new Error(error.message, { cause: error });
    throw error;
  }
}

/** Run a steps ask's move or finish for the user only; refusals become plain errors. */
async function asUser<T>(caller: { kind: string }, run: () => T | Promise<T>): Promise<T> {
  try {
    if (caller.kind !== "client") {
      throw new Refusal([
        { reason: "only the user walks a steps ask", fix: "use the Captain's banner" },
      ]);
    }
    return await run();
  } catch (error) {
    if (error instanceof Refusal) throw new Error(error.message, { cause: error });
    throw error;
  }
}

/**
 * Dismiss and its Undo for every banner row, the user's only. A dismissed
 * ask's wake goes out from a timer once the undo window has passed; the
 * timers stop with the plugin, and the background check sends any wake a
 * stopped timer left, as it does every undelivered answer.
 */
function dismissHandlers(deps: CommandDeps) {
  const timers = new Set<ReturnType<typeof setTimeout>>();
  deps.bb.onDispose(() => {
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
  });
  const wakeLater = (askId: string) => {
    const send = async () => {
      try {
        const warning = await sendDismissWake(deps, askId);
        if (warning !== null) deps.bb.log.warn(`${askId} dismissal: ${warning}`);
      } catch (error) {
        deps.bb.log.warn(`${askId} dismissal: ${(error as Error).message}`);
      }
    };
    const timer = setTimeout(() => {
      timers.delete(timer);
      void send();
      // A little past the due time: a timer may fire a millisecond before the clock reads it.
    }, DISMISS_WAKE_DELAY_MS + 50);
    timers.add(timer);
  };
  type Caller = { experimental_caller: { kind: string } };
  return {
    dismiss: (
      { captainId, key, rev }: { captainId: string; key: string; rev?: string | undefined },
      { experimental_caller: caller }: Caller,
    ) =>
      asUserOnly(caller, "dismiss a banner item", () => {
        if (!key.startsWith("ask:")) {
          dismissRow(deps, captainId, key, rev);
          return { dismissedAt: deps.now() };
        }
        const ask = deps.store.ask(key.slice("ask:".length));
        if (ask === null || ask.captainId !== captainId) {
          throw new Refusal([{ reason: `no ${key} on ${captainId}`, fix: "reload the banner" }]);
        }
        const dismissed = dismissAsk(deps, ask.id);
        wakeLater(ask.id);
        return { dismissedAt: dismissed.dismissedAt ?? deps.now() };
      }),
    undismiss: (
      { captainId, key }: { captainId: string; key: string },
      { experimental_caller: caller }: Caller,
    ) =>
      asUserOnly(caller, "undo a dismissal", () => {
        const [kind, id = ""] = key.split(/:(.*)/su);
        if (kind === "note") undismissNote(deps, captainId, id);
        else if (kind !== "ask") undismissRow(deps, captainId, key);
        else {
          const ask = deps.store.ask(id);
          if (ask === null || ask.captainId !== captainId) {
            throw new Refusal([{ reason: `no ${key} on ${captainId}`, fix: "reload the banner" }]);
          }
          undismissAsk(deps, ask.id);
        }
        return { restored: true as const };
      }),
  };
}

/** The banner's note reads and writes. */
function noteHandlers(deps: CommandDeps) {
  return {
    notes: ({ captainId }: { captainId: string }) => ({
      items: noteItems(deps, captainId, deps.store.captain(captainId)?.homeProjectId ?? null),
    }),
    dismissNote: (
      { captainId, noteId }: { captainId: string; noteId: string },
      { experimental_caller: caller }: { experimental_caller: { kind: string } },
    ) =>
      asUserOnly(caller, "dismiss a note", () => ({
        dismissedAt: dismissNote(deps, captainId, noteId, "user").note.dismissedAt ?? deps.now(),
      })),
    reopenBrowser: async (
      input: { captainId: string; threadId: string; sessionId: string },
      { experimental_caller: caller }: { experimental_caller: { kind: string } },
    ) => {
      if (caller.kind !== "client") {
        throw new Error("only the user can ask crew to reopen a browser; use the Captain's banner");
      }
      try {
        return await askToReopen(deps, input.captainId, input.threadId, input.sessionId);
      } catch (error) {
        if (error instanceof Refusal) throw new Error(error.message, { cause: error });
        throw error;
      }
    },
    seeNote: (
      { captainId, noteId }: { captainId: string; noteId: string },
      { experimental_caller: caller }: { experimental_caller: { kind: string } },
    ) =>
      asUserOnly(caller, "see a note", () => ({ seenAt: seeNote(deps, captainId, noteId).seenAt })),
  };
}

/**
 * The banner's RPCs. Logic lives in `queue.ts` and `asks.ts`, shared with the
 * CLI; this file maps it onto the contract and keeps the reads fresh.
 */
export function registerRpc(
  deps: CommandDeps,
  owners: OwnerBackfill,
  crewPollMs: number = CREW_POLL_MS,
  driveScanMs?: number,
  tasksPollMs: number = TASKS_POLL_MS,
): void {
  const { bb } = deps;
  const live = (captainId: string) => {
    if (deps.registry.get(captainId) === null)
      throw new Error(`${captainId} is not a live Captain`);
  };
  const crewReads = createCrewReads(deps);
  const readCrew = (captainId: string) => crewReads.read(captainId);
  const crewUnavailable = new Set<string>();
  const crewRecovered = (captainId: string) => {
    if (crewUnavailable.delete(captainId)) bb.rpc.experimental_invalidate([crewTag(captainId)]);
  };
  const primaryHost = createPrimaryHost(deps);
  const ladderOf = (role: LadderRole) => ({
    role,
    label: ROLE_SPECS[role].label,
    ...roleLadder(deps.store, role),
    defaults: [...DEFAULT_LADDERS[role]],
  });
  const routines = routineHandlers(deps, live);
  const taskReads = taskHandlers(deps, live, readCrew, owners, crewUnavailable, crewRecovered);
  bb.rpc.register(captainContract, {
    ...routines,
    ...taskReads,
    ladders: () => ({ roles: LADDER_ROLES.map(ladderOf) }),
    setLadder: ({ role, rungs }) => {
      deps.store.setLadderJson(role, rungs === null ? null : JSON.stringify(rungs), deps.now());
      bb.rpc.experimental_invalidate([LADDERS_TAG]);
      return ladderOf(role);
    },
    captains: () => ({ ids: deps.store.liveCaptains().map((captain) => captain.threadId) }),
    homeProjects: () => ({
      projectIds: [...new Set(deps.store.liveCaptains().map((captain) => captain.homeProjectId))],
    }),
    asks: ({ captainId }) => ({ items: askItems(deps, captainId) }),
    ...noteHandlers(deps),
    ...dismissHandlers(deps),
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
    sinceYouLeft: ({ captainId }) => {
      live(captainId);
      return sinceYouLeft(deps, captainId);
    },
    resolveAsk: async ({ askId, answer, feedback }, { experimental_caller: caller }) => {
      try {
        // The banner is a bb client, the user's; another plugin never answers for them.
        if (caller.kind !== "client") {
          throw new Refusal([
            { reason: "only the user answers an ask", fix: "answer it in the banner" },
          ]);
        }
        const { state, notes } = await resolveAsk(
          deps,
          askId,
          answer ?? null,
          null,
          feedback ?? null,
        );
        return { state, warnings: notes };
      } catch (error) {
        if (error instanceof Refusal) throw new Error(error.message, { cause: error });
        throw error;
      }
    },
    moveSteps: ({ askId, at, mark }, { experimental_caller: caller }) =>
      asUser(caller, async () => ({ progress: moveSteps(deps, askId, { at, mark }) })),
    finishSteps: ({ askId }, { experimental_caller: caller }) =>
      asUser(caller, async () => {
        const { state, notes } = await finishSteps(deps, askId);
        return { state, warnings: notes };
      }),
    defer: ({ captainId, key, action, until }) => {
      live(captainId);
      return deferItem(deps, captainId, key, action, until);
    },
    markSeen: ({ captainId, client }) => {
      live(captainId);
      return markSeen(deps, captainId, client);
    },
    needsYou: async ({ keys }) => {
      const ids = [...new Set(keys)];
      const counts = await Promise.all(ids.map((id) => needsYouCount(deps, id)));
      return Object.fromEntries(ids.map((id, index) => [id, counts[index] ?? 0]));
    },
    crewOf: ({ keys }) => crewOf(deps, keys),
    adoptOptions: ({ threadId }) => adoptOptions(deps, threadId),
    adopt: async (input) => {
      try {
        const result = await adoptFromMenu(deps, input);
        crewReads.changed(input.captainId);
        bb.rpc.experimental_invalidate([crewTag(input.captainId), crewOfTag(input.threadId)]);
        return result;
      } catch (error) {
        if (error instanceof Refusal) return { ok: false as const, blockers: error.blockers };
        throw error;
      }
    },
    newCaptain: async ({ name, repos }) => {
      try {
        const started = await startCaptain(deps, { name, repos });
        if (!started.ok) return started;
        const { threadId, state, warnings } = started.captain;
        return { ok: true as const, threadId, state, warnings };
      } catch (error) {
        if (error instanceof Refusal) return { ok: false as const, blockers: error.blockers };
        throw error;
      }
    },
    icons: ({ keys }) => captainIcons(deps, keys),
    captainIcons: () => ({
      captains: deps.store.liveCaptains().map((captain) => ({
        threadId: captain.threadId,
        name: captain.name,
        icon: deps.store.captainIcon(captain.threadId),
      })),
    }),
    // An image refusal's message names why, such as its size; settings shows it as is.
    setIcon: ({ captainId, icon }) => setCaptainIcon(deps, captainId, icon),
    shipReview: async ({ captainId, askId }) => {
      live(captainId);
      const captain = deps.registry.get(captainId);
      if (captain === null) throw new Error(`${captainId} is not a live Captain`);
      const ask = deps.store.ask(askId);
      if (ask === null || ask.captainId !== captainId) {
        return { summary: null, unavailableReason: `no ask ${askId} on ${captainId}` };
      }
      return deps.ship.review(deps, captain, ask);
    },
    shipTaskTitle: async ({ captainId, askId }) => {
      live(captainId);
      const ask = deps.store.ask(askId);
      if (ask === null || ask.captainId !== captainId || ask.kind !== "ship")
        return { title: null };
      if (ask.taskKey === null) return { title: null };
      const task = await deps.tracker.getTaskByKey(ask.taskKey).catch(() => null);
      return { title: task?.title ?? null };
    },
    shipDiff: async ({ captainId, askId, path }) => {
      live(captainId);
      const captain = deps.registry.get(captainId);
      if (captain === null) throw new Error(`${captainId} is not a live Captain`);
      const ask = deps.store.ask(askId);
      if (ask === null || ask.captainId !== captainId) {
        return {
          head: null,
          files: [],
          truncated: false,
          unavailableReason: `no ask ${askId} on ${captainId}`,
        };
      }
      return deps.ship.diff(deps, captain, ask, path);
    },
  });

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
    { crewReads, crewUnavailable, crewRecovered, owners, tasksPollMs },
  );
  registerDriveScan(deps, captainOf, within, driveScanMs);

  registerEvents(deps, crewReads.changed, lifetime.signal);
}

function taskHandlers(
  deps: CommandDeps,
  live: (captainId: string) => void,
  readCrew: (captainId: string) => CrewSnapshot,
  owners: OwnerBackfill,
  crewUnavailable: Set<string>,
  crewRecovered: (captainId: string) => void,
) {
  const trackCrew = (captainId: string, crewError: string | null) => {
    if (crewError === null) crewRecovered(captainId);
    else crewUnavailable.add(captainId);
  };
  return {
    tasks: async ({ captainId }: { captainId: string }) => {
      live(captainId);
      const listing = await captainTasks(deps, readCrew, captainId, owners);
      trackCrew(captainId, listing.crewError);
      return listing;
    },
    activeTasks: async ({ captainId }: { captainId: string }) => {
      live(captainId);
      const listing = await captainActiveTasks(deps, readCrew, captainId, owners);
      trackCrew(captainId, listing.crewError);
      return listing;
    },
  };
}

/**
 * A watched banner or Overview: bb's thread events cover run states; a new or
 * answered interaction has no event, so the crew list is rechecked while
 * watched. Both reads share one loop per Captain. The Overview's tasks and the
 * banner's narrow activeTasks each recheck Tasks with their own signature.
 */
function registerCrewWatch(
  deps: CommandDeps,
  captainOf: (read: object) => string | null,
  within: (signal: AbortSignal) => AbortSignal,
  crewWatch: (captainId: string, signal: AbortSignal) => Promise<void>,
  tasksState: {
    crewReads: CrewReads;
    crewUnavailable: ReadonlySet<string>;
    crewRecovered: (id: string) => void;
    owners: Pick<OwnerBackfill, "ensure">;
    tasksPollMs: number;
  },
): void {
  for (const method of ["crew", "crewRoster", "tasks", "activeTasks"] as const) {
    deps.bb.rpc.experimental_whileWatched(method, async (read, watched) => {
      const captainId = captainOf(read);
      if (captainId === null) return;
      const signal = within(watched);
      if (method === "tasks") {
        await Promise.all([
          crewWatch(captainId, signal),
          watchTasks(deps, captainId, signal, tasksState.tasksPollMs, {
            ...tasksState,
            signature: openTasksSignature,
            tag: crewTag,
          }),
        ]);
        return;
      }
      if (method === "activeTasks") {
        await Promise.all([
          crewWatch(captainId, signal),
          watchTasks(deps, captainId, signal, tasksState.tasksPollMs, {
            ...tasksState,
            signature: activeTasksSignature,
            tag: activeTasksTag,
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
    owners,
    signature,
    tag,
  }: {
    crewReads: CrewReads;
    crewUnavailable: ReadonlySet<string>;
    crewRecovered: (id: string) => void;
    owners: Pick<OwnerBackfill, "ensure">;
    signature: (
      deps: Pick<CommandDeps, "registry" | "store" | "tracker">,
      captainId: string,
    ) => Promise<string>;
    tag: (captainId: string) => string;
  },
): Promise<void> {
  // The first check's outcome is the baseline: the read just ran against the same Tasks.
  let last: { ok: true; signature: string } | { ok: false } | null = null;
  let recovery: CrewSnapshot | undefined;
  while (!signal.aborted) {
    // A pending or failed owner or issue backfill is retried while watched; each end refreshes the read.
    void owners.ensure();
    void deps.issues.ensure();
    // Keep one recovery probe in flight while task signatures continue to publish.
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
    const now = await signature(deps, captainId).then(
      (value) => ({ ok: true as const, signature: value }),
      () => ({ ok: false as const }),
    );
    if (signal.aborted) return;
    if (last !== null && tasksMoved(last, now)) {
      // An ordinary read can predate changed task attachments. Keep only the recovery probe.
      crewReads.changed(captainId, recovery);
      deps.bb.rpc.experimental_invalidate([tag(captainId)]);
    }
    last = now;
    await sleep(pollMs, signal);
  }
}

function tasksMoved(
  last: { ok: true; signature: string } | { ok: false },
  now: { ok: true; signature: string } | { ok: false },
): boolean {
  if (last.ok !== now.ok) return true;
  return last.ok && now.ok && last.signature !== now.signature;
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

  async function poll(captainId: string, signal: AbortSignal): Promise<void> {
    let last: string | null = null;
    // The Captain's own pending forms, kept through a failed read so one blip
    // does not flip the shape twice.
    let own = "";
    while (!signal.aborted) {
      try {
        const [threads, pending] = await Promise.all([
          listChildren(bb, captainId, false, signal),
          ownPendingShape(bb, captainId, signal),
        ]);
        if (signal.aborted) return;
        if (pending !== null) own = pending;
        const shape = [
          own,
          ...threads.map(
            (thread) =>
              `${thread.id}:${thread.title ?? ""}:${thread.status}:${thread.hasPendingInteraction}`,
          ),
        ].join(",");
        if (last !== null && shape !== last) {
          changed(captainId);
          bb.rpc.experimental_invalidate([crewTag(captainId)]);
        }
        last = shape;
      } catch (error) {
        if (signal.aborted) return;
        if (isContextGone(error)) {
          lifetime.abort();
          return;
        }
        try {
          bb.log.warn(`crew watch for ${captainId}: ${(error as Error).message}`);
        } catch {
          lifetime.abort();
          return;
        }
      }
      await sleep(crewPollMs, signal);
    }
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
      return linkOnIdle(ownCaptain.threadId);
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
function routineHandlers(deps: CommandDeps, live: (captainId: string) => void) {
  const serverTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  /** Per Captain, per routine: the live schedule last read. */
  const schedules = new Map<string, Map<string, LiveSchedule>>();
  /** Background reads in flight, per Captain; `again` asks for one more pass. */
  const reading = new Map<string, { again: boolean }>();
  const known = (captainId: string) => {
    let map = schedules.get(captainId);
    if (map === undefined) schedules.set(captainId, (map = new Map()));
    return map;
  };
  const publish = (captainId: string) =>
    deps.bb.rpc.experimental_invalidate([routinesTag(captainId)]);
  const notifications = new Map<string, ReturnType<typeof setImmediate>>();
  const publishSoon = (captainId: string) => {
    if (notifications.has(captainId)) return;
    notifications.set(
      captainId,
      setImmediate(() => {
        notifications.delete(captainId);
        publish(captainId);
      }),
    );
  };
  deps.bb.onDispose(() => {
    for (const pending of notifications.values()) clearImmediate(pending);
    notifications.clear();
  });

  /** Always install a fresh snapshot after a write, superseding earlier reads. */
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
  /** Read every routine's live schedule, publishing each as it arrives, so a slow one holds back none. */
  const readSchedules = (captainId: string): void => {
    const running = reading.get(captainId);
    if (running !== undefined) {
      running.again = true;
      return;
    }
    const pass = { again: false };
    reading.set(captainId, pass);
    const once = async () => {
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
          const latest = deps.store.routine(routine.id);
          if (latest === null || latest.updatedAt !== routine.updatedAt) return;
          map.set(routine.id, next);
          publishSoon(captainId);
        }),
      );
    };
    void (async () => {
      try {
        do {
          pass.again = false;
          await once();
        } while (pass.again);
      } finally {
        reading.delete(captainId);
      }
    })().catch((error: unknown) =>
      deps.bb.log.warn(`routine schedules of ${captainId}: ${(error as Error).message}`),
    );
  };
  const refused = (error: unknown): SaveRoutineResult => {
    if (error instanceof Refusal)
      return { ok: false, blockers: error.blockers, stale: error instanceof StaleRoutine };
    throw error;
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
    }: {
      captainId: string;
      routineId: string;
      limit?: number | undefined;
    }) => {
      const routine = owned(captainId, routineId);
      return { runs: deps.store.routineRuns(routine.id, limit ?? ROUTINE_RUNS_SHOWN) };
    },
    routineRun: ({
      captainId,
      routineId,
      runId,
    }: {
      captainId: string;
      routineId: string;
      runId: string;
    }) => {
      const routine = owned(captainId, routineId);
      return { run: deps.store.routineTestResult(routine.id, runId) };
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
          live(captainId);
          const captain = deps.store.captain(captainId);
          if (captain === null) throw new Error(`${captainId} is not a live Captain`);
          const owner = {
            threadId: captain.threadId,
            name: captain.name,
            homeProjectId: captain.homeProjectId,
          };
          const created = await deps.routines.create(owner, draft);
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
        return refused(error);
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

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}
