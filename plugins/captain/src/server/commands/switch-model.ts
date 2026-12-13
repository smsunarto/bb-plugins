import { cliCommand } from "@get-bb/plugin-sdk";
import { cp, lstat } from "node:fs/promises";
import { CAPTAINS_TAG, HIDDEN_CAPTAINS_TAG, ICONS_TAG, crewTag } from "../../contract/rpc.ts";
import { markPersonFacing } from "../audience.ts";
import { actingFor } from "../caller.ts";
import { foldersArea } from "../captain-project.ts";
import { listChildren } from "../crew.ts";
import { errorMessage, withCaptainLock } from "../deadline.ts";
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
            const result = await move(deps, source, captain.name, target, options["dry-run"]);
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
  const crew = await children();
  if (dry) return preview(deps, old, name, environmentId, settings, pending?.successor, from, crew);
  const quiet = () => requireQuiet(deps, source);
  const threadId =
    pending?.successor ?? (await spawnSuccessor(deps, old, environmentId, name, target));
  const to = registry.driveDir(threadId);
  if (!to) throw new Error("Successor Drive unavailable");
  let message = pending?.message;
  if (!message) {
    await quiet();
    message = await prepareSuccessor(deps, threadId);
    await copyDrive(deps, old.projectId, from, to);
    await quiet();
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
  if ((await threads.queuedMessages.list({ threadId })).some((row) => row.id === message))
    await threads.queuedMessages.send({ threadId, queuedMessageId: message, mode: "auto" });
  if (old.archivedAt === null) {
    await threads.updatePluginMetadata({ threadId: source, remove: ["captain"] });
    await quiet();
    if ((await children()).length) throw new Error("Source still has children");
    await threads.archive({ threadId: source });
  }
  store.finishMove(source);
  return { plan: [`${source} → ${threadId} ${settings}`], successor: threadId };
}

async function copyDrive({ bb }: CommandDeps, projectId: string, from: string, to: string) {
  const dest = await lstat(to).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (dest && !dest.isDirectory()) throw new Error("Invalid successor Drive");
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
  for (const child of crew) {
    const childId = child.id;
    const meta = await threads.getPluginMetadata({ threadId: childId });
    const binding = meta["crew"];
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
    !["idle", "error"].includes(thread.status) ||
    thread.activeBackgroundAgentCount > 0 ||
    (await threads.queuedMessages.list({ threadId: source })).length
  )
    throw new Error("Wait for an unarchived, idle Captain with no queued messages");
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
) {
  const plan = [
    `Spawn or resume ${successor ?? "successor"} in ${old.projectId} / ${environmentId} with ${settings}, title ${old.title ?? name}, pin and visibility`,
    `Copy ${from} recursively and replace its project folder. Set GenUI audience and input-only notifications.`,
    ...crew.map(
      (c) => `Move ${c.id} parent and crew metadata, keep notifications ${c.parentNotifications}`,
    ),
    `Rebind captains (including hidden state), captain_icons, notices and ${OWNER_TABLES.join(", ")}. Reset timeline links to task fallback. Keep Automation targets by routine ID.`,
    ...deps.store
      .routinesOf(old.id)
      .map((r) => `Move routine ${r.id}, keep Automation ${r.automationId ?? "unassigned"}`),
    "Refresh registry, release continuation (NOTES.md and bb captain status --all), then archive " +
      old.id,
  ];
  return { plan, successor: successor ?? null };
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
