import type { CallExpr, Decl, Expr, Program, Statement, WatchRule } from "./ast";
import { CONSTANTS, FORBIDDEN_PROPERTIES, FUNCTIONS, METHODS, type FunctionName } from "./builtins";
import { TAUGHT_COMPONENTS } from "../catalog";
import type { ComponentSpec } from "../components/spec";
import { rulesOf } from "../rules";
import { checkArgument, checkPath } from "./arguments";
import { Declarations } from "./declarations";
import type { DiagnosticList, Pos } from "./diagnostics";
import { respell, rewriteCall, SLIPS, type CatalogCall, type Rewriting } from "./slips";
import {
  ACTION_SPECS,
  ARROW_ONLY,
  arityText,
  COMPONENT_SPECS,
  FUNCTION_ARITY,
  isBuiltIn,
  LAMBDA_METHODS,
  METHOD_ARITY,
  RETIRED,
  signature,
  SOURCE_COMPONENTS,
} from "./specs";
import { closestNames, didYouMean } from "./suggest";
import { isWatch, readWatch } from "./watch";

/**
 * Named args models reach for to style a component (lowercased). None exist:
 * components draw in BB's theme, so the error says why instead of only that.
 */
const STYLE_ARGS: Record<string, true> = {
  color: true,
  colour: true,
  background: true,
  backgroundcolor: true,
  bg: true,
  fill: true,
  size: true,
  fontsize: true,
  font: true,
  fontweight: true,
  weight: true,
  bold: true,
  border: true,
  padding: true,
  margin: true,
  width: true,
  height: true,
  style: true,
  classname: true,
  class: true,
  shadow: true,
  radius: true,
};

interface Ref {
  readonly name: string;
  readonly pos: Pos;
}

/** Everything one top-level expression reads. */
interface Refs {
  readonly named: Ref[];
  readonly states: Ref[];
}

/** Checks parsed statements against the catalog; reports into `diagnostics`. */
export function validate(statements: readonly Statement[], diagnostics: DiagnosticList): Program {
  return new Validator(diagnostics).run(statements);
}

class Validator implements Rewriting {
  readonly declared = new Declarations();
  readonly questions = new Set<Expr>();
  private sharesSelection = false;
  /** `$state` references with no declaration yet: an input further on may still declare one. */
  private readonly undeclared: Extract<Expr, { type: "state" }>[] = [];

  constructor(readonly diagnostics: DiagnosticList) {}

  run(statements: readonly Statement[]): Program {
    const roots: Expr[] = [];
    const rawWatches: CallExpr[] = [];
    for (const statement of statements) {
      if (statement.kind === "root") {
        const { value } = statement;
        if (value.type === "call" && isWatch(value.name)) rawWatches.push(value);
        else roots.push(value);
        continue;
      }
      this.forbidden(statement.name, statement.pos);
      if (Object.hasOwn(CONSTANTS, statement.name)) {
        this.diagnostics.report(
          statement.pos,
          `\`${statement.name}\` is a built-in constant; give your value another name`,
        );
      }
      const isState = statement.kind === "state";
      const previous = isState
        ? this.declared.states.get(statement.name)?.decl
        : this.declared.named.get(statement.name);
      if (previous !== undefined) {
        const label = isState ? `$${statement.name}` : statement.name;
        this.diagnostics.report(
          statement.pos,
          `\`${label}\` is already declared on line ${previous.pos.line}`,
        );
      } else if (isState) {
        this.declared.addState(statement);
      } else {
        this.declared.named.set(statement.name, statement);
      }
    }

    const used = new Set<string>();
    const namedRefs = new Map<string, Refs>();
    for (const [name, decl] of this.declared.named) {
      const refs = this.declRefs(decl);
      namedRefs.set(name, refs);
      for (const ref of refs.named) if (ref.name !== name) used.add(ref.name);
    }
    for (const root of roots) for (const ref of this.refs(root).named) used.add(ref.name);
    const watches: WatchRule[] = [];
    for (const watch of rawWatches) {
      // A user-declared named function `watch = ...` still wins over the top-level statement.
      if (this.declared.named.has(watch.name)) {
        roots.push(watch);
        for (const ref of this.refs(watch).named) used.add(ref.name);
        continue;
      }
      const refs: Refs = { named: [], states: [] };
      const rule = readWatch(watch, (expr) => this.check(expr, [], refs), this.diagnostics);
      if (rule !== null) watches.push(rule);
      for (const ref of refs.named) used.add(ref.name);
    }

    const rootDecl = this.declared.named.get("root");
    if (roots.length === 0) {
      if (rootDecl === undefined) {
        this.diagnostics.report(
          { line: 1, column: 1 },
          "Nothing to render: add a bare component expression such as Card(...)",
        );
      } else {
        roots.push({ type: "ident", name: "root", pos: rootDecl.pos });
        used.add("root");
      }
    }

    this.checkCycles(namedRefs);
    const statesOf = this.transitiveStates(namedRefs);
    this.declared.stateList.forEach((decl, index) => {
      const refs = this.refs(decl.value);
      for (const ref of refs.named) used.add(ref.name);
      for (const ref of refs.states) {
        const target = this.declared.states.get(ref.name);
        if (target === undefined || target.index < index) continue;
        this.diagnostics.report(
          ref.pos,
          target.index === index
            ? `\`$${decl.name}\` cannot use itself in its initial value`
            : `\`$${ref.name}\` is declared after \`$${decl.name}\`; initial values can only use earlier state`,
        );
      }
      for (const ref of refs.named) {
        const late = [...statesOf(ref.name)].find(
          (name) => (this.declared.states.get(name)?.index ?? -1) >= index,
        );
        if (late !== undefined) {
          this.diagnostics.report(
            ref.pos,
            `\`${ref.name}\` reads \`$${late}\`, which is not initialized before \`$${decl.name}\``,
          );
        }
      }
    });

    this.reportUndeclared();
    for (const [name, decl] of this.declared.named) {
      if (!used.has(name))
        this.diagnostics.report(decl.pos, `\`${name}\` is never used`, "warning");
    }
    return {
      states: this.declared.stateList,
      named: this.declared.named,
      roots,
      ...(watches.length > 0 ? { watches } : {}),
      ...(this.sharesSelection ? { sharesSelection: true } : {}),
      questions: this.questions,
    };
  }

  /** Reports each `$state` reference that neither a declaration nor an input's binding declares. */
  private reportUndeclared(): void {
    for (const { name, pos } of this.undeclared) {
      if (this.declared.states.has(name)) continue;
      const hint = this.declared.named.has(name)
        ? ` \`${name}\` is a named value; write it without \`$\`.`
        : didYouMean(name, this.declared.states.keys(), (candidate) => `$${candidate}`) ||
          ` Declare it first, as in \`$${name} = 0\`.`;
      this.diagnostics.report(pos, `unknown state \`$${name}\`.${hint}`);
    }
  }

  private refs(expr: Expr): Refs {
    const refs: Refs = { named: [], states: [] };
    this.check(expr, [], refs);
    return refs;
  }

  /** A named value's refs; a named function (`share = p => ...`) is checked with its parameters in scope. */
  private declRefs(decl: Decl): Refs {
    if (decl.value.type !== "arrow") return this.refs(decl.value);
    if (isBuiltIn(decl.name)) {
      this.diagnostics.report(
        decl.pos,
        `\`${decl.name}\` is a built-in name; give your function another name`,
      );
    }
    const refs: Refs = { named: [], states: [] };
    this.check(decl.value.body, decl.value.params, refs);
    return refs;
  }

  private checkCycles(namedRefs: ReadonlyMap<string, Refs>): void {
    const status = new Map<string, "visiting" | "done">();
    const path: string[] = [];
    const visit = (name: string): void => {
      const current = status.get(name);
      if (current === "done") return;
      if (current === "visiting") {
        const cycle = [...path.slice(path.indexOf(name)), name];
        this.diagnostics.report(
          this.declared.named.get(name)!.pos,
          `\`${name}\` depends on itself: ${cycle.join(" → ")}`,
        );
        return;
      }
      status.set(name, "visiting");
      path.push(name);
      for (const ref of namedRefs.get(name)?.named ?? [])
        if (this.declared.named.has(ref.name)) visit(ref.name);
      path.pop();
      status.set(name, "done");
    };
    for (const name of this.declared.named.keys()) visit(name);
  }

  /** State names each named value reads, directly or through other named values. */
  private transitiveStates(
    namedRefs: ReadonlyMap<string, Refs>,
  ): (name: string) => ReadonlySet<string> {
    const memo = new Map<string, Set<string>>();
    const statesOf = (name: string): ReadonlySet<string> => {
      const cached = memo.get(name);
      if (cached !== undefined) return cached;
      const result = new Set<string>();
      memo.set(name, result); // cycles were reported; this stops the recursion
      const refs = namedRefs.get(name);
      for (const ref of refs?.states ?? []) result.add(ref.name);
      for (const ref of refs?.named ?? [])
        for (const state of statesOf(ref.name)) result.add(state);
      return result;
    };
    return statesOf;
  }

  private forbidden(name: string, pos: Pos): void {
    if ((FORBIDDEN_PROPERTIES as readonly string[]).includes(name)) {
      this.diagnostics.report(pos, `\`${name}\` is not accessible`);
    }
  }

  private check(expr: Expr, params: readonly string[], refs: Refs): void {
    switch (expr.type) {
      case "literal":
        return;
      case "template":
        for (const part of expr.parts) this.check(part, params, refs);
        return;
      case "state":
        if (!this.declared.states.has(expr.name)) this.undeclared.push(expr);
        refs.states.push(expr);
        return;
      case "ident":
        if (params.includes(expr.name) || Object.hasOwn(CONSTANTS, expr.name)) return;
        if (this.declared.named.has(expr.name)) {
          if (this.declared.named.get(expr.name)!.value.type === "arrow") {
            this.diagnostics.report(
              expr.pos,
              `\`${expr.name}\` is a function; call it, as in \`${expr.name}(...)\``,
            );
          }
          refs.named.push(expr);
          return;
        }
        this.diagnostics.report(expr.pos, this.unknownName(expr.name, params));
        return;
      case "list":
        for (const item of expr.items) this.checkValue(item, params, refs);
        return;
      case "object":
        for (const entry of expr.entries) {
          this.forbidden(entry.key, entry.pos);
          this.checkValue(entry.value, params, refs);
        }
        return;
      case "unary":
        this.check(expr.operand, params, refs);
        return;
      case "binary":
        this.check(expr.left, params, refs);
        this.check(expr.right, params, refs);
        return;
      case "conditional":
        this.check(expr.test, params, refs);
        this.check(expr.then, params, refs);
        this.check(expr.else, params, refs);
        return;
      case "member":
        this.forbidden(expr.name, expr.pos);
        this.check(expr.object, params, refs);
        return;
      case "index":
        if (expr.index.type === "literal" && typeof expr.index.value === "string") {
          this.forbidden(expr.index.value, expr.index.pos);
        }
        this.check(expr.object, params, refs);
        this.check(expr.index, params, refs);
        return;
      case "arrow":
        this.diagnostics.report(expr.pos, ARROW_ONLY);
        this.check(expr.body, [...params, ...expr.params], refs);
        return;
      case "method":
        this.method(expr, params, refs);
        return;
      case "call":
        this.call(expr, params, refs);
        return;
    }
  }

  /**
   * An expression where a function may be a value (a list item, an object
   * value, a `function` param): an arrow, or a named function by name, which
   * the renderer calls later.
   */
  private checkValue(expr: Expr, params: readonly string[], refs: Refs): void {
    if (expr.type === "arrow") {
      this.check(expr.body, [...params, ...expr.params], refs);
    } else if (
      expr.type === "ident" &&
      !params.includes(expr.name) &&
      this.declared.named.get(expr.name)?.value.type === "arrow"
    ) {
      refs.named.push(expr);
    } else {
      this.check(expr, params, refs);
    }
  }

  private unknownName(name: string, params: readonly string[]): string {
    if (this.declared.states.has(name))
      return `\`${name}\` is not defined. Did you mean \`$${name}\`?`;
    if (isBuiltIn(name)) {
      return `\`${name}\` must be called, as in \`${name}(...)\``;
    }
    const hint = didYouMean(name, [
      ...params,
      ...this.declared.named.keys(),
      ...Object.keys(CONSTANTS),
    ]);
    return `\`${name}\` is not defined.${hint || ` Declare it first, as in \`${name} = ...\`.`}`;
  }

  private method(
    expr: Extract<Expr, { type: "method" }>,
    params: readonly string[],
    refs: Refs,
  ): void {
    this.check(expr.object, params, refs);
    for (const arg of expr.named) {
      this.diagnostics.report(arg.pos, "methods take positional arguments only");
      this.check(arg.value, params, refs);
    }
    const arity = METHOD_ARITY.get(expr.name);
    if (arity === undefined) {
      const hint = didYouMean(expr.name, METHOD_ARITY.keys(), (name) => `.${name}()`);
      this.diagnostics.report(
        expr.pos,
        `\`.${expr.name}()\` is not an allowed method.${hint} Lists: ${METHODS.list.join(", ")}. Text: ${METHODS.string.join(", ")}. Numbers: ${METHODS.number.join(", ")}.`,
      );
    } else if (expr.args.length < arity[0] || expr.args.length > arity[1]) {
      this.diagnostics.report(expr.pos, `\`.${expr.name}()\` takes ${arityText(arity)}`);
    }
    const [first, ...rest] = expr.args;
    if (LAMBDA_METHODS.has(expr.name) && first !== undefined) {
      if (first.type !== "arrow") {
        this.diagnostics.report(
          first.pos,
          `\`.${expr.name}()\` takes a function, as in \`x => x.price\``,
        );
        this.check(first, params, refs);
      } else {
        if (first.params.length > 2) {
          this.diagnostics.report(
            first.pos,
            `\`.${expr.name}()\` passes (item, index); use at most 2 parameters`,
          );
        }
        this.check(first.body, [...params, ...first.params], refs);
      }
    } else if (first !== undefined) {
      this.check(first, params, refs);
    }
    for (const arg of rest) this.check(arg, params, refs);
  }

  private call(expr: CallExpr, params: readonly string[], refs: Refs): void {
    this.rewriteCallee(expr, params);
    const spec = COMPONENT_SPECS.get(expr.name) ?? ACTION_SPECS.get(expr.name);
    const own = this.declared.named.get(expr.name)?.value;
    if (spec !== undefined) {
      this.catalogCall(expr, spec);
    } else if (own?.type === "arrow" && !params.includes(expr.name)) {
      if (expr.named.length > 0) {
        this.diagnostics.report(
          expr.named[0].pos,
          `\`${expr.name}\` takes positional arguments only`,
        );
      }
      if (expr.args.length > own.params.length) {
        const count = own.params.length;
        this.diagnostics.report(
          expr.pos,
          `\`${expr.name}\` takes ${count} argument${count === 1 ? "" : "s"}`,
        );
      }
      refs.named.push(expr);
    } else {
      if (isWatch(expr.name)) {
        this.diagnostics.report(
          expr.pos,
          "`Watch` goes at the top level, outside components, like `$state = ...`",
        );
      } else {
        const arity = FUNCTION_ARITY.get(expr.name);
        if (arity === undefined) {
          this.diagnostics.report(expr.pos, this.unknownCallee(expr.name, params));
        } else {
          if (expr.named.length > 0) {
            this.diagnostics.report(
              expr.named[0].pos,
              `\`${expr.name}\` takes positional arguments only`,
            );
          }
          if (expr.args.length < arity[0] || expr.args.length > arity[1]) {
            this.diagnostics.report(
              expr.pos,
              `\`${expr.name}\` takes ${arityText(arity)}: ${FUNCTIONS[expr.name as FunctionName]}`,
            );
          } else if (expr.name === "Load") {
            checkPath(
              expr.args[0],
              "Load",
              '`Load` takes a plain string path, as in Load("data/sales.csv")',
              this.diagnostics,
            );
          }
        }
      }
    }
    // A catalog `function` param takes an arrow or a named function as its value.
    const slots = [
      ...expr.args.map((value, index) => ({ value, param: spec?.params[index] })),
      ...expr.named.map((arg) => ({
        value: arg.value,
        param: spec?.params.find((param) => param.name === arg.name),
      })),
    ];
    for (const { value, param } of slots) {
      if (param?.kind === "function") this.checkValue(value, params, refs);
      else this.check(value, params, refs);
    }
  }

  /** Corrects a call written with another component's name; a name the program gives itself is left alone. */
  private rewriteCallee(expr: CallExpr, params: readonly string[]): void {
    const { name } = expr;
    if (this.declared.named.has(name) || params.includes(name) || FUNCTION_ARITY.has(name)) return;
    respell(expr, this.diagnostics);
    rulesOf(expr.name)?.recast?.(expr, this);
  }

  private unknownCallee(name: string, params: readonly string[]): string {
    if (this.declared.named.has(name) || params.includes(name) || this.declared.states.has(name)) {
      return `\`${name}\` is a value and cannot be called; only components, actions and functions can`;
    }
    const isFunctionLike = name[0] === name[0].toLowerCase();
    const candidates = [...TAUGHT_COMPONENTS, ...ACTION_SPECS.keys(), ...FUNCTION_ARITY.keys()];
    // Local (bb-plugins): name the closest few, never the whole catalog; the
    // full list filled a phone screen and the reference already has it.
    const fallback = isFunctionLike
      ? " The reference lists the functions."
      : " The reference lists the components; `ui_examples` shows each in use.";
    return `\`${name}\` is not a component, action or function.${closestNames(name, candidates) || fallback}`;
  }

  /** Maps arguments onto catalog params and checks what is knowable before evaluation. */
  private catalogCall(expr: CallExpr, spec: ComponentSpec): void {
    const sig = signature(expr.name, spec);
    if (RETIRED.has(expr.name)) {
      // Local (bb-plugins): still rendered for replies written before it was retired; no prompt teaches it.
      this.diagnostics.report(
        expr.pos,
        `\`${expr.name}\` was retired; its pull requests are shown as links. The Source Control card shows a pull request's status`,
        "warning",
      );
    }
    const slots: (Expr | undefined)[] = spec.params.map((_, index) => expr.args[index]);
    if (expr.args.length > spec.params.length) {
      this.diagnostics.report(expr.args[spec.params.length].pos, `too many arguments: ${sig}`);
    }
    let sourceDropped = false;
    let sawVisible = false;
    const isComponent = COMPONENT_SPECS.has(expr.name);
    for (const arg of expr.named) {
      if (isComponent && arg.name === "visible") {
        if (sawVisible) this.diagnostics.report(arg.pos, `\`visible\` is given twice: ${sig}`);
        sawVisible = true;
        continue;
      }
      const index = spec.params.findIndex((param) => param.name === arg.name);
      if (index < 0) {
        // Local (bb-plugins): `source:` where only Table, Chart and Metric caption one; dropped.
        if (arg.name === "source") {
          sourceDropped = true;
          this.diagnostics.report(
            arg.pos,
            `\`${expr.name}\` shows no \`source:\`; dropped it. Only ${SOURCE_COMPONENTS} caption a source`,
            "warning",
          );
          continue;
        }
        const hint = didYouMean(
          arg.name,
          spec.params.map((param) => param.name),
        );
        const why =
          hint === "" && Object.hasOwn(STYLE_ARGS, arg.name.toLowerCase())
            ? ` Components draw in BB's theme and take no style arguments${spec.params.some((param) => param.name === "tone") ? "; use `tone:` (good, warn, bad, info) for a status colour" : ""}.`
            : hint;
        this.diagnostics.report(
          arg.pos,
          `\`${expr.name}\` has no parameter \`${arg.name}\`.${why} ${sig}`,
        );
      } else if (slots[index] !== undefined) {
        this.diagnostics.report(arg.pos, `\`${arg.name}\` is given twice: ${sig}`);
      } else {
        slots[index] = arg.value;
      }
    }
    if (sourceDropped)
      rewriteCall(expr, { named: expr.named.filter((arg) => arg.name !== "source") });
    const call: CatalogCall = { expr, spec, slots, sig };
    rulesOf(expr.name)?.slip?.(call, this);
    for (const slip of SLIPS) slip(call, this);
    spec.params.forEach((param, index) => {
      const slot = slots[index];
      if (slot === undefined) {
        if (!param.optional)
          this.diagnostics.report(
            expr.pos,
            `\`${expr.name}\` is missing \`${param.name}\`: ${sig}`,
          );
      } else {
        checkArgument(expr.name, param, slot, this.declared, this.diagnostics);
        if (param.name === "model" && slot.type === "literal" && slot.value === true)
          this.sharesSelection = true;
      }
    });
  }
}
