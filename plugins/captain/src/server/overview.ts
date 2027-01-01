import { Effect, Result } from "effect";
import { grantDenied, TASKS_READ_MAX } from "./native-snapshots.ts";
import { createHash, type Hash } from "node:crypto";
import { type Dirent, lstatSync, opendirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import {
  type CaptainTaskItem,
  type CrewState,
  DRIVE_EXCERPT_BYTES,
  type DriveFileItem,
  isReviewed,
} from "../contract/rpc.ts";
import { buildSourceControlLink, FULL_SHA_RE, isShipApproval } from "../core/ship.ts";
import { ensureStorageRoot, type CommandDeps } from "./commands/deps.ts";
import { type CrewThread, crewThreadState, joinCrew } from "./crew.ts";
import { errorMessage } from "../core/errors.ts";
import { call, orFail, readOnce, type Work } from "./effects.ts";
import { DRIVE_FILES, isInside, readInside } from "./drive.ts";
import type { CrewRow } from "./issues.ts";
import type { CrewSnapshot } from "./queue.ts";
import { ROLE_SPECS, SHIP_READY_REVIEWS } from "../core/roles.ts";
import { parseStoredShipSummary } from "./ship-data.ts";
import { crewState } from "./status.ts";
import {
  ACTIVE_STATUSES,
  OPEN_STATUSES,
  TASK_IDS_MAX,
  type TaskFieldValue,
  type TasksTask,
  tasksFor,
} from "./tasks-client.ts";

/**
 * The Overview tab's reads: the Captain's tasks as rows, and its Drive as
 * cards. Asks come from the banner's own `asks` read.
 */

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
  /** Tasks is still loading a repo's tasks, so these are not all of them. */
  loading?: true;
};

type TasksReadDeps = Pick<CommandDeps, "registry" | "store" | "tasks" | "issues" | "now">;

/**
 * The open tasks the Captain owns in its repos (done and canceled left out),
 * with the crew thread on each. Ready to ship, then in review, in progress,
 * todo, backlog and parked follow-ups; the most recently updated first within each.
 */
export const captainTasks = (deps: TasksReadDeps, captainId: string, crew: CrewSnapshot) =>
  readCaptainTasks(deps, captainId, crew, "open");

/**
 * The banner's narrow tasks read: only `in_progress` and `in_review` tasks
 * owned by this Captain, ranked with errored and needs-input rows first.
 */
export const captainActiveTasks = (deps: TasksReadDeps, captainId: string, crew: CrewSnapshot) =>
  readCaptainTasks(deps, captainId, crew, "active");

type JoinedCrew = { crew: CrewThread[]; error: string | null; loading: boolean };

/** The crew with its rows; a failure to read it is labelled, not fatal. */
const joinedCrew = (deps: TasksReadDeps, read: CrewSnapshot): Effect.Effect<JoinedCrew> =>
  Effect.all([read.threads, read.rows, read.rowsError]).pipe(
    Effect.map(([threads, rows, error]) => ({
      crew: joinCrew(deps, threads, rows),
      error: error?.message ?? null,
      loading: error?.loading === true,
    })),
    orFail,
    Effect.catch((error) =>
      Effect.succeed({ crew: [], error: errorMessage(error), loading: false }),
    ),
  );

const readCaptainTasks = Effect.fnUntraced(function* (
  deps: TasksReadDeps,
  captainId: string,
  crewRead: CrewSnapshot,
  scope: TaskScope,
): Effect.fn.Return<CaptainTasks, Error> {
  const [read, joined] = yield* Effect.all(
    [readScopedTasks(deps, captainId, scope), joinedCrew(deps, crewRead)],
    { concurrency: "unbounded" },
  );
  // Who works on a task decides where it lists, so none shows before the crew is known.
  if (joined.loading)
    return {
      tasks: [],
      total: 0,
      truncated: false,
      crewError: null,
      unavailable: read.unavailable,
      loading: true,
    };
  // The parallel link read may have revoked access after the project pages
  // resolved. Recheck synchronously before exposing any of those rows.
  const denied = new Map(deps.tasks.deniedProjects(captainId));
  for (const [id, project] of crewRead.deniedProjects) denied.set(id, project);
  if (denied.size) {
    read.tasks = read.tasks.filter((task) => !task.projectId || !denied.has(task.projectId));
    read.unavailable = [...new Set([...read.unavailable, ...denied.values()])];
  }
  const owned = deps.store.ownedTaskIds(captainId);
  const mine = read.tasks.filter((task) => owned.has(task.id));
  const fields = deps.issues.verdicts(mine);
  const crewOf = crewByTask(joined.crew, deps.now());
  const moved = lastMovesByTask(joined.crew);
  const rank = scope === "active" ? activeRankOf : rankOf;
  const readyReviews = new Map(
    mine.flatMap((task) => {
      const review = (fields.get(task.id) ?? []).find(
        (field) => field.key === "review" && SHIP_READY_REVIEWS.has(field.value),
      );
      return review === undefined ? [] : [[task.id, review] as const];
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
      const review = (fields.get(task.id) ?? []).find((field) => field.key === "review");
      const item: CaptainTaskItem = {
        key: task.key,
        taskUrl: task.url ?? null,
        title: task.title,
        status: task.status,
        ready: readyReviews.has(task.id),
        crew: crewOf.get(task.id) ?? null,
        updatedAt: Date.parse(task.updatedAt) || 0,
      };
      const since = reviewSince(review, moved.get(task.id));
      if (since !== undefined) item.review = since;
      if (task.priority === "low" && NOT_STARTED.has(task.status)) item.parked = true;
      if (report !== undefined) item.report = report.slice(0, REPORT_LINE_MAX);
      refs.set(item, task.id);
      return item;
    })
    .sort((a, b) => rank(a) - rank(b) || b.updatedAt - a.updatedAt);
  return {
    tasks: withShipAsk(deps, captainId, ranked.slice(0, TASKS_SHOWN), readyReviews, refs, {
      links: scope === "active",
    }),
    total: ranked.length,
    truncated: read.truncated,
    crewError: joined.error,
    unavailable: read.unavailable,
    ...(read.loading ? { loading: true as const } : {}),
  };
});

/**
 * The ready rows with what each task's newest ship ask at its passed review's full head says: that
 * the user answered Ship, and with `links`, where no crew is at work, the link to its change, built
 * as the ship ask's links card builds it, and the GitHub PR that snapshot pins. One store read for
 * the whole list. A row without a full review head, or with no ship ask at that head, says neither.
 */
function withShipAsk(
  deps: Pick<CommandDeps, "store">,
  captainId: string,
  tasks: CaptainTaskItem[],
  readyReviews: ReadonlyMap<string, TaskFieldValue>,
  refs: Map<CaptainTaskItem, string>,
  { links }: { links: boolean },
): CaptainTaskItem[] {
  const heads = new Map<string, string>();
  for (const task of tasks) {
    const ref = refs.get(task)!;
    const head = readyReviews.get(ref)?.head?.toLowerCase() ?? null;
    if (task.ready && head !== null && FULL_SHA_RE.test(head)) heads.set(ref, head);
  }
  const asks = deps.store.shipSnapshotsAt(captainId, heads);
  if (asks.size === 0) return tasks;
  return tasks.map((task) => {
    const ref = refs.get(task)!;
    const ask = asks.get(ref);
    if (ask === undefined) return task;
    const approved = task.review === undefined && isShipApproval(ask.answer);
    return {
      ...task,
      ...(approved ? { review: "approved" as const } : {}),
      ...(links && isReviewed(task) ? changeLinks(ask.data, heads.get(ref)!) : {}),
    };
  });
}

/** The change a ship ask's snapshot names, as a row links it. */
function changeLinks(
  data: string | null,
  head: string,
): Pick<CaptainTaskItem, "sourceControl" | "pullRequests"> {
  const source = parseStoredShipSummary(data, head);
  const sourceControl = buildSourceControlLink(source);
  const pr = source !== null && source.path !== "direct" ? source.pr : null;
  return {
    ...(sourceControl === null ? {} : { sourceControl }),
    ...(pr === null ? {} : { pullRequests: [{ number: pr.number, url: pr.url }] }),
  };
}

export type OwnedTasks = {
  tasks: TasksTask[];
};

/**
 * Every task the Captain owns in `statuses`, read from Tasks by its recorded
 * ids, so no project size can hide one. Rejects when any read fails, so a partial list never looks complete.
 */
export const ownedTasks = Effect.fnUntraced(function* (
  deps: Pick<CommandDeps, "registry" | "store" | "tasks">,
  captainId: string,
  statuses: readonly string[],
): Effect.fn.Return<OwnedTasks, Error> {
  const ids = [...deps.store.ownedTaskIds(captainId)];
  const client = tasksFor(deps.tasks, captainId);
  const tasks: TasksTask[] = [];
  for (let start = 0; start < ids.length; start += TASK_IDS_MAX) {
    const taskIds = ids.slice(start, start + TASK_IDS_MAX);
    let cursor: string | undefined;
    do {
      const page = yield* call(() =>
        client.listOpenTasks({
          taskIds,
          statuses,
          limit: TASK_IDS_MAX,
          ...(cursor ? { cursor } : {}),
        }),
      );
      tasks.push(...page.tasks);
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
  }
  return { tasks };
});

type OpenTasksRead = {
  tasks: TasksTask[];
  truncated: boolean;
  unavailable: string[];
  loading: boolean;
};

/**
 * Every task in `statuses` in the Captain's repos, each repo paged to `TASKS_READ_MAX`;
 * a repo with no bound team reads none. Repos are read side by side, and
 * one that fails is named in `unavailable`. When every repo with a project
 * fails, or Tasks cannot list its projects, the read rejects. A repo Tasks is
 * still loading is not a failure: it sets `loading`, and the watch reads the
 * list again once its tasks arrive.
 */
const readScopedTasks = Effect.fnUntraced(function* (
  deps: Pick<CommandDeps, "registry" | "tasks">,
  captainId: string,
  scope: TaskScope,
): Effect.fn.Return<OpenTasksRead, Error> {
  const projects = yield* call(() => deps.tasks.forCaptain(captainId).listProjects());
  const settled = yield* Effect.forEach(
    projects,
    ({ id }) => Effect.result(orFail(readProjectTasks(deps, id, SCOPE_STATUSES[scope]))),
    { concurrency: "unbounded" },
  );
  const read: OpenTasksRead = { tasks: [], truncated: false, unavailable: [], loading: false };
  let failure: Error | null = null;
  let denied = false;
  for (const [index, project] of projects.entries()) {
    const result = settled[index]!;
    if (Result.isSuccess(result)) {
      read.tasks.push(...result.success.tasks);
      read.truncated ||= result.success.truncated;
    } else if (deps.tasks.stillLoading(project.id, result.failure)) {
      read.loading = true;
    } else {
      failure = result.failure;
      denied ||= grantDenied(result.failure);
      read.unavailable.push(project.name);
    }
  }
  if (failure && !denied && read.unavailable.length === projects.length)
    return yield* Effect.fail(failure);
  return read;
});

/** One project's tasks in `statuses`, up to `TASKS_READ_MAX`. */
export const readProjectTasks = (
  deps: Pick<CommandDeps, "tasks">,
  projectId: string,
  statuses: readonly string[] = OPEN_STATUSES,
) => call(() => deps.tasks.projectSnapshot(projectId, statuses));

/** A thread's state as its task's row shows it: background work it owes a report on is work. */
const stateOnTask = (member: CrewThread, row: CrewRow, now: number): CrewState =>
  worksInBackground(member, row, now) ? "working" : crewThreadState(member.thread);

/**
 * A thread that waits for the user speaks for its task first, then a busy one, then one the user
 * stopped. An error does not: a newer thread may have taken its work over.
 */
const speaksFirst = (member: CrewThread, row: CrewRow, now: number): number => {
  const state = stateOnTask(member, row, now);
  if (state === "needs-input") return 3;
  if (member.thread.stopped) return 1;
  return state === "working" ? 2 : 0;
};

/** When a report landed on the row's task; 0 when none did. */
const reportedAtOf = (row: CrewRow): number =>
  Date.parse(row.lastNotifyingComment?.createdAt ?? "") || 0;

/** When a crew thread was last told, or for one never told (adopted), attached. */
const toldAtOf = (member: CrewThread, row: CrewRow): number =>
  member.crewRole?.reportDueSince ?? (Date.parse(row.attachedAt) || 0);

type Moves = { reported: number; told: number };

/** When each task's crew last reported on it, and was last told. */
function lastMovesByTask(crew: readonly CrewThread[]): Map<string, Moves> {
  const last = new Map<string, Moves>();
  for (const { rows, crewRole } of crew)
    for (const row of rows) {
      const before = last.get(row.task.id);
      last.set(row.task.id, {
        reported: Math.max(before?.reported ?? 0, reportedAtOf(row)),
        told: Math.max(before?.told ?? 0, crewRole?.reportDueSince ?? 0),
      });
    }
  return last;
}

/**
 * What became of a review verdict. Findings stand while crew fixes them, until a report that
 * answers them or is a new review's; a pass, only until crew is put to work again. Either way the
 * Captain has yet to check what came after.
 */
function reviewSince(
  review: TaskFieldValue | undefined,
  { reported, told }: Moves = { reported: 0, told: 0 },
): CaptainTaskItem["review"] {
  if (review === undefined) return undefined;
  const at = review.recordedAt ?? 0;
  if (review.value === "findings") return at >= reported ? "findings" : undefined;
  return SHIP_READY_REVIEWS.has(review.value) && at < Math.max(reported, told)
    ? "reopened"
    : undefined;
}

/**
 * Each task's crew thread, by `speaksFirst`, then the last one told or to
 * report on it, so a fix's Implement speaks after its Review.
 */
function crewByTask(
  crew: readonly CrewThread[],
  now: number,
): Map<string, NonNullable<CaptainTaskItem["crew"]>> {
  const best = new Map<string, { member: CrewThread; row: CrewRow }>();
  const rank = ({ member, row }: { member: CrewThread; row: CrewRow }) => [
    speaksFirst(member, row, now),
    Math.max(toldAtOf(member, row), reportedAtOf(row)),
    Date.parse(row.attachedAt) || 0,
  ];
  for (const member of crew)
    for (const row of member.rows) {
      const current = best.get(row.task.id);
      if (current === undefined || isAbove(rank({ member, row }), rank(current)))
        best.set(row.task.id, { member, row });
    }
  return new Map(
    [...best].map(([key, { member, row }]) => {
      const reportedAt = lastReportAt(member);
      const since = Math.max(toldAtOf(member, row), reportedAt ?? 0);
      return [
        key,
        {
          threadId: member.thread.id,
          role: member.role === null ? null : ROLE_SPECS[member.role].label,
          state: stateOnTask(member, row, now),
          since: since === 0 ? null : since,
          reportedAt,
        },
      ];
    }),
  );
}

/** Whether a thread whose turn ended has yet to report and still runs something, such as its tests. */
const worksInBackground = (member: CrewThread, row: CrewRow, now: number): boolean =>
  (member.crewRole?.reportDueSince ?? 0) > reportedAtOf(row) &&
  crewState(member, now) === "waiting";

/** Whether `a` ranks above `b`, by the first number that differs. */
function isAbove(a: readonly number[], b: readonly number[]): boolean {
  const at = a.findIndex((value, index) => value !== b[index]);
  return at !== -1 && a[at]! > b[at]!;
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
export const driveFiles = Effect.fnUntraced(function* (
  deps: CommandDeps,
  primaryHost: Work<string | null>,
  captainId: string,
): Effect.fn.Return<DriveListing, Error> {
  const valid = yield* validDriveDir(deps, captainId);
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
  const hostId = yield* primaryHost;
  return {
    total: listed.length,
    truncated,
    files,
    folder: hostId === null ? null : { hostId, path: dir },
  };
});

/**
 * The Captain's Drive folder and its real path, when it is a real folder inside
 * the storage root (not a symlink). Anything else reads as no Drive.
 */
const validDriveDir = Effect.fnUntraced(function* (
  deps: CommandDeps,
  captainId: string,
): Effect.fn.Return<{ dir: string; real: string } | null, Error> {
  const root = yield* call(() => ensureStorageRoot(deps));
  const dir = root === null ? null : deps.registry.driveDir(captainId);
  if (root === null || dir === null) return null;
  try {
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return null;
    const real = realpathSync(dir);
    return isInside(realpathSync(root), real) ? { dir, real } : null;
  } catch {
    return null;
  }
});

/** The bb server's machine, where every Drive lives: read once, again after a failure. */
export function createPrimaryHost(deps: Pick<CommandDeps, "bb">): Work<string | null> {
  const fresh = () => readOnce(call(() => deps.bb.sdk.system.config()));
  let config = fresh();
  return Effect.suspend(() => config).pipe(
    Effect.map(({ primaryHostId }) => primaryHostId),
    Effect.catch(() =>
      Effect.sync(() => {
        config = fresh();
        return null;
      }),
    ),
  );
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

export const driveSignature = Effect.fnUntraced(function* (
  deps: CommandDeps,
  captainId: string,
): Effect.fn.Return<string, Error> {
  const valid = yield* validDriveDir(deps, captainId);
  return valid === null ? NO_DRIVE : walkDrive(valid.real).signature;
});

/** How often a watched Drive is scanned for changes. */
const DRIVE_SCAN_MS = 5_000;

/** Scan a Drive on and on, and say when it differs from the baseline the last scan left. */
export const watchDrive = Effect.fnUntraced(function* (options: {
  scan: Work<string>;
  baseline: () => string | undefined;
  setBaseline: (signature: string | null) => void;
  onChange: () => void;
  scanMs?: number;
}): Effect.fn.Return<never> {
  const { baseline, setBaseline, onChange } = options;
  const scan = options.scan.pipe(
    orFail,
    Effect.orElseSucceed(() => null),
  );
  const first = yield* scan;
  if (first !== null) setBaseline(first);
  const rescan = Effect.map(scan, (now) => {
    if (now === null || now === baseline()) return;
    setBaseline(now);
    onChange();
  });
  return yield* Effect.sleep(options.scanMs ?? DRIVE_SCAN_MS).pipe(
    Effect.andThen(rescan),
    Effect.forever,
    Effect.ensuring(Effect.sync(() => setBaseline(null))),
  );
});
