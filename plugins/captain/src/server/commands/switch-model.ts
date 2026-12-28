import { drainQueue, idleBlockers, requireIdle, unmovableQueueBlockers } from "./switch-queue.ts";
import { cliCommand, type BbPluginApi } from "@get-bb/plugin-sdk";
import { cp, lstat, rm } from "node:fs/promises";
import { CAPTAINS_TAG, HIDDEN_CAPTAINS_TAG, ICONS_TAG, crewTag } from "../../contract/rpc.ts";
import { isNotFound, markPersonFacing } from "../audience.ts";
import { actingFor } from "../caller.ts";
import { findSharedProject, foldersArea } from "../captain-project.ts";
import { listChildren, rawCrewMetadata } from "../crew.ts";
import { errorMessage, sleep, withCaptainLock, withDeadline } from "../deadline.ts";
import { refreshIcon } from "../icon.ts";
import { drivePreview } from "../routines.ts";
import { Refusal, refuse, refuseWith, render } from "../output.ts";
import { setPushLevel } from "../push.ts";
import { moveSettings, OWNER_TABLES, type HomeMove, type MoveSettings } from "../store/switch.ts";
import {
  archiveAllLostSuccessors,
  archiveLostSuccessors,
  continuation,
  currentTarget,
  fireOwedRuns,
  leaveProject,
  MOVED_FROM,
  oldProjectNote,
  planHome,
} from "./home-move.ts";
import { CAPTAIN_JSON_OPTIONS, ensureStorageRoot, type CommandDeps } from "./deps.ts";

type Target = Omit<MoveSettings, "home">;
type SourceThread = Awaited<ReturnType<CommandDeps["bb"]["sdk"]["threads"]["get"]>>;
type QueueRow = Awaited<
  ReturnType<CommandDeps["bb"]["sdk"]["threads"]["queuedMessages"]["list"]>
>[number];

const DELIVER_FIX = "rerun switch-model with the same arguments to deliver the continuation";
const ONE_YEAR_MS = 365 * 86400000;
const listAllChildren = async (bb: CommandDeps["bb"], threadId: string) =>
  (await Promise.all([listChildren(bb, threadId, false), listChildren(bb, threadId, true)])).flat();
const recheckDispatch = (bb: CommandDeps["bb"]) => {
  void bb.experimental_hooks.recheck("message.dispatch").catch(() => {});
};
function invalidateSwitchUi(deps: CommandDeps, a: string, b: string) {
  deps.bb.rpc.experimental_invalidate([
    CAPTAINS_TAG,
    HIDDEN_CAPTAINS_TAG,
    ICONS_TAG,
    crewTag(a),
    crewTag(b),
  ]);
  refreshIcon(deps, a);
  refreshIcon(deps, b);
}

export function switchModelCommand(deps: CommandDeps) {
  return cliCommand({
    summary:
      "Move an idle Captain and its Drive to another provider and model, or into the shared Captains project",
    options: {
      ...CAPTAIN_JSON_OPTIONS,
      provider: { type: "string", description: "Provider ID" },
      model: { type: "string", description: "Model ID" },
      reasoning: { type: "string", description: "Reasoning level" },
      "shared-project": {
        type: "boolean",
        description:
          "Move a Captain that has its own project into the shared Captains project; it keeps its model unless you name another",
      },
      abort: {
        type: "boolean",
        description: "Undo an interrupted move and restore the source Captain",
      },
      "dry-run": { type: "boolean", description: "Show the move without writing anything" },
    },
    async run({ options }, ctx) {
      const address = options.captain?.trim();
      const pending =
        address && (deps.store.modelMove(address) ?? deps.store.pendingDelivery(address));
      const { captain } = await actingFor(deps, ctx, {
        switching: true,
        captain: pending && pending.message !== null ? pending.successor : address,
      });
      const source =
        deps.store.modelMove(captain.threadId)?.source ??
        deps.store.pendingDelivery(captain.threadId)?.source ??
        captain.threadId;
      const target = requestedTarget(options, address);
      return withCaptainLock(source, async () => {
        try {
          if (options.abort) {
            const warnings = await abortMove(deps, source, captain.name);
            return render(
              [{ id: source, ok: true, state: "aborted", detail: "Source Captain restored" }],
              options.json,
              warnings,
            );
          }
          const dry = options["dry-run"];
          if (!dry && isUnfinishedHomeMove(deps, source))
            await abortMove(deps, source, captain.name);
          const data =
            target === null || options["shared-project"]
              ? await moveToShared(deps, source, captain.name, target, dry)
              : await move(deps, source, captain.name, target, dry);
          return render(
            [
              {
                id: source,
                ok: true,
                state: data.successor === source ? "exists" : dry ? "planned" : "switched",
                detail: [
                  ...data.plan,
                  ...data.blockers.map((b) => `Blocked: ${b.reason}. ${b.fix}`),
                  ...data.warnings,
                ].join("\n"),
                data,
              },
            ],
            options.json,
          );
        } catch (error) {
          if (error instanceof MoveRefusal) {
            appendAbortHint(deps.store, source, error.blockers);
            return error.render(options.json);
          }
          return refuseMove(deps, source, error, options);
        }
      });
    },
  });
}

/** Refuse with what went wrong and how to finish or undo what is pending. */
function refuseMove(
  { store, bb }: CommandDeps,
  source: string,
  error: unknown,
  { abort, "dry-run": dry }: { abort: boolean; "dry-run": boolean },
): never {
  if (error instanceof Refusal) {
    appendAbortHint(store, source, error.blockers);
    throw error;
  }
  if (!dry && store.modelMove(source)) recheckDispatch(bb);
  const committed = Boolean(store.pendingDelivery(source));
  if (abort && committed) return refuseWith("Switch already committed", DELIVER_FIX);
  if (abort) return refuseWith(errorMessage(error), "resolve the error and repeat --abort");
  return refuseWith(
    errorMessage(error),
    committed
      ? DELIVER_FIX
      : `resolve the error and rerun switch-model with the same arguments, or undo a pending move with bb captain switch-model --captain ${source} --abort`,
  );
}

function appendAbortHint(
  store: CommandDeps["store"],
  source: string,
  blockers: Refusal["blockers"],
) {
  const first = blockers[0];
  if (first && store.modelMove(source))
    first.fix += `. To undo the pending move before editing, run bb captain switch-model --captain ${source} --abort`;
}

class MoveRefusal extends Refusal {
  readonly warnings: string[];
  constructor(blockers: Refusal["blockers"], warnings: string[]) {
    super(blockers);
    this.warnings = warnings;
  }
  render(json: boolean) {
    const result = refuse("captain switch-model", this.blockers, json);
    if (json && result.stdout) {
      const refusal: Record<string, unknown> = JSON.parse(result.stdout);
      result.stdout = JSON.stringify({ ...refusal, warnings: this.warnings }) + "\n";
    }
    return { ...result, stderr: [result.stderr, ...this.warnings].join("\n") };
  }
}

/** The model the options name, or null when they name none, as only `--abort` and `--shared-project` may. */
function requestedTarget(
  options: {
    provider?: string;
    model?: string;
    reasoning?: string;
    abort: boolean;
    "shared-project": boolean;
    "dry-run": boolean;
  },
  address: string | undefined,
): Target | null {
  const target: Target = {
    providerId: options.provider?.trim() ?? "",
    model: options.model?.trim() ?? "",
    reasoningLevel: options.reasoning?.trim() ?? "",
  };
  const named = Object.values(target).filter(Boolean).length;
  if (options.abort) {
    if (!address || options["dry-run"] || options["shared-project"] || named > 0)
      refuseWith("Abort takes only a Captain", "use switch-model --captain <id> --abort");
    return null;
  }
  if (named === 3) return target;
  if (named === 0 && options["shared-project"]) return null;
  return refuseWith("Missing model settings", "provide --provider, --model and --reasoning");
}

const isUnfinishedHomeMove = ({ store }: CommandDeps, source: string) => {
  const pending = store.modelMove(source);
  return pending !== null && moveSettings(pending.settings).home !== undefined;
};

/**
 * Move a Captain from its own project into the shared one. Until the commit
 * every failure is undone, here or by `settleHomeMoves`, so the Captain keeps
 * working in its old place; after it, only the first message can be late.
 */
async function moveToShared(
  deps: CommandDeps,
  source: string,
  name: string,
  given: Target | null,
  dry: boolean,
) {
  const { bb, store } = deps;
  const delivery = store.pendingDelivery(source);
  if (delivery) {
    if (!dry) await deliver(deps, source, name);
    return {
      blockers: [],
      warnings: [],
      plan: [`Deliver continuation to ${delivery.successor}`],
      successor: delivery.successor,
    };
  }
  const old = await sourceThread(deps, source, name);
  const home = await planHome(deps, source, name, dry);
  if (home === null) {
    if (given)
      refuseWith(
        `${name} is already in the shared Captains project`,
        "drop --shared-project to switch only its model",
      );
    return {
      blockers: [],
      warnings: [],
      plan: [`${name} is already in the shared Captains project`],
      successor: source,
    };
  }
  const settings: MoveSettings = { ...(given ?? (await currentTarget(deps, old))), home };
  let result;
  try {
    result = await transfer(deps, source, name, settings, dry, JSON.stringify(settings));
  } catch (error) {
    // A switch of model that was pending before is not this move's to undo.
    if (dry || !isUnfinishedHomeMove(deps, source)) throw error;
    const undone = await abortMove(deps, source, name).then(
      (warnings) => [`${name} works in its own project as before`, ...warnings].join(". "),
      (failure: unknown) =>
        `The undo stopped at: ${errorMessage(failure)}. Captain repeats it every minute until ${name} works in its own project again`,
    );
    if (!(error instanceof Refusal))
      refuseWith(errorMessage(error), `${undone}. Resolve the error, then rerun`);
    for (const blocker of error.blockers) blocker.fix += `. ${undone}`;
    throw error;
  } finally {
    if (!dry) await fireOwedRuns(deps);
  }
  if (dry) return result;
  await deps.routines
    .settleCleanups()
    .catch((error: unknown) => bb.log.warn(`old routines of ${name}: ${errorMessage(error)}`));
  return { ...result, plan: [...result.plan, await oldProjectNote(deps, home)] };
}

/** The Captain's thread, or a refusal when bb no longer has it: then there is nothing to move. */
async function sourceThread({ bb }: CommandDeps, source: string, name: string) {
  return bb.sdk.threads.get({ threadId: source }).catch((error: unknown) => {
    if (!isNotFound(error)) throw error;
    return refuseWith(
      `bb no longer has ${name}'s thread ${source}, so there is nothing to move`,
      `take ${name} off the list with bb captain archive --captain ${source}`,
    );
  });
}

/** Send the first message of a committed move that has not arrived yet. */
async function deliver(deps: CommandDeps, source: string, name: string) {
  const delivery = deps.store.pendingDelivery(source);
  if (!delivery) return;
  await deps.store.withMaintenance(source, () =>
    release(deps, source, delivery.successor, delivery.message, name, delivery.settings),
  );
}

/**
 * Bring every move between projects that a failure or a reload cut short to
 * an end: undo it before the commit, deliver its first message after it. Then
 * fire the runs it made routines miss.
 */
async function settleHomeMoves(deps: CommandDeps): Promise<void> {
  const { store, bb } = deps;
  for (const source of store.unfinishedHomeMoves()) {
    await withCaptainLock(source, async () => {
      const row = store.modelMove(source) ?? store.pendingDelivery(source);
      const captain = row && (store.captain(source) ?? store.captain(row.successor));
      if (!captain) return;
      const { name } = captain;
      if (isUnfinishedHomeMove(deps, source)) await abortMove(deps, source, name);
      else await deliver(deps, source, name);
    }).catch((error: unknown) =>
      bb.log.warn(`move of ${source} not settled yet: ${errorMessage(error)}`),
    );
  }
  await fireOwedRuns(deps);
}

/** Once per start: archive what a move cut short during its spawn left in the shared project. */
async function sweepLostSuccessors(deps: CommandDeps): Promise<void> {
  const { primaryHostId } = await deps.bb.sdk.system.config();
  const shared = primaryHostId === null ? null : await findSharedProject(deps, primaryHostId);
  if (shared !== null) await archiveAllLostSuccessors(deps, shared);
}

async function move(deps: CommandDeps, source: string, name: string, target: Target, dry: boolean) {
  const settings = JSON.stringify(target);
  const delivery = deps.store.pendingDelivery(source);
  if (!delivery) return transfer(deps, source, name, target, dry, settings);
  if (delivery.settings !== settings)
    throw new Error(`Finish the pending switch to ${delivery.settings} first`);
  if (!dry)
    await deps.store.withMaintenance(source, () =>
      release(deps, source, delivery.successor, delivery.message, name, settings),
    );
  return {
    blockers: deps.store.maintenanceBlockers(source),
    warnings: [],
    plan: [`Deliver continuation to ${delivery.successor}`],
    successor: delivery.successor,
  };
}

async function transfer(
  deps: CommandDeps,
  source: string,
  name: string,
  target: MoveSettings,
  dry: boolean,
  settings: string,
) {
  const { bb, store, registry } = deps;
  const { threads } = bb.sdk;
  const { home } = target;
  const pending = store.modelMove(source);
  if (store.moveStep(source, "aborting")) throw new Error("Abort in progress. Repeat --abort");
  if (pending && pending.settings !== settings)
    throw new Error(`Finish the pending switch to ${pending.settings} first`);
  const old = await sourceThread(deps, source, name);
  const environmentId = old.environmentId;
  if (!environmentId) throw new Error("Source has no environment");
  await ensureStorageRoot(deps);
  const from = registry.driveDir(source);
  if (!from || !(await lstat(from)).isDirectory()) throw new Error("Drive unavailable");
  const inspect = async (thread: SourceThread) => {
    const [crew, schedules, rows] = await Promise.all([
      listAllChildren(bb, source),
      deps.routines.list(pending?.message ? pending.successor : source),
      threads.queuedMessages.list({ threadId: source }),
    ]);
    // Ordinary held messages on retries are forwarded by drainQueue.
    const queued = pending ? undefined : rows.length;
    const blockers = [
      ...(pending?.message && thread.archivedAt !== null
        ? []
        : idleBlockers(thread, "source", queued)),
      ...unmovableQueueBlockers(source, rows),
      ...crewBlockers(crew),
      ...store.maintenanceBlockers(source),
    ];
    const warnings = routineWarnings(deps, source, from, schedules, blockers);
    if (!dry && blockers.length) throw new MoveRefusal(blockers, warnings);
    if (dry) appendAbortHint(store, source, blockers);
    return { crew, schedules, report: { blockers, warnings } };
  };
  let { crew, schedules, report } = await inspect(old);
  if (dry)
    return {
      ...preview(
        deps,
        old,
        name,
        environmentId,
        settings,
        pending?.successor,
        from,
        crew,
        schedules,
        home,
      ),
      ...report,
    };
  const work = async () => {
    const threadId =
      pending?.successor ?? (await spawnSuccessor(deps, old, environmentId, name, target));
    const to = registry.driveDir(threadId);
    if (!to) throw new Error("Successor Drive unavailable");
    let message = pending?.message;
    if (!message) {
      await requireIdle(deps, source);
      message = await prepareSuccessor(deps, source, threadId, name, target);
      await deps.routines.switchSchedules(source, source, false);
      const automations = home
        ? await deps.routines.copySchedules(
            { threadId: source, name, homeProjectId: home.from },
            home.to,
          )
        : null;
      await copyDrive(from, to);
      // The old project keeps its folders; the shared one holds no Captain's.
      if (!home) await moveFolder(bb, old.projectId, from, to);
      ({ crew, report } = await inspect(await threads.get({ threadId: source })));
      store.bindMove(
        source,
        threadId,
        message,
        to,
        home && automations ? { home, automations } : undefined,
      );
      registry.switched(source, threadId);
    }
    // Re-read remaining children on retry. Metadata is written before the parent,
    // so a failed update always leaves the child discoverable under the source.
    await moveCrew(deps, crew, source, threadId);
    invalidateSwitchUi(deps, source, threadId);
    if (old.archivedAt === null) {
      if (!store.moveStep(source, "unmarked")) {
        await threads.updatePluginMetadata({ threadId: source, remove: ["captain"] });
        store.markMoveStep(source, "unmarked");
      }
      if ((await listAllChildren(bb, source)).length) throw new Error("Source still has children");
      await drainQueue(deps, source, source, threadId);
      await requireIdle(deps, source, "source", true);
      await threads.archive({ threadId: source });
    }
    // Queue inspection and archive are separate SDK calls. Pick up any row
    // admitted between them, including on a retry after an archive timeout.
    await drainQueue(deps, source, source, threadId, { archived: true });
    await deps.routines.switchSchedules(source, threadId, true);
    store.finishMove(source, "commit", () => {
      if (home) leaveProject(deps, source, threadId, home);
    });
    const warnings = [...report.warnings];
    if (store.pendingDelivery(source))
      await release(deps, source, threadId, message, name, settings).catch((error: unknown) => {
        if (!home) throw error;
        warnings.push(
          `Warning: moved, but its first message is still held: ${errorMessage(error)}. Captain retries every minute`,
        );
      });
    const model = `${target.providerId} ${target.model} ${target.reasoningLevel}`;
    return {
      ...report,
      warnings,
      plan: [
        home
          ? `${source} → ${threadId} in the shared Captains project ${home.to}, on ${model}`
          : `${source} → ${threadId} ${settings}`,
      ],
      successor: threadId,
    };
  };
  return store.withMaintenance(source, work, home !== undefined);
}

async function copyDrive(from: string, to: string) {
  const dest = await lstat(to).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (dest && !dest.isDirectory()) throw new Error("Invalid successor Drive");
  if (dest) await rm(to, { recursive: true });
  await cp(from, to, { recursive: true, verbatimSymlinks: true });
}

async function moveFolder(bb: CommandDeps["bb"], projectId: string, from: string, to: string) {
  const folders = foldersArea(bb);
  if (!folders) return;
  const { sources } = await bb.sdk.projects.get({ projectId });
  for (const projectSource of sources ?? []) {
    const args = { projectId, sourceId: projectSource.id };
    const list = await folders.list(args);
    const previous = list.find((f) => f.path === from);
    if (!previous) continue;
    if (!list.some((f) => f.path === to)) await folders.add({ ...args, path: to });
    await folders.remove({ ...args, folderId: previous.id });
  }
}

async function moveCrew(
  { bb, store }: CommandDeps,
  crew: Awaited<ReturnType<typeof listChildren>>,
  source: string,
  threadId: string,
) {
  const { threads } = bb.sdk;
  const journal = store.modelMove(source)!.source;
  const metadata = new Map(
    (
      await rawCrewMetadata(
        bb,
        crew.map((c) => c.id),
      )
    ).map((row) => [row.threadId, row.metadata]),
  );
  for (const child of crew) {
    const binding = metadata.get(child.id)?.["crew"];
    if (
      binding &&
      typeof binding === "object" &&
      !Array.isArray(binding) &&
      binding["captainId"] === source
    )
      await threads.updatePluginMetadata({
        threadId: child.id,
        set: { crew: { ...binding, captainId: threadId } },
      });
    if (child.parentThreadId === threadId) continue;
    // BB decides whether to notify the previous parent from the updated row.
    // Remember auto before reparenting so a lost acknowledgement is repairable.
    if (child.parentNotifications === "auto") store.markMoveStep(journal, `auto:${child.id}`);
    await threads.update({
      threadId: child.id,
      parentThreadId: threadId,
      parentNotifications: child.parentNotifications === "auto" ? "off" : child.parentNotifications,
    });
  }
  // A retry lists only children still on the source. Restore from the journal
  // even when every parent change already succeeded.
  for (const childId of store.mutedChildren(journal)) {
    await threads.update({ threadId: childId, parentNotifications: "auto" });
    store.clearMutedChild(journal, childId);
  }
}

function routineWarnings(
  deps: CommandDeps,
  source: string,
  from: string,
  schedules: Awaited<ReturnType<CommandDeps["routines"]["list"]>>,
  blockers: Refusal["blockers"],
) {
  const { store } = deps;
  const pending = store.modelMove(source);

  const warnings: string[] = [];
  for (const r of schedules) {
    const active = store.moveStep(source, `resume:${r.id}`) || r.automation?.enabled;
    const unavailable =
      !pending && r.automationError && !("at" in r.schedule && r.schedule.at <= deps.now());
    if (unavailable)
      blockers.push({
        reason: `Check Automation for routine ${r.id} before switching: ${r.automationError}`,
        fix: "Repair or remove the routine first",
      });
    const preview = drivePreview(r.instruction, [from]);
    if (!preview) continue;
    const state = active ? "active" : unavailable ? "unknown" : "paused";
    const reason = `Routine ${r.id} (${state}) uses ${from}. Edit preview: ${preview}`;
    if (active) blockers.push({ reason, fix: "Edit or pause the routine before switching" });
    else warnings.push(`Warning: ${reason}`);
  }
  return warnings;
}

function preview(
  deps: CommandDeps,
  old: SourceThread,
  name: string,
  environmentId: string,
  settings: string,
  successor: string | undefined,
  from: string,
  crew: Awaited<ReturnType<typeof listChildren>>,
  schedules: Awaited<ReturnType<CommandDeps["routines"]["list"]>>,
  home?: HomeMove,
) {
  const { store } = deps;
  const source = old.id;
  const pending = store.modelMove(source);

  const plan: string[] = [];
  if (!successor)
    plan.push(
      `Spawn in ${home ? `the shared Captains project ${home.to}` : `${old.projectId} / ${environmentId}`} with ${settings}, title ${old.title ?? name}, section ${old.sectionId ?? "none"}, pin and visibility`,
    );
  if (!pending?.message) {
    plan.push(
      ...schedules.filter((r) => r.automation?.enabled).map((r) => `Pause routine ${r.id}`),
      "Set GenUI audience and input-only notifications",
      ...(home
        ? [
            `Copy ${from} to a clean successor Drive`,
            `Make the routines' Automations again in ${home.to} and delete them in ${home.from}`,
            `Leave ${home.from} and the files in ${home.folder} as they are`,
          ]
        : [`Copy ${from} to a clean successor Drive and replace its project folder`]),
      `Rebind captains (including hidden state), captain_icons, notices and ${OWNER_TABLES.join(", ")}. Reset timeline links to task fallback and refresh registry.`,
    );
  }
  for (const c of crew)
    plan.push(`Move ${c.id} parent and crew metadata, keep notifications ${c.parentNotifications}`);
  if (!store.moveStep(source, "unmarked")) plan.push("Remove old captain metadata");
  if (old.archivedAt === null) plan.push(`Archive ${source}`);
  plan.push(
    ...scheduleRestores(store, source, Boolean(pending?.message), schedules, deps.now()),
    "Clear move journal",
  );
  if (!store.moveStep(source, "sent"))
    plan.push("Deliver continuation (NOTES.md and bb captain status --all)");
  return { plan, successor: successor ?? null };
}

function scheduleRestores(
  store: CommandDeps["store"],
  source: string,
  bound: boolean,
  schedules: Awaited<ReturnType<CommandDeps["routines"]["list"]>>,
  now: number,
) {
  const plan: string[] = [];
  for (const r of schedules) {
    const resume = store.moveStep(source, `resume:${r.id}`);
    if ("at" in r.schedule && r.schedule.at <= now) {
      if (resume) plan.push(`Skip expired one-shot ${r.id}`);
      continue;
    }
    const enabled = r.automation?.enabled;
    if (bound ? resume && !enabled : enabled || resume)
      plan.push(`Resume routine ${r.id}, keep Automation ${r.automationId}`);
    if (r.automationError) plan.push(`Check routine ${r.id}: ${r.automationError}`);
  }
  return plan;
}

async function spawnSuccessor(
  deps: CommandDeps,
  old: SourceThread,
  environmentId: string,
  name: string,
  { home, ...target }: MoveSettings,
) {
  const source = old.id;
  await requireIdle(deps, source, "source", true);
  const enabled = await deps.routines.preflightSchedules(source);
  if (home) await archiveLostSuccessors(deps, home.to, source);
  // Hold the first turn through a process restart or a long retry. Only release the recorded row.
  const created = await deps.bb.sdk.threads.spawn({
    ...target,
    projectId: home?.to ?? old.projectId,
    // An environment belongs to its project, so the shared one uses its own.
    environment: home
      ? {
          type: "host",
          hostId: home.hostId,
          workspace: { type: "unmanaged", path: null },
        }
      : { type: "reuse", environmentId },
    permissionMode: "full",
    title: old.title ?? name,
    pinned: old.pinnedAt !== null,
    sectionId: old.sectionId,
    visibility: old.visibility,
    pluginMetadata: { captain: { name }, ...(home ? { [MOVED_FROM]: source } : {}) },
    prompt: continuation(deps, name, source, home),
    sendAt: deps.now() + ONE_YEAR_MS,
  });
  const settings: MoveSettings = home ? { ...target, home } : target;
  deps.store.startMove(source, created.id, JSON.stringify(settings), enabled);
  if (home)
    await deps.bb.sdk.threads.updatePluginMetadata({ threadId: created.id, remove: [MOVED_FROM] });
  return created.id;
}

function verifyHeld(row: QueueRow | undefined, text: string, id: string | undefined) {
  const block = row?.content[0];
  const validWait =
    row?.waitingOn?.kind === "time" ||
    (row?.waitingOn?.kind === "plugin" && row.waitingOn.pluginId === "captain");
  if (
    !row ||
    (id !== undefined && row.id !== id) ||
    !validWait ||
    row.content.length !== 1 ||
    block?.type !== "text" ||
    block.text !== text ||
    row.groupWithNext ||
    block.mentions.length !== 0
  )
    throw new Error("Held continuation mismatch. Restore the original message");
  return row.id;
}

// Queue IDs are nonempty. Persist this sentinel before enqueueing so only a
// known replacement attempt can adopt a new ID after a lost acknowledgement.
const REPLACING = "";

function findHeld(rows: QueueRow[], text: string, expected: string | undefined) {
  const recorded = expected && rows.find((row) => row.id === expected);
  if (recorded) {
    verifyHeld(recorded, text, expected);
    return recorded;
  }
  const candidates = rows.filter(
    (r) => r.content[0]?.type === "text" && r.content[0].text === text,
  );
  if (expected && candidates.length) throw new Error("Held continuation ID changed");
  if (candidates.length > 1) throw new Error("Multiple matching continuations");
  if (candidates[0]) verifyHeld(candidates[0], text, undefined);
  return candidates[0];
}

async function enqueueHeld(
  { bb, now }: CommandDeps,
  threadId: string,
  text: string,
  target: Target,
) {
  const result = await bb.sdk.threads.send({
    threadId,
    mode: "queue-if-active",
    model: target.model,
    reasoningLevel: target.reasoningLevel,
    permissionMode: "full",
    sendAt: now() + ONE_YEAR_MS,
    input: [{ type: "text", text, mentions: [] }],
  });
  if (result.delivery !== "queued") throw new Error("Could not hold replacement continuation");
  verifyHeld(result.queuedMessage, text, undefined);
  return result.queuedMessage;
}

async function prepareSuccessor(
  deps: CommandDeps,
  source: string,
  threadId: string,
  name: string,
  { home, ...target }: MoveSettings,
) {
  const { bb, store } = deps;
  const text = continuation(deps, name, source, home);
  const rows = await bb.sdk.threads.queuedMessages.list({ threadId });
  const expected = store.heldMessage(source);
  let held = findHeld(rows, text, expected);
  if (!held) {
    if (expected === undefined && rows.length) throw new Error("Held continuation mismatch");
    store.recordHeld(source, REPLACING);
    held = await enqueueHeld(deps, threadId, text, target);
  }
  store.recordHeld(source, held.id);
  const warning = (await markPersonFacing(bb, threadId)) ?? (await setPushLevel(bb, threadId));
  if (warning) throw new Error(warning);
  return held.id;
}

function crewBlockers(crew: Awaited<ReturnType<typeof listChildren>>) {
  return crew.flatMap((c) => {
    const counts = Object.entries(c.activity)
      .filter(([, value]) => value > 0)
      .map(([key, value]) => `${key}=${value}`);
    const archived = c.archivedAt !== null;
    if ((archived || c.status === "idle") && !counts.length && c.queuedWork === "none") return [];
    return [
      {
        threadId: c.id,
        archived,
        status: c.status,
        queuedWork: c.queuedWork,
        ...c.activity,
        reason: [
          `crew ${c.id} ${archived ? "archived" : "live"} status=${c.status}`,
          ...counts,
          `queuedWork=${c.queuedWork}`,
        ].join(" "),
        fix: `Inspect with bb thread show ${c.id} --json and wait for work to finish`,
      },
    ];
  });
}

async function release(
  deps: CommandDeps,
  source: string,
  threadId: string,
  message: string,
  name: string,
  settings: string,
) {
  const { bb, store } = deps;
  const { threads } = bb.sdk;
  const { home, ...target } = moveSettings(settings);
  const text = continuation(deps, name, source, home);
  let held = findHeld(await threads.queuedMessages.list({ threadId }), text, message);
  if (!held) {
    // A missing row can mean a lost acknowledgement or a deletion. Only
    // replace it when the full timeline proves the message never landed.
    const timeline = await withDeadline(
      (signal) => threads.timeline({ threadId, includeNestedRows: "false", signal }),
      10000,
    );
    if (
      !timeline.rows.some(
        (row) => row.kind === "conversation" && row.role === "user" && row.text === text,
      )
    ) {
      if (timeline.timelinePage?.olderCursor)
        throw new Error("Cannot confirm continuation in partial timeline");
      store.replaceDelivery(source, REPLACING);
      held = await enqueueHeld(deps, threadId, text, target);
    }
  }
  if (held) {
    if (held.id !== message) store.replaceDelivery(source, held.id);
    const result = await threads.queuedMessages.send({
      threadId,
      queuedMessageId: held.id,
      mode: "auto",
    });
    if (result.delivery !== "sent")
      throw new Error("Continuation still queued; retry after delivery");
  }
  store.delivered(source);
  recheckDispatch(bb);
}

// Rollback is retryable too. Keep both IDs guarded until the last external
// operation succeeds. Never archive a parent with children still attached.
async function abortMove(deps: CommandDeps, source: string, name: string) {
  const { store, registry, bb } = deps;
  const pending = store.modelMove(source);
  if (!pending) throw new Error("No pending move for this Captain");
  const { successor } = pending;
  const { home } = moveSettings(pending.settings);
  const { threads } = bb.sdk;
  const old = await threads.get({ threadId: source });
  await ensureStorageRoot(deps);
  const from = registry.driveDir(source);
  const to = registry.driveDir(successor);
  if (!from || !to) throw new Error("Thread storage unavailable");
  const next = await threads.get({ threadId: successor });
  if (next.archivedAt === null) await requireIdle(deps, successor, "successor");
  store.markMoveStep(source, "aborting");
  if (old.archivedAt !== null) await threads.unarchive({ threadId: source });
  if (pending.message) {
    // A failed parent update can leave successor metadata on a source child.
    const crew = (
      await Promise.all([listAllChildren(bb, source), listAllChildren(bb, successor)])
    ).flat();
    await moveCrew(deps, crew, successor, source);
    const automations = new Map(
      store.movedAutomations(source).map((r) => [r.routineId, r.automationId]),
    );
    store.bindMove(successor, source, null, from, home && { home, automations });
    registry.switched(successor, source);
  }
  await threads.updatePluginMetadata({ threadId: source, set: { captain: { name } } });
  if (!home) await moveFolder(bb, old.projectId, to, from);
  if (next.archivedAt === null) {
    if ((await listChildren(bb, successor, false)).length)
      throw new Error("Successor still has children");
    await threads.updatePluginMetadata({ threadId: successor, remove: ["captain"] });
    const heldId =
      store.heldMessage(source) ||
      findHeld(
        await threads.queuedMessages.list({ threadId: successor }),
        continuation(deps, name, source, home),
        undefined,
      )?.id;
    await drainQueue(deps, source, successor, source, { heldId });
    await requireIdle(deps, successor, "successor", true);
    await threads.archive({ threadId: successor });
  }
  await drainQueue(deps, source, successor, source, {
    archived: true,
    heldId: store.heldMessage(source),
  });
  // A broken external schedule must not lock the restored Captain out of
  // the very routine commands needed to repair it. Report each failure.
  const warnings: string[] = [];
  await deps.routines.switchSchedules(source, source, true, warnings);
  if (home)
    await deps.routines
      .dropCopies(source, home.to)
      .catch((error: unknown) => warnings.push(`Routine copies remain: ${errorMessage(error)}`));
  store.finishMove(source, "abort");
  recheckDispatch(bb);
  invalidateSwitchUi(deps, source, successor);
  return warnings;
}

const SETTLE_INTERVAL_MS = 60_000;

/** The service that ends moves between projects a failure or a reload cut short: at start, then each minute. */
export function createMoveSettler(deps: CommandDeps) {
  let swept = false;
  /** One pass; it does nothing during maintenance. */
  const settle = async () => {
    if (deps.store.maintenance().enabled) return;
    await deps.store.guarded("freeze", async () => {
      await settleHomeMoves(deps);
      if (swept) return;
      await sweepLostSuccessors(deps);
      swept = true;
    });
  };
  return {
    settle,
    register(bb: Pick<BbPluginApi, "background" | "log">): void {
      bb.background.service("moves", {
        async start(signal) {
          while (!signal.aborted) {
            await settle().catch((error: unknown) => {
              if (!signal.aborted) bb.log.warn(`moves not settled: ${errorMessage(error)}`);
            });
            await sleep(SETTLE_INTERVAL_MS, signal);
          }
        },
      });
    },
  };
}
