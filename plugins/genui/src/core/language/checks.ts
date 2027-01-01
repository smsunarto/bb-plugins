// Declarative input validation (`checks:`): pure built-in validators and
// expression checks evaluated identically by the core evaluator, Form answer
// staging, interaction prober, and React input components.
import { toNumber } from "./values";
import { fieldsOf, isBinding, parseUrl, type PlainObject } from "../kit/fields";
import type { UiNode, Value } from "./types";

export const SHORTHAND_CHECKS = ["required", "email", "url", "numeric"] as const;

export const CHECK_TYPES = [
  "required",
  "requiredIf",
  "email",
  "url",
  "numeric",
  "minLength",
  "maxLength",
  "min",
  "max",
  "pattern",
  "matches",
  "equalTo",
  "lessThan",
  "greaterThan",
] as const;

export type CheckType = (typeof CHECK_TYPES)[number];

const CHECK_TYPE_SET: ReadonlySet<string> = new Set(CHECK_TYPES);
const SHORTHAND_SET: ReadonlySet<string> = new Set(SHORTHAND_CHECKS);

/** Required parameter keys for parameterized check types (first is canonical). */
export const CHECK_REQUIRED_KEYS: Readonly<Partial<Record<CheckType, readonly string[]>>> = {
  minLength: ["min", "value"],
  maxLength: ["max", "value"],
  min: ["min", "value"],
  max: ["max", "value"],
  pattern: ["pattern", "regex", "value"],
  matches: ["other", "value"],
  equalTo: ["other", "value"],
  lessThan: ["other", "value"],
  greaterThan: ["other", "value"],
  requiredIf: ["when", "field", "enabled"],
};

const MAX_PATTERN_LENGTH = 256;
/** Pragmatic email check: one `@`, non-empty local part, domain with a 2+ char TLD, no spaces. */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
/** Catches obvious ReDoS nested quantifiers like `(a+)+`, `(a*)*`, `(\w+){2,}`. */
const NESTED_QUANTIFIER_RE = /\([^()]*[+*][^()]*\)[+*{]/;

function isTruthy(value: Value | undefined): boolean {
  return value !== undefined && value !== null && value !== false && value !== 0 && value !== "";
}

/** Whether a field value counts as empty for validation. */
export function isEmptyValue(value: Value, componentType?: string): boolean {
  if (value === null) return true;
  if (typeof value === "string") return value.trim() === "";
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "boolean") return value === false;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return true;
    return componentType === "Rating" ? value <= 0 : false;
  }
  return false;
}

/** Returns a reason `pattern` cannot be used safely as a RegExp, or null when safe. */
export function regexProblem(pattern: string): string | null {
  if (pattern.length === 0) return "`pattern` cannot be empty";
  if (pattern.length > MAX_PATTERN_LENGTH) {
    return `\`pattern\` is longer than ${MAX_PATTERN_LENGTH} characters`;
  }
  if (NESTED_QUANTIFIER_RE.test(pattern)) {
    return "`pattern` has nested quantifiers that can backtrack exponentially; simplify it";
  }
  try {
    new RegExp(pattern);
    return null;
  } catch (error) {
    return `invalid \`pattern\` regex: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** Reads a check parameter from top-level keys or json-render's nested `args: { ... }` object. */
function checkArg(rule: PlainObject, keys: readonly string[]): Value | undefined {
  for (const key of keys) {
    if (Object.hasOwn(rule, key) && rule[key] !== undefined) return rule[key];
  }
  const args = fieldsOf(rule.args);
  if (args !== null) {
    for (const key of keys) {
      if (Object.hasOwn(args, key) && args[key] !== undefined) return args[key];
    }
  }
  return undefined;
}

function customMessage(rule: PlainObject): string | null {
  return typeof rule.message === "string" && rule.message.trim() !== ""
    ? rule.message.trim()
    : null;
}

function guardSkipped(rule: PlainObject): boolean {
  const hasGuard = Object.hasOwn(rule, "when") || Object.hasOwn(rule, "enabled");
  if (!hasGuard) return false;
  return !isTruthy(Object.hasOwn(rule, "when") ? rule.when : rule.enabled);
}

function compareValues(left: Value, right: Value): number | null {
  const a = toNumber(left);
  const b = toNumber(right);
  if (a !== null && b !== null) return a === b ? 0 : a < b ? -1 : 1;
  if (typeof left === "string" && typeof right === "string") {
    const lt = left.trim();
    const rt = right.trim();
    if (lt === "" || rt === "") return null;
    return lt === rt ? 0 : lt < rt ? -1 : 1;
  }
  return null;
}

function sameValue(a: Value, b: Value): boolean {
  if (a === b) return true;
  if (typeof a === "string" && typeof b === "string") return a.trim() === b.trim();
  const na = toNumber(a);
  const nb = toNumber(b);
  return na !== null && nb !== null && na === nb;
}

function lengthOf(value: Value): number | null {
  if (typeof value === "string" || Array.isArray(value)) return value.length;
  return null;
}

function formatBound(value: Value): string {
  return typeof value === "string" || typeof value === "number" ? String(value) : "";
}

// ---------------------------------------------------------------------------
// Shared structural validation (used by language/arguments.ts and runtime checks)

export interface CheckRuleView {
  readonly shorthand?: string;
  readonly type?: Value;
  readonly typeDynamic?: boolean;
  readonly hasExpr?: boolean;
  readonly dynamicArgs?: boolean;
  readonly hasArg: (keys: readonly string[]) => boolean;
  readonly getArg: (keys: readonly string[]) => Value | undefined;
  readonly checkValues?: boolean;
}

export interface CheckValidationHints {
  readonly shorthandHint?: (name: string) => string;
  readonly typeHint?: (name: string) => string;
}

export interface CheckValidationIssue {
  readonly target: "item" | "type" | "pattern";
  readonly message: string;
}

const VALUE_VALIDATORS: Partial<
  Record<CheckType, (rule: CheckRuleView) => CheckValidationIssue | null>
> = {
  pattern(rule) {
    const raw = rule.getArg(["pattern", "regex", "value"]);
    if (rule.checkValues && typeof raw !== "string") {
      return { target: "pattern", message: "`pattern` check needs a string `pattern`" };
    }
    if (typeof raw === "string") {
      const problem = regexProblem(raw);
      if (problem !== null) return { target: "pattern", message: problem };
    }
    return null;
  },
  minLength: (rule) => validateLengthArg("minLength", "min", rule),
  maxLength: (rule) => validateLengthArg("maxLength", "max", rule),
  min: (rule) => validateBoundArg("min", rule),
  max: (rule) => validateBoundArg("max", rule),
};

function validateLengthArg(
  type: "minLength" | "maxLength",
  key: "min" | "max",
  rule: CheckRuleView,
): CheckValidationIssue | null {
  if (!rule.checkValues) return null;
  const bound = rule.getArg([key, "value"]);
  if (typeof bound !== "number" || !Number.isFinite(bound) || bound < 0) {
    return { target: "item", message: `\`${type}\` check needs a non-negative number \`${key}\`` };
  }
  return null;
}

function validateBoundArg(type: "min" | "max", rule: CheckRuleView): CheckValidationIssue | null {
  if (!rule.checkValues) return null;
  const bound = rule.getArg([type, "value"]);
  if (
    bound === undefined ||
    bound === null ||
    (typeof bound !== "number" && typeof bound !== "string")
  ) {
    return { target: "item", message: `\`${type}\` check needs a number or string \`${type}\`` };
  }
  return null;
}

/** Validates one check rule (shorthand string or object check) for both compile-time and runtime callers. */
export function validateCheckRule(
  rule: CheckRuleView,
  hints: CheckValidationHints = {},
): CheckValidationIssue | null {
  if (rule.shorthand !== undefined) {
    if (SHORTHAND_SET.has(rule.shorthand)) return null;
    const hint = hints.shorthandHint?.(rule.shorthand) ?? "";
    return {
      target: "item",
      message: `unknown shorthand check ${JSON.stringify(rule.shorthand)}.${hint} Use ${SHORTHAND_CHECKS.join(", ")} or an object check`,
    };
  }
  if (rule.typeDynamic) return null;
  if (rule.type === undefined) {
    return rule.hasExpr
      ? null
      : { target: "item", message: 'check object needs `type: "..."` or `valid: <condition>`' };
  }
  if (typeof rule.type !== "string" || !CHECK_TYPE_SET.has(rule.type)) {
    const hint = typeof rule.type === "string" ? (hints.typeHint?.(rule.type) ?? "") : "";
    return {
      target: "type",
      message: `unknown check type ${JSON.stringify(rule.type)}.${hint} Allowed: ${CHECK_TYPES.join(", ")}`,
    };
  }
  const checkType = rule.type as CheckType;
  const valueIssue = VALUE_VALIDATORS[checkType]?.(rule) ?? null;
  if (valueIssue !== null) return valueIssue;
  const requiredKeys = CHECK_REQUIRED_KEYS[checkType];
  if (requiredKeys !== undefined && !rule.dynamicArgs && !rule.hasArg(requiredKeys)) {
    // At runtime, `requiredIf` without a condition evaluates as false; statically report missing keys.
    if (!rule.checkValues || checkType !== "requiredIf") {
      return {
        target: "item",
        message: `\`${checkType}\` check is missing \`${requiredKeys[0]}\``,
      };
    }
  }
  return null;
}

/** Validates an evaluated `checks` list at runtime; returns the first structural error or null. */
export function validateCheckListRuntime(checks: readonly Value[]): string | null {
  for (const item of checks) {
    if (item === null || item === false) continue;
    if (typeof item === "string") {
      const issue = validateCheckRule({
        shorthand: item,
        hasArg: () => false,
        getArg: () => undefined,
      });
      if (issue !== null) return issue.message;
      continue;
    }
    const rule = fieldsOf(item);
    if (rule === null) {
      return 'each check must be a string (such as "required") or an object ({type: ...} or {valid: ...})';
    }
    const issue = validateCheckRule({
      type: rule.type,
      hasExpr: Object.hasOwn(rule, "valid") || Object.hasOwn(rule, "ok"),
      hasArg: (keys) => checkArg(rule, keys) !== undefined,
      getArg: (keys) => checkArg(rule, keys),
      checkValues: true,
    });
    if (issue !== null) return issue.message;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Check evaluators (dispatch table)

interface CheckContext {
  readonly value: Value;
  readonly empty: boolean;
  readonly rule: PlainObject;
  readonly msg: string | null;
}

type CheckFn = (ctx: CheckContext) => string | null;

function checkLength(ctx: CheckContext, key: "min" | "max"): string | null {
  if (ctx.empty) return null;
  const bound = checkArg(ctx.rule, [key, "value"]);
  const len = lengthOf(ctx.value);
  if (typeof bound !== "number" || len === null) return null;
  const ok = key === "min" ? len >= bound : len <= bound;
  if (ok) return null;
  const noun = Array.isArray(ctx.value) ? "item" : "character";
  const unit = bound === 1 ? noun : `${noun}s`;
  return ctx.msg ?? `${key === "min" ? "At least" : "At most"} ${bound} ${unit}`;
}

function checkBound(ctx: CheckContext, key: "min" | "max"): string | null {
  if (ctx.empty) return null;
  const bound = checkArg(ctx.rule, [key, "value"]);
  if (bound === undefined || bound === null) return null;
  const cmp = compareValues(ctx.value, bound);
  const ok = cmp !== null && (key === "min" ? cmp >= 0 : cmp <= 0);
  return ok
    ? null
    : (ctx.msg ?? `Must be ${key === "min" ? "at least" : "at most"} ${formatBound(bound)}`);
}

function checkOrder(ctx: CheckContext, dir: -1 | 1): string | null {
  const other = checkArg(ctx.rule, ["other", "value"]);
  if (ctx.empty || other === undefined || isEmptyValue(other)) return null;
  const cmp = compareValues(ctx.value, other);
  const ok = cmp !== null && (dir < 0 ? cmp < 0 : cmp > 0);
  return ok
    ? null
    : (ctx.msg ?? `Must be ${dir < 0 ? "less" : "greater"} than ${formatBound(other)}`);
}

function checkMatches(ctx: CheckContext): string | null {
  const other = checkArg(ctx.rule, ["other", "value"]);
  if (other === undefined || (ctx.empty && isEmptyValue(other))) return null;
  return sameValue(ctx.value, other) ? null : (ctx.msg ?? "Values must match");
}

const CHECK_EVALUATORS: Readonly<Record<CheckType, CheckFn>> = {
  required: ({ empty, msg }) => (empty ? (msg ?? "Required") : null),
  requiredIf: ({ empty, rule, msg }) =>
    isTruthy(checkArg(rule, ["when", "field", "enabled"])) && empty ? (msg ?? "Required") : null,
  email: ({ value, empty, msg }) =>
    empty || (typeof value === "string" && EMAIL_RE.test(value.trim()))
      ? null
      : (msg ?? "Enter a valid email"),
  url: ({ value, empty, msg }) =>
    empty || (typeof value === "string" && parseUrl(value, ["http:", "https:"]) !== null)
      ? null
      : (msg ?? "Enter a valid URL"),
  numeric: ({ value, empty, msg }) =>
    empty || toNumber(value) !== null ? null : (msg ?? "Enter a valid number"),
  minLength: (ctx) => checkLength(ctx, "min"),
  maxLength: (ctx) => checkLength(ctx, "max"),
  min: (ctx) => checkBound(ctx, "min"),
  max: (ctx) => checkBound(ctx, "max"),
  pattern: ({ value, empty, rule, msg }) => {
    if (empty) return null;
    const source = checkArg(rule, ["pattern", "regex", "value"]);
    if (typeof source !== "string" || regexProblem(source) !== null) return null;
    const text = typeof value === "string" ? value : String(value);
    return new RegExp(source).test(text) ? null : (msg ?? "Invalid format");
  },
  matches: checkMatches,
  equalTo: checkMatches,
  lessThan: (ctx) => checkOrder(ctx, -1),
  greaterThan: (ctx) => checkOrder(ctx, 1),
};

function expressionCheck(rule: PlainObject, msg: string | null): string | null {
  const key = Object.hasOwn(rule, "valid") ? "valid" : Object.hasOwn(rule, "ok") ? "ok" : null;
  if (key === null) return null;
  return isTruthy(rule[key]) ? null : (msg ?? "Invalid value");
}

/** Evaluates one check item; returns an error message or null when valid/skipped. */
function evaluateOne(value: Value, item: Value, componentType?: string): string | null {
  if (item === null || item === false) return null;
  const rule = typeof item === "string" ? ({ type: item } as PlainObject) : fieldsOf(item);
  if (rule === null) return null;
  const msg = customMessage(rule);
  const type = typeof rule.type === "string" ? rule.type : undefined;
  if (type !== "requiredIf" && guardSkipped(rule)) return null;
  if (type === undefined) return expressionCheck(rule, msg);
  if (!CHECK_TYPE_SET.has(type)) return null;
  return CHECK_EVALUATORS[type as CheckType]({
    value,
    empty: isEmptyValue(value, componentType),
    rule,
    msg,
  });
}

/** Evaluates every check on a field value and returns unique failing error messages in order. */
export function evaluateChecks(
  value: Value,
  checks: readonly Value[] | undefined,
  componentType?: string,
): string[] {
  if (!Array.isArray(checks) || checks.length === 0) return [];
  const errors: string[] = [];
  for (const item of checks) {
    const message = evaluateOne(value, item, componentType);
    if (message !== null && !errors.includes(message)) errors.push(message);
  }
  return errors;
}

/** Validation errors for a bound input node, or [] when valid / unchecked. */
export function fieldErrors(node: UiNode): string[] {
  const props: Readonly<Record<string, Value>> = node.props;
  const binding = props.value;
  const checks = props.checks;
  if (!isBinding(binding) || !Array.isArray(checks)) return [];
  return evaluateChecks(binding.value, checks, node.type);
}

/** Whether any active check marks the field as required (for `aria-required`). */
export function isFieldRequired(checks: readonly Value[] | undefined): boolean {
  if (!Array.isArray(checks)) return false;
  return checks.some((item) => {
    if (item === "required") return true;
    const rule = fieldsOf(item);
    if (rule === null) return false;
    if (rule.type === "required") return !guardSkipped(rule);
    if (rule.type === "requiredIf") return isTruthy(checkArg(rule, ["when", "field", "enabled"]));
    return false;
  });
}
