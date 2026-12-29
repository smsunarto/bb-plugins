/**
 * What a shell command says git did: the branches it made and the commits it
 * wrote. It would rather miss some than claim another thread's: the thread's
 * next edit or commit makes up for one missed.
 */
import { commandsIn } from "./shell-commands.ts";

/** Git's claims kept from one command. */
const MAX_CLAIMS = 50;
const MAX_OUTPUT = 1024 * 1024;

type GitCall = { name: string; args: readonly string[] };

/** Git's subcommand and its arguments, when the command runs git. */
function gitCall(words: readonly string[]): GitCall[] {
  if (!/(?:^|\/)git$/.test(words[0]!)) return [];
  let at = 1;
  while (words[at]?.startsWith("-")) at += /^-[cC]$/.test(words[at]!) ? 2 : 1;
  const name = words[at];
  return name === undefined ? [] : [{ name, args: words.slice(at + 1) }];
}

/** The word after the first of these options. */
function valueOf(args: readonly string[], option: RegExp): string | undefined {
  const at = args.findIndex((arg) => option.test(arg));
  return at < 0 ? undefined : args[at + 1];
}

/** The option before the branch each of these makes. */
const MAKES = new Map([
  ["switch", /^-(?:-create|[a-z]*[cC])$/],
  ["checkout", /^-[a-z]*[bB]$/],
  ["worktree", /^-[bB]$/],
]);

function branchMade({ name, args }: GitCall): string[] {
  const option = MAKES.get(name);
  const branch = name === "branch" ? args[0] : option && valueOf(args, option);
  return branch && !branch.startsWith("-") ? [branch] : [];
}

/** A subject as it is compared: without the quotes and backslashes a shell takes from a message. */
export const plainSubject = (subject: string): string => subject.replace(/["\\]/g, "").trim();

/** With one of these `git commit` commits nothing. */
const ONLY_SHOWS = /^(?:--(?:dry-run|porcelain|short|long|help)|-[hz])$/;

/** The subject of a `git commit -m`: past the `$(cat <<EOF` an agent writes a long message with. */
function subjectGiven({ name, args }: GitCall): string[] {
  if (name !== "commit" || args.some((arg) => ONLY_SHOWS.test(arg))) return [];
  const lines = (valueOf(args, /^(?:--message|-[a-ln-z]*m)$/) ?? "").split("\n", 20);
  const from = lines[0]!.startsWith("$(") ? 1 : 0;
  return [lines.slice(from).map(plainSubject).find(Boolean) ?? ""].filter(Boolean);
}

/** The line git prints for a commit it made: `[branch 1a2b3c4] subject`. */
const COMMITTED = /^\[[^\]\n]{1,300} ([0-9a-f]{7,40})\]/gm;
/** Subcommands that print it. */
const COMMITTERS = new Set(["commit", "cherry-pick", "revert"]);

/** What a command made. */
export type Made = {
  branches: string[];
  /** Short ids of its commits, from its output. */
  commits: string[];
  /** Subjects it gave its commits, by `plainSubject`, as a quiet commit prints no id. */
  subjects: string[];
};

/**
 * What a finished command made. What it was asked to do counts only if the
 * whole line `succeeded` and holds no `||`, which hides a part that failed.
 * What git printed always counts.
 */
export function madeByCommand(command: string, printed: string, succeeded = true): Made {
  if (!command.includes("git")) return { branches: [], commits: [], subjects: [] };
  const output = printed.slice(-MAX_OUTPUT);
  const calls = commandsIn(command).flatMap(gitCall);
  const certain = succeeded && !command.includes("||");
  // A line that also goes to the branch without making it may have found it there.
  const goneTo = new Set(
    calls.flatMap((call) =>
      /^(?:switch|checkout)$/.test(call.name) && branchMade(call).length === 0 ? call.args : [],
    ),
  );
  const made = (branch: string) =>
    output.includes(`new branch '${branch}'`) ||
    (certain && !goneTo.has(branch) && !output.includes(`'${branch}' already exists`));
  const commits = calls.some(({ name }) => COMMITTERS.has(name))
    ? Array.from(output.matchAll(COMMITTED), ([, id]) => id!)
    : [];
  return {
    branches: [...new Set(calls.flatMap(branchMade))].slice(0, MAX_CLAIMS).filter(made),
    commits: commits.slice(-MAX_CLAIMS),
    subjects: certain ? calls.flatMap(subjectGiven).slice(-MAX_CLAIMS) : [],
  };
}
