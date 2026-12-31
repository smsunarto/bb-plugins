// The built-in functions and methods a spec may call, on evaluated arguments.
import { finite, isPlainObject } from "../kit/fields";
import { LIMITS } from "./builtins";
import type { Pos } from "./diagnostics";
import { RuntimeError } from "./failures";
import type { Value } from "./types";
import { checkLength, checkString, describe, isList, toNumber, toText } from "./values";

export function asNumber(value: Value, pos: Pos, label: string): number {
  if (typeof value !== "number")
    throw new RuntimeError(pos, `${label} needs a number, got ${describe(value)}`);
  return value;
}

export function asText(value: Value, pos: Pos, label: string): string {
  if (typeof value !== "string")
    throw new RuntimeError(pos, `${label} needs text, got ${describe(value)}`);
  return value;
}

/** A call's evaluated arguments, each read as the type its function needs. */
export class Arguments {
  constructor(
    readonly values: readonly Value[],
    private readonly at: readonly { readonly pos: Pos }[],
    /** The call as named in errors, such as `round()`. */
    private readonly label: string,
  ) {}

  pos(index: number): Pos {
    return this.at[index].pos;
  }

  number(index: number): number {
    return asNumber(this.values[index], this.pos(index), this.label);
  }

  text(index: number): string {
    return asText(this.values[index], this.pos(index), this.label);
  }

  /** A count of decimal places, or undefined when the argument is left out. */
  digits(index: number): number | undefined {
    if (index >= this.values.length) return undefined;
    const value = this.values[index];
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 20)
      throw new RuntimeError(
        this.pos(index),
        `${this.label} digits must be a whole number from 0 to 20`,
      );
    return value;
  }

  /** The numbers in a list; nulls are skipped. */
  numbers(index: number): number[] {
    const value = this.values[index];
    const pos = this.pos(index);
    if (!isList(value))
      throw new RuntimeError(pos, `${this.label} needs a list of numbers, got ${describe(value)}`);
    return value.filter((item) => item !== null).map((item) => asNumber(item, pos, this.label));
  }
}

const BITS = new DataView(new ArrayBuffer(8));

/**
 * `random(i)`: a 0–1 hash of the number's bits (murmur3's finalizer over both
 * halves), so a scene's scattered stars are the same on every render and
 * device, unlike Math.random.
 */
function random(i: number): number {
  BITS.setFloat64(0, i === 0 ? 0 : i); // -0 hashes as 0
  let h = BITS.getUint32(0) ^ Math.imul(BITS.getUint32(4) ^ 0x9e3779b9, 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4_294_967_296;
}

/** Rounds half away from zero, exact for decimal inputs like 1.005. */
function roundTo(value: number, digits: number): number {
  const magnitude = Math.abs(value);
  let rounded = Number(`${Math.round(Number(`${magnitude}e${digits}`))}e${-digits}`);
  if (!Number.isFinite(rounded)) rounded = Math.round(magnitude * 10 ** digits) / 10 ** digits;
  return value < 0 ? -rounded : rounded;
}

/** `1234.5` → "1,234.5"; fixed `digits`, or up to 2 with trailing zeros trimmed. */
function fmt(value: number, digits: number | undefined): string {
  let fixed = roundTo(value, digits ?? 2).toFixed(digits ?? 2);
  if (digits === undefined) fixed = fixed.replace(/\.0+$|(\.\d*?)0+$/, "$1");
  const [whole, fraction] = fixed.split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return fraction === undefined ? grouped : `${grouped}.${fraction}`;
}

/** Runs the built-in function `name`; `Load` is the evaluator's own, since it needs the files. */
export function callFunction(name: string, args: Arguments, pos: Pos): Value {
  switch (name) {
    case "round":
      return finite(roundTo(args.number(0), args.digits(1) ?? 0));
    case "fmt":
      return fmt(args.number(0), args.digits(1));
    case "abs":
      return Math.abs(args.number(0));
    case "floor":
      return Math.floor(args.number(0));
    case "ceil":
      return Math.ceil(args.number(0));
    case "sqrt":
      return finite(Math.sqrt(args.number(0)));
    case "pow":
      return finite(args.number(0) ** args.number(1));
    case "sin":
    case "cos":
    case "tan":
    case "asin":
    case "acos":
    case "atan":
      return finite(Math[name](args.number(0)));
    case "atan2":
      return finite(Math.atan2(args.number(0), args.number(1)));
    case "clamp":
      return Math.min(args.number(2), Math.max(args.number(1), args.number(0)));
    case "lerp":
      return finite(args.number(0) + (args.number(1) - args.number(0)) * args.number(2));
    case "range": {
      const start = args.number(0);
      const step = args.values.length > 2 ? args.number(2) : 1;
      if (step === 0) throw new RuntimeError(args.pos(2), "range() step cannot be 0");
      const count = Math.max(0, Math.ceil((args.number(1) - start) / step));
      if (count > LIMITS.listLength) {
        throw new RuntimeError(
          pos,
          `range() would make ${count} items; lists are limited to ${LIMITS.listLength}`,
        );
      }
      // start + i * step, not repeated addition, so the 100th item carries no accumulated error.
      return Array.from({ length: count }, (_, index) => start + index * step);
    }
    case "random":
      return random(args.number(0));
    case "sum":
      return finite(args.numbers(0).reduce((total, n) => total + n, 0));
    case "min":
    case "max": {
      const values =
        args.values.length === 1 && isList(args.values[0])
          ? args.numbers(0)
          : args.values.map((_, index) => args.number(index));
      if (values.length === 0) return null;
      return name === "min" ? Math.min(...values) : Math.max(...values);
    }
    case "keys":
    case "values":
    case "entries": {
      const object = args.values[0];
      if (!isPlainObject(object))
        throw new RuntimeError(args.pos(0), `${name}() needs an object, got ${describe(object)}`);
      const pairs = Object.entries(object);
      return checkLength(
        name === "keys"
          ? pairs.map(([key]) => key)
          : name === "values"
            ? pairs.map(([, value]) => value)
            : pairs,
        pos,
      );
    }
    // Local (bb-plugins): a number from what a text input holds.
    case "Number":
      return toNumber(args.values[0]);
  }
  throw new RuntimeError(pos, `\`${name}\` is not a function`);
}

/** Runs a method that takes plain arguments; those that take a function are the evaluator's own. */
export function callMethod(receiver: Value, name: string, args: Arguments, pos: Pos): Value {
  const bounds = () => args.values.map((_, index) => args.number(index));
  if (isList(receiver)) {
    switch (name) {
      case "join":
        return checkString(
          receiver
            .map((item) => toText(item, pos))
            .join(args.values.length > 0 ? args.text(0) : ","),
          pos,
        );
      case "slice":
        return receiver.slice(...bounds());
      case "includes":
        return receiver.includes(args.values[0]);
      case "indexOf":
        return receiver.indexOf(args.values[0]);
    }
  } else if (typeof receiver === "string") {
    switch (name) {
      case "includes":
        return receiver.includes(args.text(0));
      case "startsWith":
        return receiver.startsWith(args.text(0));
      case "endsWith":
        return receiver.endsWith(args.text(0));
      case "slice":
        return receiver.slice(...bounds());
      case "split":
        return checkLength(receiver.split(args.text(0)), pos);
      case "trim":
        return receiver.trim();
      case "toUpperCase":
        return receiver.toUpperCase();
      case "toLowerCase":
        return receiver.toLowerCase();
    }
  } else if (typeof receiver === "number" && name === "toFixed") {
    const digits = args.digits(0) ?? 0;
    return roundTo(receiver, digits).toFixed(digits);
  }
  throw new RuntimeError(pos, `\`.${name}()\` is not available on ${describe(receiver)}`);
}
