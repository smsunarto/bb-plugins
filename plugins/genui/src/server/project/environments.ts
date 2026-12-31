// Environments: the reply's thread's project's environments with the threads
// on each (one cheap read for the first paint), and per environment its git
// status and pull request (read on request, for the rows on screen). Through
// the SDK only, and only inside the thread's own project: an environment of
// another project answers "not found" like an unknown one.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  byActivity,
  defaultEnvironments,
  ENVIRONMENT_ID,
  THREADS_PER_ENVIRONMENT,
  type CheckoutFailure,
  type CheckoutStatus,
  type EnvironmentDetail,
  type EnvironmentDetailResult,
  type EnvironmentInfo,
  type EnvironmentKind,
  type EnvironmentLife,
  type EnvironmentThread,
} from "../../core/components/manage/environments";
import {
  RUNNING,
  THREAD_ID,
  type EnvironmentsResult,
  type ProjectFailure,
  type ThreadDisplayStatus,
} from "../../core/components/project/project";
import { environmentPull, type ThreadStatus } from "../../core/components/project/sourceControl";
import {
  checkoutStatus as readCheckoutStatus,
  threadStatuses,
  type CheckoutProblem,
  type CheckoutRead,
} from "./checkout";
import { branchOf } from "./source";
import { mapLimit } from "../../core/kit/map-limit";
import { LruMap, THREAD_CACHE } from "../../core/kit/lru";

type Sdk = BbPluginApi["sdk"];

/** The fields of BB's environment record (environments.list/get) Environments reads. */
export interface EnvironmentEntry {
  readonly id: string;
  readonly name: string | null;
  readonly projectId: string;
  readonly path: string | null;
  readonly isGitRepo: boolean;
  readonly isWorktree: boolean;
  readonly branchName: string | null;
  readonly defaultBranch: string | null;
  readonly mergeBaseBranch: string | null;
  readonly status: "creating" | "destroyed" | "error" | "provisioning" | "ready";
  readonly environmentProviderId: string | null;
  readonly lifecycle: { readonly phase: "active" | "destroyed" | "retiring" | "teardown" };
  readonly hostLifecycle: "active" | "cleanup-failed" | "removed" | "removing";
  readonly workspaceProvisionType: "managed-worktree" | "personal" | "unmanaged" | null;
  readonly updatedAt: number;
}

/** The fields of BB's thread list entry Environments reads. */
export interface ThreadEntry {
  readonly id: string;
  readonly projectId: string;
  readonly environmentId: string | null;
  readonly environmentName: string | null;
  readonly environmentPath: string | null;
  readonly environmentBranchName: string | null;
  readonly environmentIsWorktree: boolean | null;
  readonly environmentProviderId: string | null;
  readonly title: string | null;
  readonly titleFallback: string | null;
  readonly runtime: { readonly displayStatus: ThreadDisplayStatus };
  readonly hasPendingInteraction: boolean;
  readonly archivedAt: number | null;
  readonly deletedAt: number | null;
  readonly parentThreadId: string | null;
  readonly latestAttentionAt: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** The checkout Environments reads, as Source Control reports it. */
export type WorkspaceEntry = CheckoutRead;

/** Most threads of the project read for the list. */
export const MAX_PROJECT_THREADS = 1000;

/** Most environments read for the list: past any real project, so the read always ends. */
const MAX_PROJECT_ENVIRONMENTS = 10_000;

/** Rows per BB list read; BB plans to refuse a larger `limit` (bb#7932). */
const LIST_PAGE_SIZE = 500;

/** Most environments of live threads that BB no longer lists (destroyed) looked up one by one. */
const MAX_MISSING_ENVIRONMENTS = 20;

/** Environments whose detail the markdown fallback reads, and how many at once. */
const MARKDOWN_DETAILS = 12;
const DETAIL_CONCURRENCY = 3;

/** How long a thread's project is reused before asking BB again. */
const PROJECT_CACHE_MS = 60_000;

export interface EnvironmentsSource {
  /** The list with threads; `withDetails` also reads the detail of the environments the default view shows (markdown). */
  environments(threadId: string, withDetails: boolean): Promise<EnvironmentsResult>;
  environment(threadId: string, environmentId: string): Promise<EnvironmentDetailResult>;
}

function failure(reason: ProjectFailure["reason"], message: string): ProjectFailure {
  return { ok: false, reason, message };
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** Where the environment is in its life, from BB's status, lifecycle phase and machine. */
export function environmentLife(
  environment: Pick<EnvironmentEntry, "status" | "lifecycle" | "hostLifecycle">,
): EnvironmentLife {
  if (environment.status === "destroyed" || environment.lifecycle.phase === "destroyed")
    return "destroyed";
  if (environment.hostLifecycle === "removed" || environment.hostLifecycle === "removing")
    return "host-gone";
  if (environment.lifecycle.phase === "retiring" || environment.lifecycle.phase === "teardown")
    return "retiring";
  if (environment.status === "creating" || environment.status === "provisioning") return "creating";
  if (environment.status === "error") return "error";
  return "ready";
}

/** The kind of place, as BB's environment picker names them. */
export function environmentKind(
  environment: Pick<
    EnvironmentEntry,
    "workspaceProvisionType" | "isWorktree" | "isGitRepo" | "environmentProviderId"
  >,
  life: EnvironmentLife,
): EnvironmentKind {
  if (environment.workspaceProvisionType === "personal") return "personal";
  if (environment.workspaceProvisionType === "managed-worktree") return "managed-worktree";
  if (environment.isWorktree) return "worktree";
  const provider = environment.environmentProviderId;
  if (provider !== null && provider !== "project-checkout") return "other";
  // A destroyed environment no longer says whether it was a git checkout.
  if (!environment.isGitRepo && life !== "destroyed") return "folder";
  return "checkout";
}

/** A thread as a row line; `activeAt` comes from latestActivity. */
export function environmentThread(thread: ThreadEntry, activeAt: number): EnvironmentThread {
  return {
    id: thread.id,
    title: thread.title?.trim() || thread.titleFallback?.trim() || "Untitled thread",
    status: thread.runtime.displayStatus,
    needsInput: thread.hasPendingInteraction,
    archived: thread.archivedAt !== null,
    subthread: thread.parentThreadId !== null,
    activeAt,
  };
}

/**
 * When the thread last did something. BB moves `updatedAt` when the thread is
 * read, so it isn't activity: the last time the thread asked for attention
 * (finished a turn, asked a question) is. A running thread's latest event is newer.
 */
async function latestActivity(sdk: Sdk, thread: ThreadEntry): Promise<number> {
  const settled = Math.max(thread.latestAttentionAt, thread.createdAt);
  if (!RUNNING[thread.runtime.displayStatus] || thread.archivedAt !== null) return settled;
  const [latest] = await sdk.threads.events
    .list({ threadId: thread.id, order: "desc", limit: "1" })
    .catch(() => []);
  return Math.max(settled, latest?.createdAt ?? 0);
}

/** One environment's row: its BB record and the threads on it. */
export function environmentInfo(
  environment: EnvironmentEntry,
  threads: readonly EnvironmentThread[],
  currentEnvironmentId: string | null,
): EnvironmentInfo {
  const life = environmentLife(environment);
  // Live threads before archived ones; among live ones, those running or waiting for the user first; then newest first.
  const busy = (thread: EnvironmentThread) =>
    !thread.archived && (RUNNING[thread.status] || thread.needsInput);
  const sorted = [...threads].sort(
    (a, b) =>
      Number(a.archived) - Number(b.archived) ||
      Number(busy(b)) - Number(busy(a)) ||
      b.activeAt - a.activeAt,
  );
  const live = sorted.filter((thread) => !thread.archived);
  const newest = threads.reduce((latest, thread) => Math.max(latest, thread.activeAt), 0);
  return {
    id: environment.id,
    name: environment.name,
    kind: environmentKind(environment, life),
    provider: environment.environmentProviderId,
    path: environment.path,
    branch: environment.branchName,
    defaultBranch: environment.defaultBranch,
    base: environment.mergeBaseBranch ?? environment.defaultBranch,
    git: environment.isGitRepo,
    life,
    current: environment.id === currentEnvironmentId,
    threads: sorted.slice(0, THREADS_PER_ENVIRONMENT),
    threadCounts: {
      total: threads.length,
      live: live.length,
      running: live.filter((thread) => RUNNING[thread.status]).length,
      needsInput: live.filter((thread) => thread.needsInput).length,
    },
    activeAt: newest > 0 ? newest : null,
    updatedAt: environment.updatedAt,
    detail: null,
  };
}

/** A live thread's environment BB no longer has at all: what the thread itself remembers of it. */
function vanishedEnvironment(thread: ThreadEntry): EnvironmentEntry {
  return {
    id: thread.environmentId ?? "",
    name: thread.environmentName,
    projectId: thread.projectId,
    path: thread.environmentPath,
    isGitRepo: false,
    isWorktree: thread.environmentIsWorktree === true,
    branchName: thread.environmentBranchName,
    defaultBranch: null,
    mergeBaseBranch: null,
    status: "destroyed",
    environmentProviderId: thread.environmentProviderId,
    lifecycle: { phase: "destroyed" },
    hostLifecycle: "active",
    workspaceProvisionType: null,
    updatedAt: thread.updatedAt,
  };
}

/** A checkout Environments couldn't read, and why. */
function unread(
  reason: CheckoutFailure["reason"],
  message: string,
  path: string | null = null,
): CheckoutFailure {
  return { ok: false, reason, message, path };
}

/** Why Source Control couldn't read the checkout, as Environments says it. */
export function checkoutFailure(problem: CheckoutProblem, path: string | null): CheckoutFailure {
  switch (problem.kind) {
    case "host-offline":
      return unread("unavailable", `${problem.host ?? "Its machine"} is offline`, path);
    case "moved":
      return unread("gone", problem.detail ?? "BB no longer knows this environment");
    case "tool-missing":
      return unread("unavailable", `git isn't installed on ${problem.host ?? "its machine"}`, path);
    default:
      return unread(
        "unavailable",
        problem.detail ?? "Source Control couldn't read the checkout",
        path,
      );
  }
}

/** workspaceStatus as Environments shows it, measured against `base`. */
export function checkoutStatus(workspace: WorkspaceEntry, base: string): CheckoutStatus {
  const checkout = workspace.head;
  const branch = branchOf(checkout);
  const head = checkout.kind === "unborn" ? null : checkout.sha.slice(0, 7);
  const onBase = branch === base;
  const mergeBase = onBase ? null : workspace.mergeBase;
  const tree = workspace.uncommitted;
  return {
    ok: true,
    branch,
    checkout: checkout.kind,
    head,
    defaultBranch: workspace.defaultBranch ?? base,
    base,
    onBase,
    ahead: mergeBase?.ahead ?? null,
    behind: mergeBase?.behind ?? null,
    uncommitted: {
      files: tree.files,
      additions: tree.additions,
      deletions: tree.deletions,
      complete: true,
    },
  };
}

/**
 * Reads the first `max` rows of a BB list, LIST_PAGE_SIZE at a time. The offset
 * advances by the rows each page returned; a short page ends the list, and the
 * page count is capped so a server that ignored `offset` still stops. `more`
 * is the server's word that the list reached `max` rows: the last page came
 * back full. A row a concurrent insert repeats across pages is kept once.
 */
async function readPages<T extends { readonly id: string }>(
  max: number,
  page: (window: { limit: number; offset: number }) => Promise<readonly T[]>,
): Promise<{ rows: T[]; more: boolean }> {
  const read: T[] = [];
  let full = false;
  const pages = Math.ceil(max / LIST_PAGE_SIZE) + 2;
  for (let count = 0; count < pages && read.length < max; count += 1) {
    const limit = Math.min(LIST_PAGE_SIZE, max - read.length);
    const rows = await page({ limit, offset: read.length });
    read.push(...rows);
    full = rows.length === limit;
    if (!full) break;
  }
  return { rows: [...new Map(read.map((row) => [row.id, row])).values()], more: full };
}

function withDetail(info: EnvironmentInfo, detail: EnvironmentDetail | null): EnvironmentInfo {
  return { ...info, detail };
}

/** An environment's checkout, and the branch whose pull request is wanted (null: none of its own). */
interface CheckoutDetail {
  readonly checkout: EnvironmentDetail["checkout"];
  readonly branch: string | null;
}

export function createEnvironmentsSource(sdk: Sdk): EnvironmentsSource {
  const projects = new LruMap<
    string,
    { at: number; projectId: string; environmentId: string | null }
  >(THREAD_CACHE);

  /** The thread's project and environment, or why there is none. */
  async function ownThread(threadId: string) {
    if (!THREAD_ID.test(threadId)) return failure("invalid", `"${threadId}" is not a thread id`);
    const cached = projects.get(threadId);
    if (cached !== undefined && Date.now() - cached.at < PROJECT_CACHE_MS)
      return { ok: true as const, ...cached };
    let thread;
    try {
      thread = await sdk.threads.get({ threadId });
    } catch {
      return failure("not-found", "BB has no such thread");
    }
    if (thread.deletedAt !== null) return failure("not-found", "This thread was deleted");
    const own = {
      at: Date.now(),
      projectId: thread.projectId,
      environmentId: thread.environmentId,
    };
    projects.set(threadId, own);
    return { ok: true as const, ...own };
  }

  /** The checkout, and the branch whose pull request is wanted: null for none of its own. */
  async function readCheckout(environment: EnvironmentEntry): Promise<CheckoutDetail> {
    const life = environmentLife(environment);
    if (life === "destroyed")
      return { checkout: unread("gone", "This environment was destroyed"), branch: null };
    if (life === "host-gone")
      return { checkout: unread("unavailable", "The machine it was on was removed"), branch: null };
    // bb says whether it is a git checkout only once it is ready.
    if (life === "creating")
      return {
        checkout: unread("unavailable", "BB is still creating this environment"),
        branch: null,
      };
    if (!environment.isGitRepo)
      return { checkout: unread("not-git", "Not a git checkout"), branch: null };
    const answer = await readCheckoutStatus(
      sdk,
      environment.id,
      environment.mergeBaseBranch ?? environment.defaultBranch,
    );
    if (!answer.ok)
      return { checkout: checkoutFailure(answer.problem, environment.path), branch: null };
    const status = answer.value;
    if (status.state === "missing")
      return {
        checkout: unread("missing", "Workspace folder is gone", environment.path),
        branch: null,
      };
    if (status.state === "not-git")
      return { checkout: unread("not-git", "Not a git checkout"), branch: null };
    if (status.base === null)
      return {
        checkout: unread("unavailable", "No default branch to compare with", environment.path),
        branch: null,
      };
    const checkout = checkoutStatus(status, status.base);
    // Only a branch of its own has a pull request: not the default branch, its base, or a detached HEAD.
    const own =
      checkout.checkout === "branch" &&
      checkout.branch !== null &&
      !checkout.onBase &&
      checkout.branch !== checkout.defaultBranch;
    return { checkout, branch: own ? checkout.branch : null };
  }

  async function checkoutOf(environment: EnvironmentEntry): Promise<CheckoutDetail> {
    try {
      return await readCheckout(environment);
    } catch (cause) {
      return {
        checkout: unread("unavailable", `BB couldn't read the checkout: ${errorMessage(cause)}`),
        branch: null,
      };
    }
  }

  /** Source Control's rows for the threads, in one read; or why it couldn't say. */
  async function statusesOf(
    threadIds: readonly string[],
  ): Promise<Readonly<Record<string, ThreadStatus>> | string> {
    try {
      return await threadStatuses(sdk, threadIds);
    } catch (cause) {
      return `Source Control couldn't say: ${errorMessage(cause)}`;
    }
  }

  function detailOf(
    id: string,
    read: CheckoutDetail,
    threadIds: readonly string[],
    statuses: Readonly<Record<string, ThreadStatus>> | string,
  ): EnvironmentDetail {
    const pull =
      read.branch === null
        ? null
        : typeof statuses === "string"
          ? { ok: false as const, message: statuses }
          : environmentPull(threadIds, statuses, read.branch);
    return {
      ok: true,
      id,
      checkout: read.checkout,
      pull,
      threadIds: read.branch === null ? [] : threadIds,
      fetchedAt: Date.now(),
    };
  }

  /** The project's environments and its first threads, through BB's paged list reads. */
  function listProject(projectId: string) {
    return Promise.all([
      readPages(MAX_PROJECT_ENVIRONMENTS, (window) =>
        sdk.environments.list({ projectId, ...window }),
      ),
      // One past the cap: a full last page then proves the project has more.
      readPages(MAX_PROJECT_THREADS + 1, (window) => sdk.threads.list({ projectId, ...window })),
    ]);
  }

  /** The list with the detail of the environments the default view shows (markdown). */
  async function withDetails(
    infos: readonly EnvironmentInfo[],
    environments: ReadonlyMap<string, EnvironmentEntry>,
  ): Promise<EnvironmentInfo[]> {
    const wanted = defaultEnvironments(infos).shown.slice(0, MARKDOWN_DETAILS);
    const reads = await mapLimit(wanted, DETAIL_CONCURRENCY, (info) =>
      checkoutOf(environments.get(info.id) as EnvironmentEntry),
    );
    const idsOf = (info: EnvironmentInfo) => info.threads.map((thread) => thread.id);
    // One Source Control read for every environment with a branch of its own.
    const asked = wanted.flatMap((info, index) =>
      reads[index]?.branch === null ? [] : idsOf(info),
    );
    const statuses = asked.length === 0 ? {} : await statusesOf(asked);
    const details = new Map(
      wanted.map((info, index) => [
        info.id,
        detailOf(info.id, reads[index] as CheckoutDetail, idsOf(info), statuses),
      ]),
    );
    return infos.map((info) => withDetail(info, details.get(info.id) ?? null));
  }

  return {
    async environments(threadId, detailed) {
      try {
        const own = await ownThread(threadId);
        if (!own.ok) return own;
        const { projectId } = own;
        const [{ rows: listed }, { rows: threads, more: threadsTruncated }] =
          await listProject(projectId);
        const environments = new Map<string, EnvironmentEntry>(
          listed
            .filter((environment) => environment.projectId === projectId)
            .map((environment) => [environment.id, environment]),
        );
        const kept = threads.filter(
          (thread) =>
            thread.projectId === projectId &&
            thread.deletedAt === null &&
            thread.environmentId !== null,
        );
        const read = kept.slice(0, MAX_PROJECT_THREADS);
        // BB doesn't list destroyed environments; one a live thread still points at is shown, honestly.
        const missing = [
          ...new Map(
            read
              .filter(
                (thread) =>
                  thread.archivedAt === null && !environments.has(thread.environmentId ?? ""),
              )
              .map((thread) => [thread.environmentId ?? "", thread]),
          ).values(),
        ].slice(0, MAX_MISSING_ENVIRONMENTS);
        const found = await mapLimit(missing, DETAIL_CONCURRENCY, async (thread) => {
          const environment = await sdk.environments
            .get({ environmentId: thread.environmentId ?? "" })
            .catch(() => null);
          if (environment !== null && environment.projectId !== projectId) return null;
          return environment ?? vanishedEnvironment(thread);
        });
        for (const environment of found)
          if (environment !== null) environments.set(environment.id, environment);

        const byEnvironment = new Map<string, EnvironmentThread[]>();
        const rows = await mapLimit(read, 8, async (thread) =>
          environmentThread(thread, await latestActivity(sdk, thread)),
        );
        rows.forEach((row, index) => {
          const environmentId = read[index]?.environmentId ?? "";
          if (!environments.has(environmentId)) return;
          const list = byEnvironment.get(environmentId) ?? [];
          list.push(row);
          byEnvironment.set(environmentId, list);
        });
        const infos = [...environments.values()]
          .map((environment) =>
            environmentInfo(
              environment,
              byEnvironment.get(environment.id) ?? [],
              own.environmentId,
            ),
          )
          .sort(byActivity);
        const view = {
          ok: true as const,
          environments: infos,
          threadsTruncated,
          fetchedAt: Date.now(),
        };
        if (!detailed) return view;
        return { ...view, environments: await withDetails(infos, environments) };
      } catch (cause) {
        return failure("unavailable", `BB couldn't list the environments: ${errorMessage(cause)}`);
      }
    },

    async environment(threadId, environmentId) {
      if (!ENVIRONMENT_ID.test(environmentId))
        return {
          ok: false,
          reason: "invalid",
          message: `"${environmentId}" is not an environment id`,
        };
      try {
        const own = await ownThread(threadId);
        if (!own.ok)
          return {
            ok: false,
            reason: own.reason === "invalid" ? "invalid" : "not-found",
            message: own.message,
          };
        const environment = await sdk.environments.get({ environmentId }).catch(() => null);
        // Another project's environment is as invisible here as an unknown one.
        if (environment === null || environment.projectId !== own.projectId) {
          return { ok: false, reason: "not-found", message: "No such environment in this project" };
        }
        const read = await checkoutOf(environment);
        if (read.branch === null) return detailOf(environmentId, read, [], {});
        let threadIds: string[];
        try {
          const threads = await sdk.threads.list({ environmentId, limit: THREADS_PER_ENVIRONMENT });
          threadIds = threads
            .filter((thread) => thread.environmentId === environmentId && thread.deletedAt === null)
            .map((thread) => thread.id);
        } catch (cause) {
          return detailOf(
            environmentId,
            read,
            [],
            `BB couldn't list the environment's threads: ${errorMessage(cause)}`,
          );
        }
        return detailOf(environmentId, read, threadIds, await statusesOf(threadIds));
      } catch (cause) {
        return {
          ok: false,
          reason: "unavailable",
          message: `BB couldn't read the environment: ${errorMessage(cause)}`,
        };
      }
    },
  };
}
