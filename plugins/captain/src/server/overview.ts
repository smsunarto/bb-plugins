import { createHash, type Hash } from "node:crypto";
import { type Dirent, lstatSync, opendirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import {
  type CaptainTaskItem,
  DRIVE_EXCERPT_BYTES,
  type DriveFileItem,
  isWaitingOnShip,
} from "../contract/rpc.ts";
import { buildSourceControlLink, FULL_SHA_RE } from "../contract/ship.ts";
import type { CommandDeps } from "./commands/deps.ts";
import { ensureStorageRoot } from "./commands/deps.ts";
import { type CrewThread, crewThreadState, isActive, joinCrew, taskPrefix } from "./crew.ts";
import { DRIVE_FILES, isInside, readInside } from "./drive.ts";
import type { OwnerBackfill, OwnersState } from "./owners.ts";
import type { CrewSnapshot } from "./queue.ts";
import { ROLE_SPECS, SHIP_READY_REVIEWS } from "./roles.ts";
import { parseStoredShipLinkSource } from "./ship-data.ts";
import { ACTIVE_STATUSES, OPEN_STATUSES, TASK_IDS_MAX } from "./tasks-client.ts";
import { isStaleTrackerCursor, type TrackerFieldValue, type TrackerTask } from "./tracker.ts";

/**
 * The Overview tab's reads: the Captain's tasks as rows, and its Drive as
 * cards. Asks come from the banner's own `asks` read.
 */

/** Tasks' page size for open tasks, its own cap. */
const TASKS_PAGE = 500;
/** Each repo's open tasks are read up to this many, a page at a time; past it `total` is a floor. */
export const TASKS_READ_MAX = 2_000;
/** Rows the section shows, from the top of the ranked set; the count covers the rest. */
export const TASKS_SHOWN = 100;

/** Rank in the Tasks section: what waits on the user first, then work under way. */
const RANK: Record<string, number> = { in_review: 1, in_progress: 2, todo: 3, backlog: 4 };
const rankOf = (task: CaptainTaskItem) => (task.ready ? 0 : (RANK[task.status] ?? 5));

/** Rank in the banner's active tasks list: errored and needs-input first, then ready and working. */
function activeRankOf(task: CaptainTaskItem): number {
  if (task.crew?.state === "errored") return 0;
  if (task.crew?.state === "needs-input") return 1;
  if (task.ready) return 2;
  if (task.crew?.state === "working") return 3;
  return task.status === "in_review" ? 4 : 5;
}

type TaskScope = "open" | "active";
/** The statuses each scope reads from Tasks. */
const SCOPE_STATUSES: Record<TaskScope, readonly string[]> = {
  open: OPEN_STATUSES,
  active: ACTIVE_STATUSES,
};

export type CaptainTasks = {
  tasks: CaptainTaskItem[];
  total: number;
  truncated: boolean;
  crewError: string | null;
  unavailable: string[];
  /** Whether older tasks have been placed with their Captains yet (`owners.ts`). */
  owners: OwnersState;
};

/** How long a tasks read waits on a running owner backfill before it answers as pending. */
export const OWNERS_WAIT_MS = 5_000;

/** The backfill as a tasks read sees it; with none, every owner is already recorded. */
export type Owners = Pick<OwnerBackfill, "ensure" | "state">;
const NO_BACKFILL: Owners = { ensure: () => Promise.resolve(), state: () => "ready" };

/**
 * The open tasks the Captain owns in its repos (done and canceled left out),
 * with the crew thread on each. A Captain owns the tasks it created through
 * `bb captain create` or dispatched crew on (`owners.ts`); another Captain's
 * tasks in a shared project are left out. The read waits up to
 * `OWNERS_WAIT_MS` for the backfill that places tasks from before that record,
 * and says in `owners` whether it has finished. Ready to ship, then in review, in progress, todo and
 * backlog; the most recently updated first within each. The whole set is
 * ranked, then its top rows returned. A repo whose list fails is named and
 * the others listed; Tasks failing for every repo fails the read. A crew
 * failure keeps the tasks without their crew.
 */
export function captainTasks(
  deps: Pick<CommandDeps, "registry" | "store" | "tracker" | "issues">,
  readCrew: (captainId: string) => CrewSnapshot,
  captainId: string,
  owners: Owners = NO_BACKFILL,
): Promise<CaptainTasks> {
  return readCaptainTasks(deps, readCrew, captainId, owners, "open");
}

/**
 * The banner's narrow tasks read: only `in_progress` and `in_review` tasks
 * owned by this Captain, ranked with errored and needs-input rows first. Never
 * waits on owner backfill so the banner renders immediately and refreshes once
 * backfill finishes.
 */
export function captainActiveTasks(
  deps: Pick<CommandDeps, "registry" | "store" | "tracker" | "issues">,
  readCrew: (captainId: string) => CrewSnapshot,
  captainId: string,
  owners: Owners = NO_BACKFILL,
): Promise<CaptainTasks> {
  return readCaptainTasks(deps, readCrew, captainId, owners, "active");
}

async function readCaptainTasks(
  deps: Pick<CommandDeps, "registry" | "store" | "tracker" | "issues">,
  readCrew: (captainId: string) => CrewSnapshot,
  captainId: string,
  owners: Owners,
  scope: TaskScope,
): Promise<CaptainTasks> {
  const crewRead = readCrew(captainId);
  // The crew is read while Tasks answers; its failure is labelled, not fatal.
  const crew = Promise.all([crewRead.threads, crewRead.rows, crewRead.rowsError]).then(
    ([threads, rows, error]) => ({ crew: joinCrew(deps, threads, rows), error }),
    (error: unknown) => ({ crew: [] as CrewThread[], error: (error as Error).message }),
  );
  const [read] = await Promise.all([
    readScopedTasks(deps, captainId, SCOPE_STATUSES[scope]),
    scope === "open"
      ? settledWithin(owners.ensure(), OWNERS_WAIT_MS)
      : (void owners.ensure().catch(() => undefined), Promise.resolve()),
  ]);
  const mine = ownedOf(deps, captainId, read.tasks);
  const [{ verdicts: fields, unknown }, joined] = await Promise.all([
    deps.issues.verdicts(mine),
    crew,
  ]);
  // A task whose earlier verdicts could not be read yet is held back, not shown as not ready.
  const owned = unknown.size === 0 ? mine : mine.filter((task) => !unknown.has(task.id));
  const crewOf = crewByTask(joined.crew);
  const rank = scope === "active" ? activeRankOf : rankOf;
  const readyReviews = new Map<string, TrackerFieldValue>();
  for (const task of owned) {
    const review = (fields.get(task.id) ?? []).find(
      (field) => field.key === "review" && SHIP_READY_REVIEWS.has(field.value),
    );
    if (review !== undefined) readyReviews.set(task.key, review);
  }
  const ranked = owned
    .map((task): CaptainTaskItem => ({
      key: task.key,
      title: task.title,
      status: task.status,
      ready: readyReviews.has(task.key),
      crew: crewOf.get(task.key) ?? null,
      updatedAt: Date.parse(task.updatedAt) || 0,
    }))
    .sort((a, b) => rank(a) - rank(b) || b.updatedAt - a.updatedAt);
  const shown = ranked.slice(0, TASKS_SHOWN);
  return {
    tasks: scope === "active" ? withSourceControl(deps, captainId, shown, readyReviews) : shown,
    total: ranked.length,
    truncated: read.truncated,
    crewError: joined.error,
    unavailable: read.unavailable,
    owners: owners.state(),
  };
}

/**
 * The rows waiting on ship with the link to their change, built as the ship
 * ask's links card builds it, and the GitHub PR that snapshot pins, from each
 * task's newest ship ask at its passed review's full head; one store read for
 * the whole list. A row without a full review head, or with no ship ask at
 * that head, keeps opening its task and shows no PR.
 */
function withSourceControl(
  deps: Pick<CommandDeps, "store">,
  captainId: string,
  tasks: CaptainTaskItem[],
  readyReviews: ReadonlyMap<string, TrackerFieldValue>,
): CaptainTaskItem[] {
  const heads = new Map<string, string>();
  for (const task of tasks) {
    const head = readyReviews.get(task.key)?.head?.toLowerCase() ?? null;
    if (isWaitingOnShip(task) && head !== null && FULL_SHA_RE.test(head)) {
      heads.set(task.key, head);
    }
  }
  const snapshots = deps.store.shipSnapshotsAt(captainId, heads);
  if (snapshots.size === 0) return tasks;
  return tasks.map((task) => {
    const head = heads.get(task.key);
    if (head === undefined || !snapshots.has(task.key)) return task;
    const source = parseStoredShipLinkSource(snapshots.get(task.key) ?? null, head);
    const sourceControl = buildSourceControlLink(source);
    const pr = source !== null && source.path !== "direct" ? source.pr : null;
    if (sourceControl === null && pr === null) return task;
    return {
      ...task,
      ...(sourceControl === null ? {} : { sourceControl }),
      ...(pr === null ? {} : { pullRequests: [{ number: pr.number, url: pr.url }] }),
    };
  });
}

export type OwnedTasks = {
  tasks: TrackerTask[];
  /** Whether older tasks have been placed with their Captains yet (`owners.ts`). */
  owners: OwnersState;
};

/**
 * Every task the Captain owns (`owners.ts`) in `statuses`, read from Tasks by
 * its recorded ids, so no project size can hide one. Kept to the Captain's
 * repos, as the Overview is. Waits up to `OWNERS_WAIT_MS` for the owner
 * backfill before reading the ids, and says in `owners` whether it finished.
 * Rejects when any read fails, so a partial list never looks complete.
 */
export async function ownedTasks(
  deps: Pick<CommandDeps, "registry" | "store" | "tracker">,
  captainId: string,
  statuses: readonly string[],
  owners: Owners = NO_BACKFILL,
): Promise<OwnedTasks> {
  await settledWithin(owners.ensure(), OWNERS_WAIT_MS);
  const prefixes = new Set(
    (deps.registry.get(captainId)?.repos ?? []).map((repo) => repo.tasksProjectKey),
  );
  const ids = [...deps.store.ownedTaskIds(captainId)];
  const tasks: TrackerTask[] = [];
  for (let start = 0; start < ids.length; start += TASK_IDS_MAX) {
    const taskIds = ids.slice(start, start + TASK_IDS_MAX);
    let cursor: string | undefined;
    do {
      const page = await deps.tracker.listOpenTasks({
        taskIds,
        statuses,
        limit: TASK_IDS_MAX,
        ...(cursor === undefined ? {} : { cursor }),
      });
      tasks.push(...page.tasks.filter((task) => prefixes.has(taskPrefix(task.key))));
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
  }
  return { tasks, owners: owners.state() };
}

/** The tasks of a read the Captain owns, in the read's order. */
function ownedOf(
  deps: Pick<CommandDeps, "store">,
  captainId: string,
  tasks: readonly TrackerTask[],
): TrackerTask[] {
  const owned = deps.store.ownedTaskIds(captainId);
  return tasks.filter((task) => owned.has(task.id));
}

/** Wait for `promise` at most `ms`; never rejects. */
async function settledWithin(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    promise.catch(() => undefined),
    new Promise((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]);
  clearTimeout(timer);
}

type OpenTasksRead = { tasks: TrackerTask[]; truncated: boolean; unavailable: string[] };

/**
 * Every task in `statuses` in the Captain's repos, each repo paged to `TASKS_READ_MAX`;
 * a repo with no Tasks project reads none. Repos are read side by side, and
 * one that fails is named in `unavailable`. When every repo with a project
 * fails, or Tasks cannot list its projects, the read rejects.
 */
async function readScopedTasks(
  deps: Pick<CommandDeps, "registry" | "tracker">,
  captainId: string,
  statuses: readonly string[],
): Promise<OpenTasksRead> {
  const captain = deps.registry.get(captainId);
  const byPrefix = new Map(
    (await deps.tracker.listProjects()).map((project) => [project.prefix, project]),
  );
  const projects = (captain?.repos ?? []).flatMap((repo) => {
    const project = byPrefix.get(repo.tasksProjectKey);
    return project === undefined ? [] : [project];
  });
  const settled = await Promise.allSettled(
    projects.map((project) => readProjectTasks(deps, project.id, statuses)),
  );
  const read: OpenTasksRead = { tasks: [], truncated: false, unavailable: [] };
  let failure: unknown = null;
  settled.forEach((result, index) => {
    if (result.status === "fulfilled") {
      read.tasks.push(...result.value.tasks);
      read.truncated ||= result.value.truncated;
    } else {
      failure = result.reason;
      read.unavailable.push(projects[index]?.name ?? "");
    }
  });
  if (projects.length > 0 && read.unavailable.length === projects.length) throw failure;
  return read;
}

/** One project's tasks in `statuses`, following the tracker cursor up to `TASKS_READ_MAX`. */
export async function readProjectTasks(
  deps: Pick<CommandDeps, "tracker">,
  projectId: string,
  statuses: readonly string[] = OPEN_STATUSES,
): Promise<{ tasks: TrackerTask[]; truncated: boolean }> {
  try {
    return await readProjectPages(deps, projectId, statuses);
  } catch (error) {
    if (!isStaleTrackerCursor(error)) throw error;
    // The earlier pages belong to an old Tasks revision. Start a fresh read once.
    return readProjectPages(deps, projectId, statuses);
  }
}

async function readProjectPages(
  deps: Pick<CommandDeps, "tracker">,
  projectId: string,
  statuses: readonly string[],
): Promise<{ tasks: TrackerTask[]; truncated: boolean }> {
  const tasks: TrackerTask[] = [];
  let cursor: string | undefined;
  while (tasks.length < TASKS_READ_MAX) {
    const limit = Math.min(TASKS_PAGE, TASKS_READ_MAX - tasks.length);
    const page = await deps.tracker.listOpenTasks({
      projectId,
      limit,
      ...(cursor === undefined ? {} : { cursor }),
      statuses,
    });
    tasks.push(...page.tasks);
    if (page.nextCursor === null || page.tasks.length === 0) return { tasks, truncated: false };
    cursor = page.nextCursor;
  }
  return { tasks, truncated: true };
}

/**
 * What the Tasks rows show from Tasks alone, as one string: a change made
 * outside the crew, such as in Tasks itself, changes it. A review verdict
 * moves the task's `updatedAt`, so it counts too, and so does a repo
 * becoming unreadable or readable again. Only the Captain's own tasks count,
 * so a newly owned task changes it and another Captain's edits do not.
 */
export function openTasksSignature(
  deps: Pick<CommandDeps, "registry" | "store" | "tracker">,
  captainId: string,
): Promise<string> {
  return scopedTasksSignature(deps, captainId, "open");
}

/** Signature of only `in_progress` and `in_review` tasks owned by this Captain, for the banner watch. */
export function activeTasksSignature(
  deps: Pick<CommandDeps, "registry" | "store" | "tracker">,
  captainId: string,
): Promise<string> {
  return scopedTasksSignature(deps, captainId, "active");
}

async function scopedTasksSignature(
  deps: Pick<CommandDeps, "registry" | "store" | "tracker">,
  captainId: string,
  scope: TaskScope,
): Promise<string> {
  const read = await readScopedTasks(deps, captainId, SCOPE_STATUSES[scope]);
  return [
    read.truncated ? "+" : "",
    ...read.unavailable.map((name) => `!${name}`),
    ...ownedOf(deps, captainId, read.tasks).map(
      (task) => `${task.key}\0${task.status}\0${task.title}\0${task.updatedAt}`,
    ),
  ].join("\n");
}

/** Each task's crew thread: a busy one before an idle one, then the latest attached. */
function crewByTask(
  crew: readonly CrewThread[],
): Map<string, NonNullable<CaptainTaskItem["crew"]>> {
  const best = new Map<string, { member: CrewThread; attachedAt: string }>();
  for (const member of crew) {
    for (const row of member.rows) {
      const current = best.get(row.task.key);
      const busier =
        current === undefined
          ? 1
          : Number(isActive(member.thread.status)) - Number(isActive(current.member.thread.status));
      if (
        busier > 0 ||
        (busier === 0 && current !== undefined && row.attachedAt > current.attachedAt)
      ) {
        best.set(row.task.key, { member, attachedAt: row.attachedAt });
      }
    }
  }
  return new Map(
    [...best].map(([key, { member, attachedAt }]) => {
      const reportedAt = lastReportAt(member);
      // Its stretch began when it was last told, or for crew never told (adopted), when attached.
      const attached = Date.parse(attachedAt);
      const told = member.crewRole?.reportDueSince ?? (Number.isFinite(attached) ? attached : null);
      const since = told === null ? reportedAt : Math.max(told, reportedAt ?? 0);
      return [
        key,
        {
          threadId: member.thread.id,
          role: member.role === null ? null : ROLE_SPECS[member.role].label,
          state: crewThreadState(member.thread),
          since,
          reportedAt,
        },
      ];
    }),
  );
}

/** When a crew thread last posted a report on any of its tasks; null when never. */
function lastReportAt(member: CrewThread): number | null {
  const times = member.rows.flatMap((row) => {
    const at = Date.parse(row.lastNotifyingComment?.createdAt ?? "");
    return Number.isNaN(at) ? [] : [at];
  });
  return times.length === 0 ? null : Math.max(...times);
}

/** At most this many cards; the header counts every file. */
export const DRIVE_CARDS_MAX = 12;
/**
 * The walk reads at most this many entries, files and folders alike, then
 * stops and reports itself truncated, so a Drive full of files stays cheap.
 */
export const DRIVE_WALK_MAX = 2_000;
const TEXT_FILE = /\.(md|markdown|mdx|txt)$/iu;

export type DriveListing = {
  total: number;
  /** The walk stopped at its bound: `total` and recency cover only what it read. */
  truncated: boolean;
  files: DriveFileItem[];
  folder: { hostId: string; path: string } | null;
};

/** The Drive's files, top-level rules and notes first, then the most recently changed. */
export async function driveFiles(
  deps: CommandDeps,
  primaryHost: () => Promise<string | null>,
  captainId: string,
): Promise<DriveListing> {
  const dir = await validDriveDir(deps, captainId);
  const real = dir === null ? null : realDriveDir(dir);
  if (dir === null || real === null) return { total: 0, truncated: false, files: [], folder: null };
  const { files: listed, truncated } = listDrive(real);
  const pinned = DRIVE_FILES.flatMap((name) => listed.filter((file) => file.path === name));
  const rest = listed
    .filter((file) => !pinned.includes(file))
    .sort((a, b) => b.modifiedAt - a.modifiedAt || a.path.localeCompare(b.path));
  const files = [...pinned, ...rest]
    .slice(0, DRIVE_CARDS_MAX)
    .map(({ path, name, folder, modifiedAt }): DriveFileItem => ({
      path,
      name,
      folder,
      modifiedAt,
      excerpt: TEXT_FILE.test(name)
        ? readInside(real, drivePathOf(real, path), DRIVE_EXCERPT_BYTES)
        : null,
    }));
  const hostId = await primaryHost();
  return {
    total: listed.length,
    truncated,
    files,
    folder: hostId === null ? null : { hostId, path: dir },
  };
}

/**
 * The Captain's Drive folder, when it is a real folder inside the storage
 * root: not a symlink, and resolving inside the root. Anything else, such as
 * a Drive replaced by a link out of thread storage, reads as no Drive.
 */
export async function validDriveDir(deps: CommandDeps, captainId: string): Promise<string | null> {
  const root = await ensureStorageRoot(deps);
  const dir = root === null ? null : deps.registry.driveDir(captainId);
  if (root === null || dir === null) return null;
  try {
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (stat === undefined || !stat.isDirectory()) return null;
    return isInside(realpathSync(root), realpathSync(dir)) ? dir : null;
  } catch {
    return null;
  }
}

/** A Drive folder's real path, or null when it is gone, unreadable or a symlink. */
function realDriveDir(dir: string): string | null {
  try {
    if (lstatSync(dir).isSymbolicLink()) return null;
    return realpathSync(dir);
  } catch {
    return null;
  }
}

/** The bb server's machine, where every Drive lives: read once, again after a failure. */
export function createPrimaryHost(deps: Pick<CommandDeps, "bb">): () => Promise<string | null> {
  let hostId: Promise<string | null> | null = null;
  return () => {
    hostId ??= deps.bb.sdk.system.config().then(
      (config) => config.primaryHostId,
      () => {
        hostId = null;
        return null;
      },
    );
    return hostId;
  };
}

type Listed = Omit<DriveFileItem, "excerpt">;

/** The signature of a Drive that is missing or not a real folder in thread storage. */
const NO_DRIVE = "";

/**
 * The Drive's regular files, breadth first so top-level files are read before
 * deep folders. Dot entries are skipped (temp writes among them), and so is
 * every symlink, file or folder: a link can point out of the Drive or loop. An
 * unreadable folder is skipped, not the whole Drive. Entries are read one at a
 * time, so the bound holds even inside one huge folder.
 *
 * `signature` digests each file's path, mtime, size and inode, and whether the
 * walk stopped at its bound: a scan compares it to tell whether anything a
 * card or count shows has changed, without reading any file.
 *
 * Folders are opened by path, each checked to resolve inside the Drive first.
 * A folder swapped for a link between that check and the open can still be
 * listed; the listing exposes only names and times, under the validated root,
 * so that race is accepted. File contents are read through `readInside`,
 * which binds its checks to the descriptor it reads.
 */
export function listDrive(dir: string): { files: Listed[]; truncated: boolean; signature: string } {
  const root = realDriveDir(dir);
  if (root === null) return { files: [], truncated: false, signature: NO_DRIVE };
  const walk: Walk = {
    dir: root,
    files: [],
    folders: [""],
    budget: DRIVE_WALK_MAX,
    hash: createHash("sha1"),
  };
  let truncated = false;
  for (let next = walk.folders.shift(); next !== undefined; next = walk.folders.shift()) {
    if (!readFolder(walk, next)) {
      truncated = true;
      break;
    }
  }
  walk.hash.update(truncated ? "+" : ".");
  return { files: walk.files, truncated, signature: walk.hash.digest("base64url") };
}

type Walk = { dir: string; files: Listed[]; folders: string[]; budget: number; hash: Hash };

const drivePathOf = (dir: string, path: string) =>
  path === "" ? dir : join(dir, ...path.split("/"));

/** Whether a path resolves inside the Drive, or is the Drive itself. */
function inDrive(root: string, path: string): boolean {
  try {
    const real = realpathSync(path);
    return real === root || isInside(root, real);
  } catch {
    return false;
  }
}

/** Reads one folder's entries into the walk; false once the walk's budget is spent. */
function readFolder(walk: Walk, folder: string): boolean {
  const path = drivePathOf(walk.dir, folder);
  let handle;
  try {
    if (!inDrive(walk.dir, path)) return true;
    handle = opendirSync(path);
  } catch {
    return true;
  }
  try {
    for (let entry = handle.readSync(); entry !== null; entry = handle.readSync()) {
      if (walk.budget === 0) return false;
      walk.budget -= 1;
      if (!entry.name.startsWith(".")) addEntry(walk, folder, entry);
    }
  } catch {
    // A folder that fails mid-read keeps what it gave.
  } finally {
    handle.closeSync();
  }
  return true;
}

function addEntry(walk: Walk, folder: string, entry: Dirent): void {
  const path = folder === "" ? entry.name : `${folder}/${entry.name}`;
  // Dirent types are the entry's own, never a link's target.
  if (entry.isDirectory()) {
    walk.folders.push(path);
    return;
  }
  if (!entry.isFile()) return;
  const stat = lstatSync(drivePathOf(walk.dir, path), { throwIfNoEntry: false });
  if (stat?.isFile() !== true) return;
  walk.hash.update(`${path}\0${stat.mtimeMs}\0${stat.size}\0${stat.ino}\n`);
  walk.files.push({
    path,
    name: entry.name,
    folder: folder === "" ? null : folder,
    modifiedAt: stat.mtimeMs,
  });
}

/** The Drive's signature as a scan sees it now; `NO_DRIVE` when it is missing or not valid. */
export async function driveSignature(deps: CommandDeps, captainId: string): Promise<string> {
  const dir = await validDriveDir(deps, captainId);
  return dir === null ? NO_DRIVE : listDrive(dir).signature;
}

/** How often a watched Drive is scanned for changes. */
const DRIVE_SCAN_MS = 5_000;

/**
 * Refresh a watched Drive read when what it shows has changed. A scan at the
 * start sets the baseline; then every `scanMs` the Drive's signature is
 * compared with it, and a difference becomes the new baseline and a refresh
 * to every watcher. Only such a refresh moves the baseline: one client's own
 * read never does, or an edit it saw would be hidden from the rest. A CLI
 * write refreshes at once and sets the baseline itself (see `drive write`).
 * A scan that settles after `signal` aborts publishes nothing. Resolves once
 * `signal` aborts, which is when the last subscriber leaves.
 */
export async function watchDrive(options: {
  scan: () => Promise<string>;
  baseline: () => string | undefined;
  setBaseline: (signature: string | null) => void;
  signal: AbortSignal;
  onChange: () => void;
  /** Tests scan sooner. */
  scanMs?: number;
}): Promise<void> {
  const { scan, baseline, setBaseline, signal, onChange } = options;
  const scanMs = options.scanMs ?? DRIVE_SCAN_MS;
  const first = await scan().catch(() => null);
  if (signal.aborted) return;
  if (first !== null) setBaseline(first);
  try {
    while (!signal.aborted) {
      await sleep(scanMs, signal);
      if (signal.aborted) return;
      const now = await scan().catch(() => null);
      if (signal.aborted || now === null || now === baseline()) continue;
      setBaseline(now);
      onChange();
    }
  } finally {
    setBaseline(null);
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}
