import { drainQueue, requireIdle } from "./switch-queue.ts";
import { cliCommand } from "@get-bb/plugin-sdk";
import { cp, lstat, rm } from "node:fs/promises";
import { CAPTAINS_TAG, HIDDEN_CAPTAINS_TAG, ICONS_TAG, crewTag } from "../../contract/rpc.ts";
import { markPersonFacing } from "../audience.ts";
import { actingFor } from "../caller.ts";
import { foldersArea } from "../captain-project.ts";
import { listChildren, rawCrewMetadata } from "../crew.ts";
import { errorMessage, withCaptainLock, withDeadline } from "../deadline.ts";
import { refreshIcon } from "../icon.ts";
import { guard, refuseWith, render } from "../output.ts";
import { setPushLevel } from "../push.ts";
import { OWNER_TABLES } from "../store/switch.ts";
import { CAPTAIN_JSON_OPTIONS, ensureStorageRoot, type CommandDeps } from "./deps.ts";

type Target = { providerId: string; model: string; reasoningLevel: string };
export function switchModelCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "Move an idle Captain and its Drive to another provider and model",
    options: {
      ...CAPTAIN_JSON_OPTIONS,
      provider: { type: "string", description: "Provider ID" },
      model: { type: "string", description: "Model ID" },
      reasoning: { type: "string", description: "Reasoning level" },
      abort: {
        type: "boolean",
        description: "Undo an interrupted move and restore the source Captain",
      },
      "dry-run": { type: "boolean", description: "Show the move without writing anything" },
    },
    run({ options }, ctx) {
      return guard("captain switch-model", options.json, async () => {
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
        if (options.abort) {
          if (
            !address ||
            options["dry-run"] ||
            options.model ||
            options.provider ||
            options.reasoning
          )
            refuseWith("Abort takes only a Captain", "use switch-model --captain <id> --abort");
          return withCaptainLock(source, async () => {
            try {
              const warnings = await abortMove(deps, source, captain.name);
              return render(
                [{ id: source, ok: true, state: "aborted", detail: "Source Captain restored" }],
                options.json,
                warnings,
              );
            } catch (error) {
              if (deps.store.modelMove(source))
                void deps.bb.experimental_hooks.recheck("message.dispatch").catch(() => {});
              if (deps.store.pendingDelivery(source))
                return refuseWith(
                  "Switch already committed",
                  "rerun switch-model with the same arguments to deliver the continuation",
                );
              return refuseWith(errorMessage(error), "resolve the error and repeat --abort");
            }
          });
        }
        const target = {
          providerId: options.provider?.trim() ?? "",
          model: options.model?.trim() ?? "",
          reasoningLevel: options.reasoning?.trim() ?? "",
        };
        if (Object.values(target).some((v) => !v))
          refuseWith("Missing model settings", "provide --provider, --model and --reasoning");
        return withCaptainLock(source, async () => {
          try {
            const run = () => move(deps, source, captain.name, target, options["dry-run"]);
            const result = await (options["dry-run"]
              ? run()
              : deps.store.withMaintenance(source, run));
            return render(
              [
                {
                  id: source,
                  ok: true,
                  state: options["dry-run"] ? "planned" : "switched",
                  detail: result.plan.join("\n"),
                  data: result,
                },
              ],
              options.json,
            );
          } catch (error) {
            if (deps.store.modelMove(source))
              void deps.bb.experimental_hooks.recheck("message.dispatch").catch(() => {});
            return refuseWith(
              errorMessage(error),
              deps.store.pendingDelivery(source)
                ? "rerun switch-model with the same arguments to deliver the continuation"
                : `resolve the error and rerun switch-model with the same arguments, or undo a pending move with bb captain switch-model --captain ${source} --abort`,
            );
          }
        });
      });
    },
  });
}

async function move(deps: CommandDeps, source: string, name: string, target: Target, dry: boolean) {
  const settings = JSON.stringify(target);
  const delivery = deps.store.pendingDelivery(source);
  if (delivery) {
    if (delivery.settings !== settings)
      throw new Error(`Finish the pending switch to ${delivery.settings} first`);
    if (!dry) await release(deps, source, delivery.successor, delivery.message, name, target);
    return {
      plan: [`Deliver continuation to ${delivery.successor}`],
      successor: delivery.successor,
    };
  }
  return transfer(deps, source, name, target, dry, settings);
}

async function transfer(
  deps: CommandDeps,
  source: string,
  name: string,
  target: Target,
  dry: boolean,
  settings: string,
) {
  const { bb, store, registry } = deps;
  const threads = bb.sdk.threads;
  const pending = store.modelMove(source);
  if (store.moveStep(source, "aborting")) throw new Error("Abort in progress. Repeat --abort");
  if (pending && pending.settings !== settings)
    throw new Error(`Finish the pending switch to ${pending.settings} first`);
  const old = await threads.get({ threadId: source });
  const environmentId = old.environmentId;
  if (!environmentId) throw new Error("Source has no environment");
  await ensureStorageRoot(deps);
  const from = registry.driveDir(source);
  if (!from || !(await lstat(from)).isDirectory()) throw new Error("Drive unavailable");
  const children = async () => [
    ...(await listChildren(bb, source, false)),
    ...(await listChildren(bb, source, true)),
  ];
  let crew = await children();
  if (dry) return preview(deps, old, name, environmentId, settings, pending?.successor, from, crew);
  requireIdleCrew(crew);
  if (!pending) await requireQuiet(deps, source);
  else if (old.archivedAt === null) await requireIdle(deps, source);
  const threadId =
    pending?.successor ?? (await spawnSuccessor(deps, old, environmentId, name, target));
  const to = registry.driveDir(threadId);
  if (!to) throw new Error("Successor Drive unavailable");
  let message = pending?.message;
  if (!message) {
    await requireIdle(deps, source);
    message = await prepareSuccessor(deps, source, threadId, name, target);
    await deps.routines.switchSchedules(source, source, false);
    await copyDrive(deps, old.projectId, from, to);
    await requireIdle(deps, source);
    crew = await children();
    requireIdleCrew(crew);
    store.bindMove(source, threadId, message, to);
    registry.switched(source, threadId);
  }
  // Re-read remaining children on retry. Metadata is written before the parent,
  // so a failed update always leaves the child discoverable under the source.
  await moveCrew(deps, crew, source, threadId);
  bb.rpc.experimental_invalidate([
    CAPTAINS_TAG,
    HIDDEN_CAPTAINS_TAG,
    ICONS_TAG,
    crewTag(source),
    crewTag(threadId),
  ]);
  refreshIcon(deps, source);
  refreshIcon(deps, threadId);
  if (old.archivedAt === null) {
    if (!store.moveStep(source, "unmarked")) {
      await threads.updatePluginMetadata({ threadId: source, remove: ["captain"] });
      store.markMoveStep(source, "unmarked");
    }
    if ((await children()).length) throw new Error("Source still has children");
    await drainQueue(deps, source, source, threadId);
    await requireQuiet(deps, source);
    await threads.archive({ threadId: source });
  }
  // Queue inspection and archive are separate SDK calls. Pick up any row
  // admitted between them, including on a retry after an archive timeout.
  await drainQueue(deps, source, source, threadId, { archived: true });
  await deps.routines.switchSchedules(source, threadId, true);
  store.finishMove(source, "commit");
  if (store.pendingDelivery(source)) await release(deps, source, threadId, message, name, target);
  return { plan: [`${source} → ${threadId} ${settings}`], successor: threadId };
}

async function copyDrive({ bb }: CommandDeps, projectId: string, from: string, to: string) {
  const dest = await lstat(to).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (dest && !dest.isDirectory()) throw new Error("Invalid successor Drive");
  if (dest) await rm(to, { recursive: true });
  await cp(from, to, { recursive: true, verbatimSymlinks: true });
  await moveFolder(bb, projectId, from, to);
}
async function moveFolder(bb: CommandDeps["bb"], projectId: string, from: string, to: string) {
  const folders = foldersArea(bb);
  if (folders) {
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
}

async function moveCrew(
  { bb, store }: CommandDeps,
  crew: Awaited<ReturnType<typeof listChildren>>,
  source: string,
  threadId: string,
) {
  const threads = bb.sdk.threads;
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
    const childId = child.id;
    const binding = metadata.get(childId)?.["crew"];
    if (
      binding &&
      typeof binding === "object" &&
      !Array.isArray(binding) &&
      binding["captainId"] === source
    )
      await threads.updatePluginMetadata({
        threadId: childId,
        set: { crew: { ...binding, captainId: threadId } },
      });
    if (child.parentThreadId === threadId) continue;
    // BB decides whether to notify the previous parent from the updated row.
    // Remember auto before reparenting so a lost acknowledgement is repairable.
    if (child.parentNotifications === "auto") store.markMoveStep(journal, "auto:" + childId);
    await threads.update({
      threadId: childId,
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

async function requireQuiet(
  deps: CommandDeps,
  source: string,
  role: "source" | "successor" = "source",
) {
  const thread = await requireIdle(deps, source, role);
  if (
    thread.queuedMessageCount > 0 ||
    (await deps.bb.sdk.threads.queuedMessages.list({ threadId: source })).length
  )
    throw new Error("Wait for an unarchived, idle Captain with no queued messages");
}

async function preview(
  deps: CommandDeps,
  old: SourceThread,
  name: string,
  environmentId: string,
  settings: string,
  successor: string | undefined,
  from: string,
  crew: Awaited<ReturnType<typeof listChildren>>,
) {
  const store = deps.store;
  const source = old.id;
  const move = store.modelMove(source);
  const schedules = await deps.routines.list(move?.message ? move.successor : source);
  const plan: string[] = [];
  if (!successor)
    plan.push(
      `Spawn in ${old.projectId} / ${environmentId} with ${settings}, title ${old.title ?? name}, section ${old.sectionId ?? "none"}, pin and visibility`,
    );
  if (!move?.message) {
    plan.push(
      ...schedules.filter((r) => r.automation?.enabled).map((r) => "Pause routine " + r.id),
      "Set GenUI audience and input-only notifications",
      `Copy ${from} to a clean successor Drive and replace its project folder`,
      `Rebind captains (including hidden state), captain_icons, notices and ${OWNER_TABLES.join(", ")}. Reset timeline links to task fallback and refresh registry.`,
    );
  }
  for (const c of crew)
    plan.push(`Move ${c.id} parent and crew metadata, keep notifications ${c.parentNotifications}`);
  if (!store.moveStep(source, "unmarked")) plan.push("Remove old captain metadata");
  if (old.archivedAt === null) plan.push("Archive " + source);
  plan.push(...scheduleRestores(store, source, Boolean(move?.message), schedules, deps.now()));
  plan.push("Clear move journal");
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
    if ("at" in r.schedule && r.schedule.at <= now) {
      if (store.moveStep(source, "resume:" + r.id)) plan.push("Skip expired one-shot " + r.id);
      continue;
    }
    const enabled = r.automation?.enabled;
    const restore = bound
      ? store.moveStep(source, "resume:" + r.id) && !enabled
      : enabled || store.moveStep(source, "resume:" + r.id);
    if (restore) plan.push(`Resume routine ${r.id}, keep Automation ${r.automationId}`);
    if (r.automationError) plan.push(`Check routine ${r.id}: ${r.automationError}`);
  }
  return plan;
}

type SourceThread = Awaited<ReturnType<CommandDeps["bb"]["sdk"]["threads"]["get"]>>;

async function spawnSuccessor(
  deps: CommandDeps,
  old: SourceThread,
  environmentId: string,
  name: string,
  target: Target,
) {
  const source = old.id;
  await requireQuiet(deps, source);
  const enabled = await deps.routines.preflightSchedules(source);
  const { threads } = deps.bb.sdk;
  // Hold the first turn through a process restart or a long retry. Only release the recorded row.
  const created = await threads.spawn({
    ...target,
    projectId: old.projectId,
    environment: { type: "reuse", environmentId },
    permissionMode: "full",
    title: old.title ?? name,
    pinned: old.pinnedAt !== null,
    sectionId: old.sectionId,
    visibility: old.visibility,
    pluginMetadata: { captain: { name } },
    prompt: deps.files.read("continuation", { name, source }),
    sendAt: deps.now() + 365 * 86400000,
  });

  deps.store.startMove(source, created.id, JSON.stringify(target), enabled);
  return created.id;
}

type QueueRow = Awaited<
  ReturnType<CommandDeps["bb"]["sdk"]["threads"]["queuedMessages"]["list"]>
>[number];

function verifyHeld(row: QueueRow | undefined, text: string, id: string | undefined) {
  const block = row?.content[0];
  if (
    !row ||
    (id !== undefined && row.id !== id) ||
    (row.waitingOn?.kind !== "time" &&
      !(row.waitingOn?.kind === "plugin" && row.waitingOn.pluginId === "captain")) ||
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
    (row) => row.content[0]?.type === "text" && row.content[0].text === text,
  );
  if (expected && candidates.length) throw new Error("Held continuation ID changed");
  if (candidates.length > 1) throw new Error("Multiple matching continuations");
  const candidate = candidates[0];
  if (candidate) verifyHeld(candidate, text, undefined);
  return candidate;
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
    sendAt: now() + 365 * 86400000,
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
  target: Target,
) {
  const { bb, store, files } = deps;
  const text = files.read("continuation", { name, source });
  const rows = await bb.sdk.threads.queuedMessages.list({ threadId });
  const expected = store.heldMessage(source);
  let held = findHeld(rows, text, expected);
  if (!held) {
    if (expected === undefined && rows.length) throw new Error("Held continuation mismatch");
    store.recordHeld(source, REPLACING);
    held = await enqueueHeld(deps, threadId, text, target);
  }
  const message = held.id;
  store.recordHeld(source, message);
  const warning = (await markPersonFacing(bb, threadId)) ?? (await setPushLevel(bb, threadId));
  if (warning) throw new Error(warning);
  return message;
}

function requireIdleCrew(crew: Awaited<ReturnType<typeof listChildren>>) {
  const busy = crew.find(
    (c) =>
      (c.archivedAt === null && c.status !== "idle") ||
      c.activity.activeBackgroundAgentCount > 0 ||
      c.activity.activeBackgroundCommandCount > 0 ||
      c.activity.activeWorkflowCount > 0 ||
      c.queuedWork !== "none",
  );
  if (busy)
    throw new Error(
      `Wait for crew ${busy.id} to be idle or archived with no running work or queued messages`,
    );
}

async function release(
  deps: CommandDeps,
  source: string,
  threadId: string,
  message: string,
  name: string,
  target: Target,
) {
  const { bb, store, files } = deps;
  const threads = bb.sdk.threads;
  const rows = await threads.queuedMessages.list({ threadId });
  const text = files.read("continuation", { name, source });
  let held = findHeld(rows, text, message);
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
  void bb.experimental_hooks.recheck("message.dispatch").catch(() => {});
}

// Rollback is retryable too. Keep both IDs guarded until the last external
// operation succeeds. Never archive a parent with children still attached.
async function abortMove(deps: CommandDeps, source: string, name: string) {
  const { store, registry, bb } = deps;
  const pending = store.modelMove(source);
  if (!pending) throw new Error("No pending move for this Captain");
  const { successor } = pending;
  const threads = bb.sdk.threads;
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
    const groups = await Promise.all([
      listChildren(bb, source, false),
      listChildren(bb, source, true),
      listChildren(bb, successor, false),
      listChildren(bb, successor, true),
    ]);
    await moveCrew(deps, groups.flat(), successor, source);
    store.bindMove(successor, source, null, from);
    registry.switched(successor, source);
  }
  await threads.updatePluginMetadata({ threadId: source, set: { captain: { name } } });
  await moveFolder(bb, old.projectId, to, from);
  if (next.archivedAt === null) {
    if ((await listChildren(bb, successor, false)).length)
      throw new Error("Successor still has children");
    await threads.updatePluginMetadata({ threadId: successor, remove: ["captain"] });
    const held = store.heldMessage(source);
    const continuation =
      held ||
      findHeld(
        await threads.queuedMessages.list({ threadId: successor }),
        deps.files.read("continuation", { name, source }),
        undefined,
      )?.id;
    await drainQueue(deps, source, successor, source, { heldId: continuation });
    await requireQuiet(deps, successor, "successor");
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
  store.finishMove(source, "abort");
  void bb.experimental_hooks.recheck("message.dispatch").catch(() => {});
  bb.rpc.experimental_invalidate([
    CAPTAINS_TAG,
    HIDDEN_CAPTAINS_TAG,
    ICONS_TAG,
    crewTag(source),
    crewTag(successor),
  ]);
  refreshIcon(deps, source);
  refreshIcon(deps, successor);
  return warnings;
}
