/**
 * What keeps a watched read fresh: polls for changes that raise no bb event,
 * and the bb events that do. Every loop ends with its last watcher or with the
 * plugin instance.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Effect, Fiber } from "effect";
import {
  activeTasksTag,
  asksTag,
  crewOfTag,
  crewTag,
  driveTag,
  notesTag,
} from "../../contract/rpc.ts";
import { errorMessage } from "../../core/errors.ts";
import type { CommandDeps } from "../commands/deps.ts";
import { isActive, joinCrew, listCrew, type ListedThread } from "../crew.ts";
import { call, orFail, within } from "../effects.ts";
import { leased } from "../locks.ts";
import { driveSignature, watchDrive } from "../overview.ts";
import type { Fork, Runtime } from "../runtime.ts";
import { createIdleLinker } from "../ship-links.ts";
import { crewState } from "../status.ts";
import { OBLIGATION_OVERDUE_MS } from "../store/outcomes.ts";
import type { CrewAccess } from "./crew.ts";

/** How often a watched banner rechecks the crew for a new or answered interaction. */
const CREW_POLL_MS = 10_000;
/** How often a watched Overview rechecks Tasks for a change made outside the crew. */
const TASKS_POLL_MS = 30_000;

export type WatchTimes = { crewPollMs?: number; driveScanMs?: number; tasksPollMs?: number };

export function registerWatches(
  deps: CommandDeps,
  crew: CrewAccess,
  service: Runtime["service"],
  times: WatchTimes,
): void {
  const { bb } = deps;
  const watchCaptain = (
    method: "crew" | "crewRoster" | "tasks" | "activeTasks" | "drive",
    watch: (captainId: string) => Effect.Effect<never>,
  ) =>
    bb.rpc.experimental_whileWatched(method, (read, watched) => {
      const captainId =
        "input" in read ? (read.input as { captainId?: unknown } | null)?.captainId : undefined;
      return typeof captainId === "string" && deps.registry.get(captainId) !== null
        ? service(watch(captainId))(watched)
        : Promise.resolve();
    });

  // One crew watch per Captain however many of its reads are watched.
  const watchCrew = sharedWatch(deps.fork, (captainId) =>
    crewWatch(deps, crew, captainId, {
      crewPollMs: times.crewPollMs ?? CREW_POLL_MS,
      tasksPollMs: times.tasksPollMs ?? TASKS_POLL_MS,
    }),
  );
  for (const method of ["crew", "crewRoster", "tasks", "activeTasks"] as const)
    watchCaptain(method, watchCrew);
  // While a `drive` read is watched, scan its Drive and refresh it when it changed.
  watchCaptain("drive", (captainId) =>
    watchDrive({
      scan: driveSignature(deps, captainId),
      baseline: () => deps.registry.driveBaseline(captainId),
      setBaseline: (signature) => deps.registry.setDriveBaseline(captainId, signature),
      onChange: () => bb.rpc.experimental_invalidate([driveTag(captainId)]),
      scanMs: times.driveScanMs,
    }),
  );
}

/** One loop per key however many watch it: the first watcher starts it, the last to leave stops it. */
function sharedWatch(fork: Fork, loop: (key: string) => Effect.Effect<unknown>) {
  const loops = new Map<string, { watchers: number; fiber: Fiber.Fiber<unknown> }>();
  const join = (key: string) => {
    const running = loops.get(key) ?? { watchers: 0, fiber: fork(loop(key)) };
    loops.set(key, running);
    running.watchers += 1;
    return running;
  };
  return (key: string): Effect.Effect<never> =>
    Effect.acquireUseRelease(
      Effect.sync(() => join(key)),
      () => Effect.never,
      (running) =>
        Effect.suspend(() => {
          running.watchers -= 1;
          if (running.watchers > 0) return Effect.void;
          loops.delete(key);
          return Fiber.interrupt(running.fiber);
        }),
    );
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
export const ownPendingShape = (
  bb: Pick<BbPluginApi, "sdk">,
  threadId: string,
): Effect.Effect<string | null> =>
  Effect.gen(function* () {
    const thread = yield* call((signal) => bb.sdk.threads.get({ threadId, signal })).pipe(
      within(OWN_READ_DEADLINE_MS),
    );
    if (!isActive(thread.status)) return "";
    const list = yield* call((signal) =>
      bb.sdk.threads.interactions.list({ threadId, signal }),
    ).pipe(within(OWN_READ_DEADLINE_MS));
    return list
      .filter((each) => each.status === "pending")
      .map((each) => each.id)
      .join("+");
  }).pipe(
    orFail,
    Effect.orElseSucceed(() => null),
  );

/** An idle thread that still runs an agent, a workflow or a command. */
const runsInBackground = ({ status, activity }: ListedThread): boolean =>
  status === "idle" &&
  activity.activeBackgroundAgentCount +
    activity.activeWorkflowCount +
    activity.activeBackgroundCommandCount >
    0;

/** Everything a crew row shows that can change without a thread event, as one comparable text. */
const crewShape = Effect.fnUntraced(function* (
  deps: CommandDeps,
  captainId: string,
  /** The Captain's own part when it was last read, for a poll that cannot read it. */
  own: { last: string },
): Effect.fn.Return<string, Error> {
  const [threads, pending] = yield* Effect.all(
    [listCrew(deps.bb, captainId), ownPendingShape(deps.bb, captainId)],
    { concurrency: "unbounded" },
  );
  own.last = pending ?? own.last;
  return [
    own.last,
    deps.store.overdueRetryCount(
      captainId,
      deps.now() - (deps.obligationOverdueMs ?? OBLIGATION_OVERDUE_MS),
    ),
    ...threads.map(
      (thread) =>
        `${thread.id}:${thread.title ?? ""}:${thread.status}:${thread.hasPendingInteraction}:${thread.stopped}`,
    ),
    // Background work ends, or outlasts its allowance, with no thread event.
    ...joinCrew(deps, threads.filter(runsInBackground), [])
      .filter((member) => crewState(member, deps.now()) === "waiting")
      .map((member) => `${member.thread.id}:background`),
  ].join(",");
});

/**
 * Poll one Captain's crew until interrupted. The first shape read is the one
 * to compare with. A read that finds this plugin instance gone (a reload or
 * disable) ends the loop at once instead of failing on every tick.
 */
const pollCrew = Effect.fnUntraced(function* (
  deps: CommandDeps,
  captainId: string,
  pollMs: number,
  onChange: () => void,
): Effect.fn.Return<never> {
  const own = { last: "" };
  let last: string | null = null;
  const look = crewShape(deps, captainId, own).pipe(
    Effect.map((shape) => {
      if (last !== null && shape !== last) onChange();
      last = shape;
    }),
    orFail,
    Effect.catch((error) => {
      if (isContextGone(error)) return Effect.interrupt;
      return Effect.sync(() =>
        deps.bb.log.warn(`crew watch for ${captainId}: ${errorMessage(error)}`),
      );
    }),
  );
  return yield* Effect.forever(Effect.andThen(look, Effect.sleep(pollMs)));
});

/** What runs while anyone watches a Captain's crew: the crew poll, the team binding, and recovery. */
const crewWatch = (
  deps: CommandDeps,
  crew: CrewAccess,
  captainId: string,
  { crewPollMs, tasksPollMs }: { crewPollMs: number; tasksPollMs: number },
): Effect.Effect<unknown> => {
  const { bb } = deps;
  const watchTeam = call((signal) => {
    deps.tasks.watchBinding(captainId, signal, () => {
      crew.changed(captainId);
      bb.rpc.experimental_invalidate([
        crewTag(captainId),
        activeTasksTag(captainId),
        asksTag(captainId),
        notesTag(captainId),
      ]);
    });
    return new Promise<never>(() => {});
  });
  // A local crew failure can clear without a thread event or a Linear revision.
  const recover = Effect.sleep(tasksPollMs).pipe(
    Effect.andThen(
      Effect.suspend(() => (crew.isUnread(captainId) ? crew.probe(captainId) : Effect.void)),
    ),
    Effect.forever,
  );
  const poll = pollCrew(deps, captainId, crewPollMs, () => {
    crew.changed(captainId);
    bb.rpc.experimental_invalidate([crewTag(captainId)]);
  });
  return Effect.all([Effect.orDie(watchTeam), recover, poll], { concurrency: "unbounded" });
};

/**
 * Refresh a Captain's crew read when it or one of its children changes run
 * state, or a child starts waiting on an interaction. A thread's crew record
 * is written as it is attached, before its run state or parent next changes,
 * so the same events refresh its row in the thread menus.
 */
export function registerEvents(deps: CommandDeps, crew: CrewAccess, entry: Runtime["entry"]): void {
  const { bb } = deps;
  const linkOnIdle = createIdleLinker(deps, deps.fork);
  const events = [
    "thread.created",
    "thread.active",
    "thread.idle",
    "thread.failed",
    "thread.archived",
    "thread.unarchived",
    "experimental_thread.parentChanged",
    "interaction.pending",
  ] as const;
  for (const event of events) {
    bb.events.on(event, ({ thread }) => {
      const captain = deps.registry.get(thread.id) ?? deps.registry.get(thread.parentThreadId);
      if (captain !== null) crew.changed(captain.threadId);
      bb.rpc.experimental_invalidate(
        captain === null
          ? [crewOfTag(thread.id)]
          : [crewTag(captain.threadId), crewOfTag(thread.id)],
      );
      if (event !== "thread.idle" || deps.store.maintenance().enabled) return;
      const ownCaptain = deps.registry.get(thread.id);
      if (ownCaptain === null) return;
      return entry(linkOnIdle(ownCaptain.threadId).pipe(leased(() => deps.store.admit("freeze"))));
    });
  }
}

/**
 * An error that no retry of the same call can fix, because this plugin
 * instance is finished: bb's stale-context error after a reload or disable,
 * or its closed database.
 */
const isContextGone = (error: unknown): boolean =>
  error instanceof Error &&
  (error.name === "PluginContextStaleError" ||
    /database connection is not open|database is closed/iu.test(error.message));
