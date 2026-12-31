import { crewTag } from "../../contract/rpc.ts";
import { routinesTag } from "../../core/routines.ts";
import type { BbPluginApi, PluginCliContext, PluginCliResult } from "@get-bb/plugin-sdk";
import type { InstructionFiles } from "@bb-plugins/instructions";
import { actingFor, readCallerFile } from "../caller.ts";
import { resolveTask, tasksOrRefuse } from "../crew.ts";
import { DRIVE_FILE_MAX_BYTES, type Drive } from "../drive.ts";
import type { Issues } from "../issues.ts";
import type { Notes } from "../notes.ts";
import { Refusal, refuseWith } from "../output.ts";
import type { Captain, Registry } from "../registry.ts";
import { errorMessage } from "../../core/errors.ts";
import { call, within } from "../effects.ts";
import type { Fork, Run } from "../runtime.ts";
import type { Routines } from "../routines.ts";
import type { ShipService } from "../ship-data.ts";
import type { TaskGuard } from "../spawn.ts";
import type { Store } from "../store.ts";
import type { TasksClient, TasksTask } from "../tasks-client.ts";

export type CommandDeps = {
  /** Runs an effect for promise-based code, such as a command. */
  run: Run;
  /** Starts work several callers share, in a fiber that ends with the plugin. */
  fork: Fork;
  obligationOverdueMs?: number;
  /** Which Linear team each repo's tasks are in, and whether bb may still use it. */
  native: import("../native-bindings.ts").Bindings;
  /** The raw Linear reads behind `tasks`. */
  client: import("../tasks-v2.ts").TasksClientV2;
  bb: BbPluginApi;
  registry: Registry;
  store: Store;
  /** The banner's notes: answers, results and blockers from `bb captain post`. */
  notes: Notes;
  drive: Drive;
  /** The Captains' tasks in Linear: projects, tasks, status, comments, PR links, attachments. */
  tasks: TasksClient;
  /** Captain's crew bindings, verdicts and reports, synced from Linear on each crew read. */
  issues: Issues;
  files: InstructionFiles;
  now: () => number;
  /** The shared Captains project's folder, on the server's machine; folders of Captains that still have their own project lie inside it. */
  captainsDir: string;
  /** Run the background check soon, such as after a failed answer send; never waits for it. */
  wakeCheck: () => void;
  /** How long dispatch waits for bb to create a thread; tests shorten it. */
  spawnDeadlineMs?: number | undefined;
  /** Serializes starts on one task across `dispatch` and the rate-limit fallback. */
  taskGuard: TaskGuard;
  /** Scheduled messages to a Captain, scheduled by bb Automations. */
  routines: Routines;
  /** Captures and reads reviewable PR/git data for ship asks, pinned to each ask's head. */
  ship: ShipService;
};

export const JSON_OPTION = {
  type: "boolean",
  description: "Print one compact JSON object",
} as const;

export const CAPTAIN_OPTION = {
  type: "string",
  placeholder: "thread-id-or-name",
  description:
    "The Captain to act for, from your terminal; from a thread it may only name that thread's own Captain, the default",
} as const;

export const CAPTAIN_JSON_OPTIONS = {
  captain: CAPTAIN_OPTION,
  json: JSON_OPTION,
} as const;

export const ISSUE_OPTION = {
  type: "string",
  placeholder: "uuid",
  description: "Use this exact Linear issue UUID",
} as const;
export function batchTargets(keys: string[] | undefined, issue: string | undefined) {
  if (
    issue !== undefined &&
    ((keys?.length ?? 0) > 1 || keys?.some((k) => k.trim().startsWith("thr_")))
  )
    refuseWith("--issue requires one task", "pass one task or the UUID alone");
  if (keys?.length) return keys;
  if (issue === undefined) refuseWith("missing task", "pass a task key or --issue <uuid>");
  return [""];
}
export const TASK_KEY_POSITIONAL = {
  name: "task",
  required: true,
  description: "The task key, such as PLUG-14",
} as const;

/** Run a Captain CLI command inside `actingFor` and activity tracking. */
export async function runCaptainCommand(
  deps: CommandDeps,
  command: string,
  ctx: PluginCliContext,
  options: { captain?: string; json?: boolean; crew?: boolean; action?: string },
  run: (acting: { captain: Captain; crew: boolean }) => Promise<PluginCliResult>,
): Promise<PluginCliResult> {
  const acting = await actingFor(deps, ctx, options);
  if (
    command === "captain repo list" ||
    command === "captain status" ||
    command === "captain drive read"
  )
    return run(acting);
  return deps.store.withActivity(acting.captain.threadId, () => run(acting));
}

/** Resolve one task key in the Captain's repos or throw `Refusal`. */
export async function requireTask(
  deps: CommandDeps,
  captain: Captain,
  key: string,
  issue?: string,
): Promise<TasksTask> {
  const resolved = await deps.run(tasksOrRefuse(resolveTask(deps, captain, key, issue)));
  if ("blocker" in resolved) throw new Refusal([resolved.blocker]);
  return resolved.task;
}

/** An inline text option or a file on the invoking machine; `-` is not stdin here. */
export async function textOption(
  deps: CommandDeps,
  ctx: PluginCliContext,
  inline: string | undefined,
  file: string | undefined,
  stdinFlag: string,
): Promise<string> {
  if (file === undefined) {
    const text = inline ?? "";
    if (Buffer.byteLength(text) > DRIVE_FILE_MAX_BYTES) {
      refuseWith(
        `the text is over ${DRIVE_FILE_MAX_BYTES} bytes`,
        "shorten it; put the long part in a Drive file and name its path",
      );
    }
    return text;
  }
  if (file.trim() === "-") {
    refuseWith(
      "a file option cannot read stdin here",
      `write the text to a file and pass its path; ${stdinFlag} takes one line only`,
    );
  }
  return readCallerFile(deps.bb, ctx, file);
}

/** Read the server machine's thread-storage root once it is known; refuse while it is not. */
export async function ensureStorageRoot(deps: CommandDeps): Promise<string | null> {
  const cached = deps.registry.storageRoot();
  if (cached !== null) return cached;
  const { primaryHostId } = await deps.bb.sdk.system.config();
  if (primaryHostId === null) return null;
  const root = (await deps.bb.sdk.hosts.get({ hostId: primaryHostId })).threadStorageRootPath;
  deps.registry.setStorageRoot(root);
  return root;
}

// Only consider wakes already recorded before the queue read. A wake delivered
// while the SDK is answering must not be credited to this earlier action.
async function dequeuedWakes(deps: CommandDeps, owner: string, candidates: string[]) {
  try {
    const rows = await deps.run(
      call((signal) => deps.bb.sdk.threads.queuedMessages.list({ threadId: owner, signal })).pipe(
        within(5000),
      ),
    );
    const waiting = new Set<string>();
    for (const row of rows) {
      // Delivered messages disappear. Even failed_exhausted rows still represent undelivered wakes.
      for (const part of row.content) {
        if (part.type !== "text") continue;
        const id = /^\[captain\] routine [^\n]* · run (\S+)(?:\n|$)/u.exec(part.text)?.[1];
        if (id) waiting.add(id);
      }
    }
    return candidates.filter((id) => !waiting.has(id));
  } catch (error) {
    deps.bb.log.warn(
      `Queue for ${owner} unreadable, leaving queued wakes pending: ${errorMessage(error)}`,
    );
    return [];
  }
}
export async function recordOutcome(
  deps: CommandDeps,
  owner: string,
  action: string,
  at: number,
  task?: string | readonly string[],
  thread?: string,
  key?: string,
) {
  // Resolve only reports delivered by this action's timestamp, before yielding to the SDK.
  const tasks = typeof task === "string" ? [task] : task;
  if (deps.store.handleReports(owner, action, at, tasks, thread, key))
    deps.bb.rpc.experimental_invalidate([crewTag(owner)]);
  const snapshot = deps.store.pendingRoutineDeliveries(owner, at);
  const queued = snapshot.flatMap((row) =>
    row.status === "queued" && row.wakeId ? [row.wakeId] : [],
  );
  const dequeued = new Set(queued.length ? await dequeuedWakes(deps, owner, queued) : []);
  const ids = snapshot
    .filter((row) => row.status === "sent" || (row.wakeId !== null && dequeued.has(row.wakeId)))
    .map((row) => row.id);
  if (deps.store.handleRoutineRuns(owner, action, at, ids))
    deps.bb.rpc.experimental_invalidate([crewTag(owner), routinesTag(owner)]);
}
