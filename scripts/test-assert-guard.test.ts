import assert, { deepEqual } from "node:assert/strict";
import { describe, expect, test } from "vite-plus/test";

/** The error of a check that must fail. */
function failure(check: () => void): assert.AssertionError {
  try {
    check();
  } catch (error) {
    if (error instanceof assert.AssertionError) return error;
    throw error;
  }
  throw new Error("The check passed.");
}

/** Like a DOM node with React behind it: few objects, which Node prints along every path to them. */
function tangled() {
  let node: { next?: unknown[] } = {};
  for (let depth = 0; depth < 15; depth++) node = { next: [node, node] };
  return node;
}

const lines = (letter: string) => `${letter}\n`.repeat(100_000);

describe("a failed check on a value too long to diff", () => {
  test.each<[string, () => void]>([
    ["equal", () => assert.equal(tangled(), null)],
    ["deepEqual", () => assert.deepEqual([tangled()], [])],
    ["deepEqual, imported by name", () => deepEqual([tangled()], [])],
    ["notEqual", () => (([node]) => assert.notEqual(node, node))([tangled()])],
    ["notDeepEqual", () => assert.notDeepEqual(tangled(), tangled())],
    ["deepEqual on a Map", () => assert.deepEqual(new Map([[1, tangled()]]), new Map())],
    ["equal on text", () => assert.equal(lines("a"), lines("b"))],
    ["equal on bytes", () => assert.deepEqual(Buffer.alloc(1e6), Buffer.alloc(1e6, 1))],
  ])("%s is short and quick", (_name, check) => {
    const start = performance.now();
    const { message, stack } = failure(check);
    expect(performance.now() - start).toBeLessThan(2_000);
    expect(message).toContain("too long to print and diff");
    expect(message.length).toBeLessThan(1_000);
    expect(stack).not.toContain("test-assert-guard.mjs");
  });
});

test("an error the test made comes through untouched", () => {
  for (const own of [new Error("own"), new assert.AssertionError({ message: "own" })]) {
    const { stack } = own;
    Object.freeze(own);
    expect(() => assert.equal(1, 2, own)).toThrow(own);
    expect(own.stack).toBe(stack);
  }

  const thrower = {
    get value() {
      // eslint-disable-next-line no-throw-literal
      throw "a primitive";
    },
  };
  let caught: unknown;
  try {
    assert.deepEqual(thrower, { value: 1 });
  } catch (error) {
    caught = error;
  }
  expect(caught).toBe("a primitive");
});
