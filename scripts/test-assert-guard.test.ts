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

  test("keeps the test's own message", () => {
    expect(failure(() => assert.equal(tangled(), null, "the menu closed")).message).toMatch(
      /^the menu closed: /,
    );
  });
});

test("other failures keep Node's diff and point at the test", () => {
  const { message, stack } = failure(() => assert.deepEqual({ a: 1, b: 2 }, { a: 1, b: 3 }));
  expect(message).toContain("+   b: 2\n-   b: 3");
  expect(stack).not.toContain("test-assert-guard.mjs");

  const loop: { self?: unknown } = {};
  loop.self = loop;
  expect(failure(() => assert.equal(loop, null)).message).toContain("[Circular *1]");
  const own = new Error("own");
  expect(() => assert.equal(tangled(), null, own)).toThrow(own);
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

test("looking at a value runs none of its code, so one that changes when read still fails", () => {
  let reads = 0;
  const counter = {
    get reads() {
      return ++reads;
    },
  };
  failure(() => assert.deepEqual(counter, { reads: 2 }));

  const changing = { x: 1, set: new Set() };
  Object.defineProperty(changing.set, Symbol.iterator, {
    value: function* () {
      changing.x = 2;
    },
  });
  failure(() => assert.deepEqual(changing, { x: 2, set: new Set() }));
});

test("checks that hold still pass, however long the value", () => {
  const node = tangled();
  assert.equal(node, node);
  assert.deepEqual(tangled(), tangled());
  assert.notEqual(tangled(), node);
  assert.notDeepEqual(tangled(), {});
});
