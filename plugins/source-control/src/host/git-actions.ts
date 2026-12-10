/**
 * The plain-git workspace provider's writes: push, pull (rebase onto the
 * target), and land (publish one commit onto the target). Ported from
 * `plugins/gitbutler/src/host/git-actions.ts`.
 * A write that finds a risk the reader did not accept returns `confirm` and
 * changes nothing; a refusal throws.
 */
import { access, readdir, readFile, realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parse as parseToml } from "smol-toml";
import { z } from "zod";
import {
  findBranch,
  uncommittedCount,
  type VcsAction,
  type VcsResult,
  type WorkspaceValue,
} from "../core/change.ts";
import { readCheckout, unchanged, type Checkout } from "./checkout.ts";
import { CommandFailedError, optionalGit, runBut, runGit, runGitCommand } from "./cli.ts";
import {
  countCommits,
  publicationOf,
  readGitDetails,
  readGitStatus,
  readGitWorkspace,
  remotesForBranch,
  type GitDetails,
  type Upstream,
} from "./git-workspace.ts";
import { hostForge, type ParentOf } from "./fork.ts";
import { setOwnUpstream, setPushRemote } from "./own-name.ts";
import { parseWorkspace } from "./parse.ts";

const DONE: VcsResult = { status: "done" };
const UP_TO_DATE: VcsResult = { status: "upToDate" };

const OPERATION_MARKERS = [
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "rebase-merge",
  "rebase-apply",
] as const;

async function idle(gitDir: string) {
  const present = await Promise.all(
    OPERATION_MARKERS.map((marker) =>
      access(join(gitDir, marker)).then(
        () => true,
        () => false,
      ),
    ),
  );
  if (present.some(Boolean)) {
    throw new CommandFailedError(
      "Finish or abort the checkout's current merge, rebase, or cherry-pick before running another action.",
    );
  }
}

async function clean(cwd: string, signal: AbortSignal, preloaded?: WorkspaceValue) {
  const dirty = preloaded
    ? uncommittedCount(preloaded) > 0
    : (await readGitStatus(cwd, signal)).changes.length > 0;
  if (dirty) {
    throw new CommandFailedError(
      "Commit or move the checkout's uncommitted changes before this action. No files were changed.",
    );
  }
}

const metadataBranches = z.object({
  branches: z.record(
    z.string(),
    z
      .object({
        name: z.string().optional(),
        heads: z.array(z.object({ name: z.string() })).optional(),
      })
      .refine((stack) => stack.name !== undefined || (stack.heads?.length ?? 0) > 0),
  ),
});

/** Parked and archived heads still own shared refs outside workspace mode. */
async function notRecorded(cwd: string, gitDir: string, branch: string, signal: AbortSignal) {
  const customStorage = await runGitCommand(
    cwd,
    ["--git-dir", gitDir, "config", "--get-regexp", "^gitbutler(\\.(nightly|dev))?\\.storagepath$"],
    signal,
  );
  if (customStorage.code !== 0 && customStorage.code !== 1)
    throw new CommandFailedError(
      "GitButler storage configuration could not be checked. No action was run.",
    );
  if (customStorage.code === 0)
    throw new CommandFailedError(
      "This repository uses a custom GitButler storage path. Run this action in GitButler, where its branch metadata can be checked safely.",
    );
  const storage = resolve(gitDir, "gitbutler");
  let content: string;
  try {
    content = await readFile(resolve(storage, "virtual_branches.toml"), "utf8");
  } catch (error) {
    // Plain Git repos and modern SQLite GitButler repos have no `virtual_branches.toml`;
    // active GitButler worktrees are still checked via `but status` in `notApplied`.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new CommandFailedError(
      "GitButler branch metadata could not be read. Open the main GitButler workspace to repair or refresh it before running this action.",
    );
  }
  let metadata: z.infer<typeof metadataBranches>;
  try {
    metadata = metadataBranches.parse(parseToml(content));
  } catch {
    throw new CommandFailedError(
      "GitButler branch metadata is invalid. Open the main GitButler workspace to repair or refresh it before running this action.",
    );
  }
  if (
    Object.values(metadata.branches).some(
      (stack) => stack.name === branch || stack.heads?.some((head) => head.name === branch),
    )
  )
    throw new CommandFailedError(
      "This branch is recorded in GitButler metadata. Run its actions in the main GitButler workspace before changing its shared ref from this checkout.",
    );
}

/** Shared refs can also belong to an applied lane in the main GitButler workspace. */
async function notApplied(checkout: Checkout, branch: string, signal: AbortSignal) {
  const cwd = checkout.path;
  const { commonDir } = checkout;
  const registered = await runGit(cwd, ["worktree", "list", "--porcelain", "-z"], signal);
  const directory = resolve(commonDir, "worktrees");
  const linked = await readdir(directory, { withFileTypes: true }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new CommandFailedError(
      "Git's worktree administration could not be read. Restore access so GitButler branch metadata can be checked before running this action.",
    );
  });
  // Deleted worktree paths can leave metadata in their Git-owned administrative directory.
  const gitDirs = [
    commonDir,
    ...linked
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => resolve(directory, entry.name)),
  ];
  const inspected = await Promise.allSettled([
    ...gitDirs.map((gitDir) => notRecorded(cwd, gitDir, branch, signal)),
    ...registered.split("\0\0").map(async (record, index) => {
      const fields = record.split("\0");
      const path = fields.find((field) => field.startsWith("worktree "))?.slice(9);
      if (!path) return;
      // Git lists the main worktree first. Its metadata remains authoritative if unavailable.
      const required = index === 0 || resolve(path) === cwd;
      if (
        !required &&
        fields.some((field) => field === "prunable" || field.startsWith("prunable "))
      )
        return;
      const present = await stat(path).then(
        (entry) => entry.isDirectory(),
        (error: unknown) => {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ENOENT" || code === "ENOTDIR") return false;
          throw new CommandFailedError(
            "A registered checkout is inaccessible. Restore its permissions so GitButler branch metadata can be checked before running this action.",
          );
        },
      );
      if (!present) {
        if (required)
          throw new CommandFailedError(
            "The main or selected checkout is unavailable. Restore its path so GitButler branch metadata can be checked before running this action.",
          );
        return;
      }
      const real = await realpath(path).catch(() => path);
      if (fields.includes(`branch refs/heads/${branch}`) && real !== cwd) {
        throw new CommandFailedError(
          "This branch is also checked out in another worktree. Leave that checkout before changing its shared ref here.",
        );
      }
      if (real === cwd || !fields.some((field) => field.startsWith("branch refs/heads/gitbutler/")))
        return;
      if (!(await readCheckout(path, signal))?.gitbutler) return;
      const workspace = parseWorkspace(await runBut(path, ["status"], signal));
      if (workspace.stacks.some((stack) => stack.branches.some((entry) => entry.name === branch))) {
        throw new CommandFailedError(
          "This branch is applied in the main GitButler workspace. Run its actions there before changing its shared ref from this checkout.",
        );
      }
    }),
  ]);
  for (const result of inspected) {
    if (result.status === "rejected") throw result.reason;
  }
}

async function fetchRemote(cwd: string, remote: string, signal: AbortSignal) {
  await runGit(cwd, ["fetch", "--prune", "--", remote], signal);
}

async function remoteTip(
  cwd: string,
  remote: string,
  ref: string,
  signal: AbortSignal,
): Promise<string | null> {
  const output = await runGit(cwd, ["ls-remote", "--refs", "--", remote, ref], signal);
  return (
    output
      .split("\n")
      .map((line) => line.split("\t"))
      .find(([, name]) => name === ref)?.[0] ?? null
  );
}

/** A transmission failure can happen after the server accepted the ref update. */
async function publish(
  cwd: string,
  remote: string,
  ref: string,
  head: string,
  expected: string | null,
  signal: AbortSignal,
) {
  try {
    await runGit(
      cwd,
      [
        "push",
        "--porcelain",
        `--force-with-lease=${ref}:${expected ?? ""}`,
        "--",
        remote,
        `${head}:${ref}`,
      ],
      signal,
    );
  } catch (error) {
    let current: string | null;
    try {
      current = await remoteTip(cwd, remote, ref, signal);
    } catch {
      throw new CommandFailedError(
        `Publication status is unknown after the push failed. Check ${ref} on ${remote} before retrying. ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (current === head) return;
    if (current !== expected) {
      throw new CommandFailedError(
        `Publication status is unknown: ${ref} now names another commit. Check the remote and refresh before retrying. ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    throw new CommandFailedError(
      `The push did not leave ${ref} at the requested commit. Refresh before retrying. ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Before an agent publishes `branch`: its upstream is pointed so that git's
 * own push publishes it under its own name on its push remote. It writes
 * only config, so it reads only config, and needs neither the branch
 * checked out nor its head unchanged. A GitButler workspace tracks a branch
 * it does not apply, such as its target, here too.
 */
export async function trackBranch(
  cwd: string,
  branch: string,
  parentOf: ParentOf,
  signal: AbortSignal,
): Promise<VcsResult> {
  const [exists, { pushRemote, upstream }] = await Promise.all([
    optionalGit(cwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], signal),
    publicationOf(cwd, branch, parentOf, signal),
  ]);
  if (exists === null) throw new CommandFailedError(`${branch} is no longer in this checkout.`);
  if (!pushRemote) throw new CommandFailedError("This branch has no configured push remote.");
  // A branch with no upstream is left: its first push sets one.
  if (upstream === "own" || upstream === "none") return UP_TO_DATE;
  await pointUpstream(cwd, branch, pushRemote, upstream, signal);
  return DONE;
}

/** Writes what `upstream` lacks for git's own push to publish `branch` as `remote`'s branch of its name. */
function pointUpstream(
  cwd: string,
  branch: string,
  remote: string,
  upstream: Exclude<Upstream, "own">,
  signal: AbortSignal,
): Promise<void> {
  return upstream === "fork"
    ? setPushRemote(cwd, branch, remote, signal)
    : setOwnUpstream(cwd, branch, remote, signal);
}

/** Verifies whether replacing `expected` on `remote` is fast-forward or needs force-push confirmation. */
async function checkRemotePush(
  cwd: string,
  remote: string,
  ref: string,
  head: string,
  expected: string,
  action: Extract<VcsAction, { kind: "push" }>,
  signal: AbortSignal,
): Promise<VcsResult | null> {
  // In a single-branch clone, `fetch --prune remote` may not have fetched `ref`'s commit object.
  const hasExpected = await optionalGit(
    cwd,
    ["rev-parse", "--verify", "--quiet", `${expected}^{commit}`],
    signal,
  );
  if (!hasExpected) {
    await runGit(cwd, ["fetch", "--no-tags", "--", remote, ref], signal);
  }
  const ancestor = await runGitCommand(
    cwd,
    ["merge-base", "--is-ancestor", expected, head],
    signal,
  );
  if (ancestor.code !== 0 && ancestor.code !== 1) {
    throw new CommandFailedError(
      ancestor.stderr.trim() || "The remote branch could not be compared.",
    );
  }
  if (ancestor.code === 0) return null;
  if (!action.force) {
    throw new CommandFailedError(
      "The remote branch diverged. Refresh and confirm a force push before replacing it.",
    );
  }
  const loss = (
    await runGit(
      cwd,
      ["rev-list", "--right-only", "--cherry-pick", `${head}...${expected}`],
      signal,
    )
  )
    .trim()
    .split("\n")
    .filter(Boolean);
  const agreed = new Set(action.acceptedLoss);
  return loss.some((commit) => !agreed.has(commit))
    ? { status: "confirm", risk: null, loss }
    : null;
}

async function branchUnchanged(
  before: Checkout,
  branch: string,
  head: string,
  signal: AbortSignal,
): Promise<void> {
  await unchanged(before, signal);
  if (branch === before.branch) return;
  const current = await optionalGit(
    before.path,
    ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`],
    signal,
  );
  if (current !== head) {
    throw new CommandFailedError(
      `${branch} moved while the action was running. Refresh before retrying.`,
    );
  }
}

async function hasLowerBranches(
  before: Checkout,
  signal: AbortSignal,
  preloadedWorkspace?: WorkspaceValue,
): Promise<boolean> {
  const workspace = preloadedWorkspace ?? (await readGitWorkspace(before, signal));
  return (workspace.stacks[0]?.branches.length ?? 0) > 1;
}

async function ensureWritableBranch(
  before: Checkout,
  action: Exclude<VcsAction, { kind: "track" }>,
  signal: AbortSignal,
  preloadedWorkspace?: WorkspaceValue,
): Promise<string> {
  if (action.kind === "pull" || action.branch === before.branch) return before.branch!;
  if (action.kind === "push") {
    const workspace = preloadedWorkspace ?? (await readGitWorkspace(before, signal));
    if (findBranch(workspace, action.branch)) return action.branch;
  }
  throw new CommandFailedError(`${action.branch} is no longer checked out here.`);
}

async function push(
  action: Extract<VcsAction, { kind: "push" }>,
  before: Checkout,
  parentOf: ParentOf,
  signal: AbortSignal,
): Promise<VcsResult> {
  const cwd = before.path;
  const targetBranch = action.branch;
  const [branchHead, remotes] = await Promise.all([
    targetBranch === before.branch
      ? before.head
      : optionalGit(
          cwd,
          ["rev-parse", "--verify", "--quiet", `refs/heads/${targetBranch}^{commit}`],
          signal,
        ),
    remotesForBranch(cwd, targetBranch, parentOf, signal),
  ]);
  const remote = remotes.pushRemote;
  if (!remote || !branchHead)
    throw new CommandFailedError("This branch has no commit or configured push remote.");
  if (remotes.configuredTracking && remotes.configuredTracking.remote !== remote) {
    throw new CommandFailedError(
      "The push remote differs from this branch's upstream. Choose a matching upstream before pushing here.",
    );
  }
  await fetchRemote(cwd, remote, signal);
  await branchUnchanged(before, targetBranch, branchHead, signal);
  // Never onto another branch's name, whatever the upstream says.
  const ref = `refs/heads/${targetBranch}`;
  const expected = await remoteTip(cwd, remote, ref, signal);
  if (expected === branchHead) return UP_TO_DATE;
  if (expected) {
    const confirm = await checkRemotePush(cwd, remote, ref, branchHead, expected, action, signal);
    if (confirm) return confirm;
  }
  await branchUnchanged(before, targetBranch, branchHead, signal);
  await publish(cwd, remote, ref, branchHead, expected, signal);
  // The upstream is set only after publication: a first one, one naming
  // another branch (where this branch was cut from, which would take the
  // next push), or one naming no remote; a fork's default branch gets its
  // push remote. Written as config, so it holds without a fetch refspec that
  // covers the branch, as a single-branch clone has.
  const { upstream } = remotes;
  if (upstream !== "own")
    await pointUpstream(cwd, targetBranch, remote, upstream, signal).catch((error: unknown) => {
      throw new CommandFailedError(
        `Published ${targetBranch}, but its upstream could not be configured. ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  return DONE;
}

/** Brings the branch up to its target by rebasing it onto the target's newest commit. */
async function rebase(
  action: Extract<VcsAction, { kind: "pull" }>,
  before: Checkout,
  signal: AbortSignal,
  preloadedWorkspace?: WorkspaceValue,
): Promise<VcsResult> {
  const cwd = before.path;
  if (await hasLowerBranches(before, signal, preloadedWorkspace)) {
    throw new CommandFailedError(
      "Pulling a stacked worktree with plain git would orphan its lower branches. Run but pull instead.",
    );
  }
  await clean(cwd, signal, preloadedWorkspace);
  const prior = await readGitDetails(before, signal);
  if (!prior.target)
    throw new CommandFailedError("The checkout has no remote default branch to pull.");
  await fetchRemote(cwd, prior.target.remote, signal);
  await unchanged(before, signal);
  const destination = (await readGitDetails(before, signal)).target;
  if (!destination || !before.head)
    throw new CommandFailedError("The branch or its target no longer exists.");
  const count = await countCommits(cwd, `${before.head}..${destination.head}`, signal);
  if (count === 0) return UP_TO_DATE;
  // A merge preview does not predict every intermediate replay conflict, so
  // ask about the branch before a divergent rebase can leave a stopped replay.
  const ancestor = await runGitCommand(
    cwd,
    ["merge-base", "--is-ancestor", before.head, destination.head],
    signal,
  );
  if (ancestor.code !== 0 && ancestor.code !== 1)
    throw new CommandFailedError(ancestor.stderr.trim() || "The target could not be compared.");
  if (ancestor.code === 1 && !action.accepted?.conflicted.includes(before.branch!)) {
    return {
      status: "confirm",
      risk: { conflicted: [before.branch!], overlapsUncommitted: false },
      loss: null,
    };
  }
  await unchanged(before, signal);
  await runGit(cwd, ["rebase", "--no-autostash", destination.head], signal);
  return DONE;
}

/** Detaches the checkout at `destination` and deletes the landed branch. */
async function remove(before: Checkout, destination: string, signal: AbortSignal) {
  const cwd = before.path;
  await unchanged(before, signal);
  await clean(cwd, signal);
  await runGit(cwd, ["switch", "--detach", destination], signal);
  try {
    await runGit(cwd, ["update-ref", "-d", `refs/heads/${before.branch}`, before.head!], signal);
  } catch (error) {
    const current = await readCheckout(cwd, signal);
    let restored = false;
    if (current?.branch === null && current.head === destination) {
      const ref = await runGit(
        cwd,
        ["rev-parse", "--verify", "--quiet", `refs/heads/${before.branch}`],
        signal,
      ).catch(() => "");
      if (ref.trim() === before.head)
        restored = await runGit(cwd, ["switch", before.branch!], signal).then(
          () => true,
          () => false,
        );
    }
    throw new CommandFailedError(
      `The branch could not be deleted. ${restored ? "The original branch was reattached." : "The checkout remains detached."} No worktree was removed. ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const removed = await runGitCommand(
    cwd,
    ["config", "--local", "--remove-section", `branch.${before.branch}`],
    signal,
  );
  if (removed.code !== 0) {
    const escaped = before.branch!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const remaining = await runGitCommand(
      cwd,
      ["config", "--local", "--get-regexp", `^branch\\.${escaped}\\.`],
      signal,
    );
    if (remaining.code !== 1)
      throw new CommandFailedError(
        "The branch was deleted, but its local branch configuration could not be removed. The checkout remains detached and its files were preserved. Remove the stale branch configuration before recreating this branch.",
      );
  }
}

/** A single contribution retains its authorship; a squash uses the committer's identity. */
async function landingCommit(
  cwd: string,
  source: { head: string; parent: string; tree: string; message: string; single: boolean },
  signal: AbortSignal,
): Promise<string> {
  const original = source.single
    ? (
        await runGit(
          cwd,
          ["show", "-s", "--format=%P%x00%an%x00%ae%x00%aI", source.head, "--"],
          signal,
        )
      )
        .trimEnd()
        .split("\0")
    : null;
  if (original && original.length !== 4)
    throw new CommandFailedError(
      "The original commit's author could not be read. Land stopped before publication.",
    );
  // Reusing the original object also retains its message, signature, and identity.
  if (original?.[0] === source.parent) return source.head;
  const signing = await runGit(cwd, ["config", "--bool", "--get", "commit.gpgsign"], signal).catch(
    () => "false",
  );
  return (
    await runGit(
      cwd,
      [
        "commit-tree",
        ...(signing.trim() === "true" ? ["-S"] : []),
        source.tree,
        "-p",
        source.parent,
        "-m",
        source.message,
      ],
      signal,
      original
        ? {
            env: {
              GIT_AUTHOR_NAME: original[1],
              GIT_AUTHOR_EMAIL: original[2],
              GIT_AUTHOR_DATE: original[3],
            },
          }
        : {},
    )
  ).trim();
}

/** The branch's own commits since its target, and its newest commit's whole message. */
async function ownCommits(details: GitDetails, signal: AbortSignal) {
  const { checkout, base } = details;
  const head = checkout.head!;
  const [count, message] = await Promise.all([
    countCommits(checkout.path, base ? `${base}..${head}` : head, signal),
    runGit(checkout.path, ["show", "-s", "--format=%B", head, "--"], signal),
  ]);
  return { count, message: message.trimEnd() };
}

async function land(
  action: Extract<VcsAction, { kind: "land" }>,
  before: Checkout,
  signal: AbortSignal,
  preloadedWorkspace?: WorkspaceValue,
): Promise<VcsResult> {
  const cwd = before.path;
  if (await hasLowerBranches(before, signal, preloadedWorkspace)) {
    throw new CommandFailedError(
      `${before.branch} has branches below it in this stack, and plain git can only land a standalone branch.`,
    );
  }
  await clean(cwd, signal, preloadedWorkspace);
  const initial = await readGitDetails(before, signal);
  if (!initial.target)
    throw new CommandFailedError("The checkout has no remote default branch to land on.");
  await fetchRemote(cwd, initial.target.remote, signal);
  await unchanged(before, signal);
  const details = await readGitDetails(before, signal);
  const target = details.target;
  if (!target || !before.head || !before.branch)
    throw new CommandFailedError("The branch or landing target no longer exists.");
  if (target.name === before.branch)
    throw new CommandFailedError("The checked-out branch is already the landing target.");
  const own = await ownCommits(details, signal);
  if (own.count === 0) return UP_TO_DATE;
  if (own.count > 1 !== (action.message !== null))
    throw new CommandFailedError(
      "The branch's commits changed. Refresh and choose Land again to confirm its commit message.",
    );
  const message = action.message ?? own.message;
  const merge = await runGitCommand(
    cwd,
    ["merge-tree", "--write-tree", "--no-messages", target.head, before.head],
    signal,
  );
  if (merge.code === 1)
    throw new CommandFailedError(
      "Land stopped before publication: the branch conflicts with its target. Pull the target and resolve the conflicts first.",
    );
  if (merge.code !== 0)
    throw new CommandFailedError(
      `The landing tree could not be prepared. Land requires Git 2.38 or newer. ${merge.stderr.trim()}`,
    );
  const tree = merge.stdout.split(/\r?\n/, 1)[0]?.trim() ?? "";
  if (!/^[0-9a-f]{40,64}$/.test(tree))
    throw new CommandFailedError("Git returned an invalid landing tree.");
  const targetTree = (await runGit(cwd, ["rev-parse", `${target.head}^{tree}`], signal)).trim();
  if (tree === targetTree) return UP_TO_DATE;
  const commit = await landingCommit(
    cwd,
    { head: before.head, parent: target.head, tree, message, single: own.count === 1 },
    signal,
  );
  await unchanged(before, signal);
  await clean(cwd, signal);
  await publish(cwd, target.remote, `refs/heads/${target.name}`, commit, target.head, signal);
  try {
    await remove(before, commit, signal);
  } catch (error) {
    throw new CommandFailedError(
      `Published the landing commit to ${target.remote}/${target.name}, but local cleanup stopped. Refresh before another action. ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return DONE;
}

/**
 * Runs one write in the plain checkout at `cwd`. Callers serialize writes
 * per Git directory. `parentOf` answers whether the checkout is a fork, and
 * never waits on GitHub: the host passes what its question before the
 * write's queue found (`primed` in fork.ts).
 */
export async function runGitWrite(
  cwd: string,
  action: VcsAction,
  signal: AbortSignal,
  parentOf: ParentOf = hostForge.known,
  preloaded?: { checkout?: Checkout; workspace?: WorkspaceValue },
): Promise<VcsResult> {
  if (action.kind === "track") return trackBranch(cwd, action.branch, parentOf, signal);
  const before = preloaded?.checkout ?? (await readCheckout(cwd, signal));
  if (!before?.branch)
    throw new CommandFailedError("Check out a named branch before running this action.");
  if (before.gitbutler)
    throw new CommandFailedError(
      "This checkout is a GitButler workspace. Read it as GitButler to change it.",
    );
  const targetBranch = await ensureWritableBranch(before, action, signal, preloaded?.workspace);
  await idle(before.gitDir);
  await notApplied(before, targetBranch, signal);
  switch (action.kind) {
    case "push":
      return push(action, before, parentOf, signal);
    case "pull":
      return rebase(action, before, signal, preloaded?.workspace);
    case "land":
      return land(action, before, signal, preloaded?.workspace);
    case "delete": {
      if (!before.head)
        throw new CommandFailedError("An unborn branch has no commit to preserve before deletion.");
      // Plain git deletes the checked-out branch: the checkout is left detached at its head.
      await remove(before, before.head, signal);
      return DONE;
    }
    case "commit":
      return commit(action, before.path, signal);
    case "rename":
      await runGit(before.path, ["check-ref-format", "--branch", action.name], signal);
      await runGit(before.path, ["branch", "-m", before.branch, action.name], signal);
      // Its upstream still names the old branch, which is never its remote: the
      // next push publishes the new name, and the old remote branch keeps its PR.
      if (
        (await optionalGit(
          before.path,
          ["config", "--get", `branch.${action.name}.merge`],
          signal,
        )) !== null
      )
        await runGit(before.path, ["branch", "--unset-upstream", action.name], signal);
      return DONE;
  }
}

/**
 * Commits exactly the reader's paths, whatever else is staged: they are
 * staged (new, changed or deleted) and committed alone. Pathspecs are
 * literal, so a file named `*.ts` is that file.
 */
async function commit(
  action: Extract<VcsAction, { kind: "commit" }>,
  cwd: string,
  signal: AbortSignal,
): Promise<VcsResult> {
  await runGit(cwd, ["--literal-pathspecs", "add", "--all", "--", ...action.paths], signal);
  await runGit(
    cwd,
    [
      "--literal-pathspecs",
      "commit",
      "--quiet",
      "--message",
      action.message,
      "--",
      ...action.paths,
    ],
    signal,
  );
  return DONE;
}
