// What a spec may use besides components (core/catalog.ts): actions, functions,
// constants and methods, and the limits it runs under.
import type { ComponentSpec } from "../components/spec";

export const ACTIONS = {
  Send: {
    params: [{ name: "text", kind: "string" }],
    summary: "the answer a picked Button or List row puts in the user's message",
  },
  Set: {
    params: [
      { name: "state", kind: "binding" },
      { name: "value", kind: "any" },
    ],
    summary: "assign a state variable",
  },
  OpenUrl: {
    params: [{ name: "url", kind: "string" }],
    summary: "open an http(s) URL",
  },
  Copy: {
    params: [{ name: "text", kind: "string" }],
    summary: "copy text to the clipboard",
  },
} as const satisfies Record<string, ComponentSpec>;

/** Global pure functions. */
export const FUNCTIONS = {
  round: "round(x, digits?)",
  fmt: "fmt(x, digits?) → grouped string, e.g. 1,234.5",
  sum: "sum(list)",
  min: "min(list | ...numbers)",
  max: "max(list | ...numbers)",
  abs: "abs(x)",
  floor: "floor(x)",
  ceil: "ceil(x)",
  sqrt: "sqrt(x)",
  pow: "pow(x, y)",
  sin: "sin(radians)",
  cos: "cos(radians)",
  tan: "tan(radians)",
  asin: "asin(x) → radians",
  acos: "acos(x) → radians",
  atan: "atan(x) → radians",
  atan2: "atan2(y, x) → radians",
  clamp: "clamp(x, lo, hi)",
  lerp: "lerp(a, b, t) → a + (b - a) * t",
  range: "range(a, b, step?) → [a, a + step, …] up to b, exclusive",
  random: "random(i) → 0–1, the same for the same i on every render",
  keys: "keys(object) → list of keys",
  values: "values(object) → list of values",
  entries: "entries(object) → list of [key, value]",
  // Local (bb-plugins): text inputs hold text; agents reach for JS's Number() to do sums with them.
  Number: 'Number(x) → the number numeric text spells ("1,250" → 1250), else null',
  Load: "Load(path): JSON/CSV/TSV/JSONL/text file, workspace-relative or in thread storage",
} as const;

export type FunctionName = keyof typeof FUNCTIONS;

/** Built-in names that read as numbers, for angles in 3D. */
export const CONSTANTS: Readonly<Record<string, number>> = { PI: Math.PI, TAU: 2 * Math.PI };

/** Whitelisted methods by receiver type. Anything else is an error. */
export const METHODS = {
  list: ["map", "filter", "find", "some", "every", "join", "slice", "includes", "indexOf"],
  string: [
    "includes",
    "slice",
    "split",
    "trim",
    "toUpperCase",
    "toLowerCase",
    "startsWith",
    "endsWith",
  ],
  number: ["toFixed"],
} as const;

/** Property names that are always rejected, on every receiver. */
export const FORBIDDEN_PROPERTIES = ["__proto__", "prototype", "constructor"] as const;

/** Resource limits enforced by compile/evaluate. */
export const LIMITS = {
  sourceChars: 20_000,
  /** Interpreter steps per evaluate() call. */
  steps: 200_000,
  /**
   * Steps per call of a function a renderer calls (a Scene's `t => ...`, a
   * surface's `f`): each call starts afresh, since a scene calls it every frame
   * and a surface once per grid point.
   */
  functionSteps: 50_000,
  /** UiNodes produced per evaluate() call. */
  nodes: 2_000,
  /** Elements in any list produced or iterated. */
  listLength: 1_000,
  /**
   * Elements in any list of a loaded file. Reports (SARIF results, Ruff, a HAR)
   * pass 1,000 often and go to a component whole; iterating one in the spec
   * (`.map`, `.filter`, …) is still capped at listLength.
   */
  loadedListLength: 20_000,
} as const;
