import { grantDenied, TASKS_READ_MAX } from "./native-snapshots.ts";
import { taskDetailUrl } from "../contract/task-url.ts";
import { repoKey } from "./store/captains.ts";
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
import { errorMessage, sleep } from "./deadline.ts";
import { DRIVE_FILES, isInside, readInside } from "./drive.ts";
import type { CrewSnapshot } from "./queue.ts";
import { ROLE_SPECS, SHIP_READY_REVIEWS } from "./roles.ts";
import { parseStoredShipSummary } from "./ship-data.ts";
import {
  ACTIVE_STATUSES,
  OPEN_STATUSES,
  TASK_IDS_MAX,
  isStaleTasksCursor,
  type TaskFieldValue,
  type TasksTask,
  tasksFor,
} from "./tasks-client.ts";

/**
 * The Overview tab's reads: the Captain's tasks as rows, and its Drive as
 * cards. Asks come from the banner's own `asks` read.
 */

/** Tasks' page size for open tasks, its own cap. */
const TASKS_PAGE = 500;
/** Each repo's open tasks are read up to this many, a page at a time; past it `total` is a floor. */
export { TASKS_READ_MAX };
/** Rows the section shows, from the top of the ranked set; the count covers the rest. */
export const TASKS_SHOWN = 100;

/** Rank in the Tasks section: what waits on the user first, then work under way. */
const RANK: Record<string, number> = { in_review: 1, in_progress: 2, todo: 3, backlog: 4 };
const rankOf = (task: CaptainTaskItem) =>
  task.ready ? 0 : task.parked ? 6 : (RANK[task.status] ?? 5);
const NOT_STARTED: ReadonlySet<string> = new Set(["todo", "backlog"]);
const REPORT_LINE_MAX = 300;

/** Rank in the banner's active tasks list: errored and needs-input first, then ready and working. */
const activeRankOf = (task: CaptainTaskItem): number =>
  task.crew?.state === "errored"
    ? 0
    : task.crew?.state === "needs-input"
      ? 1
      : task.ready
        ? 2
        : task.crew?.state === "working"
          ? 3
          : task.status === "in_review"
            ? 4
            : 5;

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
};

type TasksReadDeps = Pick<CommandDeps, "registry" | "store" | "tasks" | "issues">;
type SignatureDeps = Pick<CommandDeps, "registry" | "store" | "tasks">;

/**
 * The open tasks the Captain owns in its repos (done and canceled left out),
 * with the crew thread on each. Ready to ship, then in review, in progress,
 * todo, backlog and parked follow-ups; the most recently updated first within each.
 */
export const captainTasks = (
  deps: TasksReadDeps,
  readCrew: (captainId: string) => CrewSnapshot,
  captainId: string,
): Promise<CaptainTasks> => readCaptainTasks(deps, readCrew, captainId, "open");

/**
 * The banner's narrow tasks read: only `in_progress` and `in_review` tasks
 * owned by this Captain, ranked with errored and needs-input rows first.
 */
export const captainActiveTasks = (
  deps: TasksReadDeps,
  readCrew: (captainId: string) => CrewSnapshot,
  captainId: string,
): Promise<CaptainTasks> => readCaptainTasks(deps, readCrew, captainId, "active");

async function readCaptainTasks(
  deps: TasksReadDeps,
  readCrew: (captainId: string) => CrewSnapshot,
  captainId: string,
  scope: TaskScope,
): Promise<CaptainTasks> {
  const crewRead = readCrew(captainId);
  // The crew is read while Tasks answers; its failure is labelled, not fatal.
  const crew = Promise.all([crewRead.threads, crewRead.rows, crewRead.rowsError]).then(
    ([threads, rows, error]) => ({ crew: joinCrew(deps, threads, rows), error }),
    (error: unknown) => ({ crew: [] as CrewThread[], error: errorMessage(error) }),
  );
  const read = await readScopedTasks(deps, captainId, SCOPE_STATUSES[scope]);
  const joined = await crew;
  // The parallel link read may have revoked access after the project pages
  // resolved. Recheck synchronously before exposing any of those rows.
  const denied = new Map(deps.tasks.deniedProjects?.(captainId));
  for (const [id, project] of crewRead.deniedProjects ?? []) denied.set(id, project);
  if (denied.size) {
    read.tasks = read.tasks.filter((task) => !task.projectId || !denied.has(task.projectId));
    read.unavailable = [...new Set([...read.unavailable, ...denied.values()])];
  }
  const owned = deps.store.ownedTaskIds(captainId);
  const mine = read.tasks.filter((task) => owned.has(task.id));
  const fields = deps.issues.verdicts(mine);
  const crewOf = crewByTask(joined.crew);
  const rank = scope === "active" ? activeRankOf : rankOf;
  const readyReviews = new Map(
    mine.flatMap((task) => {
      const review = (fields.get(task.id) ?? []).find(
        (field) => field.key === "review" && SHIP_READY_REVIEWS.has(field.value),
      );
      return review === undefined ? [] : [[deps.store.taskRef(task), review] as const];
    }),
  );
  const reports =
    scope === "open"
      ? deps.store.latestReportLines(mine.map((task) => task.id))
      : new Map<string, string>();
  const refs = new Map<CaptainTaskItem, string>();
  const ranked = mine
    .map((task): CaptainTaskItem => {
      const report = reports.get(task.id);
      const item: CaptainTaskItem = {
        key: task.key,
        taskUrl: deps.store.native ? (task.url ?? null) : taskDetailUrl(task.key),
        title: task.title,
        status: task.status,
        ready: readyReviews.has(deps.store.taskRef(task)),
        crew: crewOf.get(task.id) ?? null,
        updatedAt: Date.parse(task.updatedAt) || 0,
      };
      if (task.priority === "low" && NOT_STARTED.has(task.status)) item.parked = true;
      if (report !== undefined) item.report = report.slice(0, REPORT_LINE_MAX);
      refs.set(item, deps.store.taskRef(task));
      return item;
    })
    .sort((a, b) => rank(a) - rank(b) || b.updatedAt - a.updatedAt);
  const shown = ranked.slice(0, TASKS_SHOWN);
  return {
    tasks:
      scope === "active" ? withSourceControl(deps, captainId, shown, readyReviews, refs) : shown,
    total: ranked.length,
    truncated: read.truncated,
    crewError: joined.error,
    unavailable: read.unavailable,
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
  readyReviews: ReadonlyMap<string, TaskFieldValue>,
  refs: Map<CaptainTaskItem, string>,
): CaptainTaskItem[] {
  const heads = new Map<string, string>();
  for (const task of tasks) {
    const ref = refs.get(task)!;
    const head = readyReviews.get(ref)?.head?.toLowerCase() ?? null;
    if (isWaitingOnShip(task) && head !== null && FULL_SHA_RE.test(head)) heads.set(ref, head);
  }
  const snapshots = deps.store.shipSnapshotsAt(captainId, heads);
  if (snapshots.size === 0) return tasks;
  return tasks.map((task) => {
    const ref = refs.get(task)!;
    const head = heads.get(ref);
    const raw = head === undefined ? undefined : snapshots.get(ref);
    if (raw === undefined) return task;
    const source = parseStoredShipSummary(raw, head!);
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
  tasks: TasksTask[];
};

/**
 * Every task the Captain owns in `statuses`, read from Tasks by its recorded
 * ids, so no project size can hide one. Kept to the Captain's repos, as the
 * Overview is. Rejects when any read fails, so a partial list never looks complete.
 */
export async function ownedTasks(
  deps: Pick<CommandDeps, "registry" | "store" | "tasks">,
  captainId: string,
  statuses: readonly string[],
): Promise<OwnedTasks> {
  const prefixes = new Set((deps.registry.get(captainId)?.repos ?? []).map(repoKey));
  const ids = [...deps.store.ownedTaskIds(captainId)];
  const client = tasksFor(deps.tasks, captainId);
  const tasks: TasksTask[] = [];
  for (let start = 0; start < ids.length; start += TASK_IDS_MAX) {
    const taskIds = ids.slice(start, start + TASK_IDS_MAX);
    let cursor: string | undefined;
    do {
      const page = await client.listOpenTasks({
        taskIds,
        statuses,
        limit: TASK_IDS_MAX,
        ...(cursor ? { cursor } : {}),
      });
      tasks.push(
        ...page.tasks.filter((task) => deps.tasks.forCaptain || prefixes.has(taskPrefix(task.key))),
      );
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
  }
  return { tasks };
}

type OpenTasksRead = { tasks: TasksTask[]; truncated: boolean; unavailable: string[] };

/**
 * Every task in `statuses` in the Captain's repos, each repo paged to `TASKS_READ_MAX`;
 * a repo with no Tasks project reads none. Repos are read side by side, and
 * one that fails is named in `unavailable`. When every repo with a project
 * fails, or Tasks cannot list its projects, the read rejects.
 */
async function readScopedTasks(
  deps: Pick<CommandDeps, "registry" | "tasks">,
  captainId: string,
  statuses: readonly string[],
): Promise<OpenTasksRead> {
  const native = deps.tasks.forCaptain?.(captainId);
  const byPrefix = new Map(
    (native ? [] : await deps.tasks.listProjects()).map((p) => [p.prefix, p]),
  );
  const projects = native
    ? await native.listProjects()
    : (deps.registry.get(captainId)?.repos ?? []).flatMap(
        (repo) => byPrefix.get(repoKey(repo) ?? "") ?? [],
      );
  const settled = await Promise.allSettled(
    projects.map((project) => readProjectTasks(deps, project.id, statuses)),
  );
  const read: OpenTasksRead = { tasks: [], truncated: false, unavailable: [] };
  let failure: unknown = null;
  let denied = false;
  settled.forEach((result, index) => {
    if (result.status === "fulfilled") {
      read.tasks.push(...result.value.tasks);
      read.truncated ||= result.value.truncated;
    } else {
      failure = result.reason;
      denied ||= Boolean(native) && grantDenied(result.reason);
      read.unavailable.push(projects[index]?.name ?? "");
    }
  });
  if (!denied && projects.length > 0 && read.unavailable.length === projects.length) throw failure;
  return read;
}

/** One project's tasks in `statuses`, following the tracker cursor up to `TASKS_READ_MAX`. */
export async function readProjectTasks(
  deps: Pick<CommandDeps, "tasks">,
  projectId: string,
  statuses: readonly string[] = OPEN_STATUSES,
): Promise<{ tasks: TasksTask[]; truncated: boolean }> {
  if (deps.tasks.projectSnapshot) return deps.tasks.projectSnapshot(projectId, statuses);
  const readPages = async () => {
    const tasks: TasksTask[] = [];
    let cursor: string | undefined;
    while (tasks.length < TASKS_READ_MAX) {
      const page = await deps.tasks.listOpenTasks({
        projectId,
        limit: Math.min(TASKS_PAGE, TASKS_READ_MAX - tasks.length),
        ...(cursor === undefined ? {} : { cursor }),
        statuses,
      });
      tasks.push(...page.tasks);
      if (page.nextCursor === null || page.tasks.length === 0) return { tasks, truncated: false };
      cursor = page.nextCursor;
    }
    return { tasks, truncated: true };
  };
  try {
    return await readPages();
  } catch (error) {
    if (!isStaleTasksCursor(error)) throw error;
    // The earlier pages belong to an old Tasks revision. Start a fresh read once.
    return readPages();
  }
}

/**
 * What the Tasks rows show from Tasks alone, as one string: a change made
 * outside the crew, such as in Tasks itself, changes it. A review verdict
 * moves the task's `updatedAt`, so it counts too, and so does a repo
 * becoming unreadable or readable again. Only the Captain's own tasks count,
 * so a newly owned task changes it and another Captain's edits do not.
 */
export const openTasksSignature = (deps: SignatureDeps, captainId: string): Promise<string> =>
  scopedTasksSignature(deps, captainId, "open");

/** Signature of only `in_progress` and `in_review` tasks owned by this Captain, for the banner watch. */
export const activeTasksSignature = (deps: SignatureDeps, captainId: string): Promise<string> =>
  scopedTasksSignature(deps, captainId, "active");

async function scopedTasksSignature(
  deps: SignatureDeps,
  captainId: string,
  scope: TaskScope,
): Promise<string> {
  const read = await readScopedTasks(deps, captainId, SCOPE_STATUSES[scope]);
  const owned = deps.store.ownedTaskIds(captainId);
  return [
    read.truncated ? "+" : "",
    ...read.unavailable.map((name) => `!${name}`),
    ...read.tasks
      .filter((task) => owned.has(task.id))
      .map((task) => `${task.key}\0${task.status}\0${task.title}\0${task.updatedAt}`),
  ].join("\n");
}

/** A busy thread speaks for its task first, then one the user stopped. */
const speaksFirst = ({ thread }: CrewThread): number =>
  thread.stopped ? 1 : isActive(thread.status) ? 2 : 0;

/** Each task's crew thread: a busy one first, then a stopped one, then the latest attached. */
function crewByTask(
  crew: readonly CrewThread[],
): Map<string, NonNullable<CaptainTaskItem["crew"]>> {
  const best = new Map<string, { member: CrewThread; attachedAt: string }>();
  for (const member of crew)
    for (const row of member.rows) {
      const current = best.get(row.task.id);
      const busier = current === undefined ? 1 : speaksFirst(member) - speaksFirst(current.member);
      if (
        busier > 0 ||
        (busier === 0 && current !== undefined && row.attachedAt > current.attachedAt)
      )
        best.set(row.task.id, { member, attachedAt: row.attachedAt });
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
const lastReportAt = (member: CrewThread): number | null => {
  const times = member.rows
    .map((row) => Date.parse(row.lastNotifyingComment?.createdAt ?? ""))
    .filter((at) => !Number.isNaN(at));
  return times.length === 0 ? null : Math.max(...times);
};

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
  const valid = await validDriveDir(deps, captainId);
  if (valid === null) return { total: 0, truncated: false, files: [], folder: null };
  const { dir, real } = valid;
  const { files: listed, truncated } = walkDrive(real);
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
 * The Captain's Drive folder and its real path, when it is a real folder inside
 * the storage root (not a symlink). Anything else reads as no Drive.
 */
async function validDriveDir(
  deps: CommandDeps,
  captainId: string,
): Promise<{ dir: string; real: string } | null> {
  const root = await ensureStorageRoot(deps);
  const dir = root === null ? null : deps.registry.driveDir(captainId);
  if (root === null || dir === null) return null;
  try {
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return null;
    const real = realpathSync(dir);
    return isInside(realpathSync(root), real) ? { dir, real } : null;
  } catch {
    return null;
  }
}

/** The bb server's machine, where every Drive lives: read once, again after a failure. */
export function createPrimaryHost(deps: Pick<CommandDeps, "bb">): () => Promise<string | null> {
  let hostId: Promise<string | null> | null = null;
  return () =>
    (hostId ??= deps.bb.sdk.system.config().then(
      (config) => config.primaryHostId,
      () => ((hostId = null), null),
    ));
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
  try {
    if (!lstatSync(dir).isSymbolicLink()) return walkDrive(realpathSync(dir));
  } catch {
    // Missing or unreadable Drive reads as empty.
  }
  return { files: [], truncated: false, signature: NO_DRIVE };
}

function walkDrive(root: string): { files: Listed[]; truncated: boolean; signature: string } {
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

/** Reads one folder's entries into the walk; false once the walk's budget is spent. */
function readFolder(walk: Walk, folder: string): boolean {
  const path = drivePathOf(walk.dir, folder);
  let handle;
  try {
    const real = realpathSync(path);
    if (real !== walk.dir && !isInside(walk.dir, real)) return true;
    handle = opendirSync(path);
  } catch {
    return true;
  }
  try {
    for (let entry = handle.readSync(); entry !== null; entry = handle.readSync()) {
      if (walk.budget-- === 0) return false;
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
  if (entry.isDirectory()) return void walk.folders.push(path);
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

export const driveSignature = async (deps: CommandDeps, captainId: string): Promise<string> => {
  const valid = await validDriveDir(deps, captainId);
  return valid === null ? NO_DRIVE : walkDrive(valid.real).signature;
};

/** How often a watched Drive is scanned for changes. */
const DRIVE_SCAN_MS = 5_000;

export async function watchDrive(options: {
  scan: () => Promise<string>;
  baseline: () => string | undefined;
  setBaseline: (signature: string | null) => void;
  signal: AbortSignal;
  onChange: () => void;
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
