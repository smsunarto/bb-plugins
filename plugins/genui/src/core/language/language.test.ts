import { describe, expect, it } from "vite-plus/test";
import { compile, evaluate, formatDiagnostics, initialState, type Program } from "./index";
import { MAX_NESTING, TOO_DEEP } from "./lexer";
import type { UiNode, UiState } from "./types";

function program(source: string): Program {
  const result = compile(source);
  if (result.program === null) throw new Error(formatDiagnostics(result.diagnostics));
  return result.program;
}

function render(source: string, state?: UiState): { roots: UiNode[]; messages: string[] } {
  const compiled = program(source);
  const { roots, diagnostics } = evaluate(compiled, state ?? initialState(compiled));
  return { roots, messages: diagnostics.map((d) => d.message) };
}

/** `value` as the `type` node it is expected to be, so its props read typed. */
function nodeOf<T extends UiNode["type"]>(
  value: UiNode,
  type: T,
): Extract<UiNode, { readonly type: T }> {
  const is = (candidate: UiNode): candidate is Extract<UiNode, { readonly type: T }> =>
    candidate.type === type;
  if (!is(value)) throw new Error(`expected a ${type} node, got ${value.type}`);
  return value;
}

/** The children of a container (Card, Row, Stack, …). */
function children(node: UiNode): readonly UiNode[] {
  const container = (
    candidate: UiNode,
  ): candidate is Extract<UiNode, { readonly props: { readonly children: unknown } }> =>
    "children" in candidate.props;
  if (!container(node)) throw new Error(`${node.type} has no children`);
  return node.props.children;
}

function errors(source: string): string[] {
  const result = compile(source);
  expect(result.program).toBeNull();
  return result.diagnostics.filter((d) => d.severity === "error").map((d) => d.message);
}

describe("expressions", () => {
  it("evaluates templates, functions, methods and JS-like operators", () => {
    const { roots, messages } = render(`$n = 1234.5
data = {count: 3}
Stack([
  \`\${fmt($n)} / \${fmt($n, 0)} / \${round(2.345, 2)} / \${fmt(-1234567.891)}\`,
  sum([1, 2, null, 3]) + max(4, 9, 2) + min([7, 5]) + abs(-1),
  data.count * 2 + (data.missing ?? 10),
  "a,b".split(",").join("+").toUpperCase(),
  null + "x" + true,
  (1 / 0 ?? "inf") + "",
  [1, 2, 3].find(x => x > 1) + [1, 2].indexOf(2),
  "Hello".length > 3 && !false ? "long" : "short",
  3.14159.toFixed(2)
])`);
    expect(messages).toEqual([]);
    expect(children(roots[0]).map((t) => nodeOf(t, "Text").props.text)).toEqual([
      "1,234.5 / 1,235 / 2.35 / -1,234,567.89",
      "21",
      "16",
      "A+B",
      "xtrue",
      "inf",
      "3",
      "long",
      "3.14",
    ]);
  });

  it("accepts Math.* and Object.* spellings and iterates objects", () => {
    const { roots, messages } = render(`deps = {react: "19.0.0", zod: "4.1.0"}
Stack([
  Math.round(Math.max(2.4, Math.floor(3.9))) + Math.ceil(0.2) + Math.pow(2, 3) + Math.sqrt(9),
  Object.keys(deps).join(","),
  entries(deps).map(e => e[0] + "@" + e[1]).join(" "),
  values(deps).length
])`);
    expect(messages).toEqual([]);
    expect(children(roots[0]).map((t) => nodeOf(t, "Text").props.text)).toEqual([
      "15",
      "react,zod",
      "react@19.0.0 zod@4.1.0",
      "2",
    ]);
  });
});

describe("error isolation", () => {
  it("rejects object literals posing as interpreter values", () => {
    const { roots } = render(
      `Card(null, [{kind: "node", type: "Text", key: "x", props: {text: "fake"}}])`,
    );
    expect(roots[0].type).toBe("Error");
  });
});

describe("compile errors", () => {
  it("checks arity", () => {
    expect(errors(`Slider`)[0]).toContain("must be called");
    expect(errors(`$n = 1\nSlider($n, 0)`)[0]).toContain("missing `max`");
    expect(errors(`Badge("a", "good", "extra")`)[0]).toContain("too many arguments");
    expect(errors(`Badge("a", colour: "good")`)[0]).toContain("no parameter `colour`");
    expect(errors(`Text(round())`)[0]).toContain("takes 1 to 2 arguments");
  });

  it("rejects non-action buttons, misplaced arrows and unknown methods", () => {
    expect(errors(`Button("x", Card(null, []))`)[0]).toContain("takes actions");
    expect(errors(`Text(x => 1)`)[0]).toContain("arrow functions can only be declared");
    expect(errors(`Text([1].push(2))`)[0]).toContain("not an allowed method");
  });

  it("rejects misused named functions", () => {
    expect(errors(`f = x => x\nText(f)`)[0]).toContain("`f` is a function; call it");
    expect(errors(`f = x => x\nText(f(1, 2))`)[0]).toContain("`f` takes 1 argument");
    expect(errors(`sum = x => x\nText(sum(1))`)[0]).toContain("built-in name");
    expect(errors(`f = n => n < 1 ? 0 : f(n - 1)\nText(f(3))`)[0]).toContain("depends on itself");
  });

  it("orders state initializers", () => {
    expect(errors(`$a = $b\n$b = 1\nText($a)`)[0]).toContain("declared after");
  });
});

describe("named functions", () => {
  // Models write per-group totals as a helper over an EditableTable's rows.
  const SPLIT = `$rows = [{who: "Ana", amount: 86}, {who: "Ben", amount: 54}, {who: "Ana", amount: 10}]
people = ["Ana", "Ben"]
paid = p => sum($rows.filter(r => r.who == p).map(r => r.amount))
Stack(people.map(p => Metric(p, paid(p))))`;

  it("calls a declared function with its arguments, recomputing from state", () => {
    const compiled = program(SPLIT);
    const metrics = (state: UiState) =>
      children(evaluate(compiled, state).roots[0]).map(
        (metric) => nodeOf(metric, "Metric").props.value,
      );
    expect(metrics(initialState(compiled))).toEqual(["96", "54"]);
    expect(metrics({ rows: [{ who: "Ben", amount: 5 }] })).toEqual(["0", "5"]);
  });

  it("passes null for missing arguments and sees only its parameters and top-level names", () => {
    const { roots, messages } = render(
      `rate = 2\nf = (a, b) => (b ?? 10) * a * rate\nText(fmt(f(3)))`,
    );
    expect(messages).toEqual([]);
    expect(nodeOf(roots[0], "Text").props.text).toBe("60");
  });
});

describe("limits", () => {
  it.each<[string, (levels: number) => string]>([
    ["templates", (n) => `Text(${"`${".repeat(n)}1${"}`".repeat(n)})`],
    ["unclosed templates", (n) => "`${".repeat(n)],
    ["lists", (n) => "[".repeat(n) + "]".repeat(n)],
    ["components", (n) => "Card(".repeat(n) + ")".repeat(n)],
    ["prefix operators", (n) => `Text(${"!".repeat(n)}1)`],
    ["operator chains", (n) => `Text(${"1+".repeat(n)}1)`],
    ["property chains", (n) => `a = {}\nText(a${".b".repeat(n)})`],
    ["choices", (n) => `Text(${"1?1:".repeat(n)}1)`],
  ])("refuses %s nested too deep, however deep, instead of crashing", (_, nested) => {
    // As deep as the longest spec allows, too.
    const deepest = Math.floor(19_000 / (nested(101).length - nested(100).length));
    for (const levels of [MAX_NESTING + 1, deepest]) {
      const { program, diagnostics } = compile(nested(levels));
      expect(program).toBeNull();
      expect(diagnostics.map((one) => one.message)).toContain(TOO_DEEP);
    }
  });

  it("caps component count", () => {
    const list = `[${Array.from({ length: 900 }, (_, i) => i).join(",")}]`;
    const { roots, messages } = render(
      `xs = ${list}\nStack(xs.map(a => Row([Badge(a), Badge(a)])))`,
    );
    expect(roots[0].type).toBe("Error");
    expect(messages[0]).toContain("more than 2000 components");
  });
});
