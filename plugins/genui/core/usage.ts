// Counts which components a reply's blocks use, by name only: no text, value
// or path from a block leaves this module.
import type { Expr, Statement } from "./ast";
import { COMPONENTS, type ComponentGroup, type ComponentName } from "./catalog";
import { DiagnosticList } from "./diagnostics";
import { compile } from "./index";
import { tokenize } from "./lexer";
import { parse } from "./parser";
import { replyBlocks, type FindUi, type StoredUi } from "./reply";

/** What some replies used. Counts from separate replies add up. */
export interface Usage {
  /** Blocks of each kind; `tool` are those sent through render_ui, counted in `ui` or `app` too. */
  readonly ui: number;
  readonly app: number;
  readonly tool: number;
  /** ```ui blocks that show an error card. */
  readonly broken: number;
  readonly components: Readonly<Record<string, ComponentCount>>;
}

export interface ComponentCount {
  /** Times written, several in one block included. */
  readonly calls: number;
  readonly blocks: number;
}

export interface ComponentUsage extends ComponentCount {
  readonly name: ComponentName;
  readonly group: ComponentGroup;
  readonly threads: number;
}

export interface UsageReport {
  /** Threads counted so far, and those of them whose replies hold a block. */
  readonly threads: number;
  readonly threadsWithUi: number;
  readonly blocks: Omit<Usage, "components">;
  /** Every component agents are taught, most used first. */
  readonly components: readonly ComponentUsage[];
}

/**
 * `report` is null until a first count has ended. `scan` is how far a running
 * count is, null while none runs; `error` what the last one couldn't read, so
 * the report beside it is incomplete.
 */
export interface UsageStats {
  readonly report: UsageReport | null;
  readonly scan: { readonly done: number; readonly total: number } | null;
  readonly error: string | null;
}

export const NO_USAGE: Usage = { ui: 0, app: 0, tool: 0, broken: 0, components: {} };

export function addUsage(a: Usage, b: Usage): Usage {
  const components: Record<string, ComponentCount> = { ...a.components };
  for (const [name, { calls, blocks }] of Object.entries(b.components)) {
    const had = components[name];
    components[name] = { calls: calls + (had?.calls ?? 0), blocks: blocks + (had?.blocks ?? 0) };
  }
  return {
    ui: a.ui + b.ui,
    app: a.app + b.app,
    tool: a.tool + b.tool,
    broken: a.broken + b.broken,
    components,
  };
}

/** Calls `visit` with every component, action and function call in `expr`, outermost first. */
function eachCall(expr: Expr, visit: (call: Extract<Expr, { type: "call" }>) => void): void {
  const walk = (inner: Expr) => eachCall(inner, visit);
  switch (expr.type) {
    case "literal":
    case "state":
    case "ident":
      return;
    case "template":
      return expr.parts.forEach(walk);
    case "list":
      return expr.items.forEach(walk);
    case "object":
      return expr.entries.forEach((entry) => walk(entry.value));
    case "unary":
      return walk(expr.operand);
    case "binary":
      walk(expr.left);
      return walk(expr.right);
    case "conditional":
      walk(expr.test);
      walk(expr.then);
      return walk(expr.else);
    case "member":
      return walk(expr.object);
    case "index":
      walk(expr.object);
      return walk(expr.index);
    case "arrow":
      return walk(expr.body);
    case "method":
      walk(expr.object);
      break;
    case "call":
      visit(expr);
      break;
  }
  expr.args.forEach(walk);
  expr.named.forEach((arg) => walk(arg.value));
}

/** The names a spec calls, once per call. A spec that doesn't parse gives those it can. */
function calledNames(source: string): string[] {
  const diagnostics = new DiagnosticList();
  const statements: Statement[] = parse(tokenize(source, diagnostics), diagnostics);
  const names: string[] = [];
  for (const statement of statements) eachCall(statement.value, (call) => names.push(call.name));
  return names;
}

function blockUsage({ source, language }: StoredUi, tool: number): Usage {
  if (language === "app") return { ...NO_USAGE, app: 1, tool };
  const components: Record<string, ComponentCount> = {};
  for (const name of calledNames(source)) {
    if (!Object.hasOwn(COMPONENTS, name)) continue;
    components[name] = { calls: (components[name]?.calls ?? 0) + 1, blocks: 1 };
  }
  return {
    ui: 1,
    app: 0,
    tool,
    broken: compile(source).program === null ? 1 : 0,
    components,
  };
}

/** What one reply's blocks use. A `::ui` line whose UI is gone counts as nothing. */
export async function replyUsage(text: string, findUi: FindUi): Promise<Usage> {
  let usage = NO_USAGE;
  for (const block of replyBlocks(text)) {
    const shown = block.kind === "fence" ? block : await findUi(block.id);
    if (shown === null) continue;
    usage = addUsage(usage, blockUsage(shown, block.kind === "directive" ? 1 : 0));
  }
  return usage;
}

/** Work that is on the user, open questions, or a Waiting list whose items the spec doesn't show. */
const WAITS_IN_DATA =
  /\bon["']?\s*:\s*["'`]you["'`]|\bquestions["']?\s*:(?!\s*(?:\[\s*\]|null\b))|\bWaiting\s*\((?!\s*\[)/;

/** Whether a block waits for the user: an input, a plan or decision to answer, or something on them. */
export function asksUser({ source, language }: StoredUi): boolean {
  if (language === "app") return /\bgenui\.answer\b/.test(source);
  return (
    WAITS_IN_DATA.test(source) ||
    calledNames(source).some(
      (name) =>
        name === "Plan" ||
        name === "Decision" ||
        name === "Send" ||
        (Object.hasOwn(COMPONENTS, name) && COMPONENTS[name as ComponentName].group === "Inputs"),
    )
  );
}
