/**
 * What git said it did while a shell command ran: the branches it made and
 * the commits it wrote. Only git's own lines count, never what the command
 * asked for, as a command can be skipped, fail quietly or do nothing. Work
 * git printed nothing about is missed until the thread edits a file.
 */
import { githubRepo } from "../core/ids.ts";
import { parsePrReference, prKey } from "../core/watch.ts";

const MAX_OUTPUT = 1024 * 1024;

/** Kept from one command, so a noisy one leaves room for what the thread did before. */
const MAX_CLAIMS = 50;

const GIT = /(?:^|[\s;|&("'`/])git\s/;
const COMMITS = /\b(?:commit|cherry-pick|revert)\b/;
const PUSHES = /\bpush\b/;
/** `[branch 1a2b3c4] subject` */
const COMMITTED = /^\[[^\]\r\n\u2028\u2029]{1,300} ([0-9a-f]{7,40})\]/gm;
const NAME = String.raw`([^'\r\n\u2028\u2029]{1,300})`;
/** A new branch here. */
const NEW_BRANCH = new RegExp(
  String.raw`^(?:Switched to a new branch '${NAME}'|Preparing worktree \(new branch '${NAME}'\))`,
  "gm",
);
/** Below `To`, a branch pushed for the first time; below `From`, one got from the remote. */
const NEW_ON_REMOTE = /^(?:(From|To) \S| \* \[new branch\] +(\S{1,300}) -> (\S{1,300})$)/gm;
/** `'origin/main'`, or before git 2.35 `remote branch 'main' from 'origin'`. */
const TRACKS = new RegExp(
  String.raw`^[bB]ranch '${NAME}' set up to track (?:remote branch '|'[^'/\r\n\u2028\u2029]{1,300}/)${NAME}'`,
  "gm",
);

/** Branch names, and the short ids of commits. */
export type Made = { branches: string[]; commits: string[] };

const latest = (found: string[]) => [...new Set(found.reverse())].slice(0, MAX_CLAIMS).reverse();

/**
 * Branches first pushed from what is checked out or by their own name: from a
 * commit's id, it can be another thread's work. `pushed`: whether a line with
 * neither header above it is a push's, as a cut one can be.
 */
function firstPushed(output: string, pushed: boolean): string[] {
  const branches: string[] = [];
  for (const [, header, from, to] of output.matchAll(NEW_ON_REMOTE))
    if (header) pushed = header === "To";
    else if (pushed && (from === "HEAD" || from === to)) branches.push(to!);
  return branches;
}

export function madeByCommand(command: string, printed: string): Made {
  if (!GIT.test(command)) return { branches: [], commits: [] };
  const output = printed.slice(-MAX_OUTPUT);
  const tracks = Array.from(output.matchAll(TRACKS), ([, branch, on]) => ({ branch: branch!, on }));
  // Going to a branch that is only on the remote makes one here too, by the same name.
  const fetched = new Set(tracks.flatMap(({ branch, on }) => (branch === on ? [branch] : [])));
  const made = Array.from(output.matchAll(NEW_BRANCH), ([, here, elsewhere]) => here ?? elsewhere!);
  return {
    branches: latest([
      ...made.filter((branch) => !fetched.has(branch)),
      ...tracks.flatMap(({ branch, on }) => (branch === on ? [] : [branch])),
      ...firstPushed(output, PUSHES.test(command)),
    ]),
    commits: COMMITS.test(command)
      ? latest(Array.from(output.matchAll(COMMITTED), ([, id]) => id!))
      : [],
  };
}

/** Only successful write output can identify a PR. In particular a URL from gh pr view,
 * review, checks or comment is never evidence. Ambiguous output needs an explicit claim. */
export function publications(command: string, printed: string): string[] {
  const output = printed.slice(-MAX_OUTPUT);
  const found: string[] = [];
  if (
    /(?:^|[;&|\n'"\x60(])\s*(?:\S+\/)?gh\s+pr\s+(?:create|edit)\b/.test(command) &&
    !/\bgh\s+pr\s+(?!create\b|edit\b)|--dry-run/.test(command)
  ) {
    // gh mixes progress and warnings with stdout. A chained push may print
    // other URLs before gh prints the resulting PR on a line of its own.
    const url = output.match(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+\r?$/gm)?.at(-1);
    const ref = url && parsePrReference(url);
    if (ref) found.push(prKey(ref).toLowerCase());
  }
  if (GIT.test(command) && PUSHES.test(command) && !/(?:--dry-run|\s-[^-\s]*n\b)/.test(command)) {
    let remote: ReturnType<typeof githubRepo> = null;
    for (const line of output.split(/\r?\n/)) {
      if (line.startsWith("To ")) remote = githubRepo(line.slice(3));
      else if (line.startsWith("From ")) remote = null;
      else if (remote) {
        // A new branch has no PR yet. For an update retain the destination AND
        // the pushed revision: reusing the branch must not claim the next PR.
        const update =
          /^ [ +] +[a-f0-9]{4,64}\.{2,3}([a-f0-9]{4,64}) +\S+ -> (\S{1,300})(?: \(forced update\))?$/.exec(
            line,
          );
        if (update)
          found.push(`gh:${remote.owner}/${remote.name}:${remote.owner}:${update[2]}:${update[1]}`);
      }
    }
  }
  return latest(found);
}
