// How a thread's diff is asked for and shown: the rules Changes and Commits
// share, without a call to bb.
import type {
  ChangedFile,
  ChangesScope,
  ChangesTarget,
  ProjectFailure,
} from "../../core/components/project/project";
import type { CheckoutFile, CheckoutHead, CheckoutProblem, CheckoutTarget } from "./checkout";
import { failure } from "./failure";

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
