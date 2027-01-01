// Compiles a spec while its source is still streaming in: renders the longest
// prefix that compiles, cut at an element boundary with its brackets closed.
import type { Program } from "./ast";
import { componentSpec } from "../catalog";
import { compile } from "./index";
import type { Diagnostic } from "./types";

/** Cut points tried, latest first, before giving up on a prefix. */
const MAX_ATTEMPTS = 12;

const CLOSER: Record<string, string> = { "(": ")", "[": "]", "{": "}" };

/** Object keys and named args whose strings are references or enums, never prose. */
const REFERENCE_KEYS: Record<string, true> = {
  icon: true,
  image: true,
  src: true,
  url: true,
  path: true,
  file: true,
  query: true,
  tone: true,
  status: true,
  severity: true,
  variant: true,
  language: true,
  kind: true,
  type: true,
  date: true,
  month: true,
  action: true,
};

/** `source.slice(0, end) + closers` is a candidate prefix. */
interface Cut {
  readonly end: number;
  readonly closers: string;
}

/**
 * Compiles a spec that may still be streaming. If the whole source compiles,
 * returns it with `complete: true`. Otherwise compiles the longest prefix that
 * does: cut at the last argument/element boundary (after a `,` or an opening
 * bracket, or at a top-level statement separator), drop trailing commas and
 * any unterminated template or comment, and append closers for every open
 * bracket in order. A string still being written on the last line is closed
 * where it stops when it is prose (see PROSE_CALLS), so a paragraph grows as
 * it streams instead of appearing whole at its closing quote; other open
 * strings are dropped. Tries cut points from the end backwards (at most 12)
 * and returns the first prefix that compiles, with `complete: false` and the
 * FULL source's diagnostics (so a finished-but-broken spec can still be
 * reported). `program` is null only when no prefix compiles (e.g. only state
 * declarations so far, or empty). `open` holds the calls this closed itself,
 * whose remaining arguments are still to come (see openCalls).
 */
export function compileStreaming(source: string) {
  return compileStream(source);
}

/**
 * One per mounted fence. While a reference or expression is being written,
 * many successive chunks can show exactly the same repaired prefix. Keep
 * its program stable so React can reuse the evaluation and rendered tree.
 */
export function createStreamingPreview() {
  const cache: PrefixCache = { last: null };
  let shown: ReturnType<typeof compileStream> | null = null;
  return (source: string) => {
    const result = compileStream(source, cache);
    // An unparseable chunk keeps the last good preview. Diagnostics still belong to this chunk.
    if (result.program !== null) shown = result;
    return { result, shown };
  };
}

interface PrefixCache {
  last: { prefix: string; program: Program; open: ReadonlySet<string> } | null;
}

const NONE_OPEN: ReadonlySet<string> = new Set();

function compileStream(
  source: string,
  cache?: PrefixCache,
): {
  program: Program | null;
  diagnostics: Diagnostic[];
  complete: boolean;
  open: ReadonlySet<string>;
} {
  const full = compile(source);
  if (full.program !== null) {
    if (cache) cache.last = null;
    return { ...full, complete: true, open: NONE_OPEN };
  }
  const cuts = lastCuts(source);
  for (let k = cuts.length - 1; k >= 0; k--) {
    const prefix = source.slice(0, cuts[k].end) + cuts[k].closers;
    if (cache?.last?.prefix === prefix)
      return {
        program: cache.last.program,
        diagnostics: full.diagnostics,
        complete: false,
        open: cache.last.open,
      };
    const { program } = compile(prefix);
    if (program === null) continue;
    const open = openCalls(source.slice(0, cuts[k].end));
    if (cache) cache.last = { prefix, program, open };
    return { program, diagnostics: full.diagnostics, complete: false, open };
  }
  return { program: null, diagnostics: full.diagnostics, complete: false, open: NONE_OPEN };
}

/** Where each call still open at the end of `source` starts, as `line:column`: the key of the node it makes (evaluate.ts). */
function openCalls(source: string): ReadonlySet<string> {
  /** Where each open bracket is, outermost first. */
  const brackets: number[] = [];
  for (let i = 0; i < source.length; i++) {
    const end = skipLiteral(source, i);
    if (end === -1) break;
    if (end !== i) i = end - 1;
    else if ("([{".includes(source[i])) brackets.push(i);
    else if (")]}".includes(source[i])) brackets.pop();
  }
  const starts = brackets.flatMap((at) => {
    if (calleeAt(source, at) === null) return [];
    let start = at;
    while (/\s/.test(source[start - 1])) start--;
    while (start > 0 && /\w/.test(source[start - 1])) start--;
    const lines = source.slice(0, start).split("\n");
    return [`${lines.length}:${lines.at(-1)!.length + 1}`];
  });
  return new Set(starts);
}

/**
 * The last MAX_ATTEMPTS cut points in source order. Scanning stops at the
 * first unterminated string, template or comment: no prefix containing one
 * can compile, so every cut lies before it, except the open prose string
 * closed in place (the last cut).
 */
function lastCuts(source: string): Cut[] {
  const cuts: Cut[] = [];
  /** Closers for the open brackets, innermost first. */
  let closers = "";
  /** For each open bracket, outermost first: the component a `(` calls, else null. */
  const callees: (string | null)[] = [];
  /** Code since the last cut, so blank lines add no duplicate cut. */
  let pending = false;
  const record = (end: number, close = closers) => {
    cuts.push({ end, closers: close });
    if (cuts.length > MAX_ATTEMPTS) cuts.shift();
    pending = false;
  };
  const literal = (i: number, end: number) => {
    const c = source[i];
    if (end === -1) {
      if (!isOpenProse(source, i, callees)) return;
      // An odd run of trailing backslashes is an escape cut in half.
      const cut = source.length - (/\\*$/.exec(source)![0].length % 2);
      record(cut, mendMarkdown(source.slice(i + 1, cut)) + c + closers);
      return;
    }
    // A comment ends before its newline, which is then scanned as a separator.
    if (c === "/") return;
    // Right after a string: keep it shown while its expression (`"$" + price`) grows.
    if (closers !== "") record(end);
    else pending = true;
  };
  for (let i = 0; i < source.length; i++) {
    const end = skipLiteral(source, i);
    if (end !== i) {
      literal(i, end);
      if (end === -1) break;
      i = end - 1;
      continue;
    }
    const c = source[i];
    if ("([{".includes(c)) {
      closers = CLOSER[c] + closers;
      callees.push(calleeAt(source, i));
      record(i + 1);
    } else if (")]}".includes(c)) {
      closers = closers.slice(1);
      callees.pop();
      pending = true;
    } else if (c === ",") {
      record(i);
    } else if ("\n;".includes(c)) {
      if (closers === "" && pending) record(i);
    } else if (!" \t\r".includes(c)) {
      pending = true;
    }
  }
  return cuts;
}

function calleeAt(source: string, i: number): string | null {
  if (source[i] !== "(") return null;
  return /([A-Za-z_]\w*)\s*$/.exec(source.slice(Math.max(0, i - 40), i))?.[1] ?? null;
}

/** Only an unfinished prose string on the last line can grow as it streams. */
function isOpenProse(source: string, i: number, callees: readonly (string | null)[]): boolean {
  if ((source[i] !== '"' && source[i] !== "'") || source.includes("\n", i)) return false;
  let at = callees.length - 1;
  while (at >= 0 && callees[at] === null) at--;
  const callee = callees[at];
  if (callee == null || componentSpec(callee)?.proseStreaming !== true) return false;
  const key = /([A-Za-z_]\w*)\s*:\s*$/.exec(source.slice(0, i))?.[1];
  return key === undefined || !Object.hasOwn(REFERENCE_KEYS, key);
}

/**
 * Closers for the markdown a half-written string leaves open, so the run is
 * styled while it streams instead of showing literal markers that vanish when
 * the closer arrives (and reflow the paragraph). After Zeron's `mend`, which
 * does the same for streamed markdown: an open code span closes with `` ` ``,
 * else an open `**` with `**` (or `*` when the closer is half written). An
 * opener with nothing after it stays literal until content follows.
 */
function mendMarkdown(text: string): string {
  if ((text.match(/`/g)?.length ?? 0) % 2 === 1) return /`\s*$/.test(text) ? "" : "`";
  if ((text.match(/\*\*/g)?.length ?? 0) % 2 === 0) return "";
  if (/\*\*\s*$/.test(text)) return "";
  return text.endsWith("*") ? "*" : "**";
}

/**
 * For a string, template or `//` comment starting at `i`: the index just past
 * it (a comment stops before its newline), or -1 if it is unterminated.
 * Anywhere else: `i`.
 */
function skipLiteral(source: string, i: number): number {
  const c = source[i];
  if (c === "/" && source[i + 1] === "/") return source.indexOf("\n", i);
  if (c === '"' || c === "'") {
    for (let j = i + 1; j < source.length; j++) {
      const d = source[j];
      if (d === c) return j + 1;
      if (d === "\n") return -1;
      if (d === "\\") j++;
    }
    return -1;
  }
  return c === "`" ? skipTemplate(source, i) : i;
}

function skipTemplate(source: string, i: number): number {
  for (let j = i + 1; j < source.length; j++) {
    const d = source[j];
    if (d === "`") return j + 1;
    if (d === "\\") {
      j++;
    } else if (d === "$" && source[j + 1] === "{") {
      j = skipInterpolation(source, j + 2);
      if (j === -1) return -1;
      j--;
    }
  }
  return -1;
}

/** From inside a template's `${`: the index just past its `}`, or -1 if it never closes. */
function skipInterpolation(source: string, i: number): number {
  let depth = 0;
  for (let j = i; j < source.length; j++) {
    const end = skipLiteral(source, j);
    if (end === -1) return -1;
    if (end > j) {
      j = end - 1;
      continue;
    }
    const c = source[j];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === "}" && depth === 0) return j + 1;
    else if ((c === ")" || c === "]" || c === "}") && depth > 0) depth--;
  }
  return -1;
}
