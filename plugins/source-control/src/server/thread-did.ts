/**
 * What a thread did, from its event log alone: the files it edited, the
 * commits it made and the branches it made. Says nothing about any checkout,
 * so it reads the same whichever branch is out at the time.
 */
import { posix } from "node:path";
import { z } from "zod";
import { madeByCommand, publications } from "./git-commands.ts";

const names = z.array(z.string()).default([]);

export const didSchema = z.object({
  /** Full paths of the files its edit tools wrote. */
  files: names,
  /** Short ids of the commits it made, as git printed them. */
  commits: names,
  branches: names,
  publications: names,
});
export type Did = z.infer<typeof didSchema>;

export const DID_NOTHING: Did = { files: [], commits: [], branches: [], publications: [] };

/** The most of each kept for a thread: the latest say what its checkout can still hold. */
const MAX_KEPT = 1_000;
const MAX_NAME = 1_000;

/** The items that can change a checkout, as bb logs them. */
const itemSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("fileChange"),
    changes: z.array(z.object({ path: z.string(), movePath: z.string().optional() })),
  }),
  z.object({
    type: z.literal("commandExecution"),
    command: z.string(),
    aggregatedOutput: z.string().optional(),
  }),
]);
/** Finished, and not denied. */
const doneSchema = z.object({
  item: z
    .object({
      status: z.enum(["completed", "failed", "interrupted"]),
      approvalStatus: z.null().optional(),
    })
    .and(itemSchema),
});

type Item = z.infer<typeof doneSchema>["item"];
/** Looked at before parsing: most events are neither. */
const KINDS = new Set<unknown>(["fileChange", "commandExecution"]);

type LoggedEvent = { type: string; data: unknown };

const itemType = (data: unknown) => (data as { item?: { type?: unknown } } | null)?.item?.type;

function fullPath(path: string, folder: string): string | null {
  if (path === "" || path.length > MAX_NAME) return null;
  return posix.normalize(path.startsWith("/") ? path : `${folder}/${path}`);
}

/** `added` after `kept`, each once, the latest kept; `kept` itself when there is nothing new. */
function latest(kept: string[], added: ReadonlySet<string>): string[] {
  if (added.size === 0) return kept;
  const known = new Set(kept);
  if ([...added].every((name) => known.has(name))) return kept;
  return [...kept.filter((name) => !added.has(name)), ...added].slice(-MAX_KEPT);
}

type Added = Record<keyof Did, Set<string>>;

/** Adds what one finished item did. An edit counts if it succeeded, a command for what git printed. */
function addItem(added: Added, item: Item, folder: string): void {
  if (item.type === "commandExecution") {
    if (item.status === "completed")
      for (const ref of publications(item.command, item.aggregatedOutput ?? ""))
        added.publications.add(ref);
    const made = madeByCommand(item.command, item.aggregatedOutput ?? "");
    for (const branch of made.branches) added.branches.add(branch);
    for (const id of made.commits) added.commits.add(id);
  } else if (item.status === "completed")
    for (const { path, movePath = "" } of item.changes)
      for (const name of [path, movePath]) {
        const full = fullPath(name, folder);
        if (full) added.files.add(full);
      }
}

/** `did` with what these later events add; `did` itself when they add nothing. One that cannot be read adds nothing. */
export function withEvents(did: Did, events: readonly LoggedEvent[], folder: string): Did {
  const added: Added = {
    files: new Set(),
    commits: new Set(),
    branches: new Set(),
    publications: new Set(),
  };
  for (const { type, data } of events) {
    if (type !== "item/completed" || !KINDS.has(itemType(data))) continue;
    try {
      const parsed = doneSchema.safeParse(data);
      if (parsed.success) addItem(added, parsed.data.item, folder);
    } catch {
      // The log goes on without it: stopping here would leave the thread loading for good.
    }
  }
  const next: Did = {
    files: latest(did.files, added.files),
    commits: latest(did.commits, added.commits),
    branches: latest(did.branches, added.branches),
    publications: latest(did.publications, added.publications),
  };
  const same = (Object.keys(next) as (keyof Did)[]).every((key) => next[key] === did[key]);
  return same ? did : next;
}
