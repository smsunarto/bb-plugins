// Pure data readers and runtime value guards shared across core/ and ui/.
// Pure: no React, no DOM.
import type { Action, Binding, Scalar, UiNode, Value } from "./types";

export function stepStatus(value: unknown) {
  if (value === "running" || value === "in_progress") return "current";
  if (value === "passed") return "done";
  return value === "done" || value === "current" || value === "blocked" ? value : "todo";
}

/** A plain data object (as opposed to interpreter nodes, actions, bindings and functions). */
export type PlainObject = { readonly [key: string]: Value };

/** A plain data object's fields; absent keys read as undefined. */
export type Fields = Readonly<Record<string, Value | undefined>>;

/** Non-null, non-array object guard; callers still check interpreter kinds if needed. */
export function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `value` as a plain unknown record, or null. */
export function objectRecord(value: unknown): Readonly<Record<string, unknown>> | null {
  return isObject(value) ? value : null;
}

/** Whether `value` is a plain data object (not a node, action, binding, or function). */
export function isPlainObject(value: Value | undefined): value is PlainObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  if (
    "kind" in value &&
    (value.kind === "node" ||
      value.kind === "action" ||
      value.kind === "binding" ||
      value.kind === "function")
  ) {
    return false;
  }
  return true;
}

/** `value` as a plain data object, or null for scalars, lists and interpreter shapes. */
export function fieldsOf(value: Value | undefined): PlainObject | null {
  return isPlainObject(value) ? (value as PlainObject) : null;
}

export function isNode(value: unknown): value is UiNode {
  return (
    isObject(value) &&
    value.kind === "node" &&
    typeof value.type === "string" &&
    typeof value.key === "string" &&
    isObject(value.props)
  );
}

export function isBinding(value: unknown): value is Binding {
  return (
    isObject(value) &&
    value.kind === "binding" &&
    typeof value.name === "string" &&
    "value" in value
  );
}

export function isAction(value: unknown): value is Action {
  if (!isObject(value) || value.kind !== "action") return false;
  switch (value.type) {
    case "send":
    case "copy":
      return typeof value.text === "string";
    case "openUrl":
      return typeof value.url === "string";
    case "set":
      return typeof value.name === "string" && "value" in value;
    default:
      return false;
  }
}

export function isScalar(value: unknown): value is Scalar {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  );
}

/** A non-blank string (numbers as their text), preserving surrounding whitespace; else null. */
export function str(value: Value | undefined): string | null {
  if (typeof value === "string") return value.trim() === "" ? null : value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

/** A trimmed non-blank string (finite numbers as their text), else null. */
export function trimmedStr(value: Value | undefined): string | null {
  const raw = str(value);
  return raw === null ? null : raw.trim();
}

/** A scalar as text (strings, numbers, booleans), anything else is empty. */
export function scalarText(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

/** An optional scalar as text: absent or null stays null. */
export function optionalScalarText(value: unknown): string | null {
  return value === undefined || value === null ? null : scalarText(value);
}

export type Tone = "neutral" | "good" | "warn" | "bad" | "info";

const TONE_SET: ReadonlySet<string> = new Set<Tone>(["neutral", "good", "warn", "bad", "info"]);

export function parseTone(value: Value | undefined): Tone {
  return typeof value === "string" && TONE_SET.has(value) ? (value as Tone) : "neutral";
}

/** Strict finite number type guard. */
export function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** Strict finite number, else null (does not parse strings). */
export function finite(value: unknown): number | null {
  return isFiniteNumber(value) ? value : null;
}

/** A finite number, also from a numeric string. */
export function num(value: Value | undefined): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^\s*-?\d+(\.\d+)?\s*$/.test(value)) return Number(value);
  return null;
}

/** An absolute URL; when `protocols` is given (e.g. `["http:", "https:"]` or `["https"]`), requires a matching protocol and non-empty host. */
export function parseUrl(raw: string, protocols?: readonly string[]): URL | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (protocols === undefined) return url;
  const matches = protocols.some((p) => url.protocol === (p.endsWith(":") ? p : `${p}:`));
  return matches && url.hostname !== "" ? url : null;
}

/** An http(s) URL string with no internal whitespace, else null. */
export function webUrl(value: Value | undefined): string | null {
  const raw = trimmedStr(value);
  return raw !== null && /^https?:\/\/\S+$/i.test(raw) ? raw : null;
}

/** A whole number ≥ 1 (a line or column), else null. */
export function positiveInteger(value: Value | undefined): number | null {
  const n = num(value);
  return n !== null && Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** A whole number ≥ 0 (a count), else null. */
export function count(value: Value | undefined): number | null {
  const n = num(value);
  return n !== null && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

export function listOf(value: Value | undefined): readonly Value[] {
  return Array.isArray(value) ? value : [];
}

/** Text lines of a report with `\r\n` and ANSI colour codes gone. */
export function plainLines(text: string): string[] {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").split(/\r?\n/);
}

/** `file://` URIs as paths (percent-decoded), Windows separators as `/`; other paths as given. */
export function reportPath(raw: string): string {
  let path = raw.trim();
  if (path.startsWith("file://")) {
    path = path.slice(7);
    try {
      path = decodeURIComponent(path);
    } catch {
      // Keep the undecoded text.
    }
    // file:///C:/x → C:/x
    if (/^\/[A-Za-z]:\//.test(path)) path = path.slice(1);
  }
  if (/^[A-Za-z]:\\/.test(path) || (path.includes("\\") && !path.includes("/"))) path = path.replace(/\\/g, "/");
  return path;
}
