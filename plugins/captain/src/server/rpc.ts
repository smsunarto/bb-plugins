import { captainFile, readEvidence } from "./evidence-store.ts";
import { OBLIGATION_OVERDUE_MS } from "./store/outcomes.ts";
import { z } from "zod";
import { parseColumn } from "./store/references.ts";
import { previewFile } from "./report-files.ts";
import type { BbPluginApi, ExperimentalPluginRpcHandlersWithContext } from "@get-bb/plugin-sdk";
import { taskDetailUrl } from "../contract/task-url.ts";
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
  asksTag,
  notesTag,
  captainContract,
  crewOfTag,
  crewTag,
  driveTag,
  HIDDEN_CAPTAINS_TAG,
  LADDERS_TAG,
  type RoutineDraft,
  type RoutineRow,
} from "../contract/rpc.ts";
import { adoptFromMenu, adoptOptions, crewOf } from "./adopt.ts";
import { routinePresets } from "./default-routines.ts";
import { dismissAsk, finishSteps, moveSteps, resolveAsk } from "./asks.ts";
import { createIdleLinker } from "./ship-links.ts";
import { dismissNote, noteItems, seeNote } from "./notes.ts";
import type { CommandDeps } from "./commands/deps.ts";
import { isActive, listChildren } from "./crew.ts";
import { askToReopen } from "./links.ts";
import { sleep, createKeyedPass, errorMessage, pollSignature, withDeadline } from "./deadline.ts";
import { DEFAULT_LADDERS, roleLadder } from "./ladder.ts";
import { NOTICE } from "./store.ts";
import type { Captain } from "./registry.ts";
import { ROLE_SPECS } from "./roles.ts";
import { Refusal, refuseWith } from "./output.ts";
import { StaleRoutine } from "./routines.ts";
import { recordRecovery, maintenanceStatus, type Policy } from "./maintenance.ts";
import { tasksFor } from "./tasks-client.ts";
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

async function rethrowRefusal<T>(run: () => T | Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Refusal) throw new Error(error.message, { cause: error });
    throw error;
  }
}

/** Run a user-only RPC handler, converting `Refusal` errors to plain `Error`s. */
function asUser<T>(
  caller: { kind: string },
  reason: string,
  run: () => T | Promise<T>,
  fix = "use the Captain's banner",
): Promise<T> {
  if (caller.kind !== "client") return Promise.reject(new Error(`${reason}; ${fix}`));
  return rethrowRefusal(run);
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
  // Every watch loop ends with the plugin instance, even one bb never tells to stop.
  const lifetime = new AbortController();
  bb.onDispose(() => lifetime.abort());
  const crewUnavailable = new Set<string>();
  const crewReads = createCrewReads(deps, (id, available) => {
    if (lifetime.signal.aborted) return;
    if (!available) crewUnavailable.add(id);
    else if (crewUnavailable.delete(id)) bb.rpc.experimental_invalidate([crewTag(id)]);
  });
  const readCrew = (captainId: string) => crewReads.read(captainId);
  const primaryHost = createPrimaryHost(deps);
  const handlers: ExperimentalPluginRpcHandlersWithContext<typeof captainContract> = {
    ...routineHandlers(deps, live),
    ...settingsHandlers(deps, live),
    ...askHandlers(deps, live),
    tasks: async ({ captainId }) => (live(captainId), captainTasks(deps, readCrew, captainId)),
    activeTasks: async ({ captainId }) => (
      live(captainId),
      captainActiveTasks(deps, readCrew, captainId)
    ),
    crew: async ({ captainId }) => {
      live(captainId);
      const { items, sessions, secretSteps } = await crewRead(deps, captainId, readCrew);
      return {
        items,
        ...(sessions.length === 0 ? {} : { sessions }),
        ...(secretSteps.length === 0 ? {} : { secretSteps }),
      };
    },
    crewRoster: async ({ captainId }) => (live(captainId), crewRoster(deps, captainId, readCrew)),
    drive: ({ captainId }) => (live(captainId), driveFiles(deps, primaryHost, captainId)),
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
  registerWatches(deps, lifetime, {
    crewPollMs,
    driveScanMs,
    tasksPollMs,
    crewReads,
    crewUnavailable,
  });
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
    retryObligation: async ({ captainId, obligationKind: kind, obligationId: id }) => {
      live(captainId);
      const key = NOTICE.obligationHealth(kind, id);
      if (deps.store.noticeSentAt(key) === null || deps.store.noticeDismissed(key)) return false;
      const text = deps.store.claimRetry(captainId, kind, id, deps.now());
      if (!text) return false;
      try {
        await bb.sdk.threads.send({
          threadId: captainId,
          mode: "queue-if-active",
          input: [{ type: "text", text, mentions: [] }],
        });
        deps.store.confirmRetry(captainId, kind, id, deps.now());
      } finally {
        bb.rpc.experimental_invalidate([crewTag(captainId)]);
      }
      return true;
    },
    ladders: () => ({
      affectedCaptains: deps.store.liveCaptains().map(({ threadId, name }) => ({ threadId, name })),
      roles: LADDER_ROLES.map(ladderOf),
    }),
    setLadder: ({ role, rungs }) => {
      deps.store.setLadderJson(role, rungs === null ? null : JSON.stringify(rungs), deps.now());
      bb.rpc.experimental_invalidate([LADDERS_TAG]);
      return ladderOf(role);
    },
    maintenanceStatus: () => maintenanceStatus(deps),
    answerMaintenance: (input, { experimental_caller: caller }) =>
      asUser(caller, "Operator only", () => recordRecovery(deps, input, "operator (banner)")),
    captains: () => ({
      ...(deps.store.maintenance().enabled ? { maintenance: true } : {}),
      ids: deps.store.liveCaptainIdentities().map((c) => c.threadId),
    }),
    hiddenCaptains: () => ({ ids: deps.store.hiddenCaptainIds() }),
    setHidden: ({ captainId, hidden }) => {
      live(captainId);
      deps.store.setCaptainHidden(captainId, hidden ? deps.now() : null);
      bb.rpc.experimental_invalidate([HIDDEN_CAPTAINS_TAG]);
      return { hidden };
    },
    homeProjects: () => ({
      projectIds: [...new Set(deps.store.liveCaptainIdentities().map((c) => c.homeProjectId))],
    }),
    icons: ({ keys }) => captainIcons(deps, keys),
    captainIcons: () => ({
      captains: deps.store.liveCaptainIdentities().map(({ threadId, name }) => ({
        threadId,
        name,
        icon: deps.store.captainIcon(threadId),
      })),
    }),
    setIcon: ({ captainId, icon }) => setCaptainIcon(deps, captainId, icon),
  } satisfies CaptainHandlers;
}

/** The failure to save, or null for a file the banner shows as a chip and never as an image. */
async function failureReason(deps: CommandDeps, token: string, id: string, reported: string) {
  const file = await readEvidence(deps.bb, token, id);
  if (!file?.previewable) return captainFile(deps.store.native, id) ? null : reported;
  return file.state === "damaged" ? "damaged on disk" : reported;
}

function askHandlers(deps: CommandDeps, live: LiveCaptain) {
  function link(
    captainId: string,
    item: { task: string | null; issueId?: string | undefined },
    stored?: string | null,
  ) {
    if (!item.task) return null;
    if (!deps.store.native) return taskDetailUrl(item.task);
    return item.issueId ? (deps.tasks.issueUrl?.(captainId, item.issueId, stored) ?? null) : null;
  }
  const ownedAsk = (captainId: string, askId: string) => {
    const ask = deps.store.ask(askId);
    return ask !== null && ask.captainId === captainId ? ask : null;
  };
  return {
    reportPreviewResult: (input, { experimental_caller }) =>
      asUser(experimental_caller, "Only the user can record preview health", async () => {
        const { captainId, token, id } = input;
        live(captainId);
        const row = deps.store.reportByToken(captainId, token);
        if (!row?.declared || !parseColumn(row.declared, z.array(z.string()))?.includes(id))
          throw new Error("Attachment not in this report");
        // The report got through, so the connection is back. That was the client's trouble only.
        if (!input.loaded && input.reason === "connection failed") {
          deps.bb.log.warn(`Report ${row.id} image ${id} did not load: ${input.reason}`);
          return null;
        }
        const reason = input.loaded ? null : await failureReason(deps, token, id, input.reason);
        const changed = deps.store.evidenceError(
          row.id,
          reason && `Could not load image: ${reason}`,
          "preview:" + id,
        );
        if (changed) {
          if (reason) deps.bb.log.warn(`Report ${row.id} image ${id} did not load: ${reason}`);
          deps.bb.rpc.experimental_invalidate([crewTag(captainId)]);
        }
        return null;
      }),
    reportPreview: (input, { experimental_caller }) =>
      asUser(experimental_caller, "Only the user can preview evidence", () => {
        live(input.captainId);
        let changed = false;
        return previewFile(deps, input, (...args) => {
          const updated = deps.store.evidenceError(...args);
          changed ||= updated;
          return updated;
        }).finally(() => {
          if (changed) deps.bb.rpc.experimental_invalidate([crewTag(input.captainId)]);
        });
      }),
    asks: ({ captainId }) => ({
      items: askItems(deps, captainId).map((item) => {
        if (item.kind !== "ask") return item;
        const taskUrl = link(captainId, item, item.ship?.taskUrl);
        item.taskUrl = taskUrl;
        if (item.askKind === "ship") {
          const evidence = deps.store.evidenceFor(captainId, item.task, item.issueId, item.since);
          if (evidence) item.evidence = evidence;
        }
        if (item.ship) item.ship.taskUrl = taskUrl;
        return item;
      }),
    }),
    notes: ({ captainId }) => ({
      items: noteItems(deps, captainId, deps.store.captain(captainId)?.homeProjectId ?? null).map(
        (item) => {
          const evidence = deps.store.evidenceFor(captainId, item.task, item.issueId, item.since);
          return Object.assign(
            item,
            { taskUrl: link(captainId, item) },
            evidence ? { evidence } : {},
          );
        },
      ),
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
        const ask =
          ownedAsk(captainId, key.slice("ask:".length)) ??
          refuseWith(`no ${key} on ${captainId}`, "reload the banner");
        const { ask: dismissed, warning } = await dismissAsk(deps, ask.id);
        // The Dismiss holds; the background check retries the wake.
        if (warning !== null) deps.bb.log.warn(`${ask.id} dismissal: ${warning}`);
        return { dismissedAt: dismissed.dismissedAt ?? deps.now() };
      }),
    resolveAsk: ({ askId, answer, feedback }, { experimental_caller: caller }) =>
      asUser(
        caller,
        "only the user answers an ask",
        () =>
          resolveAsk(deps, askId, answer ?? null, null, feedback ?? null).then(
            ({ state, notes: warnings }) => ({ state, warnings }),
          ),
        "answer it in the banner",
      ),
    moveSteps: ({ askId, at, mark }, { experimental_caller: caller }) =>
      asUser(caller, "only the user walks a steps ask", () => ({
        progress: moveSteps(deps, askId, { at, mark }),
      })),
    finishSteps: ({ askId }, { experimental_caller: caller }) =>
      asUser(caller, "only the user walks a steps ask", () =>
        finishSteps(deps, askId).then(({ state, notes: warnings }) => ({ state, warnings })),
      ),
    defer: ({ captainId, key, action, until }) => (
      live(captainId),
      deferItem(deps, captainId, key, action, until)
    ),
    shipReview: async ({ captainId, askId }) => {
      const captain = live(captainId);
      const ask = ownedAsk(captainId, askId);
      if (!ask) return { summary: null, unavailableReason: `no ask ${askId} on ${captainId}` };
      const review = await deps.ship.review(deps, captain, ask);
      if (!review.summary || !deps.store.native) return review;
      const taskUrl = link(
        captainId,
        { task: ask.taskKey, issueId: ask.issueId ?? undefined },
        review.summary.taskUrl,
      );
      return { ...review, summary: { ...review.summary, taskUrl } };
    },
    shipTaskTitle: async ({ captainId, askId }) => {
      live(captainId);
      const ask = ownedAsk(captainId, askId);
      if (ask?.kind !== "ship" || ask.taskKey === null) return { title: null };
      const tasks = tasksFor(deps.tasks, captainId);
      const task = await (
        ask.issueId ? tasks.getTask(ask.issueId) : tasks.getTaskByKey(ask.taskKey)
      ).catch(() => null);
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

type WatchOptions = {
  crewPollMs: number;
  driveScanMs: number | undefined;
  tasksPollMs: number;
  crewReads: CrewReads;
  crewUnavailable: ReadonlySet<string>;
};

function registerWatches(deps: CommandDeps, lifetime: AbortController, opts: WatchOptions): void {
  const { bb } = deps;
  const crewWatch = createCrewWatch(deps, opts, lifetime);
  const watchCaptain = (
    method: "crew" | "crewRoster" | "tasks" | "activeTasks" | "drive",
    run: (captainId: string, signal: AbortSignal) => Promise<void>,
  ) =>
    bb.rpc.experimental_whileWatched(method, (read, watched) => {
      const captainId =
        "input" in read ? (read.input as { captainId?: unknown } | null)?.captainId : undefined;
      return typeof captainId === "string" && deps.registry.get(captainId) !== null
        ? run(captainId, AbortSignal.any([watched, lifetime.signal]))
        : Promise.resolve();
    });

  for (const method of ["crew", "crewRoster", "tasks", "activeTasks"] as const) {
    watchCaptain(method, async (captainId, signal) => {
      if (deps.tasks.watchBinding || (method !== "tasks" && method !== "activeTasks"))
        return crewWatch(captainId, signal);
      await Promise.all([
        crewWatch(captainId, signal),
        watchTasks(deps, captainId, signal, opts, TASK_WATCH_POLICIES[method]),
      ]);
    });
  }
  // While a `drive` read is watched, scan its Drive and refresh it when it changed.
  watchCaptain("drive", (captainId, signal) =>
    watchDrive({
      scan: () => driveSignature(deps, captainId),
      baseline: () => deps.registry.driveBaseline(captainId),
      setBaseline: (signature) => deps.registry.setDriveBaseline(captainId, signature),
      signal,
      onChange: () => bb.rpc.experimental_invalidate([driveTag(captainId)]),
      scanMs: opts.driveScanMs,
    }),
  );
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
  { crewReads, crewUnavailable, tasksPollMs }: WatchOptions,
  { signature, tag }: (typeof TASK_WATCH_POLICIES)[keyof typeof TASK_WATCH_POLICIES],
): Promise<void> {
  let recovery: CrewSnapshot | undefined;
  await pollSignature(
    tasksPollMs,
    signal,
    async () => {
      if (recovery === undefined && crewUnavailable.has(captainId)) {
        recovery = crewReads.read(captainId);
        const settled = () => {
          recovery = undefined;
        };
        void recovery.rowsError.then(settled, settled);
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
  const bounded = <T>(work: (s: AbortSignal) => Promise<T>) =>
    withDeadline(work, OWN_READ_DEADLINE_MS, signal);
  try {
    const thread = await bounded((s) => bb.sdk.threads.get({ threadId: captainId, signal: s }));
    if (!isActive(thread.status)) return "";
    const list = await bounded((s) =>
      bb.sdk.threads.interactions.list({ threadId: captainId, signal: s }),
    );
    return list
      .filter((each) => each.status === "pending")
      .map((each) => each.id)
      .join("+");
  } catch {
    return null;
  }
}

// A local crew failure can clear without a thread event or a Linear revision.
async function recoverCrew(id: string, signal: AbortSignal, opts: WatchOptions) {
  while (!signal.aborted) {
    await sleep(opts.tasksPollMs, signal);
    if (signal.aborted || !opts.crewUnavailable.has(id)) continue;
    await opts.crewReads.read(id).rowsError.catch(() => undefined);
  }
}

/**
 * One crew poll per Captain however many of its reads are watched: the first
 * watcher starts it, the last one to leave stops it. Resolves for each
 * watcher when its own `signal` aborts. A read that finds the plugin context
 * gone (a reload or disable) ends `lifetime`, which stops every loop at once
 * instead of failing on every tick.
 */
function createCrewWatch(deps: CommandDeps, opts: WatchOptions, lifetime: AbortController) {
  const { crewPollMs, crewReads } = opts;
  const { changed } = crewReads;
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
            deps.store.overdueRetryCount(
              captainId,
              deps.now() - (deps.obligationOverdueMs ?? OBLIGATION_OVERDUE_MS),
            ),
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
        deps.tasks.watchBinding?.(captainId, loop.stop.signal, () => {
          changed(captainId);
          bb.rpc.experimental_invalidate([
            crewTag(captainId),
            activeTasksTag(captainId),
            asksTag(captainId),
            notesTag(captainId),
          ]);
        });
        if (deps.tasks.watchBinding) void recoverCrew(captainId, loop.stop.signal, opts);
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
  const linkOnIdle = createIdleLinker(deps, signal);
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
      if (captain !== null) changed(captain.threadId);
      bb.rpc.experimental_invalidate(
        captain === null
          ? [crewOfTag(thread.id)]
          : [crewTag(captain.threadId), crewOfTag(thread.id)],
      );
      if (event !== "thread.idle" || deps.store.maintenance().enabled) return;
      const ownCaptain = deps.registry.get(thread.id);
      if (ownCaptain === null) return;
      return deps.store.guarded("freeze", () => linkOnIdle(ownCaptain.threadId));
    });
  }
}

/** A routine's live schedule as Automations last gave it. */
type LiveSchedule = Pick<RoutineView, "automation" | "automationError" | "done" | "missed">;

const liveOf = ({ automation, automationError, done, missed }: RoutineView): LiveSchedule => ({
  automation,
  automationError,
  done,
  missed,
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
  const known = (captainId: string) => {
    let map = schedules.get(captainId);
    if (!map) schedules.set(captainId, (map = new Map()));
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
    if (routine?.captainId !== captainId)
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
      ...deps.routines.drivePreview(routine),
      scheduleLoading: last === undefined,
    };
  };
  const readSchedules = createKeyedPass(
    async (captainId) => {
      const routines = deps.store.routinesOf(captainId);
      const map = known(captainId);
      const ids = new Set(routines.map((r) => r.id));
      for (const id of map.keys()) if (!ids.has(id)) map.delete(id);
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
    },
    {
      onError: (captainId, error) =>
        deps.bb.log.warn(`routine schedules of ${captainId}: ${errorMessage(error)}`),
    },
  );
  return {
    routinePresets: () => ({ presets: routinePresets(deps.files) }),
    routines: ({ captainId }) => {
      live(captainId);
      const rows = deps.store.routinesOf(captainId).map(row);
      void readSchedules(captainId);
      return { routines: rows, serverTimezone };
    },
    routineRuns: ({ captainId, routineId, limit, runId }) => {
      const routine = owned(captainId, routineId);
      if (runId === undefined)
        return { runs: deps.store.routineRuns(routine.id, limit ?? ROUTINE_RUNS_SHOWN) };
      const found = deps.store.routineTestResult(routine.id, runId);
      return { runs: found === null ? [] : [found] };
    },
    routineAction: ({ captainId, routineId, action }) =>
      rethrowRefusal(async () => {
        const requestedAt = deps.now();
        const result = await deps.routines.act(owned(captainId, routineId), action);
        if (result.view === null) schedules.get(captainId)?.delete(routineId);
        else rememberWrite(result.view);
        return { runId: result.runId, requestedAt };
      }),
    saveRoutine: async ({ captainId, routineId, updatedAt, routine: draft }) => {
      try {
        const saved =
          routineId === undefined
            ? await deps.routines.create(live(captainId), draft)
            : await deps.routines.update(
                owned(captainId, routineId),
                (committed) => changes(committed, draft),
                updatedAt,
              );
        rememberWrite(saved);
        return { ok: true as const, routine: saved };
      } catch (error) {
        if (error instanceof Refusal)
          return {
            ok: false as const,
            blockers: error.blockers,
            stale: error instanceof StaleRoutine,
          };
        throw error;
      }
    },
  } satisfies CaptainHandlers;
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
export const isContextGone = (error: unknown): boolean =>
  error instanceof Error &&
  (error.name === "PluginContextStaleError" ||
    /database connection is not open|database is closed/iu.test(error.message));
type RpcName = keyof ExperimentalPluginRpcHandlersWithContext<typeof captainContract>;

const RPC_POLICY_OVERRIDES: Partial<Record<RpcName, Policy>> = {
  maintenanceStatus: "allow",
  answerMaintenance: "allow",
  reportPreviewResult: "record",
  resolveAsk: "record",
  finishSteps: "record",
  dismiss: "record",
  reopenBrowser: "freeze",
  retryObligation: "freeze",
  newCaptain: "freeze",
  adopt: "freeze",
  routineAction: "freeze",
  saveRoutine: "freeze",
};

export const rpcPolicies = Object.fromEntries(
  (Object.keys(captainContract) as RpcName[]).map((key) => [
    key,
    RPC_POLICY_OVERRIDES[key] ?? "allow",
  ]),
) as Record<RpcName, Policy>;
