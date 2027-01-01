// Evaluates a program against its state into the nodes to draw. Nothing thrown
// here leaves it: a failure becomes an Error node, or a Loading one.
import { finite, isPlainObject, type PlainObject } from "../kit/fields";
import type { ArrowExpr, CallExpr, Expr, Program } from "./ast";
import { CONSTANTS, FORBIDDEN_PROPERTIES, LIMITS } from "./builtins";
import type { ComponentName } from "../catalog";
import { Questions } from "../components/manage/questions";
import type { ComponentSpec, ParamSpec } from "../components/spec";
import { rulesOf } from "../rules";
import { validateCheckListRuntime } from "./checks";
import { dataKey, loadsReached, type LoadedData } from "./data";
import { DiagnosticList, type Pos } from "./diagnostics";
import { EvalFailure, LimitError, LoadPending, RuntimeError } from "./failures";
import { Arguments, asNumber, asText, callFunction, callMethod } from "./functions";
import { coerceState, EXPECTED, stateMismatch } from "./kinds";
import { isSourced } from "./source";
import { ACTION_SPECS, argument, ARROW_ONLY, COMPONENT_SPECS, LAMBDA_METHODS } from "./specs";
import type {
  Action,
  Binding,
  ComponentNode,
  Diagnostic,
  FunctionValue,
  UiNode,
  UiState,
  Value,
} from "./types";
import {
  checkLength,
  checkString,
  compare,
  describe,
  isAction,
  isList,
  isNode,
  kindOf,
  toText,
  truthy,
} from "./values";

/** Deepest expression nesting during evaluation (named values included), so the stack cannot overflow. */
const MAX_EVAL_DEPTH = 1_000;
/** Data for callers that load no files: every `Load` reports it is still loading, every `Snippet` shows its loading state. */
export const NO_DATA: ReadonlyMap<string, LoadedData> = new Map();
/**
 * Per program, the files each sourced call's arguments Load, found once by
 * following its names to their definitions: evaluation runs on every input
 * change, the program only changes with the text.
 */
const LOADED_FROM = new WeakMap<Program, Map<CallExpr, readonly string[]>>();

interface Scope {
  readonly name: string;
  readonly value: Value;
  readonly parent: Scope | null;
}

/** Why a component's `checks` can't run; null when they can, or it has none. */
function checksProblem(type: ComponentName, { checks }: Record<string, Value>): string | null {
  const problem = checks !== undefined && isList(checks) ? validateCheckListRuntime(checks) : null;
  return problem === null ? null : `${type} checks: ${problem}`;
}

/** Evaluates one program against one state. Watch rules (watch.ts) and `evaluate` below each make their own. */
export class Interpreter {
  readonly diagnostics = new DiagnosticList();
  private steps = 0;
  /** LIMITS.steps for the evaluation; LIMITS.functionSteps while a FunctionValue runs. */
  private stepLimit: number = LIMITS.steps;
  private nodes = 0;
  private depth = 0;
  /** `#index` per enclosing map iteration, appended to node keys. */
  private suffix = "";
  private readonly cache = new Map<
    string,
    { readonly value: Value } | { readonly error: RuntimeError }
  >();

  /** Null when the program has no question written as a Decision, as most have none. */
  private readonly questions: Questions | null;

  constructor(
    private readonly program: Program,
    private readonly state: UiState,
    private readonly data: ReadonlyMap<string, LoadedData>,
    /** States whose file is still being read: absent from `state` (initialState), with the wait to raise when one is read. */
    private waiting?: ReadonlyMap<string, LoadPending>,
  ) {
    const { questions } = program;
    this.questions = questions?.size ? new Questions(questions) : null;
  }

  /** Local (bb-plugins): states whose initial value is a number, read once per evaluation. */
  private numberStates: ReadonlySet<string> | undefined;

  /** Local (bb-plugins): whether `$name` was declared a number, so a text input keeps it one. */
  private declaredNumber(name: string): boolean {
    this.numberStates ??= new Set(
      Object.entries(initialState(this.program, this.data))
        .filter(([, value]) => typeof value === "number")
        .map(([state]) => state),
    );
    return this.numberStates.has(name);
  }

  /** A state's value. One whose file is still being read makes whatever reads it wait too, never null. */
  private stateValue(name: string): Value {
    if (Object.hasOwn(this.state, name)) return this.state[name];
    this.waiting ??= readStates(this.program, this.data).waiting;
    const wait = this.waiting.get(name);
    if (wait !== undefined) throw wait;
    return null;
  }

  /** Reports a failure (a load still in flight is none) and restores the evaluation context saved before it; rethrows anything else. */
  recover(error: unknown, depth: number, suffix: string): EvalFailure {
    if (!(error instanceof EvalFailure)) throw error;
    this.depth = depth;
    this.suffix = suffix;
    if (!(error instanceof LoadPending)) this.diagnostics.report(error.pos, error.message);
    return error;
  }

  expr(expr: Expr, scope: Scope | null): Value {
    if (++this.steps > this.stepLimit) {
      throw new LimitError(
        expr.pos,
        this.stepLimit === LIMITS.steps
          ? `the UI needs more than ${LIMITS.steps} evaluation steps; simplify it`
          : `one call of this function needs more than ${this.stepLimit} evaluation steps; simplify it`,
      );
    }
    if (++this.depth > MAX_EVAL_DEPTH)
      throw new LimitError(expr.pos, "expressions are nested too deeply");
    const value = this.compute(expr, scope);
    this.depth--;
    return value;
  }

  /**
   * An expression where a function may be a value (a list item, an object
   * value, a `function` param): an arrow, or a named function by name,
   * becomes a FunctionValue over `scope`.
   */
  private value(expr: Expr, scope: Scope | null): Value {
    if (expr.type === "arrow") return this.closure(expr, scope);
    if (expr.type === "ident") {
      let shadowed = false;
      for (let current = scope; current !== null && !shadowed; current = current.parent)
        shadowed = current.name === expr.name;
      const own = this.program.named.get(expr.name)?.value;
      // A named function sees only its parameters and top-level names (as callOwn).
      if (!shadowed && own?.type === "arrow") return this.closure(own, null);
    }
    return this.expr(expr, scope);
  }

  private closure(fn: ArrowExpr, scope: Scope | null): FunctionValue {
    const suffix = this.suffix;
    return {
      kind: "function",
      params: fn.params,
      call: (args) => this.callClosure(fn, scope, suffix, args),
    };
  }

  /**
   * Runs a FunctionValue: during this evaluation (a Scene read at t = 0) or
   * any time after (each frame). It gets its own step budget and leaves the
   * interpreter as it found it, so the renderer can call it again and again.
   */
  private callClosure(
    fn: ArrowExpr,
    scope: Scope | null,
    suffix: string,
    args: readonly Value[],
  ): { value: Value; error: string | null } {
    const saved = {
      steps: this.steps,
      stepLimit: this.stepLimit,
      nodes: this.nodes,
      depth: this.depth,
      suffix: this.suffix,
    };
    this.steps = 0;
    this.stepLimit = LIMITS.functionSteps;
    this.suffix = suffix;
    let inner = scope;
    fn.params.forEach((name, index) => {
      inner = { name, value: index < args.length ? args[index] : null, parent: inner };
    });
    try {
      return { value: this.expr(fn.body, inner), error: null };
    } catch (error) {
      if (error instanceof EvalFailure) return { value: null, error: error.message };
      // A JS stack overflow or the like: still never thrown at the renderer.
      return { value: null, error: error instanceof Error ? error.message : String(error) };
    } finally {
      Object.assign(this, saved);
    }
  }

  private compute(expr: Expr, scope: Scope | null): Value {
    switch (expr.type) {
      case "literal":
        return expr.value;
      case "template": {
        let text = expr.quasis[0];
        expr.parts.forEach((part, index) => {
          text += toText(this.expr(part, scope), part.pos) + expr.quasis[index + 1];
        });
        return checkString(text, expr.pos);
      }
      case "state":
        return this.stateValue(expr.name);
      case "ident":
        for (let current = scope; current !== null; current = current.parent) {
          if (current.name === expr.name) return current.value;
        }
        if (Object.hasOwn(CONSTANTS, expr.name)) return CONSTANTS[expr.name];
        return this.named(expr.name, expr.pos);
      case "list":
        return checkLength(
          expr.items.map((item) => this.value(item, scope)),
          expr.pos,
        );
      case "object": {
        const object: Record<string, Value> = {};
        for (const entry of expr.entries) {
          const value = this.value(entry.value, scope);
          if (
            entry.key === "kind" &&
            (value === "node" || value === "action" || value === "binding" || value === "function")
          ) {
            throw new RuntimeError(
              entry.pos,
              `\`kind: "${value}"\` is reserved; use another key or value`,
            );
          }
          object[entry.key] = value;
        }
        return object;
      }
      case "unary": {
        const operand = this.expr(expr.operand, scope);
        return expr.op === "!" ? !truthy(operand) : finite(-asNumber(operand, expr.pos, "`-`"));
      }
      case "binary":
        return this.binary(expr, scope);
      case "conditional":
        return truthy(this.expr(expr.test, scope))
          ? this.expr(expr.then, scope)
          : this.expr(expr.else, scope);
      case "member":
        return this.member(this.expr(expr.object, scope), expr.name, expr.pos);
      case "index":
        return this.index(this.expr(expr.object, scope), this.expr(expr.index, scope), expr.pos);
      case "call": {
        const component = COMPONENT_SPECS.get(expr.name);
        if (component !== undefined) return this.component(expr, component, scope);
        const action = ACTION_SPECS.get(expr.name);
        if (action !== undefined) return this.action(expr, action, scope);
        const own = this.program.named.get(expr.name)?.value;
        if (own?.type === "arrow") return this.callOwn(expr, own, scope);
        return this.callFunction(expr, scope);
      }
      case "method":
        return this.method(expr, scope);
      case "arrow":
        throw new RuntimeError(expr.pos, ARROW_ONLY);
    }
  }

  private named(name: string, pos: Pos): Value {
    const cached = this.cache.get(name);
    if (cached !== undefined) {
      if ("error" in cached) throw cached.error;
      return cached.value;
    }
    const decl = this.program.named.get(name);
    if (decl === undefined) throw new RuntimeError(pos, `\`${name}\` is not defined`);
    if (decl.value.type === "arrow")
      throw new RuntimeError(pos, `\`${name}\` is a function; call it, as in \`${name}(...)\``);
    // Named values are top-level: their nodes never take the keys of the map that reads them.
    const suffix = this.suffix;
    this.suffix = "";
    try {
      const value = this.expr(decl.value, null);
      this.cache.set(name, { value });
      this.suffix = suffix;
      return value;
    } catch (error) {
      if (error instanceof RuntimeError) this.cache.set(name, { error });
      throw error;
    }
  }

  private binary(expr: Extract<Expr, { type: "binary" }>, scope: Scope | null): Value {
    const op = expr.op;
    const left = this.expr(expr.left, scope);
    if (op === "&&") return truthy(left) ? this.expr(expr.right, scope) : left;
    if (op === "||") return truthy(left) ? left : this.expr(expr.right, scope);
    if (op === "??") return left === null ? this.expr(expr.right, scope) : left;
    const right = this.expr(expr.right, scope);
    switch (op) {
      case "==":
      case "===":
        return left === right;
      case "!=":
      case "!==":
        return left !== right;
      case "+":
        if (typeof left === "string" || typeof right === "string") {
          return checkString(toText(left, expr.left.pos) + toText(right, expr.right.pos), expr.pos);
        }
        if (typeof left === "number" && typeof right === "number") return finite(left + right);
        throw new RuntimeError(
          expr.pos,
          `\`+\` needs numbers or text, got ${describe(left)} and ${describe(right)}`,
        );
      case "<":
      case "<=":
      case ">":
      case ">=":
        if (typeof left === "number" && typeof right === "number") return compare(op, left, right);
        if (typeof left === "string" && typeof right === "string") return compare(op, left, right);
        throw new RuntimeError(
          expr.pos,
          `\`${op}\` compares two numbers or two texts, got ${describe(left)} and ${describe(right)}`,
        );
    }
    const a = asNumber(left, expr.left.pos, `\`${op}\``);
    const b = asNumber(right, expr.right.pos, `\`${op}\``);
    switch (op) {
      case "-":
        return finite(a - b);
      case "*":
        return finite(a * b);
      case "/":
        return finite(a / b);
      case "%":
        return finite(a % b);
      case "**":
        return finite(a ** b);
    }
  }

  private member(object: Value, name: string, pos: Pos): Value {
    if (object === null) return null;
    if (isPlainObject(object)) {
      // Narrowing keeps structurally compatible Action shapes; widen to read by key.
      const record: PlainObject = object;
      return Object.hasOwn(record, name) ? record[name] : null;
    }
    if (isList(object) || typeof object === "string") {
      if (name === "length") return object.length;
      throw new RuntimeError(
        pos,
        `${describe(object)} only has \`.length\`; \`.${name}\` does not exist`,
      );
    }
    throw new RuntimeError(pos, `cannot read \`.${name}\` of ${describe(object)}`);
  }

  private index(object: Value, index: Value, pos: Pos): Value {
    if (object === null) return null;
    if (isList(object) || typeof object === "string") {
      const at = asNumber(index, pos, "an index");
      return Number.isInteger(at) && at >= 0 && at < object.length ? object[at] : null;
    }
    if (isPlainObject(object)) {
      const record: PlainObject = object;
      const key = asText(index, pos, "an object key");
      if ((FORBIDDEN_PROPERTIES as readonly string[]).includes(key)) {
        throw new RuntimeError(pos, `\`${key}\` is not accessible`);
      }
      return Object.hasOwn(record, key) ? record[key] : null;
    }
    throw new RuntimeError(pos, `cannot index ${describe(object)}`);
  }

  /** Every node is made through here, so the count against LIMITS.nodes is complete. */
  private made<N extends UiNode>(node: N, pos: Pos): N {
    if (++this.nodes > LIMITS.nodes)
      throw new LimitError(pos, `the UI has more than ${LIMITS.nodes} components`);
    return node;
  }

  private component(call: CallExpr, spec: ComponentSpec, scope: Scope | null): UiNode | null {
    const key = `${call.pos.line}:${call.pos.column}${this.suffix}`;
    // COMPONENT_SPECS only holds catalog names.
    const type = call.name as ComponentName;
    const depth = this.depth;
    const suffix = this.suffix;
    try {
      const visibleArg = call.named.find((arg) => arg.name === "visible");
      if (visibleArg !== undefined && !truthy(this.expr(visibleArg.value, scope))) {
        return null;
      }
      const props: Record<string, Value> = {};
      spec.params.forEach((param, index) => {
        const arg = argument(call, spec.params, index);
        if (arg === undefined) return;
        const value = this.param(param, arg, scope, `${call.name} ${param.name}`, key);
        if (value !== undefined) props[param.name] = value;
      });
      const rules = rulesOf(type);
      const problem = rules?.refuses?.(props) ?? checksProblem(type, props);
      if (problem !== null) throw new RuntimeError(call.pos, problem);
      if (isSourced(type) && props.source === undefined) {
        const from = this.loadedFrom(call, spec);
        if (from.length > 0) props.loadedFrom = from;
      }
      Object.assign(props, rules?.adds?.(props, this.data));
      if (type === "Form" && this.questions !== null)
        props.children = this.questions.asFields(props.children);
      // `param` normalized every argument to `spec`, the catalog entry for `type`, and the lines above added what
      // AddedProps lists, so `props` is PropsOf<type>: the one place the pairing of `type` and `props` is asserted.
      const node = this.made({ kind: "node", type, key, props } as ComponentNode, call.pos);
      this.questions?.made(call, node);
      return node;
    } catch (error) {
      if (!(error instanceof RuntimeError)) throw error;
      const failure = this.recover(error, depth, suffix);
      return failure instanceof LoadPending
        ? this.made(
            { kind: "node", type: "Loading", key, props: { path: failure.path, component: type } },
            call.pos,
          )
        : this.made(
            { kind: "node", type: "Error", key, props: { message: failure.message } },
            call.pos,
          );
    }
  }

  /** The files `call`'s data arguments (all but `source`) read with Load. */
  private loadedFrom(call: CallExpr, spec: ComponentSpec): readonly string[] {
    let calls = LOADED_FROM.get(this.program);
    if (calls === undefined) LOADED_FROM.set(this.program, (calls = new Map()));
    let from = calls.get(call);
    if (from === undefined) {
      const data = spec.params.flatMap((param, index) => {
        const arg = param.name === "source" ? undefined : argument(call, spec.params, index);
        return arg === undefined ? [] : [arg];
      });
      from = loadsReached(this.program, data);
      calls.set(call, from);
    }
    return from;
  }

  /** Evaluates and normalizes one argument; `undefined` means an optional param passed as null. */
  private param(
    param: ParamSpec,
    arg: Expr,
    scope: Scope | null,
    label: string,
    key: string,
  ): Value | undefined {
    if (param.kind === "binding") {
      if (arg.type !== "state")
        throw new RuntimeError(arg.pos, `${label} must be a state variable written as \`$name\``);
      const value = this.stateValue(arg.name);
      // Set() or a computed initial value can still give the state the wrong
      // type; a lossless reading keeps the input working, anything else fails.
      const mismatch = stateMismatch(label, param, arg.name, kindOf(value), "holds");
      const coerced = mismatch === null ? value : coerceState(param.holds, value);
      if (coerced === undefined) throw new RuntimeError(arg.pos, mismatch!);
      const binding: Binding =
        param.holds === "text" && this.declaredNumber(arg.name)
          ? { kind: "binding", name: arg.name, value: coerced, number: true }
          : { kind: "binding", name: arg.name, value: coerced };
      return binding;
    }
    const value = param.kind === "function" ? this.value(arg, scope) : this.expr(arg, scope);
    if (param.kind === "nodes") return this.children(value, arg.pos, label, key);
    if (param.kind === "actions") return this.actions(value, arg.pos, label);
    if (value === null) {
      if (param.optional) return undefined;
      if (param.nullable || param.kind === "any") return null;
    }
    switch (param.kind) {
      case "string":
      case "text":
        if (value !== null && typeof value !== "object") return String(value);
        break;
      case "number":
        if (typeof value === "number") return value;
        break;
      case "boolean":
        if (typeof value === "boolean") return value;
        break;
      case "enum": {
        const values = param.values ?? [];
        if (typeof value === "string" && values.includes(value)) return value;
        const got = typeof value === "string" ? JSON.stringify(value) : describe(value);
        throw new RuntimeError(arg.pos, `${label} must be one of ${values.join(", ")}; got ${got}`);
      }
      case "list":
        if (isList(value)) return value;
        break;
      case "series": {
        const isNumbers = (item: Value) =>
          isList(item) && item.every((n) => typeof n === "number" || n === null);
        // A named series may carry its own tone: {name: {values, tone}}. Widened to read by key: narrowing keeps Action shapes.
        const isSeries = (item: Value) => {
          if (isNumbers(item)) return true;
          if (!isPlainObject(item)) return false;
          const toned: PlainObject = item;
          return isNumbers(toned.values ?? null);
        };
        if (isNumbers(value) || (isPlainObject(value) && Object.values(value).every(isSeries)))
          return value;
        break;
      }
      case "function":
      case "any":
        return value;
    }
    throw new RuntimeError(
      arg.pos,
      `${label} needs ${EXPECTED[param.kind]}, got ${describe(value)}`,
    );
  }

  /** Flattens children: strings/numbers become Text nodes, null/false are dropped. */
  children(value: Value, pos: Pos, label: string, key: string): UiNode[] {
    const out: UiNode[] = [];
    const visit = (item: Value): void => {
      if (item === null || item === false) return;
      if (typeof item === "string" || typeof item === "number") {
        out.push(
          this.made(
            {
              kind: "node",
              type: "Text",
              key: `${key}.${out.length}`,
              props: { text: String(item) },
            },
            pos,
          ),
        );
      } else if (isList(item)) {
        for (const child of item) visit(child);
      } else if (isNode(item)) {
        out.push(item);
      } else {
        throw new RuntimeError(pos, `${label} must be components or text, got ${describe(item)}`);
      }
    };
    visit(value);
    return out;
  }

  actions(value: Value, pos: Pos, label: string): Action[] {
    const out: Action[] = [];
    const visit = (item: Value): void => {
      if (item === null || item === false) return;
      if (isList(item)) {
        for (const child of item) visit(child);
      } else if (isAction(item)) {
        out.push(item);
      } else {
        throw new RuntimeError(
          pos,
          `${label} takes actions such as Send("..."), got ${describe(item)}`,
        );
      }
    };
    visit(value);
    return out;
  }

  private action(call: CallExpr, spec: ComponentSpec, scope: Scope | null): Action {
    // Every action has a required first param; the validator guarantees it is present.
    const first = argument(call, spec.params, 0)!;
    if (call.name === "Set") {
      if (first.type !== "state")
        throw new RuntimeError(first.pos, "Set needs a state variable written as `$name`");
      const second = argument(call, spec.params, 1)!;
      return { kind: "action", type: "set", name: first.name, value: this.expr(second, scope) };
    }
    const value = this.expr(first, scope);
    if (value === null || typeof value === "object") {
      throw new RuntimeError(first.pos, `${call.name} needs text, got ${describe(value)}`);
    }
    const text = String(value);
    switch (call.name) {
      case "Send":
        return { kind: "action", type: "send", text };
      case "Copy":
        return { kind: "action", type: "copy", text };
      case "OpenUrl":
        if (!/^https?:\/\//i.test(text))
          throw new RuntimeError(first.pos, "OpenUrl needs an http:// or https:// URL");
        return { kind: "action", type: "openUrl", url: text };
    }
    throw new RuntimeError(call.pos, `unknown action \`${call.name}\``);
  }

  private callFunction(call: CallExpr, scope: Scope | null): Value {
    const args = this.arguments(call, `${call.name}()`, scope);
    return call.name === "Load"
      ? this.load(args.text(0), call.pos)
      : callFunction(call.name, args, call.pos);
  }

  private arguments(
    call: Extract<Expr, { type: "call" | "method" }>,
    label: string,
    scope: Scope | null,
  ): Arguments {
    return new Arguments(
      call.args.map((arg) => this.expr(arg, scope)),
      call.args,
      label,
    );
  }

  private load(path: string, pos: Pos): Value {
    const loaded = this.data.get(dataKey({ path, raw: false }));
    if (loaded === undefined) throw new LoadPending(pos, path);
    if (!loaded.ok) throw new RuntimeError(pos, `Couldn't load ${path}: ${loaded.error}`);
    return loaded.value;
  }

  /**
   * A named function (`share = p => ...`). Its body sees its parameters and
   * top-level names only; missing arguments are null. Nodes it makes are keyed
   * by the call site too, so two calls never share component state.
   */
  private callOwn(call: CallExpr, fn: ArrowExpr, scope: Scope | null): Value {
    const args = call.args.map((arg) => this.expr(arg, scope));
    let inner: Scope | null = null;
    for (const [index, name] of fn.params.entries()) {
      inner = { name, value: index < args.length ? args[index] : null, parent: inner };
    }
    const base = this.suffix;
    this.suffix = `${base}@${call.pos.line}:${call.pos.column}`;
    try {
      return this.expr(fn.body, inner);
    } finally {
      this.suffix = base;
    }
  }

  private method(call: Extract<Expr, { type: "method" }>, scope: Scope | null): Value {
    const receiver = this.expr(call.object, scope);
    if (isList(receiver) && LAMBDA_METHODS.has(call.name))
      return this.lambdaMethod(receiver, call, scope);
    return callMethod(
      receiver,
      call.name,
      this.arguments(call, `.${call.name}()`, scope),
      call.pos,
    );
  }

  private lambdaMethod(
    list: readonly Value[],
    call: Extract<Expr, { type: "method" }>,
    scope: Scope | null,
  ): Value {
    checkLength(list, call.pos);
    const fn = call.args[0];
    if (fn?.type !== "arrow")
      throw new RuntimeError(
        call.pos,
        `\`.${call.name}()\` takes a function, as in \`x => x.price\``,
      );
    const [itemName, indexName] = fn.params;
    const apply = (item: Value, index: number): Value => {
      let inner = scope;
      if (itemName !== undefined) inner = { name: itemName, value: item, parent: inner };
      if (indexName !== undefined) inner = { name: indexName, value: index, parent: inner };
      return this.expr(fn.body, inner);
    };
    switch (call.name) {
      case "map": {
        const base = this.suffix;
        const out = list.map((item, index) => {
          this.suffix = `${base}#${index}`;
          return apply(item, index);
        });
        this.suffix = base;
        return out;
      }
      case "filter":
        return list.filter((item, index) => truthy(apply(item, index)));
      case "find":
        return list.find((item, index) => truthy(apply(item, index))) ?? null;
      case "some":
        return list.some((item, index) => truthy(apply(item, index)));
      default:
        return list.every((item, index) => truthy(apply(item, index)));
    }
  }
}

/**
 * `$state` initial values in declaration order; an initializer that fails
 * yields null. One whose file is still being read is left out, so nothing can
 * set it and a component that reads it waits for the file (stateValue).
 */
export function initialState(program: Program, data = NO_DATA): Record<string, Value> {
  return readStates(program, data).values;
}

function readStates(program: Program, data: ReadonlyMap<string, LoadedData>) {
  const values: Record<string, Value> = {};
  const waiting = new Map<string, LoadPending>();
  // Shared with the interpreter, so an initializer reading an earlier state waits with it.
  const interpreter = new Interpreter(program, values, data, waiting);
  for (const decl of program.states) {
    try {
      values[decl.name] = interpreter.expr(decl.value, null);
    } catch (error) {
      const failure = interpreter.recover(error, 0, "");
      if (failure instanceof LoadPending) waiting.set(decl.name, failure);
      else values[decl.name] = null;
    }
  }
  return { values, waiting };
}

/** Renders the program's roots against `state`, with `data` holding the files `Load` and `Snippet` read (keyed by `dataKey`). Failures become Error nodes plus diagnostics. */
export function evaluate(
  program: Program,
  state: UiState,
  data = NO_DATA,
): { roots: UiNode[]; diagnostics: Diagnostic[] } {
  const interpreter = new Interpreter(program, state, data);
  const roots: UiNode[] = [];
  for (const expr of program.roots) {
    const key = `${expr.pos.line}:${expr.pos.column}`;
    try {
      roots.push(
        ...interpreter.children(interpreter.expr(expr, null), expr.pos, "a bare expression", key),
      );
    } catch (error) {
      const failure = interpreter.recover(error, 0, "");
      roots.push(
        failure instanceof LoadPending
          ? { kind: "node", type: "Loading", key, props: { path: failure.path, component: null } }
          : { kind: "node", type: "Error", key, props: { message: failure.message } },
      );
      if (failure instanceof LimitError) break;
    }
  }
  return { roots, diagnostics: interpreter.diagnostics.items };
}
