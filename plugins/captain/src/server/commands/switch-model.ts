import { drainQueue, idleBlockers, requireIdle, unmovableQueueBlockers } from "./switch-queue.ts";
import { cliCommand } from "@get-bb/plugin-sdk";
import type { Effect } from "effect";
import { cp, lstat, rm } from "node:fs/promises";
import { CAPTAINS_TAG, HIDDEN_CAPTAINS_TAG, crewTag } from "../../contract/rpc.ts";
import { markPersonFacing } from "../audience.ts";
import { actingFor } from "../caller.ts";
import { foldersArea } from "../captain-project.ts";
import { listChildren, rawCrewMetadata } from "../crew.ts";
import { errorMessage } from "../../core/errors.ts";
import type { RoutineView } from "../../core/routines.ts";
import { withCaptainLock } from "../locks.ts";
import { drivePreview } from "../routines.ts";
import { Refusal, refuse, refuseWith, render } from "../output.ts";
import { setPushLevel } from "../push.ts";
import { OWNER_TABLES } from "../store/switch.ts";
import { CAPTAIN_JSON_OPTIONS, ensureStorageRoot, type CommandDeps } from "./deps.ts";
import {
  continuation,
  currentTarget,
  finishCommand,
  missedRuns,
  moveTarget,
  moveThread,
  oldProjectNote,
  planHome,
  sharedPlace,
  type MoveTarget,
  type Target,
} from "./home-move.ts";
import { call, within } from "../effects.ts";

type SourceThread = Awaited<ReturnType<CommandDeps["bb"]["sdk"]["threads"]["get"]>>;
type QueueRow = Awaited<
  ReturnType<CommandDeps["bb"]["sdk"]["threads"]["queuedMessages"]["list"]>
>[number];

const DELIVER_FIX = "rerun switch-model with the same arguments to deliver the continuation";
const ONE_YEAR_MS = 365 * 86400000;
type Children = Effect.Success<ReturnType<typeof listChildren>>;
const listAllChildren = async (
  { bb, run }: Pick<CommandDeps, "bb" | "run">,
  threadId: string,
): Promise<Children> =>
  (
    await Promise.all([
      run(listChildren(bb, threadId, false)),
      run(listChildren(bb, threadId, true)),
    ])
  ).flat();
export const recheckDispatch = (bb: CommandDeps["bb"]) => {
  void bb.experimental_hooks.recheck("message.dispatch").catch(() => {});
};
export function invalidateSwitchUi(deps: CommandDeps, a: string, b: string) {
  deps.bb.rpc.experimental_invalidate([CAPTAINS_TAG, HIDDEN_CAPTAINS_TAG, crewTag(a), crewTag(b)]);
}

export function switchModelCommand(deps: CommandDeps) {
  return cliCommand({
    summary:
      "Move an idle Captain and its Drive to another provider and model, or into the shared project",
    options: {
      ...CAPTAIN_JSON_OPTIONS,
      provider: { type: "string", description: "Provider ID" },
      model: { type: "string", description: "Model ID" },
      reasoning: { type: "string", description: "Reasoning level" },
      "shared-project": {
        type: "boolean",
        description:
          "Move a Captain that has a project of its own into the shared Captains project, on the same model unless you name another",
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
      return deps.run(
        withCaptainLock(source, () =>
          call(async () => {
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
              if (error instanceof Refusal) {
                if (!(error instanceof MissingSource))
                  appendAbortHint(deps.store, source, error.blockers);
                if (error instanceof MoveRefusal) return error.render(options.json);
                throw error;
              }
              if (!options["dry-run"] && deps.store.modelMove(source)) recheckDispatch(deps.bb);
              return refuseWith(...failure(deps.store, source, errorMessage(error), options.abort));
            }
          }),
        ),
      );
    },
  });
}

/** What went wrong, and how to finish or undo what is pending. */
function failure(
  store: CommandDeps["store"],
  source: string,
  message: string,
  abort: boolean,
): [reason: string, fix: string] {
  const pending = store.modelMove(source);
  if (store.pendingDelivery(source))
    return [abort ? "Switch already committed" : message, DELIVER_FIX];
  if (abort || store.moveStep(source, "aborting"))
    return [
      message,
      `${pending ? "the move is still pending: " : ""}resolve the error and repeat --abort`,
    ];
  const undo = `undo a pending move with bb captain switch-model --captain ${source} --abort`;
  return pending && moveTarget(pending.settings).home
    ? [
        `The move is not finished: ${message}`,
        `resolve the error and finish it with ${finishCommand(source, pending.settings)}, or ${undo}`,
      ]
    : [message, `resolve the error and rerun switch-model with the same arguments, or ${undo}`];
}

function appendAbortHint(
  store: CommandDeps["store"],
  source: string,
  blockers: Refusal["blockers"],
) {
  const first = blockers[0];
  const pending = store.modelMove(source);
  if (!first || !pending) return;
  if (moveTarget(pending.settings).home)
    first.fix += `. Then finish the pending move with ${finishCommand(source, pending.settings)}`;
  first.fix += `. To undo the pending move before editing, run bb captain switch-model --captain ${source} --abort`;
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

class MissingSource extends Refusal {}

async function sourceThread(deps: CommandDeps, source: string, name: string) {
  const thread = await moveThread(deps, source);
  if (thread) return thread;
  throw new MissingSource([
    {
      reason: `bb no longer has the thread ${source} for ${name}, so there is nothing to move`,
      fix: `take ${name} off the list with bb captain archive --captain ${source}`,
    },
  ]);
}

const modelLabel = ({ providerId, model, reasoningLevel }: Target) =>
  `${providerId} ${model} ${reasoningLevel}`;

/** `move` with another home project: a Captain leaves the one of its own for the shared one. */
async function moveToShared(
  deps: CommandDeps,
  source: string,
  name: string,
  given: Target | null,
  dry: boolean,
) {
  const { store, bb, routines } = deps;
  const moving = store.modelMove(source);
  const pending = moving ?? store.pendingDelivery(source);
  let target: MoveTarget;
  let blockers: Refusal["blockers"] = [];
  if (pending) {
    if (moving) await sourceThread(deps, source, name);
    target = moveTarget(pending.settings);
    if (!target.home || (given && modelLabel(given) !== modelLabel(target)))
      refuseWith("Finish the pending switch first", finishCommand(source, pending.settings));
    // Not bound yet: its routines may still be on.
    if (pending.message === null) ({ blockers } = await deps.run(routines.dueForMove(source)));
  } else {
    const old = await sourceThread(deps, source, name);
    const planned = await planHome(deps, source, old.projectId);
    if (!planned) {
      const there = `${name} is already in the shared Captains project`;
      if (given) refuseWith(there, "drop --shared-project to switch only its model");
      return { blockers, warnings: [], plan: [there], successor: source };
    }
    target = { ...(given ?? (await currentTarget(deps, old))), home: planned.home };
    blockers = planned.blockers;
  }
  const data = await move(deps, source, name, target, dry, blockers);
  if (dry) return data;
  // A committed move needs its old thread no more, so it may be gone.
  const old = await bb.sdk.threads.get({ threadId: source }).catch(() => null);
  const notes = old ? [`${await oldProjectNote(deps, old.projectId)}.`] : [];
  notes.push(`Its files stay in ${target.home?.folder}.`);
  return { ...data, plan: [...data.plan, notes.join(" ")] };
}

async function move(
  deps: CommandDeps,
  source: string,
  name: string,
  target: MoveTarget,
  dry: boolean,
  blockers: Refusal["blockers"] = [],
) {
  const settings = JSON.stringify(target);
  const delivery = deps.store.pendingDelivery(source);
  if (!delivery) return transfer(deps, source, name, target, dry, settings, blockers);
  if (delivery.settings !== settings)
    throw new Error(`Finish the pending switch to ${delivery.settings} first`);
  if (!dry)
    await deps.store.withMaintenance(source, deps.now(), () =>
      release(deps, source, delivery.successor, delivery.message, name, target),
    );
  return {
    blockers: deps.store.maintenanceBlockers(source, deps.now()),
    warnings: [],
    plan: [`Deliver continuation to ${delivery.successor}`],
    successor: delivery.successor,
  };
}

async function transfer(
  deps: CommandDeps,
  source: string,
  name: string,
  target: MoveTarget,
  dry: boolean,
  settings: string,
  found: Refusal["blockers"],
) {
  const { bb, store, registry } = deps;
  const { threads } = bb.sdk;
  const { home } = target;
  const pending = store.modelMove(source);
  const old = await sourceThread(deps, source, name);
  if (store.moveStep(source, "aborting")) throw new Error("Abort in progress. Repeat --abort");
  if (pending && pending.settings !== settings)
    throw new Error(`Finish the pending switch to ${pending.settings} first`);
  const environmentId = old.environmentId;
  if (!environmentId) throw new Error("Source has no environment");
  await ensureStorageRoot(deps);
  const from = registry.driveDir(source);
  if (!from || !(await lstat(from)).isDirectory()) throw new Error("Drive unavailable");
  const inspect = async (thread: SourceThread) => {
    const [crew, schedules, rows] = await Promise.all([
      listAllChildren(deps, source),
      deps.run(deps.routines.list(pending?.message ? pending.successor : source)),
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
      ...store.maintenanceBlockers(source, deps.now()),
      ...found,
    ];
    const warnings = routineWarnings(deps, source, from, schedules, blockers);
    if (!dry && blockers.length) throw new MoveRefusal(blockers, warnings);
    if (dry) appendAbortHint(store, source, blockers);
    return { crew, schedules, report: { blockers, warnings } };
  };
  let { crew, schedules, report } = await inspect(old);
  if (dry)
    return {
      ...preview(deps, old, name, environmentId, target, pending?.successor, from, crew, schedules),
      ...report,
    };
  return store.withMaintenance(source, deps.now(), async () => {
    const threadId =
      pending?.successor ?? (await spawnSuccessor(deps, old, environmentId, name, target));
    const to = registry.driveDir(threadId);
    if (!to) throw new Error("Successor Drive unavailable");
    let message = pending?.message;
    if (!message) {
      await requireIdle(deps, source);
      message = await prepareSuccessor(deps, source, threadId, name, target);
      await deps.run(deps.routines.switchSchedules(source, source, false));
      await copyDrive(from, to);
      // The old project keeps its folders, and the shared one gets none.
      if (!home) await moveFolder(bb, old.projectId, from, to);
      const rehome = home && (await copyRoutines(deps, source, threadId));
      ({ crew, report } = await inspect(await threads.get({ threadId: source })));
      store.bindMove(source, threadId, message, to, rehome);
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
      if ((await listAllChildren(deps, source)).length)
        throw new Error("Source still has children");
      await drainQueue(deps, source, source, threadId);
      await requireIdle(deps, source, "source", true);
      await threads.archive({ threadId: source });
    }
    // Queue inspection and archive are separate SDK calls. Pick up any row
    // admitted between them, including on a retry after an archive timeout.
    await drainQueue(deps, source, source, threadId, { archived: true });
    await deps.run(deps.routines.switchSchedules(source, threadId, true));
    if (home) await deps.run(deps.routines.retireSchedules(threadId, old.projectId));
    store.finishMove(source, "commit");
    const missed = home ? missedRuns(deps, home) : [];
    report.warnings.push(...missed);
    if (home) await deps.run(deps.routines.drainCleanup());
    if (store.pendingDelivery(source))
      await release(deps, source, threadId, message, name, target).catch((error: unknown) => {
        // The rerun only delivers, so this is the last chance to name them.
        throw new Error([errorMessage(error), ...missed].join(". "), { cause: error });
      });
    const how = home ? `in the shared Captains project, on ${modelLabel(target)}` : settings;
    return { ...report, plan: [`${source} → ${threadId} ${how}`], successor: threadId };
  });
}

/** Copy the routines' automations to the successor's project; returns what makes that the Captain's home. */
async function copyRoutines(
  { bb, run, store, routines }: CommandDeps,
  source: string,
  threadId: string,
) {
  const { projectId } = await bb.sdk.threads.get({ threadId });
  const copies = await run(routines.copySchedules(source, projectId));
  return () => store.rehome(threadId, projectId, false, copies);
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
  { bb, store, run }: CommandDeps,
  crew: Children,
  source: string,
  threadId: string,
) {
  const { threads } = bb.sdk;
  const journal = store.modelMove(source)!.source;
  const metadata = new Map(
    (
      await run(
        rawCrewMetadata(
          bb,
          crew.map((c) => c.id),
        ),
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
  schedules: readonly RoutineView[],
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
  target: MoveTarget,
  successor: string | undefined,
  from: string,
  crew: Children,
  schedules: readonly RoutineView[],
) {
  const { store } = deps;
  const source = old.id;
  const pending = store.modelMove(source);
  const place = target.home
    ? `the shared Captains project with ${modelLabel(target)}`
    : `${old.projectId} / ${environmentId} with ${JSON.stringify(target)}`;

  const plan: string[] = [];
  if (!successor)
    plan.push(
      `Spawn in ${place}, title ${old.title ?? name}, section ${old.sectionId ?? "none"}, pin and visibility`,
    );
  if (!pending?.message) {
    plan.push(
      ...schedules.filter((r) => r.automation?.enabled).map((r) => `Pause routine ${r.id}`),
      "Set GenUI audience and input-only notifications",
      target.home
        ? `Copy ${from} to a clean successor Drive, and each routine's automation to the shared project`
        : `Copy ${from} to a clean successor Drive and replace its project folder`,
      `Rebind captains (including hidden state), notices and ${OWNER_TABLES.join(", ")}. Reset timeline links to task fallback and refresh registry.`,
    );
  }
  for (const c of crew)
    plan.push(`Move ${c.id} parent and crew metadata, keep notifications ${c.parentNotifications}`);
  if (!store.moveStep(source, "unmarked")) plan.push("Remove old captain metadata");
  if (old.archivedAt === null) plan.push(`Archive ${source}`);
  plan.push(
    ...scheduleRestores(
      store,
      source,
      Boolean(pending?.message),
      schedules,
      deps.now(),
      target.home !== undefined,
    ),
    ...(target.home ? [`Delete the routines' automations in ${old.projectId}`] : []),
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
  schedules: readonly RoutineView[],
  now: number,
  copied: boolean,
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
      plan.push(
        `Resume routine ${r.id}, ${copied ? "on its copy" : `keep Automation ${r.automationId}`}`,
      );
    if (r.automationError) plan.push(`Check routine ${r.id}: ${r.automationError}`);
  }
  return plan;
}

async function spawnSuccessor(
  deps: CommandDeps,
  old: SourceThread,
  environmentId: string,
  name: string,
  { home, ...target }: MoveTarget,
) {
  const source = old.id;
  await requireIdle(deps, source, "source", true);
  const enabled = await deps.run(deps.routines.preflightSchedules(source));
  const place = home
    ? await sharedPlace(deps)
    : { projectId: old.projectId, environment: { type: "reuse", environmentId } as const };
  const title = old.title ?? name;
  // Hold the first turn through a process restart or a long retry. Only release the recorded row.
  const created = await deps.bb.sdk.threads
    .spawn({
      ...target,
      ...place,
      permissionMode: "full",
      title,
      pinned: old.pinnedAt !== null,
      sectionId: old.sectionId,
      visibility: old.visibility,
      pluginMetadata: { captain: { name } },
      prompt: continuation(deps, name, source, home),
      sendAt: deps.now() + ONE_YEAR_MS,
    })
    .catch((error: unknown) => {
      if (!home) throw error;
      throw new Error(
        `${errorMessage(error)}. A thread named ${JSON.stringify(title)} may be left in the Captains project: archive it there before you rerun`,
        { cause: error },
      );
    });
  const settings: MoveTarget = home ? { ...target, home } : target;
  deps.store.startMove(source, created.id, JSON.stringify(settings), enabled);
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

/** Remove just the move's scheduled first turn, never the user's queued messages. */
export async function discardContinuation(
  deps: CommandDeps,
  source: string,
  threadId: string,
  name: string,
  home: MoveTarget["home"],
) {
  const queue = deps.bb.sdk.threads.queuedMessages;
  const rows = await queue.list({ threadId });
  const expected = deps.store.heldMessage(source);
  const held = expected
    ? rows.find((row) => row.id === expected)
    : findHeld(rows, continuation(deps, name, source, home), undefined);
  if (held) await queue.delete({ threadId, queuedMessageId: held.id });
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
  target: MoveTarget,
) {
  const { bb, store } = deps;
  const text = continuation(deps, name, source, target.home);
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

function crewBlockers(crew: Children) {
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
  target: MoveTarget,
) {
  const { bb, store } = deps;
  const { threads } = bb.sdk;
  const text = continuation(deps, name, source, target.home);
  let held = findHeld(await threads.queuedMessages.list({ threadId }), text, message);
  if (!held) {
    // A missing row can mean a lost acknowledgement or a deletion. Only
    // replace it when the full timeline proves the message never landed.
    const timeline = await deps.run(
      call((signal) => threads.timeline({ threadId, includeNestedRows: "false", signal })).pipe(
        within(10_000),
      ),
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
  const { home } = moveTarget(pending.settings);
  const { threads } = bb.sdk;
  const old = await sourceThread(deps, source, name);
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
      await Promise.all([listAllChildren(deps, source), listAllChildren(deps, successor)])
    ).flat();
    await moveCrew(deps, crew, successor, source);
    const before =
      home && (await deps.run(deps.routines.schedulesBefore(successor, old.projectId)));
    store.bindMove(successor, source, null, from, () => {
      if (!before) return;
      store.rehome(source, old.projectId, home.ownProject, before.automations);
      for (const warning of before.warnings) store.markMoveStep(source, "warning:" + warning);
    });
    registry.switched(successor, source);
  }
  await threads.updatePluginMetadata({ threadId: source, set: { captain: { name } } });
  if (!home) await moveFolder(bb, old.projectId, to, from);
  if (next.archivedAt === null) {
    if ((await deps.run(listChildren(bb, successor, false))).length)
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
  // A move between projects stays pending instead: its copies could fire too.
  const warnings: string[] = home
    ? [...missedRuns(deps, home), ...store.abortWarnings(source)]
    : [];
  if (home) await deps.run(deps.routines.dropCopies(source, next.projectId));
  await deps.run(deps.routines.switchSchedules(source, source, true, home ? undefined : warnings));
  store.finishMove(source, "abort");
  recheckDispatch(bb);
  invalidateSwitchUi(deps, source, successor);
  return warnings;
}
