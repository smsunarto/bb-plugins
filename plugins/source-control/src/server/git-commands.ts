/**
 * What git said it did while a shell command ran: the branches it made and
 * the commits it wrote. Only git's own lines count, never what the command
 * asked for, as a command can be skipped, fail quietly or do nothing. Work
 * git printed nothing about is missed until the thread edits a file.
 */
const MAX_OUTPUT = 1024 * 1024;

const GIT = /\bgit\b/;
const COMMITS = /\b(?:commit|cherry-pick|revert|merge|am)\b/;
/** `[branch 1a2b3c4] subject` */
const COMMITTED = /^\[[^\]\n]{1,300} ([0-9a-f]{7,40})\]/gm;
/** A new branch here, or the first push of one. */
const NEW_BRANCH =
  /^(?:Switched to a new branch '([^'\n]{1,300})'|Preparing worktree \(new branch '([^'\n]{1,300})'\))/gm;
const FIRST_PUSH = /^ \* \[new branch\] +(\S{1,300}) -> \1$/gm;
const TRACKS = /^branch '([^'\n]{1,300})' set up to track '[^'/\n]{1,300}\/([^'\n]{1,300})'/gm;

/** Branch names, and the short ids of commits. */
export type Made = { branches: string[]; commits: string[] };

export function madeByCommand(command: string, printed: string): Made {
  if (!GIT.test(command)) return { branches: [], commits: [] };
  const output = printed.slice(-MAX_OUTPUT);
  const tracks = Array.from(output.matchAll(TRACKS), ([, branch, on]) => ({ branch: branch!, on }));
  // Going to a branch that is only on the remote makes one here too, by the same name.
  const fetched = new Set(tracks.flatMap(({ branch, on }) => (branch === on ? [branch] : [])));
  const made = Array.from(output.matchAll(NEW_BRANCH), ([, here, elsewhere]) => here ?? elsewhere!);
  return {
    branches: [
      ...made.filter((branch) => !fetched.has(branch)),
      ...tracks.flatMap(({ branch, on }) => (branch === on ? [] : [branch])),
      ...Array.from(output.matchAll(FIRST_PUSH), ([, branch]) => branch!),
    ],
    commits: COMMITS.test(command) ? Array.from(output.matchAll(COMMITTED), ([, id]) => id!) : [],
  };
}
