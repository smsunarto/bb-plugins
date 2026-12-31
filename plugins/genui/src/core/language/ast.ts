import type { Pos } from "./diagnostics";
import type { Scalar } from "./types";

export type BinaryOperator =
  | "??"
  | "||"
  | "&&"
  | "=="
  | "!="
  | "==="
  | "!=="
  | "<"
  | "<="
  | ">"
  | ">="
  | "+"
  | "-"
  | "*"
  | "/"
  | "%"
  | "**";

export interface NamedArg {
  readonly name: string;
  readonly value: Expr;
  readonly pos: Pos;
}

export type Expr =
  | { readonly type: "literal"; readonly value: Scalar; readonly pos: Pos }
  /** `quasis.length === parts.length + 1`. */
  | {
      readonly type: "template";
      readonly quasis: readonly string[];
      readonly parts: readonly Expr[];
      readonly pos: Pos;
    }
  /** `$name`; `name` excludes the `$`. */
  | { readonly type: "state"; readonly name: string; readonly pos: Pos }
  /** A named value or an arrow parameter. */
  | { readonly type: "ident"; readonly name: string; readonly pos: Pos }
  | { readonly type: "list"; readonly items: readonly Expr[]; readonly pos: Pos }
  | {
      readonly type: "object";
      readonly entries: readonly {
        readonly key: string;
        readonly value: Expr;
        readonly pos: Pos;
      }[];
      readonly pos: Pos;
    }
  | { readonly type: "unary"; readonly op: "!" | "-"; readonly operand: Expr; readonly pos: Pos }
  | {
      readonly type: "binary";
      readonly op: BinaryOperator;
      readonly left: Expr;
      readonly right: Expr;
      readonly pos: Pos;
    }
  | {
      readonly type: "conditional";
      readonly test: Expr;
      readonly then: Expr;
      readonly else: Expr;
      readonly pos: Pos;
    }
  /** `object.name`; `pos` is the property name. */
  | { readonly type: "member"; readonly object: Expr; readonly name: string; readonly pos: Pos }
  | { readonly type: "index"; readonly object: Expr; readonly index: Expr; readonly pos: Pos }
  /** `name(...)`: a component, action or function; `pos` is the name (the node key). */
  | {
      readonly type: "call";
      readonly name: string;
      readonly args: readonly Expr[];
      readonly named: readonly NamedArg[];
      readonly pos: Pos;
    }
  /** `object.name(...)`; `pos` is the method name. */
  | {
      readonly type: "method";
      readonly object: Expr;
      readonly name: string;
      readonly args: readonly Expr[];
      readonly named: readonly NamedArg[];
      readonly pos: Pos;
    }
  | {
      readonly type: "arrow";
      readonly params: readonly string[];
      readonly body: Expr;
      readonly pos: Pos;
    };

export type CallExpr = Extract<Expr, { type: "call" }>;
export type ArrowExpr = Extract<Expr, { type: "arrow" }>;

/** The expressions directly inside `expr`, in source order. */
export function childrenOf(expr: Expr): readonly Expr[] {
  switch (expr.type) {
    case "literal":
    case "state":
    case "ident":
      return [];
    case "template":
      return expr.parts;
    case "list":
      return expr.items;
    case "object":
      return expr.entries.map((entry) => entry.value);
    case "unary":
      return [expr.operand];
    case "binary":
      return [expr.left, expr.right];
    case "conditional":
      return [expr.test, expr.then, expr.else];
    case "member":
      return [expr.object];
    case "index":
      return [expr.object, expr.index];
    case "arrow":
      return [expr.body];
    case "call":
      return [...expr.args, ...expr.named.map((arg) => arg.value)];
    case "method":
      return [expr.object, ...expr.args, ...expr.named.map((arg) => arg.value)];
  }
}

export interface Decl {
  readonly name: string;
  readonly value: Expr;
  readonly pos: Pos;
}

export type Statement =
  | ({ readonly kind: "state" } & Decl)
  | ({ readonly kind: "named" } & Decl)
  | { readonly kind: "root"; readonly value: Expr };

/** Top-level `Watch($state, Set(...))` rule that updates dependent state when a watched state changes. */
export interface WatchRule {
  /** Watched `$state` names (without `$`), in source order, deduplicated. */
  readonly targets: readonly string[];
  /** Expression evaluating to `Set(...)`, a list of `Set(...)`, or `null`/`false`. */
  readonly action: Expr;
  readonly pos: Pos;
}

/** A validated program. Only `compile` creates one. */
export interface Program {
  /** `$state` declarations in source order. */
  readonly states: readonly Decl[];
  readonly named: ReadonlyMap<string, Decl>;
  /** Bare expressions in source order, or the named value `root`. */
  readonly roots: readonly Expr[];
  /** Top-level `Watch($state, Set(...))` rules in source order. */
  readonly watches?: readonly WatchRule[];
  /** Only blocks with an explicit model binding need to collect selections. */
  readonly sharesSelection?: true;
  /**
   * Local (bb-plugins): the `Card(null, [Form([Radio])])` calls Decision
   * questions became. A Form holding one, at any depth, takes its Radio as
   * its own field, so the answer is sent once (components/manage/questions.ts).
   */
  readonly questions?: ReadonlySet<Expr>;
}

/** The components, actions and functions `statements` call, by name, once per call and outermost first. */
export function calledNames(statements: readonly { readonly value: Expr }[]): string[] {
  const names: string[] = [];
  const visit = (expr: Expr): void => {
    if (expr.type === "call") names.push(expr.name);
    childrenOf(expr).forEach(visit);
  };
  for (const { value } of statements) visit(value);
  return names;
}
