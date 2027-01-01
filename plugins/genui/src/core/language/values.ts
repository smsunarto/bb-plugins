// What the evaluator asks of a value: its kind, its truth, its text and its size.
import { finite, type PlainObject } from "../kit/fields";
import { LIMITS } from "./builtins";
import type { Pos } from "./diagnostics";
import { RuntimeError } from "./failures";
import { DESCRIPTIONS, type Kind } from "./kinds";
import type { Action, UiNode, Value } from "./types";

/** Longest string any operation may produce; repeated doubling would otherwise exhaust memory. */
const MAX_STRING_LENGTH = 100_000;

export function kindOf(value: Value): Kind {
  if (value === null) return "null";
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "number") return "number";
  if (typeof value === "string") return "string";
  if (Array.isArray(value)) return "list";
  // Object literals cannot carry these `kind` values (see the "object" case), so they mark interpreter output.
  if (
    "kind" in value &&
    (value.kind === "node" ||
      value.kind === "action" ||
      value.kind === "binding" ||
      value.kind === "function")
  ) {
    return value.kind;
  }
  return "object";
}

export function describe(value: Value): string {
  return DESCRIPTIONS[kindOf(value)];
}

export function isList(value: Value): value is readonly Value[] {
  return Array.isArray(value);
}

export function isNode(value: Value): value is UiNode {
  return kindOf(value) === "node";
}

export function isAction(value: Value): value is Action {
  return kindOf(value) === "action";
}

export function truthy(value: Value): boolean {
  return value !== null && value !== false && value !== 0 && value !== "";
}

export function checkString(text: string, pos: Pos): string {
  if (text.length > MAX_STRING_LENGTH) {
    throw new RuntimeError(pos, `text longer than ${MAX_STRING_LENGTH} characters`);
  }
  return text;
}

export function checkLength<T extends readonly Value[]>(list: T, pos: Pos): T {
  if (list.length > LIMITS.listLength) {
    throw new RuntimeError(
      pos,
      `lists are limited to ${LIMITS.listLength} items (got ${list.length})`,
    );
  }
  return list;
}

/**
 * Local (bb-plugins): `Number(x)`. A number stays itself, a boolean is 1 or
 * 0, and text that spells a number (spaces and thousands commas allowed) is
 * that number; anything else, empty text included, is null.
 */
export function toNumber(value: Value): number | null {
  if (typeof value === "number") return finite(value);
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value !== "string") return null;
  const text = value.trim().replace(/(\d),(?=\d{3}\b)/g, "$1");
  if (!/^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?$/i.test(text)) return null;
  return finite(Number(text));
}

/** Text for `+`, templates and `join`: null is empty, other scalars use String(). */
export function toText(value: Value, pos: Pos): string {
  if (value === null) return "";
  if (typeof value === "object") {
    throw new RuntimeError(
      pos,
      `cannot turn ${describe(value)} into text${isList(value) ? '; use .join(", ")' : ""}`,
    );
  }
  return String(value);
}

export function valueEquals(a: Value | undefined, b: Value | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined || a === null || b === null) return false;
  if (typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => valueEquals(item, b[index]));
  }
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  const oa = a as PlainObject;
  const ob = b as PlainObject;
  return ka.every((key) => Object.hasOwn(ob, key) && valueEquals(oa[key], ob[key]));
}

export function compare(op: string, left: number | string, right: number | string): boolean {
  switch (op) {
    case "<":
      return left < right;
    case "<=":
      return left <= right;
    case ">":
      return left > right;
    default:
      return left >= right;
  }
}
