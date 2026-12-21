/**
 * Plain-git reads of a checkout for other plugins (core/checkout-reads.ts):
 * its status against a base branch, and the files and patches of its
 * uncommitted work, its branch, or one commit. Untracked files count as
 * added, as git status shows them.
 */
import { access } from "node:fs/promises";
import {
  MAX_CHECKOUT_COMMITS,
  MAX_CHECKOUT_FILES,
  type CheckoutCommit,
  type CheckoutFile,
  type CheckoutFiles,
  type CheckoutHead,
  type CheckoutPatchFile,
  type CheckoutStatus,
  type CheckoutTarget,
} from "../core/checkout-reads.ts";
import type { FilePatch } from "../core/change.ts";
import { readCheckout, type Checkout } from "./checkout.ts";
import { CommandFailedError, optionalGit, runGit } from "./cli.ts";
import {
  type GitFileStatus,
  MAX_PATCH_CHARS,
  missingStagedPaths,
  readGitStatus,
  trackedPatches,
} from "./git-workspace.ts";
import { mapLimited } from "./pool.ts";
import { compareRemote, parseRawAndNumstat } from "./range.ts";
import { countUntrackedFile, untrackedFilePatch } from "./untracked.ts";

/** Untracked files larger than this are listed without counting their lines. */
const MAX_COUNTED_BYTES = 4 * 1024 * 1024;
/** Maximum concurrent untracked file probes. */
const UNTRACKED_CONCURRENCY = 16;
/** Most files, and changed lines, whose patches a files read includes. */
const INLINE_FILES = 50;
const INLINE_LINES = 3000;

const DIFF_STAT_ARGS = [
  "-c",
  "core.quotePath=false",
  "--literal-pathspecs",
  "diff",
  "--no-color",
  "--no-ext-diff",
  "-M",
  "-z",
  "--raw",
  "--numstat",
  "--no-abbrev",
];

async function emptyTree(cwd: string, signal: AbortSignal): Promise<string> {
  return (
    await runGit(cwd, ["hash-object", "-t", "tree", "--stdin"], signal, { input: "" })
  ).trim();
}

const commitOf = (cwd: string, ref: string, signal: AbortSignal) =>
  optionalGit(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], signal);

/** A base branch's commit: the remote's copy where there is one, as it is the one a pull request targets, else the local branch. */
export async function branchCommit(
  cwd: string,
  name: string,
  signal: AbortSignal,
  remote?: string | null,
): Promise<string | null> {
  const resolvedRemote = remote === undefined ? await compareRemote(cwd, signal) : remote;
  return (
    (resolvedRemote
      ? await commitOf(cwd, `refs/remotes/${resolvedRemote}/${name}`, signal)
      : null) ?? (await commitOf(cwd, `refs/heads/${name}`, signal))
  );
}

async function resolveDefaultBranch(
  cwd: string,
  remote: string | null,
  signal: AbortSignal,
): Promise<{ name: string; sha: string | null } | null> {
  if (remote) {
    const head = await optionalGit(
      cwd,
      ["symbolic-ref", "-q", "--short", `refs/remotes/${remote}/HEAD`],
      signal,
    );
    if (head?.startsWith(`${remote}/`)) {
      const name = head.slice(remote.length + 1);
      const sha = await branchCommit(cwd, name, signal, remote);
      return { name, sha };
    }
  }
  for (const name of ["main", "master"]) {
    const sha = await branchCommit(cwd, name, signal, remote);
    if (sha) return { name, sha };
  }
  return null;
}

/** The remote's default branch, else `main` or `master` where one exists. */
export async function defaultBranch(cwd: string, signal: AbortSignal): Promise<string | null> {
  const remote = await compareRemote(cwd, signal);
  return (await resolveDefaultBranch(cwd, remote, signal))?.name ?? null;
}

function headOf(checkout: Checkout): CheckoutHead {
  if (checkout.head === null) return { kind: "unborn", name: checkout.branch };
  if (checkout.branch === null) return { kind: "detached", sha: checkout.head };
  return { kind: "branch", name: checkout.branch, sha: checkout.head };
}

/** What `git diff` compares for a target: one commit against the working tree, or two commits. */
type Ends = { revs: string[]; untracked: boolean; includeStaged?: boolean };

async function endsOf(
  checkout: Checkout,
  target: CheckoutTarget,
  signal: AbortSignal,
): Promise<Ends> {
  const cwd = checkout.path;
  if (target.kind === "commit") {
    const sha = await commitOf(cwd, target.sha, signal);
    if (!sha) throw new CommandFailedError(`This checkout has no commit ${target.sha}.`);
    // A merge's own diff is against its first parent; a root commit's against nothing.
    const parent = (await commitOf(cwd, `${sha}^`, signal)) ?? (await emptyTree(cwd, signal));
    return { revs: [parent, sha], untracked: false };
  }
  if (target.kind === "uncommitted" || checkout.head === null)
    return {
      revs: [checkout.head ?? (await emptyTree(cwd, signal))],
      untracked: true,
      includeStaged: target.kind === "uncommitted",
    };
  const base = await branchCommit(cwd, target.base, signal);
  if (!base) throw new CommandFailedError(`This checkout has no branch ${target.base}.`);
  const from = await optionalGit(cwd, ["merge-base", checkout.head, base], signal);
  if (!from)
    throw new CommandFailedError(`This branch has no commit in common with ${target.base}.`);
  return { revs: [from], untracked: true };
}

/** A branch compares the worktree to the merge base. Only an uncommitted
 * read also needs the staged entries used by the commit form. */
async function worktreeState(cwd: string, ends: Ends, signal: AbortSignal) {
  if (ends.includeStaged) {
    const status = await readGitStatus(cwd, signal);
    return { status, untracked: status.untracked };
  }
  if (!ends.untracked) return { status: undefined, untracked: [] };
  const output = await runGit(
    cwd,
    ["-c", "core.quotePath=false", "ls-files", "--others", "--exclude-standard", "-z"],
    signal,
  );
  return { status: undefined, untracked: output.split("\0").filter(Boolean) };
}

/** An untracked file's lines, read from disk; binary when its start holds a NUL, as git judges. */
async function untrackedFile(cwd: string, path: string): Promise<CheckoutFile> {
  const { additions, binary } = await countUntrackedFile(cwd, path, MAX_COUNTED_BYTES);
  return {
    path,
    previousPath: null,
    kind: "added",
    additions,
    deletions: 0,
    binary,
    untracked: true,
  };
}

/** Tracked changes between the ends, then untracked files, each listed once. */
async function changedFiles(cwd: string, ends: Ends, signal: AbortSignal) {
  const [diffOutput, { untracked, status }] = await Promise.all([
    runGit(cwd, [...DIFF_STAT_ARGS, ...ends.revs, "--"], signal),
    worktreeState(cwd, ends, signal),
  ]);
  const changes = parseRawAndNumstat(diffOutput);
  const missing = missingStagedPaths(status, new Set(changes.map((file) => file.path)));
  if (missing.length) {
    const staged = await runGit(cwd, [...DIFF_STAT_ARGS, "--cached", "--", ...missing], signal);
    changes.push(...parseRawAndNumstat(staged));
  }
  const tracked: CheckoutFile[] = changes.map((file) => ({
    path: file.path,
    previousPath: file.previousPath,
    kind: file.kind,
    additions: file.additions,
    deletions: file.deletions,
    binary: file.binary,
    untracked: false,
  }));
  const listed = new Set(tracked.map((file) => file.path));
  const fresh = untracked.filter((path) => !listed.has(path));
  const room = Math.max(0, MAX_CHECKOUT_FILES - tracked.length);
  const counted = await mapLimited(fresh.slice(0, room), UNTRACKED_CONCURRENCY, (path) =>
    untrackedFile(cwd, path),
  );
  const files = [...tracked, ...counted].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
  return { files, total: tracked.length + fresh.length, status };
}

async function patchesOf(
  cwd: string,
  ends: Ends,
  files: readonly (CheckoutPatchFile & { untracked: boolean })[],
  signal: AbortSignal,
  status: GitFileStatus | undefined,
): Promise<FilePatch[]> {
  const tracked = files.filter((file) => !file.untracked);
  // A rename's patch needs its old path in the pathspec too.
  const paths = tracked.flatMap((file) =>
    file.previousPath ? [file.previousPath, file.path] : [file.path],
  );
  const patches = paths.length
    ? (await trackedPatches(cwd, ends.revs, signal, status, paths)).files
    : [];
  const wanted = new Set(files.map((file) => file.path));
  const result = patches.filter((patch) => wanted.has(patch.path));
  let budget = Math.max(
    0,
    MAX_PATCH_CHARS - result.reduce((sum, patch) => sum + patch.patch.length, 0),
  );
  for (const file of files) {
    if (!file.untracked || signal.aborted) continue;
    const patch = await untrackedFilePatch(cwd, file.path, budget, MAX_PATCH_CHARS);
    if (!patch) continue;
    budget = Math.max(0, budget - patch.patch.length);
    result.push(patch);
  }
  return result;
}

/** The first files whose patches fit one read. */
function inline(files: readonly CheckoutFile[]): CheckoutFile[] {
  const picked: CheckoutFile[] = [];
  let lines = 0;
  for (const file of files) {
    if (picked.length === INLINE_FILES) break;
    if (file.binary) continue;
    const size = file.additions + file.deletions;
    if (lines + size > INLINE_LINES) continue;
    lines += size;
    picked.push(file);
  }
  return picked;
}

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

async function checkoutAt(path: string, signal: AbortSignal): Promise<Checkout> {
  const checkout = await readCheckout(path, signal);
  if (!checkout) throw new CommandFailedError("Not a Git checkout.");
  return checkout;
}

export async function readCheckoutFiles(
  path: string,
  target: CheckoutTarget,
  signal: AbortSignal,
): Promise<CheckoutFiles> {
  const checkout = await checkoutAt(path, signal);
  const ends = await endsOf(checkout, target, signal);
  const { files: changed, total, status } = await changedFiles(checkout.path, ends, signal);
  const files = changed.slice(0, MAX_CHECKOUT_FILES);
  const patches = await patchesOf(checkout.path, ends, inline(files), signal, status);
  return { files, truncated: total > files.length, patches };
}

export async function readCheckoutPatches(
  path: string,
  target: CheckoutTarget,
  files: readonly CheckoutPatchFile[],
  signal: AbortSignal,
): Promise<FilePatch[]> {
  const checkout = await checkoutAt(path, signal);
  const ends = await endsOf(checkout, target, signal);
  const state = await worktreeState(checkout.path, ends, signal);
  const untracked = new Set(state.untracked);
  return patchesOf(
    checkout.path,
    ends,
    files.map((file) => ({ ...file, untracked: untracked.has(file.path) })),
    signal,
    state.status,
  );
}

/** `git log -z` with author name and time: four NUL-terminated fields a commit. */
const LOG_FORMAT = "--format=%H%x00%an%x00%at%x00%s";

function parseLog(output: string): CheckoutCommit[] {
  const fields = output.split("\0");
  const commits: CheckoutCommit[] = [];
  for (let index = 0; index + 3 < fields.length; index += 4) {
    const sha = (fields[index] ?? "").replace(/^\n/, "");
    if (sha === "") continue;
    commits.push({
      sha,
      author: fields[index + 1] ?? "",
      authoredAt: Number(fields[index + 2]) * 1000 || 0,
      subject: fields[index + 3] ?? "",
    });
  }
  return commits;
}

async function mergeBaseOf(
  cwd: string,
  head: string,
  base: string,
  signal: AbortSignal,
  remote: string | null,
  knownBaseSha?: string | null,
) {
  const baseHead =
    knownBaseSha !== undefined ? knownBaseSha : await branchCommit(cwd, base, signal, remote);
  if (!baseHead) return null;
  const from = await optionalGit(cwd, ["merge-base", head, baseHead], signal);
  if (!from) return null;
  const [counts, log] = await Promise.all([
    runGit(cwd, ["rev-list", "--left-right", "--count", `${head}...${baseHead}`, "--"], signal),
    runGit(
      cwd,
      [
        "log",
        "-z",
        "--no-show-signature",
        LOG_FORMAT,
        `--max-count=${MAX_CHECKOUT_COMMITS}`,
        `${from}..${head}`,
        "--",
      ],
      signal,
    ),
  ]);
  const [ahead = 0, behind = 0] = counts.trim().split(/\s+/).map(Number);
  return { ahead, behind, commits: parseLog(log) };
}

export async function readCheckoutStatus(
  path: string,
  base: string | null,
  signal: AbortSignal,
): Promise<CheckoutStatus> {
  const checkout = await readCheckout(path, signal);
  if (!checkout) return (await exists(path)) ? { state: "not-git" } : { state: "missing" };
  const cwd = checkout.path;
  const ends = await endsOf(checkout, { kind: "uncommitted" }, signal);
  const [remote, changed] = await Promise.all([
    compareRemote(cwd, signal),
    changedFiles(cwd, ends, signal),
  ]);
  const fallback = await resolveDefaultBranch(cwd, remote, signal);
  const compared = base ?? fallback?.name ?? null;
  const knownSha =
    compared !== null && fallback !== null && compared === fallback.name ? fallback.sha : undefined;
  const mergeBase =
    checkout.head && compared
      ? await mergeBaseOf(cwd, checkout.head, compared, signal, remote, knownSha)
      : null;
  return {
    state: "read",
    head: headOf(checkout),
    defaultBranch: fallback?.name ?? null,
    base: compared,
    uncommitted: {
      files: changed.total,
      additions: changed.files.reduce((sum, file) => sum + file.additions, 0),
      deletions: changed.files.reduce((sum, file) => sum + file.deletions, 0),
    },
    mergeBase,
  };
}
