// The types of values: what an expression is before it runs, what a param and a
// bound `$state` hold, and how diagnostics name them.
import type { ParamKind, ParamSpec, StateKind } from "../components/spec";
import type { Expr } from "./ast";
import type { Value } from "./types";

/** The type of a value, as named in diagnostics. */
export type Kind =
  | "null"
  | "boolean"
  | "number"
  | "string"
  | "list"
  | "object"
  | "node"
  | "action"
  | "binding"
  | "function";

export const DESCRIPTIONS: Record<Kind, string> = {
  null: "null",
  boolean: "a boolean",
  number: "a number",
  string: "text",
  list: "a list",
  object: "an object",
  node: "a component",
  action: "an action",
  binding: "a state binding",
  function: "a function",
};

export const EXPECTED: Record<ParamKind, string> = {
  string: "text",
  text: "text",
  number: "a number",
  boolean: "true or false",
  enum: "one of its allowed values",
  nodes: "components or text",
  list: "a list",
  series: "a list of numbers or {name: [numbers]}",
  binding: "a `$state`",
  actions: "actions",
  function: "a value or a function such as `t => [...]`",
  any: "a value",
};

const STATE_KINDS: Record<
  StateKind,
  { readonly fits: readonly Kind[]; readonly needs: string; readonly example: string }
> = {
  text: { fits: ["string"], needs: "a text", example: '""' },
  number: { fits: ["number"], needs: "a number", example: "0" },
  boolean: { fits: ["boolean"], needs: "a boolean", example: "false" },
  scalar: {
    fits: ["string", "number", "boolean"],
    needs: "a text, number or boolean",
    example: '""',
  },
  list: { fits: ["list"], needs: "a list", example: "[]" },
};

/** Whether a state that is a `kind` can be bound where `holds` is needed. */
export function fitsState(holds: StateKind | undefined, kind: Kind): boolean {
  return holds === undefined || kind === "null" || STATE_KINDS[holds].fits.includes(kind);
}

/** Why `kind` cannot be bound to `param` (e.g. "`Checklist` value needs a list state, ..."), or null if it can. */
export function stateMismatch(
  label: string,
  param: ParamSpec,
  state: string,
  kind: Kind,
  verb: string,
): string | null {
  const holds = param.holds;
  if (holds === undefined || fitsState(holds, kind)) return null;
  const { needs, example } = STATE_KINDS[holds];
  return `${label} needs ${needs} state, but \`$${state}\` ${verb} ${DESCRIPTIONS[kind]}; declare it as \`$${state} = ${example}\``;
}

/**
 * A lossless reading of a state value an input can't hold as-is, or
 * undefined when there is none: text or a number where a list is needed
 * (`"a"` → `["a"]`, `""` → `[]`), numeric text where a number is, a number or
 * boolean where text is. Models often declare `$picked = ""` for a Checklist;
 * reading it this way keeps the UI working instead of failing it.
 */
export function coerceState(holds: StateKind | undefined, value: Value): Value | undefined {
  const scalar =
    typeof value === "string" || typeof value === "number" || typeof value === "boolean";
  if (holds === "list" && scalar) return value === "" ? [] : [value];
  if (holds === "number" && typeof value === "string" && /^\s*-?\d+(\.\d+)?\s*$/.test(value))
    return Number(value);
  if (holds === "text" && (typeof value === "number" || typeof value === "boolean"))
    return String(value);
  return undefined;
}

/** Params whose literal arguments can be type-checked before evaluation. */
export const LITERAL_KINDS: Partial<Record<ParamKind, Kind>> = {
  list: "list",
  number: "number",
  boolean: "boolean",
};

/** The kind an expression always evaluates to, when knowable without evaluating it. */
export function staticKind(expr: Expr): Kind | undefined {
  switch (expr.type) {
    case "literal":
      return expr.value === null ? "null" : (typeof expr.value as "string" | "number" | "boolean");
    case "template":
      return "string";
    case "list":
      return "list";
    case "object":
      return "object";
    case "unary":
      return expr.op === "!" ? "boolean" : "number";
    default:
      return undefined;
  }
}

/** The number `expr` spells out, a negative one included. */
export function literalNumber(expr: Expr | undefined): number | undefined {
  if (expr?.type === "unary" && expr.op === "-") {
    const value = literalNumber(expr.operand);
    return value === undefined ? undefined : -value;
  }
  return expr?.type === "literal" && typeof expr.value === "number" ? expr.value : undefined;
}

/** Local (bb-plugins): text as written, a literal or a template. */
export function isText(
  expr: Expr | undefined,
): expr is Extract<Expr, { type: "template" | "literal" }> {
  return (
    expr !== undefined &&
    (expr.type === "template" || (expr.type === "literal" && typeof expr.value === "string"))
  );
}
