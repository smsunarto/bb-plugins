import { basename } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { OtherLoad, ThreadLoad } from "../../shared/contract.ts";
import type { Folder, HostLoad } from "../../shared/host-contract.ts";
import type { Top } from "./fleet.ts";

type ListedThread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["list"]>>[number];
export type ThreadInfo = Pick<ListedThread, "id" | "environmentId" | "environmentPath"> & {
  title: string;
  isRunning: boolean;
  isWorktree: boolean;
};

/** A thread that is new, renamed or gone shows up after this long. */
const LOOKING_KEEP_MS = 30_000;
/** With nobody looking, only a Mac needs the list at all, to know folders by. */
const RESTING_KEEP_MS = 5 * 60_000;
const PAGE = 500;
/** bb takes this many ids in one call. */
const MAX_IDS = 200;

export interface ThreadBook {
  threads: ReadonlyMap<string, ThreadInfo>;
  folders: readonly Folder[];
}

const infoOf = (thread: ListedThread): ThreadInfo => ({
  id: thread.id,
  title: thread.title ?? thread.titleFallback ?? thread.id,
  environmentId: thread.environmentId,
  environmentPath: thread.environmentPath,
  isRunning: thread.status === "active",
  isWorktree: thread.environmentIsWorktree === true,
});

/** The threads of one machine, asked for once in a while. */
export class MachineThreads {
  private book: ThreadBook = { threads: new Map(), folders: [] };
  private readAt = -Infinity;
  private readonly bb: Pick<BbPluginApi, "sdk">;
  private readonly hostId: string;

  constructor(bb: Pick<BbPluginApi, "sdk">, hostId: string) {
    this.bb = bb;
    this.hostId = hostId;
  }

  async read(now: number, looking: boolean, signal: AbortSignal): Promise<ThreadBook> {
    if (now - this.readAt < (looking ? LOOKING_KEEP_MS : RESTING_KEEP_MS)) return this.book;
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
      if (page.length < PAGE) break;
    }
    const folders = new Map<string, Folder>();
    for (const { environmentId: id, environmentPath: path, isWorktree } of found) {
      if (id && path) folders.set(id, { id, path, own: isWorktree });
    }
    this.book = {
      threads: new Map(found.map((thread) => [thread.id, thread])),
      folders: [...folders.values()],
    };
    this.readAt = now;
    return this.book;
  }

  /** Threads still at work that the list leaves out: archived ones, and those just begun. */
  async readMissing(loads: readonly HostLoad[], signal: AbortSignal): Promise<ThreadBook> {
    const missing = loads.flatMap(({ owner }) =>
      owner.kind === "thread" && !this.book.threads.has(owner.id) ? [owner.id] : [],
    );
    if (missing.length === 0) return this.book;
    const threadIds = missing.slice(0, MAX_IDS);
    const ask = (archived: boolean) =>
      this.bb.sdk.threads.list({
        threadIds,
        archived,
        includeHidden: true,
        limit: MAX_IDS,
        signal,
      });
    const threads = new Map(this.book.threads);
    for (const page of await Promise.all([ask(true), ask(false)]))
      for (const thread of page) threads.set(thread.id, infoOf(thread));
    this.book = { ...this.book, threads };
    return this.book;
  }
}

/** Which threads an agent in `folder` can be, or none where that is a guess. */
function candidates(book: ThreadBook, folder: string, agents: number): ThreadInfo[] {
  const here = [...book.threads.values()].filter((thread) => thread.environmentId === folder);
  if (here.length <= Math.max(1, agents)) return here;
  const running = here.filter((thread) => thread.isRunning);
  return running.length === agents ? running : [];
}

/** Names what a machine only knows by id. */
export function nameLoads(loads: readonly HostLoad[], book: ThreadBook, at: number): Top {
  const threads: ThreadLoad[] = [];
  const others: OtherLoad[] = [];
  let unknown: OtherLoad | null = null;
  for (const { owner, ...load } of loads) {
    if (owner.kind === "other") others.push({ ...load, name: owner.name });
    else if (owner.kind === "folder") {
      const found = candidates(book, owner.id, owner.agents);
      const path = book.folders.find((folder) => folder.id === owner.id)?.path;
      threads.push({
        ...load,
        threads: found.map(({ id, title }) => ({ id, title })),
        folder: found.length > 0 ? null : path ? basename(path) : "a folder",
      });
    } else {
      const thread = book.threads.get(owner.id);
      if (thread) {
        const { id, title } = thread;
        threads.push({ ...load, threads: [{ id, title }], folder: null });
      } else {
        // Deleted, or of another bb that runs here, such as one for tests.
        unknown ??= { name: "Unknown threads", cpu: 0, memory: 0, processes: 0 };
        unknown.cpu = Math.min(1, unknown.cpu + load.cpu);
        unknown.memory += load.memory;
        unknown.processes += load.processes;
      }
    }
  }
  if (unknown) others.push(unknown);
  return { at, threads, others };
}
