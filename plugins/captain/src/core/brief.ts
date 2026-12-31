/**
 * What a task's brief and a project's Drive file say about shipping: `Repo:`,
 * `Remote:` and `Target branch:` lines, each on a line of its own outside fenced code.
 */
import { isSafeRepo } from "./ship.ts";

/** Reject leading `-`, `..` path traversal, and empty segments. */
const SAFE_REF_RE = /^(?!-)(?!.*(?:^|\/)\.\.(?:\/|$))(?!.*\/\/)[A-Za-z0-9._/-]{1,200}$/u;

export const isSafeRef = (ref: string): boolean => SAFE_REF_RE.test(ref) && !ref.endsWith("/");

// Continuations use the marker's content column, relative to its parent.
// Keep original lines for field matching: quoted text cannot set ship policy.
type Container = number | "quote";
function continuation(line: string, stack: Container[]) {
  let depth = 0;
  for (const container of stack) {
    if (container === "quote") {
      const quote = /^ {0,3}> ?/u.exec(line);
      if (!quote) break;
      line = line.slice(quote[0].length);
    } else {
      if (line.trim() && !line.startsWith(" ".repeat(container))) break;
      line = line.slice(container);
    }
    depth++;
  }
  return { depth, line };
}
const thematicBreak = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:_[ \t]*){3,}|(?:\*[ \t]*){3,})$/u;
function openContainers(line: string, stack: Container[], inParagraph: boolean) {
  const initialDepth = stack.length;
  while (line) {
    const quote = /^ {0,3}> ?/u.exec(line);
    if (quote) {
      stack.push("quote");
      line = line.slice(quote[0].length);
      continue;
    }
    if (thematicBreak.test(line)) break;
    const marker = /^ {0,3}(?:[-+*]|(\d{1,9})[.)])( +|$)/u.exec(line);
    if (!marker) break;
    // CommonMark 5.2: only a nonempty item (ordered start 1) interrupts prose.
    if (
      inParagraph &&
      stack.length === initialDepth &&
      (marker[0].length === line.length || (marker[1] !== undefined && Number(marker[1]) !== 1))
    )
      break;
    const spaces = marker[2]!.length;
    const width = marker[0].length - spaces + (spaces >= 1 && spaces <= 4 ? spaces : 1);
    stack.push(width);
    line = line.slice(width);
  }
  return line;
}
function expandTabs(line: string) {
  if (!line.includes("\t")) return line;
  let extra = 0;
  return line.replace(/\t/gu, (_, offset: number) => {
    const width = 4 - ((offset + extra) % 4);
    extra += width - 1;
    return " ".repeat(width);
  });
}
/** A document's lines that are not in fenced code, as written. */
export function outsideFences(text: string | null | undefined) {
  let fence = "";
  let inParagraph = false;
  const stack: Container[] = [];
  const lines: string[] = [];
  for (const raw of text?.split(/\r\n?|\n/u) ?? []) {
    const expanded = expandTabs(raw);
    const { line, depth } = continuation(expanded, stack);
    if (depth < stack.length) {
      stack.length = depth;
      inParagraph = false;
      fence = "";
    }
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,}) *$/u.exec(line);
      if (close?.[1]?.startsWith(fence)) fence = "";
      continue;
    }
    const content = openContainers(line, stack, inParagraph);
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(content);
    if (match && !(match[1]![0] === "`" && match[2]!.includes("`"))) fence = match[1]!;
    else lines.push(raw);
    inParagraph =
      !fence &&
      !!content.trim() &&
      !thematicBreak.test(content) &&
      !/^ {0,3}(?:#{1,6}(?: |$)|[=-]+ *$)/u.test(content);
  }
  return lines;
}

export const sameRepo = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * The repos that `Repo: <owner>/<repo>` lines outside fenced code name, each once, and the lines
 * that begin with `Repo:` but are not exactly that.
 */
export function readRepoLines(markdown: string | null | undefined) {
  const repos: string[] = [];
  const unreadable: string[] = [];
  for (const line of outsideFences(markdown)) {
    if (!/^ {0,3}Repo:/iu.test(line)) continue;
    const value = /^Repo: (\S+)$/u.exec(line.trim())?.[1];
    if (!value || !isSafeRepo(value)) unreadable.push(line.trim());
    else if (!repos.some((other) => sameRepo(other, value))) repos.push(value);
  }
  return { repos, unreadable };
}

/** Extracts a standalone `<label>: <value>` line from a task brief, ignoring fenced code blocks. */
function parseBriefFieldLine(description: string | null | undefined, label: string): string | null {
  const prefixRe = new RegExp(`^${label}:\\s*(.+?)\\s*$`, "iu");
  for (const rawLine of outsideFences(description)) {
    const value = prefixRe.exec(rawLine.trim())?.[1]?.trim();
    if (value) return value;
  }
  return null;
}

/** Extracts the `Remote:` line from a task brief. */
export const parseBriefRemoteLine = (description: string | null | undefined): string | null =>
  parseBriefFieldLine(description, "Remote");

/** Whether a brief's `Remote:` line says `none`: its commits are reviewed in the local checkout. */
export const isLocalReview = (task: { description?: string | undefined }) =>
  /^`?none`?(?:$|[.;:]|\s*\()/iu.test(parseBriefRemoteLine(task.description) ?? "");

/**
 * Matches `direct ship` (or `direct-ship`, optionally backticked) followed by
 * end of line or a template delimiter (`:`, `;`, `.`, `(`), rejecting bare
 * trailing words such as `direct ship not allowed` or `? no`.
 */
const DIRECT_SHIP_LINE_RE = /^`?direct[- ]ship`?(?:$|[.;:]|\s*\()/iu;
const DIRECT_SHIP_TAIL_NEGATION_RE =
  /\b(?:not\s+allowed|forbidden|disabled|disallowed|prohibited|do\s+not|don['’]t|never|open\s+a\s+pr)\b/iu;

/**
 * Whether the brief's `Remote:` line authorizes direct ship (bare `direct ship`
 * or the captain-brief template `direct ship: push the branch; no PR`).
 * Rejects prose elsewhere, fenced blocks, and trailing negations.
 */
export function briefRemoteSaysDirectShip(description: string | null | undefined): boolean {
  const trimmed = parseBriefRemoteLine(description)?.trim();
  return (
    trimmed !== undefined &&
    DIRECT_SHIP_LINE_RE.test(trimmed) &&
    !DIRECT_SHIP_TAIL_NEGATION_RE.test(trimmed)
  );
}

/** Extracts the branch token from a `Target branch: <name>` line in a task brief. */
export function parseBriefTargetBranch(description: string | null | undefined): string | null {
  const line = parseBriefFieldLine(description, "Target branch");
  if (line === null) return null;
  const firstToken = line
    .split(/\s+/u, 1)[0]
    ?.replace(/^`+|`+$/gu, "")
    .replace(/[.,;:!?)]+$/u, "");
  return firstToken && isSafeRef(firstToken) ? firstToken : null;
}
