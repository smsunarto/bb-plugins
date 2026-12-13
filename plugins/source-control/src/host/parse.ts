import { QUOTED_ESCAPES, quotedPath as headerPath } from "../core/quoted-path.ts";
import type { FileChange, FilePatch } from "../core/change.ts";
export type ChangeKind = FileChange["kind"];
export type PatchSet = { files: FilePatch[]; truncated: boolean };
/** The first line of a commit message. */
export function subjectOf(message: string): string {
  return message.split("\n", 1)[0]!.trim();
}

/** A time as UTC ISO, normalized across Git time zones. */
export function isoTime(value: string | null): string | null {
  const time = value === null || value === "" ? Number.NaN : Date.parse(value);
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

function escapeChar(char: string): string {
  if (char === '"' || char === "\\") return `\\${char}`;
  const named = Object.entries(QUOTED_ESCAPES).find(([, value]) => value === char)?.[0];
  return named === undefined
    ? `\\${char.charCodeAt(0).toString(8).padStart(3, "0")}`
    : `\\${named}`;
}

/**
 * A header path written the way git writes it: C-quoted when it holds a quote,
 * a backslash, or a control character. Bare, a newline in a file name would
 * end the header line and the rest of the name would read as patch lines.
 */
export function quotePath(path: string): string {
  const special = (char: string) => char === '"' || char === "\\" || char < " " || char === "\x7f";
  if (![...path].some(special)) return path;
  return `"${[...path].map((char) => (special(char) ? escapeChar(char) : char)).join("")}"`;
}

/**
 * git's own header lines for one change. Pierre parses a real git patch. The
 * `diff --git` and `---`/`+++` lines are what name the file.
 */
function patchHeader(path: string, previousPath: string, kind: ChangeKind): string {
  const before = quotePath(`a/${previousPath}`);
  const after = quotePath(`b/${path}`);
  const lines = [`diff --git ${before} ${after}`];
  if (kind === "added") lines.push("new file mode 100644");
  else if (kind === "deleted") lines.push("deleted file mode 100644");
  else if (previousPath !== path) {
    lines.push(`rename from ${quotePath(previousPath)}`, `rename to ${quotePath(path)}`);
  }
  lines.push(
    kind === "added" ? "--- /dev/null" : `--- ${before}`,
    kind === "deleted" ? "+++ /dev/null" : `+++ ${after}`,
    "",
  );
  return lines.join("\n");
}

const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/;

/**
 * Slices a single oversized hunk to fit `maxChars` and rewrites its `@@` line
 * counts to match the kept lines so the resulting patch stays valid. Returns
 * `""` when even one body line cannot fit.
 */
function truncateSingleHunk(hunk: string, maxChars: number): string {
  const newline = hunk.indexOf("\n");
  if (newline === -1) return "";
  const headerMatch = HUNK_HEADER.exec(hunk.slice(0, newline));
  if (!headerMatch) return "";
  const oldStart = headerMatch[1]!;
  const newStart = headerMatch[2]!;
  const suffix = headerMatch[3]!;
  // Reserve enough room for the rewritten header (its counts never exceed the original hunk's length).
  const maxHeaderLen = `@@ -${oldStart},${hunk.length} +${newStart},${hunk.length} @@${suffix}\n`
    .length;
  if (maxChars <= maxHeaderLen) return "";
  const kept: string[] = [];
  let keptBytes = maxHeaderLen;
  let oldCount = 0;
  let newCount = 0;
  let offset = newline + 1;
  while (offset < hunk.length) {
    const nextNewline = hunk.indexOf("\n", offset);
    if (nextNewline === -1) break;
    const line = hunk.slice(offset, nextNewline + 1);
    if (keptBytes + line.length > maxChars) break;
    if (line.startsWith(" ")) {
      oldCount += 1;
      newCount += 1;
    } else if (line.startsWith("-")) {
      oldCount += 1;
    } else if (line.startsWith("+")) {
      newCount += 1;
    } else if (!line.startsWith("\\")) {
      break;
    }
    kept.push(line);
    keptBytes += line.length;
    offset = nextNewline + 1;
  }
  if (oldCount === 0 && newCount === 0) return "";
  return `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@${suffix}\n${kept.join("")}`;
}

/**
 * Hunk bodies up to a character budget. The cut lands on a hunk boundary so
 * what Pierre receives is still a patch it can parse; a single hunk larger
 * than the whole budget is sliced on a line boundary with a rewritten `@@`
 * header so its line counts stay valid.
 */
export function patchBody(hunks: readonly string[], maxChars: number) {
  let body = "";
  for (const hunk of hunks) {
    if (body.length + hunk.length <= maxChars) {
      body += hunk;
      continue;
    }
    const cut = body === "" ? truncateSingleHunk(hunk, maxChars) : body;
    return { body: cut, truncated: true };
  }
  return { body, truncated: false };
}

type Grouped = {
  change: FileChange;
  previousPath: string;
  tooLarge: boolean;
  hunks: string[];
};

function sidePath(value: string | undefined, prefix: "a/" | "b/"): string | undefined {
  // git ends a path that contains a space with a tab.
  const path = value === undefined ? undefined : headerPath(value.replace(/\t$/, ""));
  return path?.startsWith(prefix) ? path.slice(prefix.length) : undefined;
}

/**
 * The path of a `diff --git` line whose two sides are the same file, which is
 * every change but a rename, and a rename names itself on its own lines.
 */
function diffGitPath(line: string): string | undefined {
  const quoted = /^diff --git "(?:[^"\\]|\\.)*" ("(?:[^"\\]|\\.)*")$/.exec(line)?.[1];
  if (quoted !== undefined) return sidePath(quoted, "b/");
  return /^diff --git a\/(.+) b\/\1$/.exec(line)?.[1];
}

/** One file's `diff --git` block of `git show` output, or null for one it cannot name. */
function gitGroup(chunk: string): Grouped | null {
  const firstHunk = chunk.search(/^@@ /m);
  const header = (firstHunk === -1 ? chunk : chunk.slice(0, firstHunk)).split("\n");
  const field = (prefix: string) =>
    header.find((line) => line.startsWith(prefix))?.slice(prefix.length);
  const pathField = (prefix: string) => {
    const value = field(prefix);
    return value === undefined ? undefined : headerPath(value);
  };
  const previousPath = pathField("rename from ");
  const path =
    pathField("rename to ") ??
    sidePath(field("+++ "), "b/") ??
    // A deleted file's only path is its old one.
    sidePath(field("--- "), "a/") ??
    // A binary file has no ---/+++ lines at all.
    diffGitPath(header[0] ?? "");
  if (!path) return null;
  let kind: ChangeKind = previousPath === undefined ? "modified" : "renamed";
  if (field("new file mode") !== undefined) kind = "added";
  if (field("deleted file mode") !== undefined) kind = "deleted";
  return {
    change: { path, kind },
    previousPath: previousPath ?? path,
    tooLarge: false,
    hunks: firstHunk === -1 ? [] : chunk.slice(firstHunk).split(/^(?=@@ )/m),
  };
}

/** `git show` or `git diff` output to the same groups. */
function groupGitPatch(output: string): Grouped[] {
  const groups = new Map<string, Grouped>();
  for (const chunk of output.split(/^(?=diff --git )/m)) {
    const group = gitGroup(chunk);
    if (!group) continue;
    const earlier = groups.get(group.change.path);
    if (!earlier) {
      groups.set(group.change.path, group);
      continue;
    }
    /*
     * A file that became a symlink, or the reverse, is written as a deletion
     * and an addition of the same path. One card per path, so the two fold
     * into one change that shows the side that exists now.
     */
    earlier.change = { path: earlier.change.path, kind: "modified" };
    if (group.change.kind !== "deleted") earlier.hunks = group.hunks;
  }
  return [...groups.values()];
}

/**
 * One complete git patch per file. The whole change set is rendered at once,
 * so the budget is shared: once it runs out the remaining files arrive with
 * an empty patch and `truncated` set, rather than one enormous payload.
 */
function patchesOf(groups: readonly Grouped[], maxChars: number): PatchSet {
  const files: FilePatch[] = [];
  let budget = maxChars;
  let truncated = false;

  for (const group of groups) {
    const previousPath = group.previousPath === group.change.path ? null : group.previousPath;
    if (group.hunks.length === 0) {
      truncated ||= group.tooLarge;
      files.push({ ...group.change, previousPath, patch: "", truncated: group.tooLarge });
      continue;
    }
    const body = patchBody(group.hunks, budget);
    budget -= body.body.length;
    truncated ||= body.truncated;
    const header = patchHeader(group.change.path, group.previousPath, group.change.kind);
    files.push({
      ...group.change,
      previousPath,
      patch: body.body === "" ? "" : header + body.body,
      truncated: body.truncated,
    });
  }
  return { files, truncated };
}

/** `git show` or `git diff` output to patches. */
export function patchesFromGit(output: string, maxChars: number): PatchSet {
  return patchesOf(groupGitPatch(output), maxChars);
}

/** One commit as `git log -z --format=%H%x00%aI%x00%B` writes it. */
export type GitLogCommit = { commitId: string; createdAt: string; message: string };

/**
 * `git log -z` records: three NUL-terminated fields each, so a message with
 * any printable character, or none at all, cannot shift the fields after it.
 */
export function parseGitLog(output: string): GitLogCommit[] {
  const parsed: GitLogCommit[] = [];
  const fields = output.split("\0");
  for (let index = 0; index + 2 < fields.length; index += 3) {
    const [commitId = "", createdAt = "", message = ""] = fields.slice(index, index + 3);
    // `%B` ends the message with a newline the workspace's messages do not have.
    const id = commitId.replace(/^\n/, "");
    if (id !== "") parsed.push({ commitId: id, createdAt, message: message.trimEnd() });
  }
  return parsed;
}

/** The format `parseGitLog` reads. */
export const GIT_LOG_FORMAT = "--format=%H%x00%aI%x00%B";
