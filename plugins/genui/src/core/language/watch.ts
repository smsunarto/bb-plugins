// Top-level `Watch($state, Set(...))` rules: how one is written, and how they
// run when a watched state changes.
import type { CallExpr, Expr, Program, WatchRule } from "./ast";
import { DiagnosticList } from "./diagnostics";
import { Interpreter, NO_DATA } from "./evaluate";
import { ACTION_SPECS, COMPONENT_SPECS, FUNCTION_ARITY } from "./specs";
import type { Action, Diagnostic, UiState, Value } from "./types";
import { valueEquals } from "./values";

/** The name of a top-level `Watch(...)` statement, however it is capitalized. */
export function isWatch(name: string): boolean {
  return name === "Watch" || name === "watch";
}

/**
 * The rule a top-level `Watch($state | [$a, $b], Set(...) | [Set(...)])`
 * statement states, or null when it has no target or action. `check` checks
 * an expression inside it as any other.
 */
export function readWatch(
  call: CallExpr,
  check: (expr: Expr) => void,
  diagnostics: DiagnosticList,
): WatchRule | null {
  if (call.name === "watch") {
    diagnostics.report(call.pos, "`watch` is written `Watch`", "warning");
  }
  let targetExpr: Expr | undefined = call.args[0];
  let actionExpr: Expr | undefined = call.args[1];
  if (call.args.length > 2) {
    diagnostics.report(call.args[2].pos, "too many arguments: Watch($state, action)");
  }
  for (const arg of call.named) {
    if (arg.name === "state" || arg.name === "target") {
      if (targetExpr !== undefined)
        diagnostics.report(arg.pos, `\`${arg.name}\` is given twice: Watch($state, action)`);
      else targetExpr = arg.value;
    } else if (arg.name === "action") {
      if (actionExpr !== undefined)
        diagnostics.report(arg.pos, "`action` is given twice: Watch($state, action)");
      else actionExpr = arg.value;
    } else {
      diagnostics.report(
        arg.pos,
        `\`Watch\` has no parameter \`${arg.name}\`: Watch($state, action)`,
      );
    }
  }
  const targets: string[] = [];
  if (targetExpr === undefined) {
    diagnostics.report(
      call.pos,
      "`Watch` is missing its `$state` target: Watch($state, Set($other, value))",
    );
  } else if (targetExpr.type === "state") {
    check(targetExpr);
    targets.push(targetExpr.name);
  } else if (targetExpr.type === "list") {
    if (targetExpr.items.length === 0) {
      diagnostics.report(targetExpr.pos, "`Watch` target list cannot be empty");
    }
    for (const item of targetExpr.items) {
      check(item);
      if (item.type !== "state")
        diagnostics.report(item.pos, "`Watch` targets must be state variables written as `$name`");
      else if (!targets.includes(item.name)) targets.push(item.name);
    }
  } else {
    diagnostics.report(targetExpr.pos, "`Watch` first argument must be `$state` or `[$a, $b]`");
    check(targetExpr);
  }

  if (actionExpr === undefined) {
    diagnostics.report(
      call.pos,
      "`Watch` is missing its action: Watch($state, Set($other, value))",
    );
  } else {
    check(actionExpr);
    checkWatchAction(actionExpr, diagnostics);
  }

  return targets.length > 0 && actionExpr !== undefined
    ? { targets, action: actionExpr, pos: call.pos }
    : null;
}

/** Rejects non-`Set` actions statically inside a `Watch` rule so watchers stay pure client-side state updates. */
function checkWatchAction(expr: Expr, diagnostics: DiagnosticList): void {
  if (expr.type === "list") {
    for (const item of expr.items) checkWatchAction(item, diagnostics);
    return;
  }
  if (expr.type === "conditional") {
    checkWatchAction(expr.then, diagnostics);
    checkWatchAction(expr.else, diagnostics);
    return;
  }
  if (expr.type === "binary" && (expr.op === "&&" || expr.op === "||" || expr.op === "??")) {
    checkWatchAction(expr.right, diagnostics);
    return;
  }
  if (expr.type === "literal" && (expr.value === null || expr.value === false)) return;
  if (expr.type === "call") {
    if (expr.name === "Set") return;
    if (ACTION_SPECS.has(expr.name)) {
      diagnostics.report(
        expr.pos,
        `\`Watch\` can only run \`Set($state, value)\`, not \`${expr.name}\``,
      );
      return;
    }
    if (COMPONENT_SPECS.has(expr.name) || FUNCTION_ARITY.has(expr.name)) {
      diagnostics.report(
        expr.pos,
        `\`Watch\` action must be \`Set($state, value)\`, got \`${expr.name}(...)\``,
      );
    }
    return;
  }
  if (expr.type === "literal") {
    diagnostics.report(
      expr.pos,
      `\`Watch\` action must be \`Set($state, value)\`, got ${JSON.stringify(expr.value)}`,
    );
  }
}

/** Cycle guard for small graphs. Every newly reached rule also gets a pass. */
export const MAX_WATCH_PASSES = 8;

const watchIndices = new WeakMap<readonly WatchRule[], Map<string, number[]>>();

function watchIndex(watches: readonly WatchRule[]) {
  const saved = watchIndices.get(watches);
  if (saved) return saved;
  const byTarget = new Map<string, number[]>();
  watches.forEach((watch, index) => {
    for (const target of watch.targets) {
      const indices = byTarget.get(target);
      if (indices) indices.push(index);
      else byTarget.set(target, [index]);
    }
  });
  watchIndices.set(watches, byTarget);
  return byTarget;
}

function watchActions(watch: WatchRule, interpreter: Interpreter, diagnostics: DiagnosticList) {
  let actions: Action[] = [];
  try {
    actions = interpreter.actions(
      interpreter.expr(watch.action, null),
      watch.action.pos,
      "Watch action",
    );
  } catch (error) {
    interpreter.recover(error, 0, "");
  }
  for (const d of interpreter.diagnostics.items) {
    diagnostics.report({ line: d.line, column: d.column }, d.message, d.severity);
  }
  return actions;
}

/**
 * Runs top-level `Watch($state, Set(...))` rules triggered by differences
 * between `previous` and `next`. Evaluates watcher actions against the latest
 * state. In an acyclic graph a path can visit each rule at most once.
 */
export function applyWatchers(
  program: Program,
  previous: UiState,
  next: UiState,
  data = NO_DATA,
): {
  readonly state: UiState;
  readonly changed: readonly string[];
  readonly diagnostics: readonly Diagnostic[];
} {
  const watches = program.watches ?? [];
  if (watches.length === 0) return { state: next, changed: [], diagnostics: [] };
  const pending = new Set<string>();
  const allKeys = new Set([...Object.keys(previous), ...Object.keys(next)]);
  for (const key of allKeys) {
    if (!valueEquals(previous[key], next[key])) pending.add(key);
  }
  if (pending.size === 0) return { state: next, changed: [], diagnostics: [] };

  const current: Record<string, Value> = { ...next };
  const cascaded = new Set<string>();
  const diagnostics = new DiagnosticList();
  let active = pending;
  let passes = 0;
  const reached = new Set<number>();
  const byTarget = watchIndex(watches);

  while (active.size > 0) {
    const triggered = new Set<number>();
    for (const key of active) {
      for (const index of byTarget.get(key) ?? []) {
        triggered.add(index);
        reached.add(index);
      }
    }
    // A multi-target rule still runs just once, in source order.
    const ordered = [...triggered].sort((a, b) => a - b);
    if (!ordered.length) break;
    if (++passes > Math.max(MAX_WATCH_PASSES, reached.size)) {
      diagnostics.report(
        watches[ordered[0]].pos,
        `Watch rules did not settle after ${passes - 1} passes. Check for a Watch cycle.`,
      );
      break;
    }
    const nextActive = new Set<string>();
    for (const index of ordered) {
      const watch = watches[index];
      const interpreter = new Interpreter(program, current, data);
      for (const action of watchActions(watch, interpreter, diagnostics)) {
        if (action.type !== "set") {
          diagnostics.report(watch.pos, "`Watch` can only run `Set($state, value)` updates");
          continue;
        }
        if (
          Object.hasOwn(current, action.name) &&
          !valueEquals(current[action.name], action.value)
        ) {
          current[action.name] = action.value;
          cascaded.add(action.name);
          nextActive.add(action.name);
        }
      }
    }
    active = nextActive;
  }

  return { state: current, changed: [...cascaded], diagnostics: diagnostics.items };
}
