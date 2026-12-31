// Keeps a failed node:assert check on a huge value from running away.
//
// To explain a failure, Node prints both values in full and diffs the lines. The
// diff copies an array per line, about 8 bytes times the number of lines squared:
// a DOM node with React behind it prints as 100,000 lines and takes 80 GB. A
// message of your own does not stop the diff, so this throws a short error first.
import assert, { AssertionError } from "node:assert";
import { syncBuiltinESMExports } from "node:module";
import { inspect, isDeepStrictEqual, types } from "node:util";

/** Two values this long diff in about a second, with 500 MB. */
const MAX_LINES = 4_000;

/** Whether Node would print `value` over more than MAX_LINES lines. Stops counting there. */
function isHuge(value) {
  let left = MAX_LINES;
  const path = [];
  const visit = (item) => {
    left -= typeof item === "string" ? item.split("\n").length : 1;
    if (item === null || typeof item !== "object" || types.isProxy(item) || path.includes(item))
      return;
    if (ArrayBuffer.isView(item)) {
      left -= item.byteLength;
      return;
    }
    path.push(item);
    // The built-in iterators, as Node uses, so that looking runs none of the test's code.
    const entries = types.isMap(item)
      ? Map.prototype.entries.call(item)
      : types.isSet(item)
        ? Set.prototype.values.call(item)
        : [];
    for (const entry of entries) {
      if (left < 0) break;
      visit(entry);
    }
    for (const key of Reflect.ownKeys(item)) {
      if (left < 0) break;
      const property = Reflect.getOwnPropertyDescriptor(item, key);
      if (property?.enumerable) visit(property.value);
    }
    path.pop();
  };
  visit(value);
  return left < 0;
}

/** One value on a line: an element's opening tag, or the first level of anything else. */
function brief(value) {
  const text =
    typeof value?.cloneNode === "function" && typeof value.outerHTML === "string"
      ? value.cloneNode(false).outerHTML
      : inspect(value, { depth: 0, customInspect: false, breakLength: Infinity });
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

/** Node still judges and explains every value it can print. Either way the values are compared once. */
function guard(name, passes, claim) {
  const original = assert.strict[name];
  assert.strict[name] = function guarded(...args) {
    const [actual, expected, message] = args;
    if (args.length >= 2 && (isHuge(actual) || isHuge(expected))) {
      if (passes(actual, expected)) return;
      if (message instanceof Error) throw message;
      const short = { actual: brief(actual), expected: brief(expected) };
      throw new AssertionError({
        ...short,
        message: `${message ?? claim}: ${short.actual} and ${short.expected}
A value is too long to print and diff. Compare a part of it, such as an id, a label or \`node === null\`.`,
        stackStartFn: guarded,
      });
    }
    try {
      original(...args);
    } catch (error) {
      // Point at the test, not at this file. An error the test made keeps its own stack.
      if (error instanceof AssertionError && error !== message)
        Error.captureStackTrace(error, guarded);
      throw error;
    }
  };
}

const EQUAL = "Expected the values to be equal";
const DIFFERENT = "Expected the values to differ";
guard("equal", Object.is, EQUAL);
guard("strictEqual", Object.is, EQUAL);
guard("deepEqual", isDeepStrictEqual, EQUAL);
guard("deepStrictEqual", isDeepStrictEqual, EQUAL);
guard("notEqual", (a, b) => !Object.is(a, b), DIFFERENT);
guard("notStrictEqual", (a, b) => !Object.is(a, b), DIFFERENT);
guard("notDeepEqual", (a, b) => !isDeepStrictEqual(a, b), DIFFERENT);
guard("notDeepStrictEqual", (a, b) => !isDeepStrictEqual(a, b), DIFFERENT);
syncBuiltinESMExports();
