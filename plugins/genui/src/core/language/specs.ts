// The catalog as the language reads it: what each name is, and how many arguments it takes.
import { COMPONENTS } from "../catalog";
import type { CatalogComponentSpec, ComponentSpec, ParamSpec } from "../components/spec";
import type { CallExpr, Expr } from "./ast";
import { ACTIONS, METHODS, type FunctionName } from "./builtins";

// Maps, not the catalog objects, so spec-controlled names like `constructor`
// never hit Object.prototype.
export const COMPONENT_SPECS: ReadonlyMap<string, ComponentSpec> = new Map(
  Object.entries(COMPONENTS),
);
/** Local (bb-plugins): components kept only for old replies (catalog.ts `retired`). */
export const RETIRED: ReadonlySet<string> = new Set(
  Object.keys(COMPONENTS).filter(
    (name) =>
      (COMPONENTS[name as keyof typeof COMPONENTS] as CatalogComponentSpec).retired === true,
  ),
);
export const ACTION_SPECS: ReadonlyMap<string, ComponentSpec> = new Map(Object.entries(ACTIONS));

type MethodName = (typeof METHODS)[keyof typeof METHODS][number];

/** Methods whose single argument is an arrow `(item, index?) => ...`. */
export const LAMBDA_METHODS: ReadonlySet<string> = new Set([
  "map",
  "filter",
  "find",
  "some",
  "every",
]);

type Arity = readonly [min: number, max: number];

export const METHOD_ARITY: ReadonlyMap<string, Arity> = new Map(
  Object.entries({
    map: [1, 1],
    filter: [1, 1],
    find: [1, 1],
    some: [1, 1],
    every: [1, 1],
    join: [0, 1],
    slice: [0, 2],
    includes: [1, 1],
    indexOf: [1, 1],
    split: [1, 1],
    trim: [0, 0],
    toUpperCase: [0, 0],
    toLowerCase: [0, 0],
    startsWith: [1, 1],
    endsWith: [1, 1],
    toFixed: [0, 1],
  } satisfies Record<MethodName, Arity>),
);

export const FUNCTION_ARITY: ReadonlyMap<string, Arity> = new Map(
  Object.entries({
    round: [1, 2],
    fmt: [1, 2],
    sum: [1, 1],
    min: [1, Infinity],
    max: [1, Infinity],
    abs: [1, 1],
    Load: [1, 1],
    keys: [1, 1],
    values: [1, 1],
    entries: [1, 1],
    floor: [1, 1],
    ceil: [1, 1],
    sqrt: [1, 1],
    pow: [2, 2],
    sin: [1, 1],
    cos: [1, 1],
    tan: [1, 1],
    asin: [1, 1],
    acos: [1, 1],
    atan: [1, 1],
    atan2: [2, 2],
    clamp: [3, 3],
    lerp: [3, 3],
    range: [2, 3],
    random: [1, 1],
    Number: [1, 1],
  } satisfies Record<FunctionName, Arity>),
);

/** The expression passed for `params[index]`, positionally or by name. */
export function argument(
  call: CallExpr,
  params: readonly ParamSpec[],
  index: number,
): Expr | undefined {
  return index < call.args.length
    ? call.args[index]
    : call.named.find((arg) => arg.name === params[index].name)?.value;
}

/** Whether the language itself defines `name`: a component, an action or a function. */
export function isBuiltIn(name: string): boolean {
  return COMPONENT_SPECS.has(name) || ACTION_SPECS.has(name) || FUNCTION_ARITY.has(name);
}

export function signature(name: string, spec: ComponentSpec): string {
  const params = spec.params
    .filter((param) => param.legacy !== true && param.unlisted !== true)
    .map(
      (param) => `${param.kind === "binding" ? "$" : ""}${param.name}${param.optional ? "?" : ""}`,
    );
  return `${name}(${params.join(", ")})`;
}

/** Local (bb-plugins): the components that caption a `source:`, for the warning that drops one elsewhere. */
export const SOURCE_COMPONENTS = ((names: string[]) =>
  `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`)(
  [...COMPONENT_SPECS]
    .filter(([, spec]) => spec.params.some((param) => param.name === "source"))
    .map(([name]) => name),
);
export const ACTION_LIST = [...ACTION_SPECS]
  .map(([name, spec]) => signature(name, spec))
  .join(", ");

export function arityText([min, max]: Arity): string {
  if (max === Infinity) return `at least ${min} argument${min === 1 ? "" : "s"}`;
  if (min === max) return `${min} argument${min === 1 ? "" : "s"}`;
  return `${min} to ${max} arguments`;
}

export const ARROW_ONLY =
  "arrow functions can only be declared as a named function (`share = p => ...`), passed to map, filter, find, some or every, or given as a value of a list or object";
