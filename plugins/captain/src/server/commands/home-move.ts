import {
  ensureSharedProject,
  findSharedProject,
  type ProjectWithSources,
} from "../captain-project.ts";
import { errorMessage } from "../../core/errors.ts";
import { refuseWith, type Refusal } from "../output.ts";
import type { CommandDeps } from "./deps.ts";
import { isNotFound } from "../audience.ts";

/**
 * What `switch-model --shared-project` adds to a switch of model: it takes a
 * Captain out of the project of its own that BBP-292 gave it.
 */

export type Target = { providerId: string; model: string; reasoningLevel: string };

/** What a pending move has to remember of the project it leaves. */
export type HomeMove = {
  /** Older journals rely on the source thread to identify the old project. */
  projectId?: string;
  /** The old project's folder: the Captain's files stay there. */
  folder: string;
  ownProject: boolean;
  /** When each enabled routine was due next as the move began, by routine. */
  due: Record<string, number>;
};
export type MoveTarget = Target & { home?: HomeMove };

/** The settings a move was started with, from its journal. */
export const moveTarget = (settings: string): MoveTarget => JSON.parse(settings);

/** An unavailable server must never be mistaken for a deleted thread. */
export async function moveThread({ bb }: CommandDeps, threadId: string) {
  const thread = await bb.sdk.threads.get({ threadId }).catch((error: unknown) => {
    if (isNotFound(error)) return null;
    throw error;
  });
  return thread?.deletedAt == null ? thread : null;
}

/** The command that finishes a pending move, or delivers its first message. */
export function finishCommand(source: string, settings: string): string {
  const { home, providerId, model, reasoningLevel } = moveTarget(settings);
  const rest = home
    ? "--shared-project"
    : `--provider ${providerId} --model ${model} --reasoning ${reasoningLevel}`;
  return `bb captain switch-model --captain ${source} ${rest}`;
}

/** The bb server's machine, where every Captain, its Drive and the shared project are. */
async function serverHost({ bb }: CommandDeps): Promise<string> {
  const { primaryHostId } = await bb.sdk.system.config();
  return primaryHostId ?? refuseWith("the bb server has no local machine", "bb host list");
}

/** What a move into the shared project takes and what stops it now; null for a Captain already there. Makes nothing. */
export async function planHome(
  deps: CommandDeps,
  source: string,
  projectId: string,
): Promise<{ home: HomeMove; blockers: Refusal["blockers"] } | null> {
  const hostId = await serverHost(deps);
  if (projectId === (await deps.run(findSharedProject(deps, hostId)))) return null;
  const { sources = [] }: ProjectWithSources = await deps.bb.sdk.projects.get({ projectId });
  const folder = sources.find((each) => each.hostId === hostId)?.path;
  if (!folder) refuseWith(`Project ${projectId} has no folder on the bb server`, "bb project list");
  const { due, blockers } = await deps.run(deps.routines.dueForMove(source));
  const ownProject = deps.registry.get(source)?.ownProject === true;
  return { home: { projectId, folder, ownProject, due }, blockers };
}

/** Where a successor in the shared project starts. Makes the project when it is missing. */
export async function sharedPlace(deps: CommandDeps) {
  const hostId = await serverHost(deps);
  return {
    projectId: await deps.run(ensureSharedProject(deps, hostId)),
    // An environment belongs to its project, so the shared one uses its own.
    environment: { type: "host", hostId, workspace: { type: "unmanaged", path: null } },
  } as const;
}

/** The model a Captain runs on now, for a move that keeps it. */
export async function currentTarget(
  { bb }: CommandDeps,
  old: { id: string; providerId: string },
): Promise<Target> {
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

/** The routines that came due while the move had them paused. They are not run for it. */
export const missedRuns = ({ store, now }: CommandDeps, home: HomeMove) =>
  Object.entries(home.due)
    .filter(([, at]) => at <= now())
    .map(([id, at]) => {
      const routine = store.routine(id);
      const missed = `Warning: routine ${id} ${JSON.stringify(routine?.name ?? "")} was due at ${new Date(at).toISOString()} during the move and did not run`;
      // A one-shot past its time has no schedule left to run.
      return !routine || "at" in routine.schedule
        ? missed
        : `${missed}. Run it with bb captain routine run ${id} if it is needed`;
    });

/** What the old project still holds, and so whether the user can delete it. Captain never does. */
export async function oldProjectNote({ bb, run, routines }: CommandDeps, from: string) {
  try {
    const [threads, automations] = await Promise.all([
      bb.sdk.threads.list({ projectId: from, archived: false, includeHidden: true, limit: 200 }),
      run(routines.automationsIn(from)),
    ]);
    const left = [
      ...threads.map((thread) => `thread ${thread.id} ${JSON.stringify(thread.title ?? "")}`),
      ...automations.map((each) => `automation ${each.id} ${JSON.stringify(each.name)}`),
    ];
    return left.length
      ? `Keep the old project ${from}: it still holds ${left.join(", ")}`
      : `The old project ${from} is empty except for its archived chats. You can delete it in bb, which deletes those chats too`;
  } catch (error) {
    return `Could not read what the old project ${from} still holds: ${errorMessage(error)}. Check it before you delete it`;
  }
}
