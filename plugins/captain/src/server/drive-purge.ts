import {
  constants,
  existsSync,
  lstatSync,
  readlinkSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  type Stats,
} from "node:fs";
import { lstat, open, readdir, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { driveTag } from "../contract/rpc.ts";
import { errorMessage } from "../core/errors.ts";
import { ensureStorageRoot, type CommandDeps } from "./commands/deps.ts";
import { tasksOrRefuse } from "./crew.ts";
import { CREW_DRIVE_DIR, DRIVE_FILES, TMP_DRIVE_DIR } from "./drive.ts";
import { call, supervised } from "./effects.ts";
import { keyedLock } from "./locks.ts";
import { refuseWith } from "./output.ts";
import type { Runtime } from "./runtime.ts";
import { OPEN_STATUSES, readTaskPages, readTasksById, tasksFor } from "./tasks-client.ts";

/**
 * Empties the Drive's two folders for working files, `tmp/` and `crew/`, by one
 * rule: a file goes once it has not changed for `PURGE_AFTER_MS`, unless its
 * path holds the key of an open task. The daily run and `bb captain drive purge`
 * share it. Nothing else in the Drive is ever deleted here.
 *
 * Each entry is judged and removed in one step, so a run that is cut off leaves
 * nothing to undo and the next one goes on from there. This runs inside the bb server,
 * so the walk is async, a few calls at a time. Only the last look at an entry and its
 * removal are one synchronous step: nothing in this server comes between them, such as
 * a `drive write` or an archive, and another process has only a moment to.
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

/** An empty folder's age: when it was made, or when it last changed where the disk does not say. */
const madeAt = (entry: Stats) => (entry.birthtimeMs > 0 ? entry.birthtimeMs : changedAt(entry));
const sameEntry = (a: Pick<Stats, "dev" | "ino">, b: Pick<Stats, "dev" | "ino">) =>
  a.dev === b.dev && a.ino === b.ino;

/**
 * An open folder. `at` addresses it through its descriptor, so what is read or
 * removed below `at` is in this very folder even if its path now leads elsewhere.
 * Without /proc (macOS) `at` is the path. `verify` throws once the folder is no longer
 * at `location`, as when the Captain moves it out of `tmp/` to keep it.
 */
type Folder = {
  handle: FileHandle;
  at: string;
  location: string;
  dev: number;
  verify: () => void;
};
const DESCRIPTORS = existsSync("/proc/self/fd") ? "/proc/self/fd" : null;

class FolderMoved extends Error {}
const gone = () => Object.assign(new Error("the folder is gone"), { code: "ENOENT" });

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
    const opened = await handle.stat();
    const at = descriptors === null ? path : join(descriptors, String(handle.fd));
    const where = () => (descriptors === null ? realpathSync.native(path) : readlinkSync(at));
    const location = parent === null ? where() : join(parent.location, name);
    const verify = () => {
      const now = where();
      if (now === `${location} (deleted)`) throw gone();
      if (now !== location || (descriptors === null && !sameEntry(lstatSync(path), opened)))
        throw new FolderMoved("the folder was moved");
    };
    return { handle, at, location, dev: opened.dev, verify };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** Runs `work` in the folder `name` of `parent`; null when that folder is gone, also while it runs. */
async function inFolder<T>(
  parent: Folder,
  name: string,
  descriptors: string | null,
  work: (folder: Folder) => Promise<T>,
): Promise<T | null> {
  let folder;
  try {
    folder = await openFolder(name, parent, descriptors);
    folder.verify();
    return await work(folder);
  } catch (error) {
    if (isGone(error)) return null;
    throw error;
  } finally {
    await folder?.handle.close();
  }
}

/** The names in a folder, from the folder itself also when it is swapped for another meanwhile. */
async function namesIn(folder: Folder): Promise<string[]> {
  folder.verify();
  const names = await readdir(folder.at);
  folder.verify();
  return names;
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
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, worker));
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
  /** Throws once the run must stop. Called before each entry and right before each removal. */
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
   * Removes an old file, link or empty folder. True when it is gone, or would be without
   * `remove`. Synchronous from the last look to the removal. Throws if its folder moved.
   */
  const removeEntry = (folder: Folder, at: string, entry: Stats, path: string): boolean => {
    if (!remove) return true;
    check();
    const isFolder = entry.isDirectory();
    try {
      const latest = lstatSync(at);
      // Replaced or written since it was judged.
      if (!sameEntry(latest, entry) || !isOld((isFolder ? madeAt : changedAt)(latest)))
        return false;
      folder.verify();
      (isFolder ? rmdirSync : unlinkSync)(at);
      return true;
    } catch (error) {
      if (error instanceof FolderMoved) throw error;
      const { code } = error as NodeJS.ErrnoException;
      // Someone wrote into the folder since it was read: it is in use again.
      if (code !== "ENOTEMPTY" && code !== "EEXIST" && code !== "ENOENT") fail(path, error);
      return false;
    }
  };

  /** Removes one old file or link, and counts it under `group`. True when nothing is left of it. */
  const purgeFile = (folder: Folder, at: string, entry: Stats, path: string, group: string) => {
    if (!removeEntry(folder, at, entry, path)) return false;
    const counted = result.folders.get(group) ?? { path: group, ...tally() };
    result.folders.set(group, counted);
    add(counted, entry);
    add(result.total, entry);
    return true;
  };

  /** Purges what is in a folder; true when that leaves it empty. `held` is under an open task's key. */
  async function purgeFolder(folder: Folder, path: string, group: string | null, held: boolean) {
    // Another disk mounted here is left alone.
    if (folder.dev !== drive.dev) return false;
    let left = 0;
    const below: { name: string; entry: Stats; held: boolean }[] = [];
    await each(await namesIn(folder), async (name) => {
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
      if (!purgeFile(folder, at, entry, entryPath, group ?? path)) left += 1;
    });
    // One at a time, so the open descriptors are only those of the way down.
    for (const { name, entry, held: holds } of below) {
      check();
      folder.verify();
      const entryPath = `${path}/${name}`;
      const emptied = await enter(folder, name, entryPath, group ?? entryPath, holds);
      // One made lately is about to be used. No old file can be in it, so none is left behind.
      const goes = emptied && !holds && isOld(madeAt(entry));
      if (goes && removeEntry(folder, join(folder.at, name), entry, entryPath))
        result.total.emptyFolders += 1;
      else left += 1;
    }
    return left === 0;
  }

  /** `purgeFolder` on the folder `name` of `parent`; one that cannot be read is named in `failed`. */
  async function enter(
    parent: Folder,
    name: string,
    path: string,
    group: string | null,
    held: boolean,
  ): Promise<boolean> {
    try {
      const purge = (folder: Folder) => purgeFolder(folder, path, group, held);
      return (await inFolder(parent, name, descriptors, purge)) ?? false;
    } catch (error) {
      check();
      fail(path, error);
      return false;
    }
  }

  const drive = await openFolder(driveDir, null, descriptors);
  try {
    // By the names as the folder lists them: a disk that ignores case also answers to `tmp` for `Tmp`.
    const top = new Set(await namesIn(drive));
    for (const root of PURGED_DIRS.filter((name) => top.has(name))) {
      check();
      const at = join(drive.at, root);
      const entry = await entryAt(at);
      if (entry?.isSymbolicLink()) {
        if (isOld(changedAt(entry))) purgeFile(drive, at, entry, root, root);
        else add(result.kept.recent, entry);
      } else if (entry?.isDirectory()) {
        await enter(drive, root, root, null, false);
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
export async function listOutside(
  driveDir: string,
  check: () => void,
  descriptors: string | null = DESCRIPTORS,
): Promise<Outside[]> {
  /** Adds a folder's own files to `into`, and returns the folders in it. */
  const count = async (folder: Folder, into: Outside, skip: readonly string[]) => {
    const below: string[] = [];
    const own = { ...tally(), newest: into.newest };
    await each(await namesIn(folder), async (name) => {
      check();
      if (skip.includes(name)) return;
      const entry = await entryAt(join(folder.at, name));
      if (entry === null) return;
      if (entry.isDirectory()) return void below.push(name);
      add(own, entry);
      own.newest = Math.max(own.newest ?? 0, changedAt(entry));
    });
    // Swapped while it was read: what was counted may lie elsewhere.
    folder.verify();
    into.files += own.files;
    into.bytes += own.bytes;
    into.newest = own.newest;
    return below;
  };
  const enter = async (parent: Folder, name: string, into: Outside): Promise<void> => {
    try {
      await inFolder(parent, name, descriptors, async (folder) => {
        if (folder.dev !== drive.dev) return void (into.partial = true);
        for (const child of await count(folder, into, [])) await enter(folder, child, into);
      });
    } catch {
      check();
      into.partial = true;
    }
  };
  const row = (path: string): Outside => ({ path, ...tally(), newest: null, partial: false });

  const drive = await openFolder(driveDir, null, descriptors);
  try {
    const loose = row(".");
    const folders = await count(drive, loose, [...PURGED_DIRS, ...DRIVE_FILES]);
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
 * reads. An owned task also counts by the key it was recorded with, for files from before
 * it was renamed. Rejects when a read fails or is incomplete, so a partial list never deletes.
 */
async function openTaskKeys(deps: CommandDeps, captainId: string): Promise<Set<string>> {
  const client = tasksFor(deps.tasks, captainId);
  const open = await readTaskPages(client, { statuses: OPEN_STATUSES });
  const recorded = deps.store.ownedTaskKeys(captainId);
  const known = new Set(open.map(({ id }) => id));
  const unknown = [...recorded.keys()].filter((id) => !known.has(id));
  for (const { id } of await readTasksById(client, unknown, ["done", "canceled"]))
    recorded.delete(id);
  return new Set([...open.map(({ key }) => key), ...recorded.values()]);
}

const oneAtATime = keyedLock();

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
  return deps.run(
    oneAtATime("purge", () =>
      Effect.gen(function* () {
        check();
        yield* call(() => ensureStorageRoot(deps));
        const driveDir = deps.registry.driveDir(captainId);
        if (driveDir === null)
          refuseWith("the bb server's machine has no thread storage yet", "bb host list");
        if (!(yield* call(() => entryAt(driveDir)))?.isDirectory())
          refuseWith(`${driveDir} is not a folder`, "check the Drive on the bb server's machine");
        const keys = yield* tasksOrRefuse(call(() => openTaskKeys(deps, captainId)));
        const options = { remove, now: deps.now(), holdsOpenKey: openKeyTest(keys), check };
        return yield* call(() => purgeFolders(driveDir, options)).pipe(
          Effect.map((purged) => ({ purged, driveDir, check })),
          Effect.ensuring(
            Effect.sync(() => {
              if (remove) deps.bb.rpc.experimental_invalidate([driveTag(captainId)]);
            }),
          ),
        );
      }),
    ),
    signal,
  );
}

/** How often the daily purge looks for a Drive that is due. */
const LOOK_EVERY_MS = 15 * 60_000;

/**
 * Purges every Drive that is due, one after the other. A Drive's first purge is due
 * `PURGE_AFTER_MS` after it is first seen here, so an update never empties a `tmp/`
 * that was there before it at once. A purge that could not run is tried again in an hour.
 * No purge is ever due later than that first one, so a later time is from a clock that was
 * ahead, and starts anew.
 */
async function purgeDueDrives(deps: CommandDeps, signal?: AbortSignal): Promise<void> {
  const { store, bb } = deps;
  const captains = store.liveCaptains().map(({ threadId }) => threadId);
  for (const id of captains) {
    const latest = deps.now() + PURGE_AFTER_MS;
    if ((store.purgeDueAt(id) ?? Infinity) > latest) store.setPurgeDue(id, latest);
  }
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

/** Starts the daily purge. `pass` is one look for Drives that are due. */
export function registerDailyPurge(deps: CommandDeps, service: Runtime["service"]) {
  const pass = (signal?: AbortSignal) => purgeDueDrives(deps, signal);
  const loop = Effect.forever(
    call((signal) => pass(signal)).pipe(
      supervised((error) => deps.bb.log.warn(`drive purge failed: ${errorMessage(error)}`)),
      Effect.andThen(Effect.sleep(LOOK_EVERY_MS)),
    ),
  );
  deps.bb.background.service("drive-purge", { start: service(loop) });
  return { pass };
}
