import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  ensureSharedProject,
  findSharedProject,
  type ProjectWithSources,
} from "../captain-project.ts";
import { rawCrewMetadata } from "../crew.ts";
import { errorMessage, withCaptainLock } from "../deadline.ts";
import { refuseWith } from "../output.ts";
import { resumeSchedules } from "../recovery.ts";
import type { HomeMove, MoveSettings } from "../store/switch.ts";
import type { CommandDeps } from "./deps.ts";

/**
 * What `switch-model --shared-project` does beyond a switch of model: it takes
 * a Captain out of the project of its own that BBP-292 gave it. The switch
 * itself, its undo and its retry are in `switch-model.ts`.
 */

/** More live threads than a project of Captains holds. */
const PAGE = 200;

/** Where a move into the shared project goes from and to; null for a Captain already there. */
export async function planHome(
  deps: CommandDeps,
  source: string,
  name: string,
  dry: boolean,
): Promise<HomeMove | null> {
  const { bb, registry } = deps;
  const captain = registry.get(source);
  if (!captain) refuseWith(`${name} changed; retry`, "bb captain status --all");
  const { primaryHostId: hostId } = await bb.sdk.system.config();
  if (hostId === null) refuseWith("the bb server has no local machine", "bb host list");
  const from = captain.homeProjectId;
  const shared = await findSharedProject(deps, hostId);
  if (from === shared) return null;
  const { sources = [] }: ProjectWithSources = await bb.sdk.projects.get({ projectId: from });
  const folder = (sources.find((each) => each.hostId === hostId) ?? sources[0])?.path;
  if (!folder) throw new Error(`Project ${from} has no folder`);
  // A dry run makes nothing, so it can only name the project a move would make.
  const to = shared ?? (dry ? "(to be made)" : await ensureSharedProject(deps, hostId));
  return { from, ownProject: captain.ownProject === true, to, folder, hostId };
}

/** The model a Captain runs on now, for a move that keeps it. */
export async function currentTarget(
  { bb }: CommandDeps,
  old: { id: string; providerId: string },
): Promise<MoveSettings> {
  const current = await bb.sdk.threads.defaultExecutionOptions({ threadId: old.id });
  if (!current?.model || !current.reasoningLevel)
    refuseWith(
      `bb does not say which model ${old.id} runs on`,
      "provide --provider, --model and --reasoning",
    );
  return {
    providerId: old.providerId,
    model: current.model,
    reasoningLevel: current.reasoningLevel,
  };
}

/** The successor's first message; every step of a move must read the same text. */
export function continuation(
  { files, captainsDir }: CommandDeps,
  name: string,
  source: string,
  home: HomeMove | undefined,
) {
  const text = files.read("continuation", { name, source });
  if (!home) return text;
  const { folder } = home;
  return `${text}\n\n${files.read("continuation-shared", { source, folder, shared: captainsDir })}`;
}

/** Marks a successor until its move is recorded, so one whose spawn answer was lost can be found. */
export const MOVED_FROM = "movedFrom";

/** Successors in a project that no move recorded, by the Captain they were for. */
async function lostSuccessors(bb: Pick<BbPluginApi, "sdk">, projectId: string) {
  const threads = await bb.sdk.threads.list({
    projectId,
    archived: false,
    includeHidden: true,
    limit: PAGE,
  });
  const ids = threads.map((thread) => thread.id);
  return (await rawCrewMetadata(bb, ids)).flatMap(({ threadId, metadata }) => {
    const source = metadata[MOVED_FROM];
    return typeof source === "string" ? [{ threadId, source }] : [];
  });
}

/** Before a new spawn, archive what an earlier one for this Captain left; the caller holds its lock. */
export async function archiveLostSuccessors(
  { bb }: CommandDeps,
  projectId: string,
  source: string,
): Promise<void> {
  for (const lost of await lostSuccessors(bb, projectId))
    if (lost.source === source) await bb.sdk.threads.archive({ threadId: lost.threadId });
}

/** Archive every lost successor in a project: each holds a first message and serves no one. */
export async function archiveAllLostSuccessors(
  { bb, store }: CommandDeps,
  projectId: string,
): Promise<void> {
  for (const { threadId, source } of await lostSuccessors(bb, projectId))
    await withCaptainLock(source, async () => {
      if (store.modelMove(threadId) === null) await bb.sdk.threads.archive({ threadId });
    });
}

/** Drop what tied a Captain to its old project: queue its old automations for deletion, forget its folders. */
export function leaveProject(
  { store, now }: CommandDeps,
  source: string,
  successor: string,
  home: HomeMove,
) {
  for (const { routineId, automationId } of store.movedAutomations(source))
    if (automationId !== null)
      store.addCleanup(
        { kind: "delete", projectId: home.from, automationId, routineId },
        "pending",
        now(),
      );
  store.clearRepoFolders(successor);
}

/** What the old project still holds, and so whether the user can delete it. Captain never does. */
export async function oldProjectNote({ bb, routines }: CommandDeps, { from, folder }: HomeMove) {
  const files = `Its files stay in ${folder}.`;
  try {
    const threads = await bb.sdk.threads.list({
      projectId: from,
      archived: false,
      includeHidden: true,
      limit: PAGE,
    });
    const automations = await routines.automationsIn(from);
    const left = [
      ...threads.map((thread) => `thread ${thread.id} ${JSON.stringify(thread.title ?? "")}`),
      ...automations.map((each) => `automation ${each.id} ${JSON.stringify(each.name)}`),
    ];
    if (left.length)
      return `Keep the old project ${from}: it still holds ${left.join(", ")}. ${files}`;
    return `The old project ${from} is empty except for its archived chats. You can delete it in bb, which deletes those chats too. ${files}`;
  } catch (error) {
    return `Could not read what the old project ${from} still holds: ${errorMessage(error)}. Check it before you delete it. ${files}`;
  }
}

/** Fire the runs a move made its routines miss; one that fails stays owed for the next pass. */
export async function fireOwedRuns(deps: CommandDeps) {
  await deps.store.recovery
    .exclusive(() => resumeSchedules(deps, "Captain was moving"))
    .catch((error: unknown) =>
      deps.bb.log.warn(`routine missed in a move not fired yet: ${errorMessage(error)}`),
    );
}
