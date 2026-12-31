// One environment as Environments shows it, from BB's records and Source
// Control's checkout read. Nothing here calls bb.
import {
  THREADS_PER_ENVIRONMENT,
  type CheckoutFailure,
  type CheckoutStatus,
  type EnvironmentInfo,
  type EnvironmentKind,
  type EnvironmentLife,
  type EnvironmentThread,
} from "../../core/components/manage/environments";
import { RUNNING, type ThreadDisplayStatus } from "../../core/components/project/project";
import type { CheckoutProblem, CheckoutRead } from "./checkout";
import { branchOf } from "./diff";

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

/** A thread as a row line; `activeAt` is when it last did something. */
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
export function vanishedEnvironment(thread: ThreadEntry): EnvironmentEntry {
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
export function unread(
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
export function checkoutStatus(workspace: CheckoutRead, base: string): CheckoutStatus {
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
