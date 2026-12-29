/**
 * What a thread did, from its event log alone: the files it edited, the
 * commits it made and the branches it made. Says nothing about any checkout,
 * so it reads the same whichever branch is out at the time.
 */
import { posix } from "node:path";
import { z } from "zod";
import { madeByCommand } from "./git-commands.ts";

const names = z.array(z.string()).default([]);

export const didSchema = z.object({
  /** Full paths of the files its edit tools wrote. */
  files: names,
  /** Full paths its shell commands named, from before bb asked: which of them they wrote cannot be known. */
  named: names,
  /** Short ids of the commits it made, as git printed them. */
  commits: names,
  /** Subjects of the commits it made. */
  subjects: names,
  branches: names,
});
export type Did = z.infer<typeof didSchema>;

export const DID_NOTHING: Did = { files: [], named: [], commits: [], subjects: [], branches: [] };

/** The most of each kept for a thread: the latest say what its checkout can still hold. */
export const MAX_KEPT = 1_000;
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
    // Left out by an agent that reports none.
    exitCode: z.number().nullish(),
  }),
]);
/** Finished, and not denied. */
const doneSchema = z.object({
  item: z
    .object({ status: z.enum(["completed", "failed"]), approvalStatus: z.null().optional() })
    .and(itemSchema),
});

type Item = z.infer<typeof doneSchema>["item"];
/** Looked at before parsing: most events are neither. */
const KINDS = new Set<unknown>(["fileChange", "commandExecution"]);

type LoggedEvent = { type: string; createdAt: number; data: unknown };

const itemType = (data: unknown) => (data as { item?: { type?: unknown } } | null)?.item?.type;

function fullPath(path: string, folder: string): string | null {
  if (path === "" || path.length > MAX_NAME) return null;
  return posix.normalize(path.startsWith("/") ? path : `${folder}/${path}`);
}

/** Words of a command that can be paths, inside quotes and here-documents too. */
const pathsNamed = (command: string, folder: string) =>
  command
    .split(/[^\p{L}\p{N}_./@+~%-]+/u)
    .filter((word) => word.length > 1 && /[./]/.test(word))
    .flatMap((word) => fullPath(word, folder) ?? []);

/** `more` after `kept`, each once, the latest kept; `kept` itself when there is nothing new. */
function latest(kept: string[], more: Iterable<string>): string[] {
  const added = new Set<string>();
  for (const name of more) if (name !== "" && name.length <= MAX_NAME) added.add(name);
  const known = new Set(kept);
  if ([...added].every((name) => known.has(name))) return kept;
  return [...kept.filter((name) => !added.has(name)), ...added].slice(-MAX_KEPT);
}

type Folder = { folder: string; knownSince: number };

/** Adds what one finished item did. */
function addItem(more: Did, item: Item, createdAt: number, { folder, knownSince }: Folder): void {
  const failed = item.status === "failed";
  if (item.type === "fileChange") {
    if (failed) return;
    const paths = item.changes.flatMap(({ path, movePath }) => [path, movePath ?? ""]);
    more.files.push(...paths.flatMap((path) => fullPath(path, folder) ?? []));
    return;
  }
  // Some agents call a command completed whatever it exited with.
  const bad = failed || !!item.exitCode;
  const made = madeByCommand(item.command, item.aggregatedOutput ?? "", bad);
  more.commits.push(...made.commits);
  more.subjects.push(...made.subjects);
  more.branches.push(...made.branches);
  if (!bad && createdAt < knownSince) more.named.push(...pathsNamed(item.command, folder));
}

/**
 * `did` with what these later events add; `did` itself when they add
 * nothing. Of a command that failed, only what git printed counts.
 */
export function withEvents(did: Did, events: readonly LoggedEvent[], at: Folder): Did {
  const more: Did = { files: [], named: [], commits: [], subjects: [], branches: [] };
  for (const { type, createdAt, data } of events) {
    if (type !== "item/completed" || !KINDS.has(itemType(data))) continue;
    const parsed = doneSchema.safeParse(data);
    if (parsed.success) addItem(more, parsed.data.item, createdAt, at);
  }
  const next: Did = {
    files: latest(did.files, more.files),
    named: latest(did.named, more.named),
    commits: latest(did.commits, more.commits),
    subjects: latest(did.subjects, more.subjects),
    branches: latest(did.branches, more.branches),
  };
  const same = (Object.keys(next) as (keyof Did)[]).every((key) => next[key] === did[key]);
  return same ? did : next;
}
