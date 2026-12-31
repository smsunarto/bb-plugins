import { constants, existsSync, lstatSync, rmdirSync, unlinkSync, type Stats } from "node:fs";
import { lstat, open, readdir, readlink, realpath, stat, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { driveTag } from "../contract/rpc.ts";
import { ensureStorageRoot, type CommandDeps } from "./commands/deps.ts";
import { tasksOrRefuse } from "./crew.ts";
import { createKeyedLock, errorMessage, sleep } from "./deadline.ts";
import { CREW_DRIVE_DIR, DRIVE_FILES, TMP_DRIVE_DIR } from "./drive.ts";
import { refuseWith } from "./output.ts";
import { OPEN_STATUSES, TASK_IDS_MAX, tasksFor, type TasksTask } from "./tasks-client.ts";

/**
 * Empties the Drive's two folders for working files, `tmp/` and `crew/`, by one
 * rule: a file goes once it has not changed for `PURGE_AFTER_MS`, unless its
 * path holds the key of an open task. The daily run and `bb captain drive purge`
 * share it. Nothing else in the Drive is ever deleted here.
 *
 * Each entry is judged and removed in one step, so a run that is cut off leaves
 * nothing to undo and the next one goes on from there. This runs inside the bb server,
 * so the walk is async, a few calls at a time. Only the last look at an entry and its
 * removal are one synchronous step, so no `drive write` can come between them.
 */

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
export const PURGE_AFTER_MS = 3 * DAY_MS;
const PURGED_DIRS: readonly string[] = [TMP_DRIVE_DIR, CREW_DRIVE_DIR];
/** Disk calls in flight: few, as every plugin shares the server's four file threads. */
const CONCURRENCY = 4;

export type Tally = { files: number; bytes: number };
export type Purged = {
  /** What goes, by folder: `tmp` for its own files, `tmp/BBP-1` for all below that folder. */
  folders: Map<string, Tally & { path: string }>;
  total: Tally & { emptyFolders: number };
  kept: { openTask: Tally; recent: Tally };
  /** Entries that should have gone, or folders that could not be read. */
  failed: { path: string; reason: string }[];
};

const tally = (): Tally => ({ files: 0, bytes: 0 });
const add = (to: Tally, { size }: Stats) => {
  to.files += 1;
  to.bytes += size;
};

/**
 * When an entry last changed. A file that was unpacked, copied or moved here keeps
 * the date of its content, so the date of its record on disk counts as well.
 */
const changedAt = (entry: Stats) => Math.max(entry.mtimeMs, entry.ctimeMs);

/**
 * An open folder. `at` addresses it through its descriptor, so what is read or
 * removed below `at` is in this very folder even if its path now leads elsewhere.
 * Without /proc (macOS) `at` is the path. `verify`, called right before each removal,
 * throws once the folder is no longer at `location`, as when the Captain moves it out
 * of `tmp/` to keep it. By path that leaves a narrow race, not none.
 */
type Folder = {
  handle: FileHandle;
  at: string;
  location: string;
  dev: number;
  verify: () => Promise<void>;
};
const DESCRIPTORS = existsSync("/proc/self/fd") ? "/proc/self/fd" : null;

/** Opens a folder of `parent`, or the Drive at a path, never through a link. The caller closes it. */
async function openFolder(
  name: string,
  parent: Folder | null,
  descriptors: string | null,
): Promise<Folder> {
  const path = parent === null ? name : join(parent.at, name);
  const handle = await open(
    path,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    const { dev, ino } = await handle.stat();
    const at = descriptors === null ? path : join(descriptors, String(handle.fd));
    const where = () => (descriptors === null ? realpath(path) : readlink(at));
    const location = parent === null ? await where() : join(parent.location, name);
    const verify = async () => {
      if ((await where()) === location) {
        if (descriptors !== null) return;
        const now = await stat(path);
        if (now.dev === dev && now.ino === ino) return;
      }
      throw new Error("the folder was moved");
    };
    return { handle, at, location, dev, verify };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/**
 * Runs `work` on every item. Rejects with the first failure, but only after every
 * started call has settled: a call still running would use the folder's descriptor
 * after it is closed and its number belongs to another folder.
 */
async function each<T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const failures: unknown[] = [];
  const worker = async () => {
    while (next < items.length && failures.length === 0) {
      const item = items[next++] as T;
      try {
        await work(item);
      } catch (error) {
        failures.push(error);
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  if (failures.length > 0) throw failures[0];
}

const isGone = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const reasonOf = (error: unknown) => (error as NodeJS.ErrnoException).code ?? errorMessage(error);

/** An entry itself, never what a link leads to; null when it is gone. */
const entryAt = (path: string): Promise<Stats | null> =>
  lstat(path).catch((error: unknown) => {
    if (isGone(error)) return null;
    throw error;
  });

type PurgeOptions = {
  remove: boolean;
  now: number;
  /** Whether a file or folder name holds the key of an open task. */
  holdsOpenKey: (name: string) => boolean;
  /** Throws once the run must stop. Called before each entry. */
  check: () => void;
  /** Null addresses folders by path, as on macOS; tests pass it. */
  descriptors?: string | null;
};

/** Purges `tmp/` and `crew/` of the Drive at `driveDir`, or only counts what would go. */
export async function purgeFolders(driveDir: string, options: PurgeOptions): Promise<Purged> {
  const { remove, now, holdsOpenKey, check, descriptors = DESCRIPTORS } = options;
  const result: Purged = {
    folders: new Map(),
    total: { ...tally(), emptyFolders: 0 },
    kept: { openTask: tally(), recent: tally() },
    failed: [],
  };
  const isOld = (at: number) => now - at >= PURGE_AFTER_MS;
  const fail = (path: string, error: unknown) =>
    void result.failed.push({ path, reason: reasonOf(error) });

  /**
   * Whether the entry is gone after `run`, which removes it or returns false to leave it.
   * Without `remove`, whether it would be. Throws if its folder moved.
   */
  const removed = async (folder: Folder, path: string, run: () => boolean) => {
    if (!remove) return true;
    await folder.verify();
    try {
      return run();
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      // Someone wrote into the folder since it was read: it is in use again.
      if (code !== "ENOTEMPTY" && code !== "EEXIST" && code !== "ENOENT") fail(path, error);
      return false;
    }
  };

  /** Removes one old file or link, and counts it under `group`. True when nothing is left of it. */
  const purgeFile = async (
    folder: Folder,
    at: string,
    entry: Stats,
    path: string,
    group: string,
  ) => {
    const gone = await removed(folder, path, () => {
      const latest = lstatSync(at);
      // Replaced or written since it was judged.
      if (latest.ino !== entry.ino || !isOld(changedAt(latest))) return false;
      unlinkSync(at);
      return true;
    });
    if (!gone) return false;
    const counted = result.folders.get(group) ?? { path: group, ...tally() };
    result.folders.set(group, counted);
    add(counted, entry);
    add(result.total, entry);
    return true;
  };

  /** Purges what is in a folder; true when that leaves it empty. `held` is under an open task's key. */
  async function purgeFolder(folder: Folder, path: string, group: string | null, held: boolean) {
    await folder.verify();
    const names = await readdir(folder.at);
    let left = 0;
    const below: { name: string; entry: Stats; held: boolean }[] = [];
    await each(names, async (name) => {
      check();
      const at = join(folder.at, name);
      const entryPath = `${path}/${name}`;
      let entry;
      try {
        entry = await entryAt(at);
      } catch (error) {
        left += 1;
        return fail(entryPath, error);
      }
      if (entry === null) return;
      const holds = held || holdsOpenKey(name);
      if (entry.isDirectory()) return void below.push({ name, entry, held: holds });
      if (holds || !isOld(changedAt(entry))) {
        left += 1;
        return add(holds ? result.kept.openTask : result.kept.recent, entry);
      }
      if (!(await purgeFile(folder, at, entry, entryPath, group ?? path))) left += 1;
    });
    // One at a time, so the open descriptors are only those of the way down.
    for (const { name, entry, held: holds } of below) {
      check();
      await folder.verify();
      const entryPath = `${path}/${name}`;
      const at = join(folder.at, name);
      const emptied = await enter(folder, name, entryPath, (child) =>
        purgeFolder(child, entryPath, group ?? entryPath, holds),
      );
      // One made lately is about to be used. No old file can be in it, so none is left behind.
      const goes = emptied === true && !holds && isOld(entry.birthtimeMs);
      const rmdir = () => {
        rmdirSync(at);
        return true;
      };
      if (goes && (await removed(folder, entryPath, rmdir))) result.total.emptyFolders += 1;
      else left += 1;
    }
    return left === 0;
  }

  /** Runs `work` in the folder `name` of `parent`. Null when it cannot be read or is on another disk. */
  async function enter<T>(
    parent: Folder,
    name: string,
    path: string,
    work: (folder: Folder) => Promise<T>,
  ): Promise<T | null> {
    let folder;
    try {
      folder = await openFolder(name, parent, descriptors);
    } catch (error) {
      if (!isGone(error)) fail(path, error);
      return null;
    }
    try {
      await folder.verify();
      return folder.dev === parent.dev ? await work(folder) : null;
    } catch (error) {
      check();
      fail(path, error);
      return null;
    } finally {
      await folder.handle.close();
    }
  }

  const drive = await openFolder(driveDir, null, descriptors);
  try {
    for (const root of PURGED_DIRS) {
      check();
      const at = join(drive.at, root);
      const entry = await entryAt(at);
      if (entry?.isSymbolicLink()) {
        if (isOld(changedAt(entry))) await purgeFile(drive, at, entry, root, root);
        else add(result.kept.recent, entry);
      } else if (entry?.isDirectory()) {
        await enter(drive, root, root, (folder) => purgeFolder(folder, root, null, false));
      }
    }
  } finally {
    await drive.handle.close();
  }
  return result;
}

export type Outside = Tally & { path: string; newest: number | null; partial: boolean };

/**
 * What the Drive holds outside `tmp/` and `crew/`: each top-level folder, and under
 * `.` the loose files other than the Captain's own three. Only counts, and never
 * through a link.
 */
export async function listOutside(driveDir: string, check: () => void): Promise<Outside[]> {
  const count = async (folder: Folder, into: Outside, deep: boolean, skip: readonly string[]) => {
    const below: string[] = [];
    await each(await readdir(folder.at), async (name) => {
      check();
      if (skip.includes(name)) return;
      const entry = await entryAt(join(folder.at, name));
      if (entry === null) return;
      if (entry.isDirectory()) return void below.push(name);
      add(into, entry);
      into.newest = Math.max(into.newest ?? 0, changedAt(entry));
    });
    if (deep) for (const name of below) await enter(folder, name, into);
    return below;
  };
  const enter = async (parent: Folder, name: string, into: Outside) => {
    let folder;
    try {
      folder = await openFolder(name, parent, DESCRIPTORS);
    } catch {
      into.partial = true;
      return;
    }
    try {
      if (folder.dev === parent.dev) await count(folder, into, true, []);
      else into.partial = true;
    } catch {
      check();
      into.partial = true;
    } finally {
      await folder.handle.close();
    }
  };
  const row = (path: string): Outside => ({ path, ...tally(), newest: null, partial: false });

  const drive = await openFolder(driveDir, null, DESCRIPTORS);
  try {
    const loose = row(".");
    const folders = await count(drive, loose, false, [...PURGED_DIRS, ...DRIVE_FILES]);
    const rows: Outside[] = [];
    for (const name of folders) {
      const into = row(name);
      await enter(drive, name, into);
      rows.push(into);
    }
    return [...rows, ...(loose.files > 0 ? [loose] : [])];
  } finally {
    await drive.handle.close();
  }
}

/**
 * A test for names that hold one of these task keys: in any case, with `-`, `_`, `.`,
 * a space or nothing before the number, and never by prefix (`BBP-26` is not in `BBP-261`).
 */
export function openKeyTest(keys: Iterable<string>): (name: string) => boolean {
  const numbers = new Map<string, Set<string>>();
  for (const key of keys) {
    const at = key.lastIndexOf("-");
    const team = key.slice(0, at).toLowerCase();
    numbers.set(team, (numbers.get(team) ?? new Set()).add(key.slice(at + 1)));
  }
  const teams = [...numbers].map(([team, open]) => ({
    open,
    pattern: new RegExp(`${team.replace(/[^a-z0-9]/gu, "\\$&")}[-_. ]?0*(\\d+)`, "giu"),
  }));
  return (name) =>
    teams.some(({ open, pattern }) =>
      [...name.matchAll(pattern)].some(([, number]) => open.has(number!)),
    );
}

/**
 * The keys whose files stay: every open task of the Captain's teams, and every task it
 * owns that Linear does not say is done or canceled, such as one in a team it no longer
 * reads. Rejects when a read fails or is incomplete, so a partial list never deletes.
 */
async function openTaskKeys(deps: CommandDeps, captainId: string): Promise<Set<string>> {
  const client = tasksFor(deps.tasks, captainId);
  const read = async (query: { taskIds?: string[]; statuses: readonly string[] }) => {
    const tasks: TasksTask[] = [];
    let cursor: string | undefined;
    do {
      const page = await client.listOpenTasks({
        ...query,
        limit: TASK_IDS_MAX,
        ...(cursor === undefined ? {} : { cursor }),
      });
      tasks.push(...page.tasks);
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    return tasks;
  };
  const keys = new Set((await read({ statuses: OPEN_STATUSES })).map((task) => task.key));
  const owned = deps.store.ownedTaskKeys(captainId);
  const ids = [...owned.keys()];
  for (let start = 0; start < ids.length; start += TASK_IDS_MAX) {
    const taskIds = ids.slice(start, start + TASK_IDS_MAX);
    const closed = await read({ taskIds, statuses: ["done", "canceled"] });
    for (const { id } of closed) owned.delete(id);
  }
  for (const key of owned.values()) keys.add(key);
  return keys;
}

const oneAtATime = createKeyedLock();

/**
 * Purges one Captain's Drive, one Captain at a time, or only counts with `remove` off.
 * The caller holds the Captain's activity and maintenance leases. Refuses when the open
 * tasks cannot be read, and stops when the Captain is archived or `signal` aborts.
 */
export function purgeDrive(
  deps: CommandDeps,
  captainId: string,
  { remove, signal }: { remove: boolean; signal?: AbortSignal | undefined },
): Promise<{ purged: Purged; driveDir: string; check: () => void }> {
  const check = () => {
    signal?.throwIfAborted();
    deps.store.requireNotArchiving(captainId);
    if (deps.registry.get(captainId) === null)
      refuseWith("Captain changed; retry", "bb captain status --all");
  };
  return oneAtATime("purge", async () => {
    check();
    await ensureStorageRoot(deps);
    const driveDir = deps.registry.driveDir(captainId);
    if (driveDir === null)
      refuseWith("the bb server's machine has no thread storage yet", "bb host list");
    if (!(await entryAt(driveDir))?.isDirectory())
      refuseWith(`${driveDir} is not a folder`, "check the Drive on the bb server's machine");
    const keys = await tasksOrRefuse(() => openTaskKeys(deps, captainId));
    const options = { remove, now: deps.now(), holdsOpenKey: openKeyTest(keys), check };
    try {
      return { purged: await purgeFolders(driveDir, options), driveDir, check };
    } finally {
      if (remove) deps.bb.rpc.experimental_invalidate([driveTag(captainId)]);
    }
  });
}

/** How often the daily purge looks for a Drive that is due. */
const LOOK_EVERY_MS = 15 * 60_000;

/**
 * Purges every Drive that is due, one after the other. A Drive's first purge is due
 * `PURGE_AFTER_MS` after it is first seen here, so an update never empties a `tmp/`
 * that was there before it at once. A purge that could not run is tried again in an hour.
 */
export async function purgeDueDrives(deps: CommandDeps, signal?: AbortSignal): Promise<void> {
  const { store, bb } = deps;
  const captains = store.liveCaptains().map(({ threadId }) => threadId);
  for (const id of captains)
    if (store.purgeDueAt(id) === null) store.setPurgeDue(id, deps.now() + PURGE_AFTER_MS);
  for (const id of captains) {
    if (signal?.aborted) return;
    if (deps.now() < (store.purgeDueAt(id) ?? Infinity)) continue;
    let nextIn = DAY_MS;
    try {
      const { purged } = await store.guarded("freeze", () =>
        store.withActivity(id, () => purgeDrive(deps, id, { remove: true, signal })),
      );
      const { files, bytes } = purged.total;
      if (files > 0) bb.log.info(`purged ${files} files (${bytes} bytes) from the Drive of ${id}`);
      const [first] = purged.failed;
      if (first)
        bb.log.warn(
          `${purged.failed.length} entries in the Drive of ${id} not purged, such as ${JSON.stringify(first.path)}: ${first.reason}`,
        );
    } catch (error) {
      // A reload cut it off: it is still due.
      if (signal?.aborted) return;
      nextIn = HOUR_MS;
      bb.log.warn(`the Drive of ${id} was not purged: ${errorMessage(error)}`);
    }
    store.setPurgeDue(id, deps.now() + nextIn);
  }
}

export function registerDailyPurge(deps: CommandDeps): void {
  deps.bb.background.service("drive-purge", {
    async start(signal) {
      while (!signal.aborted) {
        await purgeDueDrives(deps, signal).catch((error: unknown) => {
          if (!signal.aborted) deps.bb.log.warn(`drive purge failed: ${errorMessage(error)}`);
        });
        await sleep(LOOK_EVERY_MS, signal);
      }
    },
  });
}
