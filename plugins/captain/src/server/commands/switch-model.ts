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
      provider: { type: "string", required: true, description: "Provider ID" },
      model: { type: "string", required: true, description: "Model ID" },
      reasoning: { type: "string", required: true, description: "Reasoning level" },
      "dry-run": { type: "boolean", description: "Show the move without writing anything" },
    },
    run({ options }, ctx) {
      return guard("captain switch-model", options.json, async () => {
        const address = options.captain?.trim();
        const pending = address && deps.store.modelMove(address);
        const { captain } = await actingFor(deps, ctx, {
          switching: true,
          captain: pending && pending.message ? pending.successor : address,
        });
        const target = {
          providerId: options.provider.trim(),
          model: options.model.trim(),
          reasoningLevel: options.reasoning.trim(),
        };
        if (Object.values(target).some((v) => !v))
          refuseWith("Missing model settings", "provide --provider, --model and --reasoning");
        const source = deps.store.modelMove(captain.threadId)?.source ?? captain.threadId;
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
            return refuseWith(
              errorMessage(error),
              "resolve the error and rerun switch-model with the same arguments",
            );
          }
        });
      });
    },
  });
}

async function move(deps: CommandDeps, source: string, name: string, target: Target, dry: boolean) {
  const { bb, store, registry } = deps;
  const threads = bb.sdk.threads;
  const settings = JSON.stringify(target);
  const pending = store.modelMove(source);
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
  const quiet = () => requireQuiet(deps, source);
  requireIdleCrew(crew);
  if (old.archivedAt === null) await quiet();
  const threadId =
    pending?.successor ?? (await spawnSuccessor(deps, old, environmentId, name, target));
  const to = registry.driveDir(threadId);
  if (!to) throw new Error("Successor Drive unavailable");
  let message = pending?.message;
  if (!message) {
    await quiet();
    await deps.routines.switchSchedules(source, source, false);
    message = await prepareSuccessor(deps, threadId);
    await copyDrive(deps, old.projectId, from, to);
    await quiet();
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
  await release(deps, source, threadId, message, name);
  if (old.archivedAt === null) {
    if (!store.moveStep(source, "unmarked")) {
      await threads.updatePluginMetadata({ threadId: source, remove: ["captain"] });
      store.markMoveStep(source, "unmarked");
    }
    await quiet();
    if ((await children()).length) throw new Error("Source still has children");
    await threads.archive({ threadId: source });
  }
  await deps.routines.switchSchedules(source, threadId, true);
  store.finishMove(source);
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
  { bb }: CommandDeps,
  crew: Awaited<ReturnType<typeof listChildren>>,
  source: string,
  threadId: string,
) {
  const threads = bb.sdk.threads;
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
    await threads.update({
      threadId: childId,
      parentThreadId: threadId,
      parentNotifications: child.parentNotifications,
    });
  }
}

async function requireQuiet({ bb }: CommandDeps, source: string) {
  const threads = bb.sdk.threads;
  const thread = await threads.get({ threadId: source });
  if (
    thread.archivedAt !== null ||
    thread.status !== "idle" ||
    thread.queuedMessageCount > 0 ||
    thread.activeBackgroundAgentCount > 0 ||
    (await threads.queuedMessages.list({ threadId: source })).length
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
  if (!store.moveStep(source, "sent"))
    plan.push("Deliver continuation (NOTES.md and bb captain status --all)");
  if (!store.moveStep(source, "unmarked")) plan.push("Remove old captain metadata");
  if (old.archivedAt === null) plan.push("Archive " + source);
  plan.push(...scheduleRestores(store, source, Boolean(move?.message), schedules));
  plan.push("Clear move journal");
  return { plan, successor: successor ?? null };
}

function scheduleRestores(
  store: CommandDeps["store"],
  source: string,
  bound: boolean,
  schedules: Awaited<ReturnType<CommandDeps["routines"]["list"]>>,
) {
  const plan: string[] = [];
  for (const r of schedules) {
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

  deps.store.startMove(source, created.id, JSON.stringify(target));
  return created.id;
}

async function prepareSuccessor({ bb }: CommandDeps, threadId: string) {
  const threads = bb.sdk.threads;
  const rows = (await threads.queuedMessages.list({ threadId })).filter(
    (row) => row.waitingOn?.kind === "time",
  );
  const first = rows[0];
  if (!first || rows.length !== 1) throw new Error("Expected one held continuation");

  const warning = (await markPersonFacing(bb, threadId)) ?? (await setPushLevel(bb, threadId));
  if (warning) throw new Error(warning);
  return first.id;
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
  { bb, store, files }: CommandDeps,
  source: string,
  threadId: string,
  message: string,
  name: string,
) {
  if (store.moveStep(source, "sent")) return;
  const threads = bb.sdk.threads;
  const rows = await threads.queuedMessages.list({ threadId });
  const text = files.read("continuation", { name, source });
  const queued = rows.find(
    (row) =>
      row.id === message ||
      row.content.some((block) => block.type === "text" && block.text === text),
  );
  if (queued) {
    const result = await threads.queuedMessages.send({
      threadId,
      queuedMessageId: queued.id,
      mode: "auto",
    });
    if (result.delivery !== "sent")
      throw new Error("Continuation still queued; retry after delivery");
  } else {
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
      const result = await threads.send({
        threadId,
        mode: "queue-if-active",
        input: [{ type: "text", text, mentions: [] }],
      });
      if (result.delivery !== "sent")
        throw new Error("Replacement continuation queued; retry after delivery");
    }
  }
  store.markMoveStep(source, "sent");
}
