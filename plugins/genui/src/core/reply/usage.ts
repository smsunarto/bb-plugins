// Counts which components a reply's blocks use, by name only: no text, value
// or path from a block leaves this module.
import type { Expr, Statement } from "../language/ast";
import { COMPONENTS, TAUGHT_COMPONENTS, type ComponentGroup, type ComponentName } from "../catalog";
import { compile } from "../language/index";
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

/** The names a spec calls, once per call. */
function calledNames(statements: readonly Statement[]): string[] {
  const names: string[] = [];
  for (const statement of statements) eachCall(statement.value, (call) => names.push(call.name));
  return names;
}

function blockUsage({ source, language }: StoredUi, tool: number): Usage {
  if (language === "app") return { ...NO_USAGE, app: 1, tool };
  // A broken spec still counts the components in the statements that parse.
  const { program, statements } = compile(source);
  const components: Record<string, ComponentCount> = {};
  for (const name of calledNames(statements)) {
    if (!Object.hasOwn(COMPONENTS, name)) continue;
    components[name] = { calls: (components[name]?.calls ?? 0) + 1, blocks: 1 };
  }
  return { ui: 1, app: 0, tool, broken: program === null ? 1 : 0, components };
}

/** What one reply's blocks use. A `::ui` line whose UI is gone counts as nothing. */
export async function replyUsage(text: string, findUi: FindUi): Promise<Usage> {
  let usage = NO_USAGE;
  for (const block of replyBlocks(text)) {
    const shown = block.kind === "fence" ? block : await findUi(block.id);
    if (shown === null) continue;
    const tool = block.kind === "directive" ? 1 : 0;
    try {
      usage = addUsage(usage, blockUsage(shown, tool));
    } catch {
      // Whatever a reply holds, it costs its own block and never the whole count.
      usage = addUsage(usage, { ...NO_USAGE, ui: 1, tool, broken: 1 });
    }
  }
  return usage;
}

/** Adds up every thread's counts. */
export function reportOf(threads: readonly Usage[]): UsageReport {
  const blocks = { ui: 0, app: 0, tool: 0, broken: 0 };
  let threadsWithUi = 0;
  const components = new Map<string, ComponentCount & { threads: number }>();
  for (const thread of threads) {
    if (thread.ui + thread.app > 0) threadsWithUi += 1;
    blocks.ui += thread.ui;
    blocks.app += thread.app;
    blocks.tool += thread.tool;
    blocks.broken += thread.broken;
    for (const [name, count] of Object.entries(thread.components)) {
      const had = components.get(name);
      components.set(name, {
        calls: count.calls + (had?.calls ?? 0),
        blocks: count.blocks + (had?.blocks ?? 0),
        threads: 1 + (had?.threads ?? 0),
      });
    }
  }
  const taught = new Set<string>(TAUGHT_COMPONENTS);
  const rows: ComponentUsage[] = (Object.keys(COMPONENTS) as ComponentName[])
    .filter((name) => taught.has(name) || components.has(name))
    .map((name) => ({
      name,
      group: COMPONENTS[name].group,
      calls: components.get(name)?.calls ?? 0,
      blocks: components.get(name)?.blocks ?? 0,
      threads: components.get(name)?.threads ?? 0,
    }));
  return {
    threads: threads.length,
    threadsWithUi,
    blocks,
    components: rows.sort(
      (a, b) => b.blocks - a.blocks || b.calls - a.calls || a.name.localeCompare(b.name),
    ),
  };
}

/** Work that is on the user, open questions, or a Waiting list whose items the spec doesn't show. */
const WAITS_IN_DATA =
  /\bon["']?\s*:\s*["'`]you["'`]|\bquestions["']?\s*:(?!\s*(?:\[\s*\]|null\b))|\bWaiting\s*\((?!\s*\[)/;

/** Whether a block waits for the user: an input, a plan or decision to answer, or something on them. */
export function asksUser({ source, language }: StoredUi): boolean {
  if (language === "app") return /\bgenui\.answer\b/.test(source);
  return (
    WAITS_IN_DATA.test(source) ||
    calledNames(compile(source).statements).some(
      (name) =>
        name === "Plan" ||
        name === "Decision" ||
        name === "Send" ||
        (Object.hasOwn(COMPONENTS, name) && COMPONENTS[name as ComponentName].group === "Inputs"),
    )
  );
}
