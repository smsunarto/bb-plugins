/**
 * Which checkouts the server is looking at, and telling it when one changes.
 * Ported from `plugins/gitbutler/src/host/repository-state.ts`, with a
 * second watch on each checkout's working tree.
 *
 * A `workspace` read (or `renewWatch`) is the server's interest. It keeps
 * the checkout watched for WATCH_LEASE_MS, and the next read renews it. Two
 * watches serve it: the repository's shared Git directory (refs, HEAD, the
 * index, GitButler's state), and the checkout's working tree, whose changes
 * count only for files git does not ignore. When either changes, the host
 * says so once with `checkoutChanged`, naming the checkout as the server did.
 *
 * Reading writes too: `git status` can refresh the index and `but` keeps its
 * own database. Those writes, by the host's own processes, are never a
 * change, or a read would wake the server to read again. A write of ours
 * says so itself, through {@link changed}.
 */
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import type {
  ExperimentalHostRpcContext,
  ExperimentalHostWatchEvent,
  ExperimentalHostWatchSubscription,
} from "@get-bb/plugin-sdk/host";
import { WATCH_LEASE_MS, type sourceControlHostSignals } from "../contract/host.ts";
import { runGitCommand } from "./cli.ts";
import { forget } from "./memo.ts";
import { runLimited } from "./pool.ts";

type Signals = typeof sourceControlHostSignals;
type WatchContext = Pick<
  ExperimentalHostRpcContext<Signals>,
  "experimental_watch" | "experimental_emitSignal"
>;

/**
 * Git's own churn, which never changes what a read shows: objects arrive
 * before the ref that names them, and reflogs after it.
 */
const IGNORED = ["objects", "logs", "lfs", "hooks", "rr-cache", "modules", "worktrees/*/logs"];
/** A burst of writes, such as a rebase or a save-all, is one change. */
const DEBOUNCE_MS = 300;
const MAX_WAIT_MS = 3_000;
const MAX_REF_DIRECTORIES = 4_096;
const REF_DIR_CONCURRENCY = 16;
/** Ignored directories handed to the native watcher, so it never descends into them. */
const MAX_IGNORED_DIRECTORIES = 1_000;
/** Most paths one working-tree event is checked against `git check-ignore` for. */
const MAX_CHECKED_PATHS = 1_000;
const MAX_SIGNAL_PATHS = 1_000;
/** How long resolved realpaths are cached before re-checking symlink targets. */
const REALPATH_TTL_MS = 30_000;
/** Cooldown before retrying a failed/timed-out `treeIgnores` scan for the same checkout. */
const TREE_IGNORE_RETRY_MS = 60_000;
/**
 * Build output and dependency directories at the top of a working tree,
 * which the watcher skips even before git says they are ignored, unless git
 * tracks files in them.
 */
const BUILD_DIRECTORIES = [
  "dist",
  "target",
  "node_modules",
  ".next",
  ".turbo",
  "build",
  "Library",
  "Temp",
  "Obj",
  "Logs",
  "Builds",
  ".venv",
  ".build",
  "DerivedData",
];
/** How long disposal waits for one watch to stop, so a stuck one cannot hold the host. */
const DISPOSE_TIMEOUT_MS = 5_000;

/** Each key is a path's state. Shared keys are bare; a checkout's own are `name\0file`. */
type Snapshot = Map<string, string>;

/** A checkout being looked at, by the name the server gave it. */
type Viewer = { real: string; gitDir: string; until: number };

type Watch = {
  subscription: Promise<ExperimentalHostWatchSubscription>;
  viewers: Map<string, Viewer>;
  seen: Snapshot;
  /** Checks run one at a time, so an event never compares against half a baseline. */
  queue: Promise<void>;
  /** A queued, not yet started, check so bursts coalesce into one follow-up snapshot. */
  checking: Promise<void> | null;
  /** A queued, not yet started, taking of our own processes' writes as seen. */
  absorbing: Promise<void> | null;
  timer: ReturnType<typeof setTimeout> | null;
  context: WatchContext;
};

/** One checkout's working tree, shared by every name that reaches it. */
type Tree = {
  subscription: Promise<ExperimentalHostWatchSubscription>;
  queue: Promise<void>;
  pendingRescan: boolean;
  pendingPaths: Set<string>;
  flushing: Promise<void> | null;
  context: WatchContext;
  /** The `ignoredPaths` the live subscription was started with. */
  ignored: readonly string[];
};

const watches = new Map<string, Watch>();
const trees = new Map<string, Tree>();
const treeIgnoreRetryAfter = new Map<string, number>();
const backgroundWatches = new Set<Promise<void>>();

/**
 * Written by reads as well as writes: `git status` refreshes the index and
 * `but` keeps its own database. What our own processes write here is taken
 * as the new baseline, so it never wakes the server that asked for it.
 */
function volatile(key: string): boolean {
  return key.endsWith("\0index") || key.startsWith(`gitbutler${sep}`);
}

/**
 * Where our own `git` and `but` processes run, by working directory and by
 * shared `commonDir`. One stays here after it exits until its writes are
 * taken as seen, so an event they cause always finds it.
 */
const ours = new Map<string, number>();
const oursCommonDirs = new Map<string, number>();
const realPaths = new Map<string, { value: Promise<string | null>; at: number }>();
const commonDirs = new Map<string, string>();

/** Records a checkout/working-directory's `commonDir` for scoped process and memo tracking. */
export function rememberCommonDir(path: string, commonDir: string): void {
  if (commonDirs.size >= 2_048) commonDirs.clear();
  commonDirs.set(path, commonDir);
}

/** Returns the last known `commonDir` for `path`, if any. */
export function knownCommonDir(path: string): string | undefined {
  return commonDirs.get(path);
}

/**
 * `cwd`'s real path, or null when it cannot be resolved. Only answers are
 * kept (with a short TTL so repointed symlinks refresh): a failure, such as
 * a directory not created yet or briefly missing, is asked again next time.
 */
export function realPathOf(cwd: string): Promise<string | null> {
  const now = Date.now();
  const known = realPaths.get(cwd);
  if (known && now - known.at < REALPATH_TTL_MS) return known.value;
  if (realPaths.size >= 2_048) realPaths.clear();
  const found: Promise<string | null> = realpath(cwd).catch(() => {
    if (realPaths.get(cwd)?.value === found) realPaths.delete(cwd);
    return null;
  });
  realPaths.set(cwd, { value: found, at: now });
  return found;
}

function stripDarwinPrivate(path: string, platform: NodeJS.Platform): string {
  return platform === "darwin" ? path.replace(/^\/private(?=\/)/, "") : path;
}

function normalizeForCompare(path: string, platform: NodeJS.Platform): string {
  const stripped = stripDarwinPrivate(path, platform);
  return platform === "darwin" ? stripped.toLowerCase() : stripped;
}

export function inside(
  root: string,
  path: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const normRoot = normalizeForCompare(root, platform);
  const normPath = normalizeForCompare(path, platform);
  return normPath === normRoot || normPath.startsWith(`${normRoot}${sep}`);
}

/** The viewed checkouts a process in `path` runs in. */
function viewersAt(watch: Watch, path: string): string[] {
  return [...watch.viewers].filter(([, viewer]) => inside(viewer.real, path)).map(([name]) => name);
}

/** The viewed checkouts one of our processes runs in, and whether shared repo state is busy. */
async function busyState(
  commonDir: string,
  watch: Watch,
): Promise<{ viewers: Set<string>; shared: boolean }> {
  const paths = await Promise.all([...ours.keys()].map(realPathOf));
  const viewers = new Set<string>();
  let shared = (oursCommonDirs.get(commonDir) ?? 0) > 0;
  for (const path of paths) {
    if (path === null) continue;
    for (const name of viewersAt(watch, path)) viewers.add(name);
    if (!shared && (knownCommonDir(path) === commonDir || inside(commonDir, path))) {
      shared = true;
    }
  }
  if (viewers.size > 0) shared = true;
  return { viewers, shared };
}

/**
 * Marks a `git` or `but` process of ours running in `cwd`. The returned
 * function, called once it exits, takes what it wrote as seen.
 */
export function ownProcess(cwd: string, commonDir?: string): () => Promise<void> {
  ours.set(cwd, (ours.get(cwd) ?? 0) + 1);
  const trackedCommon = commonDir ?? knownCommonDir(cwd);
  if (trackedCommon !== undefined) {
    oursCommonDirs.set(trackedCommon, (oursCommonDirs.get(trackedCommon) ?? 0) + 1);
  }
  return async () => {
    try {
      const path = await realPathOf(cwd);
      const effectiveCommon =
        trackedCommon ?? knownCommonDir(cwd) ?? (path !== null ? knownCommonDir(path) : undefined);
      const settling: Promise<void>[] = [];
      for (const [dir, watch] of watches) {
        const matchesCommon = effectiveCommon !== undefined && dir === effectiveCommon;
        const matchesPath =
          path !== null && (viewersAt(watch, path).length > 0 || inside(dir, path));
        if (matchesCommon || matchesPath) settling.push(absorb(dir, watch));
      }
      await Promise.all(settling);
    } finally {
      const left = (ours.get(cwd) ?? 1) - 1;
      if (left > 0) ours.set(cwd, left);
      else ours.delete(cwd);
      if (trackedCommon !== undefined) {
        const commonLeft = (oursCommonDirs.get(trackedCommon) ?? 1) - 1;
        if (commonLeft > 0) oursCommonDirs.set(trackedCommon, commonLeft);
        else oursCommonDirs.delete(trackedCommon);
      }
    }
  };
}

/** Takes the volatile files as they are now as seen. Queued calls share one look. */
function absorb(commonDir: string, watch: Watch): Promise<void> {
  watch.absorbing ??= enqueue(watch, async () => {
    watch.absorbing = null;
    // A watch with no baseline yet takes everything from the read that armed it.
    if (watch.seen.size === 0) return;
    for (const [key, value] of await volatileFiles(commonDir, watch.viewers)) {
      watch.seen.set(key, value);
    }
  });
  return watch.absorbing;
}

async function fileState(path: string): Promise<string> {
  try {
    const found = await stat(path);
    return `${found.mtimeMs}:${found.size}:${found.ino}`;
  } catch {
    return "-";
  }
}

/** Every directory under refs/, by mtime: Git renames each ref into place, which touches its directory. */
async function refDirectories(commonDir: string, into: Snapshot): Promise<void> {
  let level = [join(commonDir, "refs")];
  let seen = 0;
  while (level.length > 0 && seen < MAX_REF_DIRECTORIES) {
    const batch = level.slice(0, MAX_REF_DIRECTORIES - seen);
    seen += batch.length;
    const next: string[] = [];
    await runLimited(batch, REF_DIR_CONCURRENCY, async (directory) => {
      const [state, entries] = await Promise.all([
        fileState(directory),
        readdir(directory, { withFileTypes: true }).catch(() => []),
      ]);
      into.set(relative(commonDir, directory), state);
      for (const entry of entries) {
        if (entry.isDirectory()) next.push(join(directory, entry.name));
      }
    });
    level = next;
  }
}

/** The {@link volatile} files alone: what reads write. */
async function volatileFiles(
  commonDir: string,
  viewers: Watch["viewers"],
  state: Snapshot = new Map(),
): Promise<Snapshot> {
  const gitbutler = join(commonDir, "gitbutler");
  const names = (await readdir(gitbutler).catch(() => [])).filter(
    // SQLite readers write the -shm index, and lock files come and go.
    (name) => !name.endsWith("-shm") && !name.endsWith(".lock"),
  );
  const viewerEntries = [...viewers];
  const [gbStates, indexStates] = await Promise.all([
    Promise.all(names.map((name) => fileState(join(gitbutler, name)))),
    Promise.all(viewerEntries.map(([, { gitDir }]) => fileState(join(gitDir, "index")))),
  ]);
  for (let i = 0; i < names.length; i++) {
    state.set(join("gitbutler", names[i]!), gbStates[i]!);
  }
  for (let i = 0; i < viewerEntries.length; i++) {
    state.set(`${viewerEntries[i]![0]}\0index`, indexStates[i]!);
  }
  return state;
}

async function snapshot(commonDir: string, viewers: Watch["viewers"]): Promise<Snapshot> {
  const state: Snapshot = new Map();
  const topFiles = ["packed-refs", "FETCH_HEAD", join("reftable", "tables.list")];
  const viewerEntries = [...viewers];
  const [, topStates, heads] = await Promise.all([
    refDirectories(commonDir, state),
    Promise.all(topFiles.map((name) => fileState(join(commonDir, name)))),
    Promise.all(
      viewerEntries.map(([, { gitDir }]) =>
        readFile(join(gitDir, "HEAD"), "utf8").catch(() => "-"),
      ),
    ),
    volatileFiles(commonDir, viewers, state),
  ]);
  for (let i = 0; i < topFiles.length; i++) state.set(topFiles[i]!, topStates[i]!);
  for (let i = 0; i < viewerEntries.length; i++) {
    state.set(`${viewerEntries[i]![0]}\0HEAD`, heads[i]!.trim());
  }
  return state;
}

function enqueue(watch: { queue: Promise<void> }, task: () => Promise<void>): Promise<void> {
  watch.queue = watch.queue.then(task).catch(() => undefined);
  return watch.queue;
}

/** Stops a subscription, settling once it has stopped or DISPOSE_TIMEOUT_MS passed. */
function dispose(subscription: Promise<ExperimentalHostWatchSubscription>): Promise<void> {
  const stopped = subscription.then((live) => live.dispose()).catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, DISPOSE_TIMEOUT_MS);
    timer.unref?.();
  });
  return Promise.race([stopped, bound]).finally(() => clearTimeout(timer));
}

/** Forgets a watch and stops its subscription, leaving its working trees to the caller. */
function halt(commonDir: string, watch: Watch): Promise<void> {
  if (watches.get(commonDir) !== watch) return Promise.resolve();
  watches.delete(commonDir);
  if (watch.timer) clearTimeout(watch.timer);
  for (const name of watch.viewers.keys()) realPaths.delete(name);
  return dispose(watch.subscription);
}

function stop(commonDir: string, watch: Watch): void {
  if (watches.get(commonDir) !== watch) return;
  void halt(commonDir, watch);
  pruneTrees();
}

function stopTree(real: string, tree: Tree): Promise<void> {
  if (trees.get(real) !== tree) return Promise.resolve();
  trees.delete(real);
  treeIgnoreRetryAfter.delete(real);
  return dispose(tree.subscription);
}

/** Working trees no live viewer reaches any more. */
function pruneTrees(): void {
  const wanted = new Set(
    [...watches.values()].flatMap((watch) => [...watch.viewers.values()].map((v) => v.real)),
  );
  for (const [real, tree] of trees) if (!wanted.has(real)) void stopTree(real, tree);
}

/** Drops the viewers whose lease ran out, and the watch with the last of them. */
function expire(commonDir: string, watch: Watch, now = Date.now()): void {
  for (const [name, viewer] of watch.viewers) {
    if (viewer.until <= now) watch.viewers.delete(name);
  }
  if (watch.viewers.size === 0) return stop(commonDir, watch);
  pruneTrees();
  const next = Math.min(...[...watch.viewers.values()].map((viewer) => viewer.until));
  if (watch.timer) clearTimeout(watch.timer);
  watch.timer = setTimeout(() => expire(commonDir, watch), Math.max(0, next - now));
  watch.timer.unref?.();
}

async function emit(
  context: WatchContext,
  names: readonly string[],
  commonDir?: string,
): Promise<void> {
  if (names.length === 0) return;
  forget(commonDir);
  await context.experimental_emitSignal("checkoutChanged", {
    paths: [...new Set(names)].slice(0, MAX_SIGNAL_PATHS),
  });
}

/** Compares the repository with the last baseline, and names the viewed checkouts it changed. */
async function check(commonDir: string, watch: Watch): Promise<void> {
  const now = await snapshot(commonDir, watch.viewers);
  // First event arrived before keepWatching's initial baseline completed: establish it silently.
  if (watch.seen.size === 0) {
    watch.seen = now;
    return;
  }
  const busy = await busyState(commonDir, watch);
  const touched = new Set<string>();
  let shared = false;
  for (const [key, value] of now) {
    if (watch.seen.get(key) === value) continue;
    const owner = key.split("\0");
    // Our own process wrote it: the baseline takes it below.
    if (volatile(key) && (owner.length === 2 ? busy.viewers.has(owner[0]!) : busy.shared)) continue;
    // A checkout first seen here is a viewer whose own read has not yet taken its baseline.
    if (owner.length === 2 && watch.seen.has(key)) touched.add(owner[0]!);
    else if (owner.length !== 2) shared = true;
  }
  watch.seen = now;
  await emit(watch.context, shared ? [...watch.viewers.keys()] : [...touched], commonDir);
}

/** Coalesces burst watch events so at most one follow-up snapshot waits in `watch.queue`. */
function scheduleCheck(commonDir: string, watch: Watch): Promise<void> {
  watch.checking ??= enqueue(watch, async () => {
    watch.checking = null;
    if (watches.get(commonDir) !== watch) return;
    await check(commonDir, watch);
  });
  return watch.checking;
}

/**
 * A write of ours changed `commonDir`. Its processes' writes are never a
 * change on their own, so it tells the server about every checkout of the
 * repository it watches, and `also`, the checkout the write named.
 */
export function changed(commonDir: string, context: WatchContext, also: string): Promise<void> {
  const watch = watches.get(commonDir);
  if (!watch) return emit(context, [also], commonDir);
  return enqueue(watch, async () => {
    watch.seen = await snapshot(commonDir, watch.viewers);
    await emit(context, [also, ...watch.viewers.keys()], commonDir);
  });
}

function listen(commonDir: string, watch: Watch) {
  return (event: ExperimentalHostWatchEvent) => {
    if (watches.get(commonDir) !== watch) return;
    // A broken watch goes, and the next read arms a new one.
    if (event.kind === "watch-error") return stop(commonDir, watch);
    // A rescan means events were dropped, which the snapshot does not need.
    return scheduleCheck(commonDir, watch);
  };
}

/** The names of live viewers whose checkout is the working tree at `real`, and its commonDir. */
function targetAt(real: string): { names: string[]; commonDir: string | undefined } {
  const now = Date.now();
  const names: string[] = [];
  let commonDir: string | undefined;
  for (const [dir, watch] of watches) {
    for (const [name, viewer] of watch.viewers) {
      if (viewer.real === real && viewer.until > now) {
        names.push(name);
        commonDir ??= dir;
      }
    }
  }
  return { names, commonDir };
}

function relativeToRoot(root: string, target: string, platform: NodeJS.Platform): string {
  if (platform !== "darwin") return relative(root, target);
  const cleanRoot = stripDarwinPrivate(root, platform).replace(/\/+$/, "");
  const cleanTarget = stripDarwinPrivate(target, platform);
  const lowerRoot = cleanRoot.toLowerCase();
  const lowerTarget = cleanTarget.toLowerCase();
  if (lowerTarget === lowerRoot) return "";
  if (lowerTarget.startsWith(`${lowerRoot}/`)) return cleanTarget.slice(cleanRoot.length + 1);
  return relative(cleanRoot, cleanTarget);
}

/** Changed paths as the tree's own relative paths, without the Git directory's. */
export function treePaths(
  real: string,
  event: Extract<ExperimentalHostWatchEvent, { kind: "changed" }>,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const paths = new Set<string>();
  for (const change of event.changes) {
    const path = isAbsolute(change.path)
      ? relativeToRoot(real, change.path, platform)
      : change.path;
    const slashed = path.split(sep).join("/");
    if (slashed === "" || slashed.startsWith("../") || slashed === "..") continue;
    if (slashed === ".git" || slashed.startsWith(".git/")) continue;
    paths.add(slashed);
  }
  return [...paths].slice(0, MAX_CHECKED_PATHS);
}

/** Which of `paths` git ignores. Any failure counts none as ignored, so a change still says so. */
async function ignoredOf(
  real: string,
  paths: readonly string[],
  signal: AbortSignal,
): Promise<Set<string>> {
  const result = await runGitCommand(real, ["check-ignore", "-z", "--stdin"], signal, {
    input: `${paths.join("\0")}\0`,
    own: false,
  }).catch(() => null);
  if (result?.code !== 0) return new Set();
  return new Set(result.stdout.split("\0").filter((path) => path !== ""));
}

function pathDepth(path: string): number {
  let depth = 0;
  for (let i = 0; i < path.length; i++) {
    if (path.charCodeAt(i) === 47) depth += 1;
  }
  return depth;
}

/** Ignored directories at the top of the tree, shallowest first, or null on failure/timeout. */
async function ignoredDirectories(real: string, signal: AbortSignal): Promise<string[] | null> {
  const result = await runGitCommand(
    real,
    ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"],
    signal,
    { own: false },
  ).catch(() => null);
  if (result?.code !== 0) return null;
  return result.stdout
    .split("\0")
    .filter((entry) => entry.endsWith("/"))
    .map((entry) => entry.slice(0, -1))
    .sort((a, b) => pathDepth(a) - pathDepth(b) || (a < b ? -1 : a > b ? 1 : 0))
    .slice(0, MAX_IGNORED_DIRECTORIES);
}

/** The {@link BUILD_DIRECTORIES} git tracks files in, or null when git cannot say. */
async function trackedBuildDirectories(
  real: string,
  signal: AbortSignal,
): Promise<Set<string> | null> {
  const result = await runGitCommand(
    real,
    ["ls-files", "-z", "--", ...BUILD_DIRECTORIES.map((name) => `:(top,literal)${name}`)],
    signal,
    { own: false },
  ).catch(() => null);
  if (result?.code !== 0) return null;
  return new Set(result.stdout.split("\0").map((path) => path.split("/")[0]!));
}

/** What the working-tree watch skips: the Git directory, build output, and ignored directories. Null on scan failure. */
export async function treeIgnores(real: string, signal: AbortSignal): Promise<string[] | null> {
  const [ignored, tracked] = await Promise.all([
    ignoredDirectories(real, signal),
    trackedBuildDirectories(real, signal),
  ]);
  // Without git's ignored directories, a recursive watch could descend into huge trees like Library/.
  if (ignored === null) return null;
  // Without knowing what git tracks, skipping build directories could hide a real edit.
  const builds = tracked === null ? [] : BUILD_DIRECTORIES.filter((name) => !tracked.has(name));
  // A linked worktree's `.git` is a file naming its Git directory; the main one's is the directory.
  return [...new Set([".git", ...builds, ...ignored])];
}

function subscribeTree(real: string, tree: Tree): Promise<ExperimentalHostWatchSubscription> {
  return tree.context.experimental_watch(
    {
      rootPath: real,
      ignoredPaths: tree.ignored,
      debounceMs: DEBOUNCE_MS,
      maxWaitMs: MAX_WAIT_MS,
    },
    listenTree(real, tree),
  );
}

/**
 * A rescan means the watcher lost track, often because directories came or
 * went. Ignored directories are read again, and the watch restarts when they
 * changed, so a new build directory stops costing the watcher.
 */
async function refreshIgnores(real: string, tree: Tree): Promise<void> {
  const ignored = await treeIgnores(real, AbortSignal.timeout(10_000));
  if (ignored === null || trees.get(real) !== tree) return;
  if (
    ignored.length === tree.ignored.length &&
    ignored.every((path, i) => tree.ignored[i] === path)
  )
    return;
  const previous = tree.subscription;
  tree.ignored = ignored;
  try {
    tree.subscription = subscribeTree(real, tree);
  } catch {
    tree.subscription = previous;
    return void stopTree(real, tree);
  }
  const next = tree.subscription;
  next.catch(() => {
    if (tree.subscription === next) void stopTree(real, tree);
  });
  void dispose(previous);
}

/** Coalesces burst working-tree events so pending paths are checked together in one pass. */
function flushTree(real: string, tree: Tree): Promise<void> {
  tree.flushing ??= enqueue(tree, async () => {
    tree.flushing = null;
    if (trees.get(real) !== tree) return;
    const rescan = tree.pendingRescan;
    const paths = [...tree.pendingPaths].slice(0, MAX_CHECKED_PATHS);
    tree.pendingRescan = false;
    tree.pendingPaths.clear();
    if (rescan) {
      await refreshIgnores(real, tree);
      if (trees.get(real) !== tree) return;
      const { names, commonDir } = targetAt(real);
      await emit(tree.context, names, commonDir);
      return;
    }
    if (paths.length === 0) return;
    const ignored = await ignoredOf(real, paths, AbortSignal.timeout(10_000));
    if (trees.get(real) !== tree) return;
    if (paths.every((path) => ignored.has(path))) return;
    const { names, commonDir } = targetAt(real);
    await emit(tree.context, names, commonDir);
  });
  return tree.flushing;
}

function listenTree(real: string, tree: Tree) {
  return (event: ExperimentalHostWatchEvent) => {
    if (trees.get(real) !== tree) return;
    if (event.kind === "watch-error") return void stopTree(real, tree);
    if (event.kind === "rescan-required") {
      tree.pendingRescan = true;
      return flushTree(real, tree);
    }
    const paths = treePaths(real, event);
    if (paths.length === 0) return;
    for (const path of paths) {
      if (tree.pendingPaths.size >= MAX_CHECKED_PATHS) break;
      tree.pendingPaths.add(path);
    }
    return flushTree(real, tree);
  };
}

async function watchTree(real: string, context: WatchContext): Promise<void> {
  if (trees.has(real)) return;
  const retryAt = treeIgnoreRetryAfter.get(real);
  if (retryAt !== undefined && Date.now() < retryAt) return;
  const tree: Tree = {
    subscription: Promise.resolve({ dispose: async () => undefined }),
    queue: Promise.resolve(),
    pendingRescan: false,
    pendingPaths: new Set(),
    flushing: null,
    context,
    ignored: [".git"],
  };
  trees.set(real, tree);
  const ignored = await treeIgnores(real, AbortSignal.timeout(10_000));
  if (trees.get(real) !== tree) return;
  if (ignored === null) {
    // Skip recursive tree watching when ignores failed; rely on .git watch + server poll until retry.
    trees.delete(real);
    treeIgnoreRetryAfter.set(real, Date.now() + TREE_IGNORE_RETRY_MS);
    return;
  }
  treeIgnoreRetryAfter.delete(real);
  tree.ignored = ignored;
  try {
    tree.subscription = subscribeTree(real, tree);
  } catch (error) {
    void stopTree(real, tree);
    throw error;
  }
  const started = tree.subscription;
  started.catch(() => {
    if (tree.subscription === started) void stopTree(real, tree);
  });
}

/** A checkout as the watch needs it: the server's name for it and its directories. */
export type Watched = { name: string; real: string; gitDir: string; commonDir: string };

/**
 * Keeps the checkout watched for WATCH_LEASE_MS more, and takes what the
 * read that just ended may have written as already seen. A watch that
 * cannot start leaves the checkout as it is: the server's poll still reads it.
 */
export async function keepWatching(checkout: Watched, context: WatchContext): Promise<void> {
  const { name, real, gitDir, commonDir } = checkout;
  rememberCommonDir(name, commonDir);
  rememberCommonDir(real, commonDir);
  let watch = watches.get(commonDir);
  if (!watch) {
    const created: Watch = {
      subscription: Promise.resolve({ dispose: async () => undefined }),
      viewers: new Map(),
      seen: new Map(),
      queue: Promise.resolve(),
      checking: null,
      absorbing: null,
      timer: null,
      context,
    };
    watches.set(commonDir, created);
    try {
      created.subscription = context.experimental_watch(
        {
          rootPath: commonDir,
          ignoredPaths: IGNORED,
          debounceMs: DEBOUNCE_MS,
          maxWaitMs: MAX_WAIT_MS,
        },
        listen(commonDir, created),
      );
    } catch (error) {
      stop(commonDir, created);
      throw error;
    }
    created.subscription.catch(() => stop(commonDir, created));
    watch = created;
  }
  const current = watch;
  const known = current.viewers.get(name);
  current.viewers.set(name, { real, gitDir, until: Date.now() + WATCH_LEASE_MS });
  expire(commonDir, current);
  await Promise.all([
    watchTree(real, context),
    enqueue(current, async () => {
      const now = await snapshot(commonDir, current.viewers);
      // A new watch or viewer starts from what is there now. An old one only
      // takes what reads write, so a ref that moved during the read still wakes it.
      const fresh = current.seen.size === 0;
      for (const [key, value] of now) {
        const own = key.startsWith(`${name}\0`);
        if (fresh || volatile(key) || (own && known?.real !== real)) current.seen.set(key, value);
      }
    }),
  ]);
}

/**
 * Ensures the checkout is watched without blocking the caller's critical path:
 * renews synchronously when already watched, otherwise starts watching in the background.
 */
export function watchInBackground(checkout: Watched, context: WatchContext): void {
  const watch = watches.get(checkout.commonDir);
  const viewer = watch?.viewers.get(checkout.name);
  const treeActive =
    trees.has(checkout.real) || (treeIgnoreRetryAfter.get(checkout.real) ?? 0) > Date.now();
  if (
    watch &&
    viewer &&
    viewer.real === checkout.real &&
    viewer.gitDir === checkout.gitDir &&
    treeActive
  ) {
    viewer.until = Date.now() + WATCH_LEASE_MS;
    expire(checkout.commonDir, watch);
    return;
  }
  const started = keepWatching(checkout, context)
    .catch(() => undefined)
    .finally(() => {
      backgroundWatches.delete(started);
    });
  backgroundWatches.add(started);
}

/** Waits for any background watches kicked off by `watchInBackground` to finish arming (for tests). */
export async function flushWatches(): Promise<void> {
  while (backgroundWatches.size > 0) {
    await Promise.allSettled(backgroundWatches);
  }
}

/** Renews the lease of a checkout already watched under `name`; false when none is. */
export function renew(name: string): boolean {
  for (const [commonDir, watch] of watches) {
    const viewer = watch.viewers.get(name);
    if (!viewer) continue;
    viewer.until = Date.now() + WATCH_LEASE_MS;
    expire(commonDir, watch);
    return true;
  }
  return false;
}

/** Stops every watch, for the entry's disposal, settling once each has stopped. */
export async function stopAll(): Promise<void> {
  const stopping: Promise<void>[] = [];
  for (const [commonDir, watch] of watches) stopping.push(halt(commonDir, watch));
  for (const [real, tree] of trees) stopping.push(stopTree(real, tree));
  realPaths.clear();
  commonDirs.clear();
  treeIgnoreRetryAfter.clear();
  await Promise.allSettled(stopping);
}
