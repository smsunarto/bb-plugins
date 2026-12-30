import { createHash } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { OtherLoad, ThreadLoad } from "../../shared/contract.ts";
import { type Folder, type HostLoad, printable } from "../../shared/host-contract.ts";
import type { Top } from "./fleet.ts";

type ListedThread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["list"]>>[number];
export type ThreadInfo = Pick<ListedThread, "id" | "environmentPath"> & {
  title: string;
  isRunning: boolean;
  isWorktree: boolean;
};

/** A thread that is new, renamed or gone shows up after this long. */
const LOOKING_KEEP_MS = 30_000;
/** With nobody looking, names matter to no one, and a Mac needs only its folders. */
const RESTING_KEEP_MS = 5 * 60_000;
/** Deleted, or of another bb that runs here, such as one for tests. */
const UNKNOWN = "Unknown threads";
const PAGE = 500;
/** bb takes this many ids in one call. */
const MAX_IDS = 200;

export interface ThreadBook {
  readonly threads: ReadonlyMap<string, ThreadInfo>;
  readonly folders: readonly Folder[];
}

/** The same for as long as the folder is there, whichever threads come and go. */
const folderId = (path: string) => createHash("sha256").update(path).digest("hex").slice(0, 16);

const infoOf = (thread: ListedThread): ThreadInfo => ({
  id: thread.id,
  title: thread.title ?? thread.titleFallback ?? thread.id,
  environmentPath: thread.environmentPath,
  isRunning: thread.status === "active",
  isWorktree: thread.environmentIsWorktree === true,
});

/**
 * The threads of one machine, asked for once in a while. A Mac's are listed, to
 * know them by their folders. Linux names the threads itself, so there only those
 * are looked up.
 */
export class MachineThreads {
  threads = new Map<string, ThreadInfo>();
  folders: Folder[] = [];
  /** Ids bb has no thread for here: deleted, or of another bb. Not asked again before the next list. */
  private unknown = new Set<string>();
  private readAt = -Infinity;
  private readonly bb: Pick<BbPluginApi, "sdk">;
  private readonly hostId: string;

  constructor(bb: Pick<BbPluginApi, "sdk">, hostId: string) {
    this.bb = bb;
    this.hostId = hostId;
  }

  async read(
    { now, looking, needsFolders }: { now: number; looking: boolean; needsFolders: boolean },
    signal: AbortSignal,
  ): Promise<ThreadBook> {
    if (now - this.readAt >= (looking ? LOOKING_KEEP_MS : RESTING_KEEP_MS)) {
      const found = needsFolders ? await this.list(signal) : [];
      // Two environments can share a path. That is one folder, and either's threads can be in it.
      const folders = new Map<string, Folder>();
      for (const { environmentPath: path, isWorktree } of found) {
        if (!path) continue;
        const own = isWorktree || folders.get(path)?.own === true;
        folders.set(path, { id: folderId(path), path, own });
      }
      this.threads = new Map(found.map((thread) => [thread.id, thread]));
      this.folders = [...folders.values()];
      this.unknown.clear();
      this.readAt = now;
    }
    return this;
  }

  private async list(signal: AbortSignal): Promise<ThreadInfo[]> {
    const found: ThreadInfo[] = [];
    for (let offset = 0; ; offset += PAGE) {
      const page = await this.bb.sdk.threads.list({
        hostId: this.hostId,
        includeHidden: true,
        limit: PAGE,
        offset,
        signal,
      });
      found.push(...page.map(infoOf));
      if (page.length < PAGE) return found;
    }
  }

  /** The threads that a machine names and that are not known yet, archived ones too. */
  async readMissing(loads: readonly HostLoad[], signal: AbortSignal): Promise<ThreadBook> {
    const missing = loads.flatMap(({ owner }) =>
      owner.kind === "thread" && !this.threads.has(owner.id) && !this.unknown.has(owner.id)
        ? [owner.id]
        : [],
    );
    if (missing.length === 0) return this;
    const threadIds = missing.slice(0, MAX_IDS);
    const ask = (archived: boolean) =>
      this.bb.sdk.threads.list({
        hostId: this.hostId,
        threadIds,
        archived,
        includeHidden: true,
        limit: MAX_IDS,
        signal,
      });
    for (const page of await Promise.all([ask(true), ask(false)]))
      for (const thread of page) this.threads.set(thread.id, infoOf(thread));
    for (const id of threadIds) if (!this.threads.has(id)) this.unknown.add(id);
    return this;
  }
}

/** Which threads an agent in the folder at `path` can be, or none where that is a guess. */
function candidates(book: ThreadBook, path: string, agents: number): ThreadInfo[] {
  const here = [...book.threads.values()].filter((thread) => thread.environmentPath === path);
  if (here.length <= Math.max(1, agents)) return here;
  const running = here.filter((thread) => thread.isRunning);
  return running.length === agents ? running : [];
}

/** Names for folders by their id: the last part of each path, and as much more as tells them apart. */
function folderNames(folders: readonly Folder[]): Map<string, string> {
  const names = new Map<string, string>();
  const parts = new Map(
    folders.map(({ id, path }) => [id, printable(path).split("/").filter(Boolean)]),
  );
  const tail = (id: string, length: number) => parts.get(id)!.slice(-length).join("/");
  for (const { id } of folders) {
    let length = 1;
    const isShared = () =>
      folders.some((other) => other.id !== id && tail(other.id, length) === tail(id, length));
    while (length < parts.get(id)!.length && isShared()) length++;
    names.set(id, tail(id, length));
  }
  return names;
}

/** Names what a machine only knows by id. No two lines have the same name. */
export function nameLoads(loads: readonly HostLoad[], book: ThreadBook, at: number): Top {
  const threads: ThreadLoad[] = [];
  const others = new Map<string, OtherLoad>();
  const addOther = (name: string, load: Omit<HostLoad, "owner">) => {
    const same = others.get(name);
    others.set(name, {
      name,
      cpu: Math.min(1, load.cpu + (same?.cpu ?? 0)),
      memory: load.memory + (same?.memory ?? 0),
      processes: load.processes + (same?.processes ?? 0),
    });
  };
  const used = new Set(loads.flatMap(({ owner }) => (owner.kind === "folder" ? [owner.id] : [])));
  const names = folderNames(book.folders.filter((folder) => used.has(folder.id)));
  const unknown: Omit<HostLoad, "owner">[] = [];
  for (const { owner, ...load } of loads) {
    if (owner.kind === "other") addOther(owner.name || "Unnamed", load);
    else if (owner.kind === "folder") {
      const folder = book.folders.find(({ id }) => id === owner.id);
      // A machine is only told of folders in the book, so without one its thread has just gone.
      if (folder === undefined) unknown.push(load);
      else {
        const found = candidates(book, folder.path, owner.agents);
        threads.push({
          ...load,
          threads: found.map(({ id, title }) => ({ id, title })),
          folder: found.length > 0 ? null : { id: folder.id, name: names.get(folder.id)! },
        });
      }
    } else {
      const thread = book.threads.get(owner.id);
      if (thread) {
        const { id, title } = thread;
        threads.push({ ...load, threads: [{ id, title }], folder: null });
      } else unknown.push(load);
    }
  }
  for (const load of unknown) addOther(UNKNOWN, load);
  return { at, threads, others: [...others.values()] };
}
