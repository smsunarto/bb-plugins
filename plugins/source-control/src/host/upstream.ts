import { runGit } from "./cli.ts";
import { cachedGraph } from "./graph-cache.ts";
/** Cap `--cherry-mark` diffing on hugely diverged branches so one branch cannot stall the host. */
const MAX_CHERRY_MARK_COMMITS = 300;

/** Cheap graph-only ahead/behind counts for two commits (or refs), cached by immutable SHAs. */
export async function aheadBehindCommits(
  cwd: string,
  commonDir: string,
  left: string,
  right: string,
  signal: AbortSignal,
): Promise<[number, number]> {
  if (left === right) return [0, 0];
  return cachedGraph(commonDir, "aheadBehind", [left, right], async () => {
    const output = await runGit(
      cwd,
      ["rev-list", "--left-right", "--count", `${left}...${right}`, "--"],
      signal,
    );
    const [ahead = 0, behind = 0] = output.trim().split(/\s+/).map(Number);
    return [ahead || 0, behind || 0] as [number, number];
  });
}

/**
 * Splits a branch and its remote into unmatched local and remote commits.
 * Skips `--cherry-mark` completely whenever `ahead === 0 || behind === 0`,
 * caches results by immutable commit SHAs, and bounds hugely diverged branches.
 */
export async function compareCommitSides(
  cwd: string,
  commonDir: string,
  left: string,
  right: string,
  counts: readonly [number, number],
  signal: AbortSignal,
): Promise<Sides> {
  const [ahead, behind] = counts;
  if (behind === 0) return { local: ahead, remote: 0 };
  if (ahead === 0) return { local: 0, remote: behind };
  return cachedGraph(commonDir, "cherryMark", [left, right], async () => {
    const bounded = ahead + behind > MAX_CHERRY_MARK_COMMITS;
    const args = [
      "rev-list",
      "--left-right",
      "--cherry-mark",
      ...(bounded ? [`--max-count=${MAX_CHERRY_MARK_COMMITS}`] : []),
      `${left}...${right}`,
      "--",
    ];
    const output = await runGit(cwd, args, signal);
    const parsed = countSidesDetail(output);
    if (!bounded || parsed.total < MAX_CHERRY_MARK_COMMITS) {
      return { local: parsed.local, remote: parsed.remote };
    }
    // Truncated: treat uninspected commits conservatively so no real upstream commit is hidden.
    return {
      local: Math.max(parsed.local, ahead - parsed.equivalents),
      remote: Math.max(parsed.remote, behind - parsed.equivalents),
    };
  });
}

/** `refs/remotes/origin/scott/x` as its remote `origin` and branch `scott/x`; null for any other ref. */
export function splitRemoteRef(
  ref: string | null | undefined,
): { remote: string; name: string } | null {
  const rest = ref?.startsWith("refs/remotes/") ? ref.slice("refs/remotes/".length) : null;
  const slash = rest?.indexOf("/") ?? -1;
  if (!rest || slash < 1 || slash === rest.length - 1) return null;
  return { remote: rest.slice(0, slash), name: rest.slice(slash + 1) };
}

/** Commits only the local branch has, and only the remote has, equivalents aside. */
export type Sides = { local: number; remote: number };

function countSidesDetail(output: string): {
  local: number;
  remote: number;
  equivalents: number;
  total: number;
} {
  let local = 0;
  let remote = 0;
  let equivalents = 0;
  let total = 0;
  for (const line of output.split("\n")) {
    if (line.startsWith("<")) {
      local += 1;
      total += 1;
    } else if (line.startsWith(">")) {
      remote += 1;
      total += 1;
    } else if (line.startsWith("=")) {
      equivalents += 1;
      total += 1;
    }
  }
  return { local, remote, equivalents, total };
}

/** `rev-list --left-right --cherry-mark`: `<` local, `>` remote, `=` on both in some form. */
export function countSides(output: string): Sides {
  const { local, remote } = countSidesDetail(output);
  return { local, remote };
}
