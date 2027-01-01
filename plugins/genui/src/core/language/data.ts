import { JUnitError, readJUnit } from "../components/project/junit";
import { childrenOf, type Expr, type Program } from "./ast";
import { argument, COMPONENT_SPECS } from "./specs";
import { LIMITS } from "./builtins";
import type { Pos } from "./diagnostics";
import type { Value } from "./types";

export type LoadedData = { readonly ok: true; readonly value: Value } | LoadFailure;

/** Why a file couldn't be read. `pending`: its checkout is still being created, so asking again later may succeed. */
export interface LoadFailure {
  readonly ok: false;
  readonly error: string;
  readonly pending?: true;
}

/** One file the host fetches before evaluation: parsed by extension for Load, raw text for Snippet. */
export interface DataRequest {
  readonly path: string;
  readonly raw: boolean;
}

/** The data-map key of a request, so `Load("a.json")` and `Snippet("a.json")` never share an entry. */
export function dataKey(request: DataRequest): string {
  return `${request.raw ? "raw" : "load"}:${request.path}`;
}

/** The path of a `Load` argument when it is a plain string (no `${}`), else null. */
export function loadPath(arg: Expr | undefined): string | null {
  if (arg?.type === "literal" && typeof arg.value === "string") return arg.value;
  if (arg?.type === "template" && arg.parts.length === 0) return arg.quasis[0];
  return null;
}

/** Files the spec reads: `Load` paths (parsed) and components' own files (raw), in source order, deduplicated. */
export function collectLoads(program: Program): DataRequest[] {
  const found: { readonly request: DataRequest; readonly pos: Pos }[] = [];
  const add = (arg: Expr | undefined, raw: boolean, pos: Pos) => {
    const path = loadPath(arg);
    if (path) found.push({ request: { path, raw }, pos });
  };
  const visit = (expr: Expr): void => {
    if (expr.type === "call") {
      if (expr.name === "Load") add(expr.args[0], false, expr.pos);
      COMPONENT_SPECS.get(expr.name)?.params.forEach((param, index, params) => {
        if (param.file !== undefined) add(argument(expr, params, index), true, expr.pos);
      });
    }
    childrenOf(expr).forEach(visit);
  };
  for (const decl of program.states) visit(decl.value);
  for (const decl of program.named.values()) visit(decl.value);
  for (const watch of program.watches ?? []) visit(watch.action);
  program.roots.forEach(visit);
  found.sort((a, b) => a.pos.line - b.pos.line || a.pos.column - b.pos.column);
  const requests = new Map<string, DataRequest>();
  for (const { request } of found)
    if (!requests.has(dataKey(request))) requests.set(dataKey(request), request);
  return [...requests.values()];
}

/**
 * The files the given expressions read their data from: every `Load` they
 * reach, following named values, `$state` initializers and named functions
 * to their definitions (each once, so a cycle ends), in the order reached.
 * An arrow's parameters shadow the top-level names they share. Only plain
 * string paths count, the only ones collectLoads has the host fetch.
 */
export function loadsReached(program: Program, exprs: readonly Expr[]): string[] {
  const paths = new Set<string>();
  const followed = new Set<string>();
  const follow = (key: string, decl: Expr | undefined): void => {
    if (decl === undefined || followed.has(key)) return;
    followed.add(key);
    // A named function sees only its parameters and the top-level names.
    if (decl.type === "arrow") visit(decl.body, new Set(decl.params));
    else visit(decl, new Set());
  };
  const visit = (expr: Expr, bound: ReadonlySet<string>): void => {
    if (expr.type === "state") {
      follow(`$${expr.name}`, program.states.find((decl) => decl.name === expr.name)?.value);
    } else if (expr.type === "ident") {
      if (!bound.has(expr.name)) follow(expr.name, program.named.get(expr.name)?.value);
    } else if (expr.type === "arrow") {
      visit(expr.body, new Set([...bound, ...expr.params]));
    } else if (expr.type === "call" && expr.name === "Load") {
      const path = loadPath(expr.args[0]);
      if (path) paths.add(path);
    } else {
      const own =
        expr.type === "call" && !bound.has(expr.name)
          ? program.named.get(expr.name)?.value
          : undefined;
      if (expr.type === "call" && own?.type === "arrow") follow(expr.name, own);
      for (const child of childrenOf(expr)) visit(child, bound);
    }
  };
  for (const expr of exprs) visit(expr, new Set());
  return [...paths];
}

/**
 * Parses file text by extension: .json (and .sarif, .har, which are JSON) -> JSON; .jsonl/.ndjson -> list of
 * values (one per non-empty line); .csv/.tsv -> list of objects keyed by the
 * header row (RFC 4180 quoting for csv; numeric-looking cells become numbers,
 * empty cells null, true/false booleans); .xml -> a JUnit test report as the
 * list `Tests` takes (any other XML is refused); anything else -> the text as a
 * string. Lists longer than LIMITS.loadedListLength are an error. Objects whose
 * `kind` is "node", "action" or "binding" anywhere in the data are an error
 * (loaded data must never pose as interpreter values). Malformed input is
 * { ok: false } with a short reason, never a throw.
 */
export function parseDataFile(path: string, text: string): LoadedData {
  const body = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const extension = /\.([^./\\]+)$/.exec(path)?.[1].toLowerCase();
  let value: unknown;
  try {
    switch (extension) {
      case "json":
      case "sarif":
      case "har":
        value = JSON.parse(body);
        break;
      case "jsonl":
      case "ndjson":
        value = parseJsonLines(body);
        break;
      case "csv":
        value = table(parseCsv(body));
        break;
      case "tsv":
        value = table(
          body
            .split(/\r?\n/)
            .filter((line) => line !== "")
            .map((line) => line.split("\t")),
        );
        break;
      case "xml":
        value = readJUnit(body);
        break;
      default:
        return { ok: true, value: body };
    }
  } catch (error) {
    if (error instanceof DataError || error instanceof JUnitError)
      return { ok: false, error: error.message };
    // Only JSON.parse of a .json file gets here: SyntaxError, or RangeError for deep nesting.
    return {
      ok: false,
      error: `invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const problem = check(value);
  if (problem !== null) return { ok: false, error: problem };
  // check() walked every node: JSON and table cells are scalars, lists and plain objects.
  const checked = value as Value;
  return { ok: true, value: checked };
}

/** A malformed-input reason, already phrased for the user. */
class DataError extends Error {}

function parseJsonLines(text: string): unknown[] {
  const values: unknown[] = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (line.trim() === "") return;
    try {
      values.push(JSON.parse(line));
    } catch {
      throw new DataError(`line ${index + 1} is not valid JSON`);
    }
  });
  return values;
}

/** RFC 4180 records: `"` quotes a field, `""` escapes a quote, quoted fields may hold commas and newlines. */
function parseCsv(text: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let line = 1;
  let i = 0;
  const endField = () => {
    record.push(field);
    field = "";
  };
  const endRecord = () => {
    endField();
    // Blank lines carry no record.
    if (record.length > 1 || record[0] !== "") records.push(record);
    record = [];
  };
  while (i < text.length) {
    const char = text[i];
    if (char === '"' && field === "") {
      const start = line;
      i++;
      for (;;) {
        if (i >= text.length)
          throw new DataError(`a quoted field starting on line ${start} never closes`);
        if (text[i] === '"') {
          if (text[i + 1] !== '"') break;
          field += '"';
          i += 2;
        } else {
          if (text[i] === "\n") line++;
          field += text[i++];
        }
      }
      i++;
      const next = text[i];
      if (next !== undefined && next !== "," && next !== "\n" && next !== "\r") {
        throw new DataError(`unexpected text after a closing quote on line ${line}`);
      }
    } else if (char === ",") {
      endField();
      i++;
    } else if (char === "\n" || char === "\r") {
      endRecord();
      i += char === "\r" && text[i + 1] === "\n" ? 2 : 1;
      line++;
    } else {
      field += char;
      i++;
    }
  }
  if (field !== "" || record.length > 0) endRecord();
  return records;
}

/** Header row + records → objects; cells are typed by `cell`. */
function table(records: readonly string[][]): Record<string, Value>[] {
  const [header, ...rows] = records;
  if (header === undefined) return [];
  const seen = new Set<string>();
  for (const name of header) {
    if (seen.has(name)) throw new DataError(`the header names column "${name}" twice`);
    seen.add(name);
  }
  // A short record expands to the entire header width. Reject oversized
  // tables before allocating those objects.
  const problem = rowLimit(rows.length);
  if (problem !== null) throw new DataError(problem);
  return rows.map((row, index) => {
    if (row.length > header.length) {
      throw new DataError(
        `row ${index + 1} has ${row.length} cells; the header has ${header.length}`,
      );
    }
    // fromEntries defines own properties, so a `__proto__` column stays plain data.
    return Object.fromEntries(header.map((name, column) => [name, cell(row[column] ?? "")]));
  });
}

const NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?([eE][-+]?\d+)?$/;

/** Numbers (JSON syntax, so "007" stays text), true/false, empty → null; anything else stays text. */
function cell(text: string): Value {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  if (NUMBER.test(trimmed)) return Number(trimmed);
  const lower = trimmed.toLowerCase();
  if (lower === "true" || lower === "false") return lower === "true";
  return text;
}

function rowLimit(count: number): string | null {
  return count > LIMITS.loadedListLength
    ? `the file has ${count} rows; the limit is ${LIMITS.loadedListLength}`
    : null;
}

/** Why parsed data cannot be a Value, or null. Iterative, so deep nesting cannot overflow the stack. */
function check(root: unknown): string | null {
  if (Array.isArray(root)) {
    const problem = rowLimit(root.length);
    if (problem !== null) return problem;
  }
  const pending: unknown[] = [root];
  while (pending.length > 0) {
    const value = pending.pop();
    if (Array.isArray(value)) {
      if (value.length > LIMITS.loadedListLength) {
        return `a list in the file has ${value.length} items; the limit is ${LIMITS.loadedListLength}`;
      }
      for (const item of value) pending.push(item);
    } else if (typeof value === "object" && value !== null) {
      if (
        "kind" in value &&
        (value.kind === "node" ||
          value.kind === "action" ||
          value.kind === "binding" ||
          value.kind === "function")
      ) {
        return `\`kind: "${value.kind}"\` is reserved; loaded data cannot use it`;
      }
      for (const item of Object.values(value)) pending.push(item);
    } else if (
      value !== null &&
      typeof value !== "string" &&
      typeof value !== "number" &&
      typeof value !== "boolean"
    ) {
      return `${typeof value} is not data`;
    }
  }
  return null;
}

/** Whether `value` is what parseDataFile makes: plain data, with nothing posing as an interpreter value. */
export function isLoadedValue(value: unknown): value is Value {
  return check(value) === null;
}
