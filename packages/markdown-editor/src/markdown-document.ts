interface MarkdownDocument {
  frontmatter: string;
  body: string;
}

interface MarkdownLine {
  start: number;
  nextStart: number;
  text: string;
}

function readLine(content: string, start: number): MarkdownLine {
  const newline = content.indexOf("\n", start);
  const end = newline === -1 ? content.length : newline;
  const textEnd = end > start && content[end - 1] === "\r" ? end - 1 : end;
  return {
    start,
    nextStart: newline === -1 ? content.length : newline + 1,
    text: content.slice(start, textEnd),
  };
}

const BLOCK_SCALAR_HEADER = /^[|>](?:[+-]?\d|\d[+-]?|[+-])?(?:\s+#.*|\s*)$/;
const FLOW_BRACKETS = /[[\]{}]/;

function isInlineCommentStart(text: string, index: number): boolean {
  return (
    text[index] === "#" && (index === 0 || text[index - 1] === " " || text[index - 1] === "\t")
  );
}

const QUOTED = /^(?:'(?:[^']|'')*'|"(?:[^"\\]|\\.)*")/;

/** What follows the quoted string that `raw` starts with, or null when it does not parse. */
function afterQuoted(raw: string): string | null {
  const quoted = QUOTED.exec(raw)?.[0];
  if (quoted === undefined) return null;
  try {
    if (quoted[0] === '"') JSON.parse(quoted);
  } catch {
    return null;
  }
  return raw.slice(quoted.length);
}

interface FlowState {
  stack: string[];
  quote: "'" | '"' | null;
}

function advanceQuotedChar(text: string, index: number, state: FlowState): number {
  const ch = text[index];
  if (state.quote === "'") {
    if (ch !== "'") return index;
    if (text[index + 1] === "'") return index + 1;
    state.quote = null;
    return index;
  }
  if (ch === "\\") return index + 1;
  if (ch === '"') state.quote = null;
  return index;
}

function scanFlowStep(text: string, state: FlowState): boolean {
  for (let i = 0; i < text.length; i++) {
    if (state.quote !== null) {
      i = advanceQuotedChar(text, i, state);
      continue;
    }
    if (isInlineCommentStart(text, i)) break;
    const ch = text[i]!;
    if (ch === "'" || ch === '"') {
      state.quote = ch;
    } else if (ch === "[" || ch === "{") {
      state.stack.push(ch === "[" ? "]" : "}");
    } else if (ch === "]" || ch === "}") {
      if (state.stack.pop() !== ch) return false;
    }
  }
  return true;
}

/** The value of a `key: value` line, or null when the line is not a mapping entry. */
function mappingValue(trimmed: string): string | null {
  if (/^['"]/.test(trimmed)) {
    const value = /^\s*:(?:[ \t]+(.*))?$/.exec(afterQuoted(trimmed) ?? "");
    return value && (value[1] ?? "");
  }
  // The key ends at the first colon that a space, a tab or the line's end follows.
  const value = /^(.*?):(?:[ \t]+(.*))?$/.exec(trimmed);
  return value && value[1]!.trim() ? (value[2] ?? "") : null;
}

interface ParserState {
  hasEntry: boolean;
  baseIndent: number | null;
  /** The indent of the key whose block scalar (`|` or `>`) is open. */
  blockScalarIndent: number | null;
  flow: FlowState;
}

function isSequenceItem(trimmed: string): boolean {
  return trimmed === "-" || trimmed.startsWith("- ");
}

/** Whether the value of one mapping entry parses; opens a block scalar or a flow collection. */
function applyMappingValue(state: ParserState, indent: number, rawValue: string): boolean {
  if (BLOCK_SCALAR_HEADER.test(rawValue)) {
    state.blockScalarIndent = indent;
    return true;
  }
  const first = rawValue[0];
  if (first === "'" || first === '"') {
    const rest = afterQuoted(rawValue);
    return rest !== null && /^\s*(?:#|$)/.test(rest);
  }
  return (first !== "[" && first !== "{") || scanFlowStep(rawValue, state.flow);
}

function initRootLine(state: ParserState, trimmed: string, indent: number): boolean | null {
  if (isSequenceItem(trimmed) || trimmed.startsWith("[")) return false;
  state.baseIndent = indent;
  if (!trimmed.startsWith("{")) return null;
  state.hasEntry = true;
  return scanFlowStep(trimmed, state.flow);
}

function processLine(state: ParserState, line: string): boolean {
  const trimmed = line.trim();
  const indent = line.length - line.trimStart().length;

  if (state.blockScalarIndent !== null) {
    if (trimmed === "" || indent > state.blockScalarIndent) return true;
    state.blockScalarIndent = null;
  }
  if (state.flow.stack.length > 0 || state.flow.quote !== null) {
    return scanFlowStep(line, state.flow);
  }
  if (trimmed === "" || trimmed.startsWith("#")) return true;

  if (state.baseIndent === null) {
    const initResult = initRootLine(state, trimmed, indent);
    if (initResult !== null) return initResult;
  }
  const baseIndent = state.baseIndent!;
  if (indent > baseIndent) {
    return state.hasEntry && (!FLOW_BRACKETS.test(trimmed) || scanFlowStep(trimmed, state.flow));
  }
  if (indent < baseIndent || isSequenceItem(trimmed)) return false;

  const value = mappingValue(trimmed);
  if (value === null) return false;
  state.hasEntry = true;
  return applyMappingValue(state, indent, value);
}

/** Whether `source` reads as a YAML mapping, so a pair of thematic breaks is not taken for one. */
function isFrontmatter(source: string): boolean {
  const state: ParserState = {
    hasEntry: false,
    baseIndent: null,
    blockScalarIndent: null,
    flow: { stack: [], quote: null },
  };
  return (
    source.split(/\r?\n/).every((line) => processLine(state, line)) &&
    state.flow.stack.length === 0 &&
    state.flow.quote === null
  );
}

export function parseMarkdownDocument(content: string): MarkdownDocument {
  const firstLineStart = content.startsWith("\uFEFF") ? 1 : 0;
  const firstLine = readLine(content, firstLineStart);
  if (firstLine.text !== "---") {
    return { frontmatter: "", body: content };
  }

  let lineStart = firstLine.nextStart;
  while (lineStart < content.length) {
    const line = readLine(content, lineStart);
    if (line.text === "---" || line.text === "...") {
      const frontmatterSource = content.slice(firstLine.nextStart, line.start);
      if (!isFrontmatter(frontmatterSource)) break;
      return {
        frontmatter: content.slice(0, line.nextStart),
        body: content.slice(line.nextStart),
      };
    }
    if (line.nextStart === lineStart) break;
    lineStart = line.nextStart;
  }

  return { frontmatter: "", body: content };
}
