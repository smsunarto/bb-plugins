/**
 * What a shell command says git did: the branches it made and the commits it
 * wrote, from its words and its output. Every scan takes one pass over
 * either, as an agent chose both.
 */
import { commandsIn, program } from "./shell-commands.ts";

/** Git's claims kept from one command. */
const MAX_CLAIMS = 50;

/** Git's own options whose value is the next word. */
const VALUED = new Set(["-c", "-C", "--git-dir", "--work-tree", "--namespace"]);

/** Git's subcommand and its arguments, when the command runs git. */
function gitCall(words: readonly string[]): { name: string; args: readonly string[] } | null {
  if (program(words[0]) !== "git") return null;
  let at = 1;
  while (words[at]?.startsWith("-")) at += VALUED.has(words[at]!) ? 2 : 1;
  const name = words[at];
  return name === undefined ? null : { name, args: words.slice(at + 1) };
}

const isShort = (arg: string) => arg.length > 1 && arg[0] === "-" && arg[1] !== "-";
/** Short options that take no value, so another can follow in the same word. */
const NO_VALUE = new Set("aefinpqsv");

/** What follows one of these short options in the same word: `x` of `-cx` or `-qcx`, "" of `-c`. */
function afterShort(arg: string, short: string): string | null {
  if (!isShort(arg)) return null;
  let flag = 1;
  while (flag < arg.length && NO_VALUE.has(arg[flag]!)) flag++;
  return flag < arg.length && short.includes(arg[flag]!) ? arg.slice(flag + 1) : null;
}

/** The value of the first of these options: `-c x`, `-cx`, `-qc x`, `--create x` or `--create=x`. */
function valueOf(args: readonly string[], short: string, long: ReadonlySet<string>): string | null {
  for (const [index, arg] of args.entries()) {
    if (arg === "--") return null;
    const following = args[index + 1] ?? null;
    if (long.has(arg)) return following;
    const equals = arg.indexOf("=");
    if (equals > 0 && long.has(arg.slice(0, equals))) return arg.slice(equals + 1);
    const value = afterShort(arg, short);
    if (value !== null) return value || following;
  }
  return null;
}

const SWITCH_MAKES = new Set(["--create", "--force-create", "--orphan"]);
const ORPHAN = new Set(["--orphan"]);
const NO_LONG: ReadonlySet<string> = new Set();
const MESSAGE = new Set(["--message"]);

/** `git branch` with one of these lists, deletes or configures. */
const BRANCH_ELSE = new Set(
  (
    "--delete --list --all --remotes --show-current --contains --no-contains --merged --no-merged " +
    "--points-at --format --sort --set-upstream-to --unset-upstream --edit-description --verbose"
  ).split(" "),
);

function madeByBranch(args: readonly string[]): string | null {
  const flags = args.filter((arg) => arg.startsWith("-"));
  const shorts = flags.filter(isShort).join("");
  if (flags.some((flag) => BRANCH_ELSE.has(flag.split("=", 1)[0]!)) || /[dDlaruv]/.test(shorts))
    return null;
  const names = args.filter((arg) => !arg.startsWith("-"));
  const renames = /[mMcC]/.test(shorts) || flags.includes("--move") || flags.includes("--copy");
  return (renames ? names.at(-1) : names[0]) ?? null;
}

function madeBranch({ name, args }: GitCall): string | null {
  if (name === "switch") return valueOf(args, "cC", SWITCH_MAKES);
  if (name === "checkout") return valueOf(args, "bB", ORPHAN);
  if (name === "branch") return madeByBranch(args);
  if (name === "worktree" && args[0] === "add") return valueOf(args, "bB", NO_LONG);
  return null;
}

/**
 * A subject as it is compared: without the quotes and backslashes a shell
 * takes from a here-document written inside a quoted `-m`.
 */
export const plainSubject = (subject: string): string => subject.replace(/["\\]/g, "").trim();

/** The subject of a `-m` value: past the `$(cat <<EOF` an agent writes a long message with. */
function subjectOf(message: string): string {
  const lines = message.split("\n", 20).map((line) => line.trim());
  const from = lines[0]!.startsWith("$(") && lines[0]!.includes("<<") ? 1 : 0;
  return lines.slice(from).find(Boolean) ?? "";
}

/** The commits git says it made: lines like `[branch 1a2b3c4] subject`. */
function commitsSaid(output: string): string[] {
  const ids: string[] = [];
  for (let at = 0; at < output.length && ids.length < MAX_CLAIMS;) {
    const stop = output.indexOf("\n", at);
    const end = stop < 0 ? output.length : stop;
    if (output[at] === "[") {
      const inside = output.slice(at + 1, Math.min(end, at + 500)).split("]", 1)[0]!;
      const id = inside.slice(inside.lastIndexOf(" ") + 1);
      if (/^[0-9a-f]{7,40}$/.test(id)) ids.push(id);
    }
    at = end + 1;
  }
  return ids;
}

/** Subcommands that write a commit and say so. */
const COMMITTERS = new Set(["commit", "cherry-pick", "revert"]);

/** What a command made. */
export type Made = {
  branches: string[];
  /** Short ids of its commits, from its output. */
  commits: string[];
  /** Subjects it gave its commits, by `plainSubject`, for one git printed no id for. */
  subjects: string[];
};

type GitCall = NonNullable<ReturnType<typeof gitCall>>;

/** The subjects a `git commit` gave. With no message of its own it reads one, which the command may have written. */
function subjectsGiven({ name, args }: GitCall, documents: readonly string[]): string[] {
  if (name !== "commit") return [];
  const message = valueOf(args, "m", MESSAGE);
  return (message === null ? documents : [subjectOf(message)]).map(plainSubject).filter(Boolean);
}

/** Whether the branch was made; `unsure` when the line's end does not say, so git itself must. */
const wasMade = (branch: string, unsure: boolean, output: string) =>
  !output.includes(`'${branch}' already exists`) &&
  (!unsure || output.includes(`new branch '${branch}'`));

/**
 * What a finished command made. One that `failed` can have failed after git
 * did its part, so only what git printed counts, never what it was asked.
 */
export function madeByCommand(command: string, output: string, failed = false): Made {
  if (!command.includes("git")) return { branches: [], commits: [], subjects: [] };
  const { parts, documents } = commandsIn(command);
  const calls = parts.flatMap(({ words, maybe }) => {
    const git = gitCall(words);
    return git ? [{ ...git, maybe }] : [];
  });
  const branches = new Map<string, boolean>();
  for (const call of calls) {
    const branch = madeBranch(call);
    if (branch) branches.set(branch, (branches.get(branch) ?? true) && call.maybe);
  }
  const commits = calls.filter(
    ({ name, args }) => COMMITTERS.has(name) && !args.includes("--dry-run"),
  );
  const subjects = new Set(commits.flatMap((call) => subjectsGiven(call, documents)));
  return {
    branches: [...branches]
      .slice(0, MAX_CLAIMS)
      .flatMap(([branch, maybe]) => (wasMade(branch, maybe || failed, output) ? [branch] : [])),
    commits: commits.length > 0 ? commitsSaid(output) : [],
    subjects: failed ? [] : [...subjects].slice(0, MAX_CLAIMS),
  };
}
