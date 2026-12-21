import {
  findBranch,
  type Problem,
  type Revision,
  type VcsAction,
  type VcsResult,
  type WorkspaceValue,
} from "../core/change.ts";
import type { HostFailure } from "../contract/host.ts";
import { readCheckout, type Checkout } from "./checkout.ts";
import { ToolMissingError } from "./cli.ts";
import type { ParentOf } from "./fork.ts";
import { runGitWrite } from "./git-actions.ts";
import { readGitWorkspace } from "./git-workspace.ts";

/** What a path is, and which provider reads it. */
export type Resolved =
  | { state: "not-git" }
  | { state: "detached"; checkout: Checkout }
  | { state: "checkout"; checkout: Checkout };

export async function resolveCheckout(path: string, signal: AbortSignal): Promise<Resolved> {
  const checkout = await readCheckout(path, signal);
  if (checkout === null) return { state: "not-git" };
  if (checkout.branch === null) return { state: "detached", checkout };
  return { state: "checkout", checkout };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A read's failure as the contract names it. */
export function hostFailure(error: unknown): HostFailure {
  if (error instanceof ToolMissingError) return { code: "git-missing", message: error.message };
  return { code: "failed", message: message(error) };
}

/** A write's failure as a facet problem. The server names the host. */
export function problemOf(error: unknown): Problem {
  if (error instanceof ToolMissingError)
    return { kind: "tool-missing", tool: error.tool, host: "host", detail: error.message };
  return { kind: "failed", site: "host", detail: message(error) };
}

/** Every uncommitted path the reader could have seen: limited to the displayed files. */
function uncommittedPaths(value: WorkspaceValue): Set<string> {
  return new Set(value.uncommitted.map((change) => change.path));
}

/**
 * Why the checkout is no longer at the revision the write was asked for, or
 * null when it still is. Push, Land and Delete name a branch whose head must
 * be unchanged; Pull and Land bring in a target whose head, as last fetched,
 * must be the one the reader saw.
 */
export function revisionConflict(
  value: WorkspaceValue,
  action: VcsAction,
  expected: Revision,
): string | null {
  if (action.kind !== "pull") {
    const branch = findBranch(value, action.branch);
    if (!branch) return `${action.branch} is no longer in this checkout.`;
    if (branch.head !== expected.head)
      return `${action.branch} moved since it was read: its head is now ${branch.head ?? "empty"}.`;
  }
  if (action.kind === "rename" && findBranch(value, action.name))
    return `A branch named ${action.name} is already here.`;
  if (action.kind === "commit") {
    const paths = uncommittedPaths(value);
    const missing = action.paths.find((path) => !paths.has(path));
    if (missing !== undefined) return `${missing} has no uncommitted change here any more.`;
  }
  if (action.kind === "pull" || action.kind === "land") {
    const head = value.target?.head ?? null;
    if (head !== expected.target)
      return `The target moved since it was read: it is now at ${head ?? "nothing"}.`;
  }
  return null;
}

/**
 * One write, made only while the checkout is still at `expected`. The
 * comparison reads the checkout first, before any fetch, so a stale reader
 * changes nothing. Never retried.
 */
export async function act(
  checkout: Checkout,
  action: VcsAction,
  expected: Revision,
  signal: AbortSignal,
  parentOf?: ParentOf,
): Promise<VcsResult> {
  try {
    let workspace: WorkspaceValue | undefined;
    // `track` writes only the branch's upstream config: a moved head does not matter to it.
    if (action.kind !== "track") {
      workspace = await readGitWorkspace(checkout, signal);
      const conflict = revisionConflict(workspace, action, expected);
      if (conflict !== null) return { status: "conflict", detail: conflict };
    }
    return await runGitWrite(checkout.path, action, signal, parentOf, {
      checkout,
      workspace,
      commitRevision: expected.commitRevision,
    });
  } catch (error) {
    if (signal.aborted) throw error;
    return { status: "failed", problem: problemOf(error) };
  }
}
