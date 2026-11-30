/**
 * Reading git config the way the publish rules need it: many keys in one
 * `git config` call, and the remotes it names.
 */
import { CommandFailedError, runGitCommand } from "./cli.ts";

/**
 * Every value whose key matches `pattern`, an extended regular expression
 * over keys as git writes them (section and name in lower case, the
 * subsection as it is), in one read. A key set more than once keeps its
 * last value, as `git config --get` does.
 */
export async function configValues(
  cwd: string,
  pattern: string,
  signal: AbortSignal,
): Promise<Map<string, string>> {
  const result = await runGitCommand(cwd, ["config", "-z", "--get-regexp", pattern], signal);
  if (result.code !== 0 && result.code !== 1)
    throw new CommandFailedError(result.stderr.trim() || "Git could not read this repository.");
  const values = new Map<string, string>();
  for (const entry of result.stdout.split("\0")) {
    const newline = entry.indexOf("\n");
    if (newline !== -1) values.set(entry.slice(0, newline), entry.slice(newline + 1));
  }
  return values;
}

/** The pattern that matches every remote's URL, for `remotesOf`. */
export const REMOTE_URLS = "remote\\..+\\.url";

/** The remotes the values name, each with its URL. */
export function remotesOf(values: ReadonlyMap<string, string>): Map<string, string> {
  const remotes = new Map<string, string>();
  for (const [key, url] of values)
    if (key.startsWith("remote.") && key.endsWith(".url"))
      remotes.set(key.slice("remote.".length, -".url".length), url);
  return remotes;
}

/** `origin`, else the only remote; null when neither names one. */
export function defaultRemote(remotes: Iterable<string>): string | null {
  const names = [...remotes];
  if (names.includes("origin")) return "origin";
  return names.length === 1 ? names[0]! : null;
}
