// Reads the reply's own thread's state for Changes, Commits and Threads,
// through the SDK only (never git): the checkout through Source Control's
// reads (checkout.ts), everything else from BB. Every call acts for one
// thread id: Changes and Commits read that thread's environment. Threads
// reads threads in any project: a parent often spawns its workers in other
// projects, and BB gives every client of this server every project's threads
// (the CLI and BB's own sidebar included), so a project fence would hide
// nothing. A thread in another project carries that project's name, for a
// label. Deleted threads are "not found"; the subthread list leaves out
// hidden ones as BB's list does. Environments has its own source
// (environments.ts), scoped to the thread's project.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  matchesPathFilter,
  RUNNING,
  MAX_COMMITS,
  THREAD_ID,
  type ChangedFile,
  type ChangesResult,
  type ChangesScope,
  type ChangesTarget,
  type ChangesView,
  type CommitsResult,
  type FilePatch,
  type PatchesResult,
  type ProjectFailure,
  type ProjectRequest,
  type ProjectResult,
  type ThreadDisplayStatus,
  type ThreadInfo,
  type ThreadsResult,
  type ThreadsView,
} from "../../core/components/project/project";
import {
  lastMessage,
  pendingAsk,
  workersByParent,
  type LastMessage,
} from "../../core/components/project/thread-activity";
import {
  isSettingUp,
  SETTING_UP,
  workEnvironment,
} from "../../core/components/project/work-environment";
import type { EnvironmentsSource } from "./environments";
import { mapLimit } from "../../core/kit/map-limit";
import type { PluginsSource } from "./plugins";
import {
  checkoutFiles,
  checkoutPatches,
  checkoutStatus,
  PATCH_BATCH,
  type CheckoutFile,
  type CheckoutHead,
  type CheckoutProblem,
  type CheckoutTarget,
} from "./checkout";
import { LruMap, THREAD_CACHE } from "../../core/kit/lru";
import {
  bytes,
  createSnapshots,
  fitChanges,
  PATCH_BYTES,
  SNAPSHOT_BYTES,
  snapshotKey,
  type SnapshotStorage,
} from "./snapshots";

/** Keep what is shown in this reply block (`blockKey`), or replace what was kept (`refresh`). */
export interface Keep {
  readonly blockKey: string;
  readonly refresh: boolean;
}

export interface ProjectSource {
  changes(
    threadId: string,
    target: ChangesTarget,
    paths: readonly string[] | null,
    keep: Keep | null,
  ): Promise<ChangesResult>;
  /** Patches of changed files Changes didn't get inline. */
  patches(
    threadId: string,
    target: ChangesTarget,
    paths: readonly string[],
  ): Promise<PatchesResult>;
  commits(threadId: string, keep: Keep | null): Promise<CommitsResult>;
  threads(threadId: string, ids: readonly string[] | null): Promise<ThreadsResult>;
}

/** Answers the markdown fallback's reads for one thread, live (markdown renderings keep nothing). */
export function projectReader(
  source: ProjectSource,
  environments: EnvironmentsSource,
  plugins: PluginsSource,
  threadId: string,
): (request: ProjectRequest) => Promise<ProjectResult> {
  return (request) => {
    switch (request.kind) {
      case "changes":
        return source.changes(threadId, request.target, request.paths, null);
      case "commits":
        return source.commits(threadId, null);
      case "threads":
        return source.threads(threadId, request.ids);
      case "environments":
        return environments.environments(threadId, true);
      case "plugins":
        return plugins.plugins(request.ids);
    }
  };
}

/** Most subthreads a Threads list reads. */
export const MAX_SUBTHREADS = 200;

/** Most on-demand patches a snapshot asks BB for. */
const MAX_SNAPSHOT_PATCH_FILES = 200;

/** How long provider names and thread models are reused before asking BB again. */
const CACHE_MS = 60_000;

/** Most threads read at once: a long list otherwise opens hundreds of reads in one go. */
const THREAD_CONCURRENCY = 8;
/** threads.list accepts at most 200 explicit IDs. */
const THREAD_ID_BATCH = 200;

/** Most threads whose latest message is kept between reads. */
const MESSAGE_CACHE = 500;

type Sdk = BbPluginApi["sdk"];

function failure(reason: ProjectFailure["reason"], message: string): ProjectFailure {
  return { ok: false, reason, message };
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** Why Source Control couldn't read the checkout, as a failure. */
export function problemFailure(problem: CheckoutProblem): ProjectFailure {
  switch (problem.kind) {
    case "host-offline":
      return failure("unavailable", `${problem.host ?? "The checkout's machine"} is offline`);
    case "moved":
      return failure("no-environment", problem.detail ?? "This thread has no checkout");
    case "tool-missing":
      return failure(
        "unavailable",
        `git isn't installed on ${problem.host ?? "the checkout's machine"}`,
      );
    default:
      return failure("unavailable", problem.detail ?? "Source Control couldn't read the checkout");
  }
}

/** A path for diffPatch: repository-relative, never absolute or climbing out. */
export function isRepositoryPath(path: string): boolean {
  return (
    path !== "" &&
    path.length <= 1024 &&
    !path.startsWith("/") &&
    !path.split("/").includes("..") &&
    !path.includes("\0")
  );
}

/** Changed lines past which a file's diff isn't shown as text. */
export const TOO_LARGE_LINES = 20_000;

/** A `checkoutFiles` entry as Changes shows it. */
export function changedFile(file: CheckoutFile, inline: boolean): ChangedFile {
  return {
    path: file.path,
    previousPath: file.previousPath,
    kind: file.kind,
    additions: file.additions,
    deletions: file.deletions,
    untracked: file.untracked,
    diff: file.binary
      ? "binary"
      : inline
        ? "inline"
        : file.additions + file.deletions > TOO_LARGE_LINES
          ? "too-large"
          : "on-demand",
  };
}

type EnvironmentRecord = Awaited<ReturnType<Sdk["environments"]["get"]>>;

/**
 * The thread's environment (a harness thread's first ready work environment),
 * or why there is none. A work environment comes back already read.
 */
async function threadEnvironment(
  sdk: Sdk,
  threadId: string,
): Promise<
  | {
      readonly ok: true;
      readonly environmentId: string;
      readonly environment: EnvironmentRecord | null;
    }
  | ProjectFailure
> {
  if (!THREAD_ID.test(threadId)) return failure("invalid", `"${threadId}" is not a thread id`);
  let thread;
  try {
    thread = await sdk.threads.get({ threadId });
  } catch {
    return failure("not-found", "BB has no such thread");
  }
  if (thread.deletedAt !== null) return failure("not-found", "This thread was deleted");
  if (thread.environmentId !== null)
    return { ok: true, environmentId: thread.environmentId, environment: null };
  // A bb harness thread has none of its own: it works in the ones it made or had attached.
  const working = await workEnvironment(sdk, thread);
  if (working.status === "failed")
    return failure(
      "unavailable",
      `BB couldn't read the environment this thread works in: ${working.message}`,
    );
  if (working.status === "pending") return failure("pending", `${SETTING_UP}.`);
  if (working.status === "none") return failure("no-environment", "This thread has no environment");
  return { ok: true, environmentId: working.environment.id, environment: working.environment };
}

/**
 * The checkout's status measured against its merge-base branch (the
 * environment's own, else the default branch). `known` is the environment
 * when the caller already read it.
 */
async function workspaceStatus(sdk: Sdk, environmentId: string, known: EnvironmentRecord | null) {
  const environment = known ?? (await sdk.environments.get({ environmentId }));
  // Until it is ready, bb doesn't say yet whether it is a git checkout.
  if (isSettingUp(environment.status)) return failure("pending", `${SETTING_UP}.`);
  if (!environment.isGitRepo)
    return failure("not-git", "This thread's environment isn't a git checkout");
  const answer = await checkoutStatus(
    sdk,
    environmentId,
    environment.mergeBaseBranch ?? environment.defaultBranch,
  );
  if (!answer.ok) return problemFailure(answer.problem);
  const workspace = answer.value;
  if (workspace.state === "missing")
    return failure("unavailable", "This thread's workspace folder is gone");
  if (workspace.state === "not-git")
    return failure("not-git", "This thread's environment isn't a git checkout");
  if (workspace.base === null)
    return failure("unavailable", "This checkout has no default branch to compare with");
  return { ok: true as const, base: workspace.base, workspace };
}

/** The branch checked out, or null for a detached HEAD. */
export function branchOf(head: CheckoutHead): string | null {
  return head.kind === "detached" ? null : head.name;
}

/** What Source Control is asked for, and how the header names it. */
export function diffQuery(
  target: ChangesTarget,
  head: CheckoutHead,
  base: string,
  commits: readonly { readonly sha: string; readonly subject: string }[],
): { query: CheckoutTarget; scope: ChangesScope } {
  if (target.kind === "commit") {
    const commit = commits.find((candidate) => candidate.sha.startsWith(target.sha)) ?? null;
    return {
      query: { kind: "commit", sha: target.sha },
      scope: { kind: "commit", sha: commit?.sha ?? target.sha, subject: commit?.subject ?? null },
    };
  }
  const branch = branchOf(head);
  if (target.kind === "uncommitted" || head.kind === "unborn") {
    return {
      query: { kind: "uncommitted" },
      scope: { kind: "uncommitted", branch, unborn: head.kind === "unborn" },
    };
  }
  const short = head.kind === "detached" ? head.sha.slice(0, 7) : null;
  // On the base branch itself the branch's work is its uncommitted work.
  const onBase = branch === base;
  return {
    query: onBase ? { kind: "uncommitted" } : { kind: "branch", base },
    scope: { kind: "branch", branch, head: short, base, onBase },
  };
}

export function createProjectSource(
  bb: BbPluginApi,
  storage: SnapshotStorage = bb.storage.kv,
): ProjectSource {
  const sdk = bb.sdk;
  const snapshots = createSnapshots(storage);

  /** The diff query for a thread's target, with the environment it runs in. */
  async function resolveDiff(threadId: string, target: ChangesTarget) {
    const environment = await threadEnvironment(sdk, threadId);
    if (!environment.ok) return environment;
    const status = await workspaceStatus(sdk, environment.environmentId, environment.environment);
    if (!status.ok) return status;
    const { workspace, base } = status;
    const resolved = diffQuery(target, workspace.head, base, workspace.mergeBase?.commits ?? []);
    return { ok: true as const, environmentId: environment.environmentId, ...resolved };
  }

  /** On-demand patches for a snapshot, in file order, while they fit in `room` bytes. */
  async function snapshotPatches(
    environmentId: string,
    query: CheckoutTarget,
    files: readonly ChangedFile[],
    room: number,
  ): Promise<FilePatch[]> {
    const wanted = files
      .filter((file) => file.diff === "on-demand" && isRepositoryPath(file.path))
      .slice(0, MAX_SNAPSHOT_PATCH_FILES);
    const found: FilePatch[] = [];
    let used = 0;
    // Patches with no room left count as read too, or one small gap would read every batch.
    let read = 0;
    for (let start = 0; start < wanted.length && read < room; start += PATCH_BATCH) {
      const answer = await checkoutPatches(
        sdk,
        environmentId,
        query,
        wanted.slice(start, start + PATCH_BATCH),
      );
      if (!answer.ok) break;
      for (const patch of answer.value.patches) {
        const size = bytes(patch) + 1;
        if (size > PATCH_BYTES) continue;
        read += size;
        if (used + size > room) continue;
        found.push(patch);
        used += size;
      }
    }
    return found;
  }

  async function liveChanges(
    threadId: string,
    target: ChangesTarget,
    filter: readonly string[] | null,
    keep: boolean,
  ): Promise<ChangesResult> {
    const resolved = await resolveDiff(threadId, target);
    if (!resolved.ok) return resolved;
    const { environmentId, query, scope } = resolved;
    const answer = await checkoutFiles(sdk, environmentId, query);
    if (!answer.ok) return problemFailure(answer.problem);
    const listed = answer.value;
    const inline = new Set(listed.patches.map((patch) => patch.path));
    const all = listed.files.map((file) => changedFile(file, inline.has(file.path)));
    const files = all.filter(
      (file) =>
        matchesPathFilter(file.path, filter) ||
        (file.previousPath !== null && matchesPathFilter(file.previousPath, filter)),
    );
    const shown = new Set(files.map((file) => file.path));
    const patches = listed.patches.filter((patch) => shown.has(patch.path));
    const view: ChangesView = {
      ok: true,
      scope,
      files,
      totalFiles: all.length,
      filter,
      listTruncated: listed.truncated,
      patches,
      livePatches: true,
      takenAt: Date.now(),
      stored: false,
    };
    if (!keep) return view;
    const room = SNAPSHOT_BYTES - bytes(fitChanges(view, patches));
    return fitChanges(view, [
      ...patches,
      ...(await snapshotPatches(environmentId, query, files, room)),
    ]);
  }

  async function liveCommits(threadId: string): Promise<CommitsResult> {
    const environment = await threadEnvironment(sdk, threadId);
    if (!environment.ok) return environment;
    const status = await workspaceStatus(sdk, environment.environmentId, environment.environment);
    if (!status.ok) return status;
    const { workspace, base } = status;
    const head = workspace.head;
    const mergeBase = workspace.mergeBase;
    // Source Control lists the branch's commits newest first, as Commits shows them.
    const commits = (mergeBase?.commits ?? []).map((commit) => ({
      sha: commit.sha,
      shortSha: commit.sha.slice(0, 7),
      subject: commit.subject,
      author: commit.author,
      authoredAt: commit.authoredAt,
    }));
    const branch = branchOf(head);
    return {
      ok: true,
      branch,
      checkout: head.kind,
      head: head.kind === "unborn" ? null : head.sha.slice(0, 7),
      base,
      onBase: branch === base,
      ahead: mergeBase?.ahead ?? null,
      behind: mergeBase?.behind ?? null,
      commits: commits.slice(0, MAX_COMMITS),
      // Source Control lists at most MAX_COMMITS.
      commitsTruncated: commits.length >= MAX_COMMITS,
      takenAt: Date.now(),
      stored: false,
    };
  }

  type ProviderNames = Map<string, { name: string; logoUrl: string | null }>;
  let providers: { at: number; names: Promise<ProviderNames> } | null = null;
  function providerNames() {
    if (providers === null || Date.now() - providers.at > CACHE_MS) {
      const names = sdk.providers
        .list()
        .then(
          (list) =>
            new Map(
              list.map((provider) => [
                provider.id,
                { name: provider.displayName, logoUrl: provider.logoUrl ?? null },
              ]),
            ),
        )
        .catch((): ProviderNames => new Map());
      providers = { at: Date.now(), names };
    }
    return providers.names;
  }

  /** Other projects' names, read at most once per CACHE_MS; rows read together share one read. */
  const projectNames = new LruMap<string, { at: number; name: Promise<string | null> }>(
    THREAD_CACHE,
  );
  function projectName(projectId: string): Promise<string | null> {
    const cached = projectNames.get(projectId);
    if (cached !== undefined && Date.now() - cached.at < CACHE_MS) return cached.name;
    const name = sdk.projects
      .get({ projectId })
      .then((project) => project.name.trim() || null)
      // A failed read keeps the name read before.
      .catch(() => cached?.name ?? null);
    projectNames.set(projectId, { at: Date.now(), name });
    return name;
  }

  const models = new LruMap<string, { at: number; model: string | null; reasoning: string | null }>(
    THREAD_CACHE,
  );
  async function threadModel(
    threadId: string,
  ): Promise<{ model: string | null; reasoning: string | null }> {
    const cached = models.get(threadId);
    if (cached !== undefined && Date.now() - cached.at < CACHE_MS) return cached;
    const options = await sdk.threads.defaultExecutionOptions({ threadId }).catch(() => null);
    const reasoning = options?.reasoningLevel;
    const entry = {
      at: Date.now(),
      model: options?.model || null,
      reasoning: reasoning === undefined || reasoning === "none" ? null : reasoning,
    };
    models.set(threadId, entry);
    return entry;
  }

  /**
   * Each thread's latest assistant message, read again only once the thread
   * has done something since (`stamp`: its last activity). A failed read
   * keeps what was read before.
   */
  const messages = new Map<string, { stamp: number; message: LastMessage | null }>();
  async function latestMessage(threadId: string, stamp: number): Promise<LastMessage | null> {
    const cached = messages.get(threadId);
    if (cached !== undefined && cached.stamp === stamp) return cached.message;
    const answer = await sdk.threads.output({ threadId }).catch(() => null);
    if (answer === null) return cached?.message ?? null;
    const message = lastMessage(answer.output);
    messages.delete(threadId);
    messages.set(threadId, { stamp, message });
    // Oldest reads go first once the cache is full.
    if (messages.size > MESSAGE_CACHE) messages.delete(messages.keys().next().value as string);
    return message;
  }

  /**
   * How many threads BB runs under each parent (hidden workflow steps
   * included). One listRunning call; a running thread's parent is read once
   * and kept while it runs.
   */
  const runningParents = new Map<string, string | null>();
  async function runningWorkers(): Promise<Map<string, number>> {
    const running = await sdk.threads.listRunning().catch(() => []);
    const ids = new Set(running.map((thread) => thread.id));
    for (const id of runningParents.keys()) if (!ids.has(id)) runningParents.delete(id);
    const missing = [...ids].filter((id) => !runningParents.has(id));
    for (let i = 0; i < missing.length; i += THREAD_ID_BATCH) {
      const threadIds = missing.slice(i, i + THREAD_ID_BATCH);
      const rows = await sdk.threads
        .list({ threadIds, includeHidden: true, limit: threadIds.length })
        .catch(() => []);
      for (const row of rows) if (ids.has(row.id)) runningParents.set(row.id, row.parentThreadId);
      // Preserve individual reads for rows a list couldn't return (including
      // an older host without ID filtering). Never cache a failed lookup.
      await mapLimit(
        threadIds.filter((id) => !runningParents.has(id)),
        THREAD_CONCURRENCY,
        async (threadId) => {
          const thread = await sdk.threads.get({ threadId }).catch(() => null);
          if (thread !== null) runningParents.set(threadId, thread.parentThreadId);
        },
      );
    }
    return workersByParent([...ids].map((id) => runningParents.get(id) ?? null));
  }

  interface ThreadFields {
    readonly id: string;
    readonly projectId: string;
    readonly title: string | null;
    readonly titleFallback: string | null;
    readonly runtime: { readonly displayStatus: ThreadDisplayStatus };
    readonly archivedAt: number | null;
    readonly providerId: string;
    readonly updatedAt: number;
    /** threads.list says it; threads.get doesn't, so a named thread's interactions are always read. */
    readonly hasPendingInteraction?: boolean;
  }

  /**
   * When the thread last did something. BB moves `updatedAt` on status
   * changes, so a thread running for an hour would read as an hour old: a
   * running thread's latest event says when it last acted.
   */
  async function lastActivity(thread: ThreadFields): Promise<number> {
    if (!RUNNING[thread.runtime.displayStatus]) return thread.updatedAt;
    const [latest] = await sdk.threads.events
      .list({ threadId: thread.id, order: "desc", limit: "1" })
      .catch(() => []);
    return Math.max(thread.updatedAt, latest?.createdAt ?? 0);
  }

  /** `homeProject`: the reply's thread's project, where a thread needs no project label. */
  async function threadInfo(
    thread: ThreadFields,
    workers: ReadonlyMap<string, number>,
    homeProject: string,
  ): Promise<ThreadInfo> {
    const archived = thread.archivedAt !== null;
    const flagged = thread.hasPendingInteraction;
    const [providers, project, options, activity, pending] = await Promise.all([
      providerNames(),
      thread.projectId === homeProject
        ? null
        : projectName(thread.projectId).then((name) => ({ id: thread.projectId, name })),
      threadModel(thread.id),
      lastActivity(thread).then(async (at) => ({
        at,
        message: await latestMessage(thread.id, at),
      })),
      // Undefined: BB couldn't list the interactions.
      flagged === true || (flagged === undefined && !archived)
        ? sdk.threads.interactions.list({ threadId: thread.id }).then(pendingAsk, () => undefined)
        : null,
    ]);
    const provider = providers.get(thread.providerId);
    return {
      found: true,
      id: thread.id,
      title: thread.title?.trim() || thread.titleFallback?.trim() || "Untitled thread",
      status: thread.runtime.displayStatus,
      // BB's flag where it gives one (an interaction it is still resolving counts); else whether one is pending.
      needsInput: flagged ?? (pending !== null && pending !== undefined),
      archived,
      provider: {
        id: thread.providerId,
        name: provider?.name ?? null,
        logoUrl: provider?.logoUrl ?? null,
      },
      project,
      model: options.model,
      reasoning: options.reasoning,
      updatedAt: activity.at,
      lastMessage: activity.message,
      pending: pending ?? null,
      runningWorkers: workers.get(thread.id) ?? 0,
    };
  }

  return {
    async changes(threadId, target, paths, keep) {
      try {
        // A commit never changes: nothing to keep.
        if (keep === null || target.kind === "commit")
          return await liveChanges(threadId, target, paths, false);
        const request: ProjectRequest = { kind: "changes", target, paths };
        const key = snapshotKey(threadId, keep.blockKey, request);
        return await snapshots.changes(key, threadId, keep.refresh, () =>
          liveChanges(threadId, target, paths, true),
        );
      } catch (cause) {
        return failure("unavailable", `BB couldn't read the changes: ${errorMessage(cause)}`);
      }
    },

    async patches(threadId, target, paths) {
      if (paths.length === 0 || paths.length > PATCH_BATCH || !paths.every(isRepositoryPath)) {
        return failure("invalid", "Those aren't paths of changed files");
      }
      try {
        const resolved = await resolveDiff(threadId, target);
        if (!resolved.ok) return resolved;
        // A renamed file's patch needs its old path, which the file list knows.
        const listed = await checkoutFiles(sdk, resolved.environmentId, resolved.query);
        if (!listed.ok) return problemFailure(listed.problem);
        const wanted = new Set(paths);
        const files = listed.value.files.filter((file) => wanted.has(file.path));
        if (files.length === 0) return { ok: true, patches: [] };
        const answer = await checkoutPatches(sdk, resolved.environmentId, resolved.query, files);
        if (!answer.ok) return problemFailure(answer.problem);
        return { ok: true, patches: answer.value.patches };
      } catch (cause) {
        return failure("unavailable", `BB couldn't read the diff: ${errorMessage(cause)}`);
      }
    },

    async commits(threadId, keep) {
      try {
        if (keep === null) return await liveCommits(threadId);
        const key = snapshotKey(threadId, keep.blockKey, { kind: "commits" });
        return await snapshots.commits(key, threadId, keep.refresh, async () => {
          const view = await liveCommits(threadId);
          return view.ok ? { ...view, stored: true } : view;
        });
      } catch (cause) {
        return failure("unavailable", `BB couldn't read the commits: ${errorMessage(cause)}`);
      }
    },

    async threads(threadId, ids) {
      if (!THREAD_ID.test(threadId)) return failure("invalid", `"${threadId}" is not a thread id`);
      try {
        let own;
        try {
          own = await sdk.threads.get({ threadId });
        } catch {
          return failure("not-found", "BB has no such thread");
        }
        if (ids === null) {
          const [listed, workers] = await Promise.all([
            sdk.threads.list({ parentThreadId: threadId, limit: MAX_SUBTHREADS + 1 }),
            runningWorkers(),
          ]);
          const children = listed.filter((thread) => thread.deletedAt === null);
          return {
            ok: true,
            mode: "subthreads",
            threads: await mapLimit(
              children.slice(0, MAX_SUBTHREADS),
              THREAD_CONCURRENCY,
              (thread) => threadInfo(thread, workers, own.projectId),
            ),
            // BB listed more than asked for: a deleted row dropped here doesn't make the list whole.
            truncated: listed.length > MAX_SUBTHREADS,
            fetchedAt: Date.now(),
          };
        }
        const workers = runningWorkers();
        const threads = await mapLimit(
          ids,
          THREAD_CONCURRENCY,
          async (id): Promise<ThreadsView["threads"][number]> => {
            const missing = { found: false as const, id };
            if (!THREAD_ID.test(id)) return missing;
            const thread = await sdk.threads.get({ threadId: id }).catch(() => null);
            if (thread === null || thread.deletedAt !== null) return missing;
            return threadInfo(thread, await workers, own.projectId);
          },
        );
        return { ok: true, mode: "ids", threads, truncated: false, fetchedAt: Date.now() };
      } catch (cause) {
        return failure("unavailable", `BB couldn't read the threads: ${errorMessage(cause)}`);
      }
    },
  };
}
