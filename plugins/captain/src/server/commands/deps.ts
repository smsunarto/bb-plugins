import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { InstructionFiles } from "@bb-plugins/instructions";
import type { Drive } from "../drive.ts";
import type { Fields } from "../fields.ts";
import type { Issues } from "../issues.ts";
import type { Notes } from "../notes.ts";
import type { Registry } from "../registry.ts";
import type { Routines } from "../routines.ts";
import type { ShipService } from "../ship-data.ts";
import type { TaskGuard } from "../spawn.ts";
import type { Store } from "../store.ts";
import type { TasksCrewRuntime } from "../tasks-client.ts";
import type { TrackerBackend } from "../tracker.ts";

export type CommandDeps = {
  bb: BbPluginApi;
  registry: Registry;
  store: Store;
  /** The banner's notes: answers, results and blockers from `bb captain post`. */
  notes: Notes;
  drive: Drive;
  /** Tracker CRUD seam (projects, tasks, status, verdict fields, comments, PR links). */
  tracker: TrackerBackend;
  /** Crew-runtime RPCs still on scott-tasks: presets, attachments and the crew sync's snapshot. */
  tasks: TasksCrewRuntime;
  /** Captain's crew bindings, verdicts and reports, synced from Tasks on each crew read. */
  issues: Issues;
  /** Captain's owned verdict fields in Tasks, defined once a call succeeds. */
  fields: Fields;
  files: InstructionFiles;
  now: () => number;
  /** The folder that holds each Captain project's main folder, on the server's machine; the shared "Captains" project of Captains started before BBP-292 lives here too. */
  captainsDir: string;
  /** Run the background check soon, such as after a failed answer send; never waits for it. */
  wakeCheck: () => void;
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
