import { describe, expect, it } from "vite-plus/test";
import {
  compile,
  compileStreaming,
  evaluate,
  formatDiagnostics,
  formMessage,
  initialState,
} from "./language/index";
import { toMarkdown } from "./markdown";
import type { UiNode } from "./language/types";

// Blocks agents sent in a week of BB threads (BBP-22 audit) that failed to
// render. Each keeps its shape (arity, keys, ⭐); the words are changed.

const SELECT_KEYED = `Form("Follow-ups", [
  Select("push", "Push the fixes to main?", ["⭐ Yes, as soon as checks pass", "Show me the fixes first"]),
  Select("pins", "Repo version pins", ["⭐ Keep direct links first", "Honor repo pins"]),
  Select("sync", "The pre-existing sync bugs", ["⭐ Fix in a separate thread after this lands", "Leave them for now"])
])`;

const SELECT_LABELLED = `Form("Before I ship", [
  Select("Force speakers when recording", ["⭐ Turn on: audio stays on the loudspeaker", "Leave off"]),
  Select("Publishing", ["⭐ Push and open a PR", "Hold locally for now"])
])`;

const DECISION_TEXT = `Decision("Merge the sync PR and push which tag?", [
  {label: "⭐ Merge + tag v1.0.2", description: "Continues the current v1 line."},
  {label: "Merge + tag v0.23.0", description: "Follows the literal v0.x request."},
  {label: "Hold", description: "Review it yourself first."}
])`;

const DECISION_OBJECT = `Decision({
  question: "How should we close the remaining gap?",
  options: [
    {label: "⭐ Join webhook", description: "Catches every join within milliseconds."},
    {label: "Poll every active call", description: "Code only, two calls a second per call."},
    {label: "Accept as is", description: "Track the gap as a known limitation."}
  ]
})`;

const CARD_SOURCE = `$price = 904
$rate = 0.35
Card("Rent vs buy", [
  Row([Stepper($price, 300, 2000, 25, label: "Price ($)"), Slider($rate, 0.10, 0.80, 0.05, label: "Cloud rate ($/hr)")]),
  Metric("Break-even GPU hours", fmt(round($price / $rate, 0)))
], source: "https://example.com/gpu-pricing")`;

const PULL_REQUESTS = `Card("Shipped", [PullRequest(["acme/client#2419", "https://github.com/acme/client/pull/2425", "acme/server#1336"])])`;

// The whole audit block (thr_e3pxmiyjgp): Number() on the inputs, and arithmetic on them.
const NUMBER = `$hc = 30
$famPct = 40
$ee = 750
$fam = 2300
$depCover = 80
eeOnly = $hc * (1 - $famPct / 100)
famN = $hc * $famPct / 100
current = (eeOnly * $ee + famN * $fam) * 12
proposed = (eeOnly * $ee + famN * ($ee + ($fam - $ee) * $depCover / 100)) * 12
Card("Annual employer cost", [
  Row([Stepper($hc, 1, 500, label: "Employees"), Slider($famPct, 0, 100, label: "% on family tier")]),
  Row([Input($ee, label: "Employee-only premium / mo"), Input($fam, label: "Family premium / mo")]),
  Slider($depCover, 50, 100, step: 5, label: "% of dependent cost covered"),
  Row([
    Metric("Today", "$" + fmt(round(current, 0)), source: "illustrative"),
    Metric("Proposed", "$" + fmt(round(proposed, 0)), source: "illustrative"),
    Metric("Savings", "$" + fmt(round(current - proposed, 0)), note: "Each family employee pays $" + fmt(round((Number($fam) - Number($ee)) * (1 - $depCover / 100), 0)) + "/mo", tone: "good", source: "illustrative")
  ])
])`;

function compiled(source: string) {
  const result = compile(source);
  if (result.program === null) throw new Error(formatDiagnostics(result.diagnostics));
  const errors = result.diagnostics.filter((d) => d.severity === "error");
  expect(errors).toEqual([]);
  return { program: result.program, warnings: result.diagnostics.map((d) => d.message) };
}

function render(source: string, edit: Record<string, unknown> = {}) {
  const { program, warnings } = compiled(source);
  const state = { ...initialState(program), ...edit } as ReturnType<typeof initialState>;
  const { roots, diagnostics } = evaluate(program, state);
  expect(diagnostics).toEqual([]);
  return { roots, state, warnings };
}

function find(node: UiNode, type: string): UiNode[] {
  const found = node.type === type ? [node] : [];
  for (const value of Object.values(node.props as Record<string, unknown>)) {
    for (const child of Array.isArray(value) ? value : [value]) {
      if (typeof child === "object" && child !== null && "type" in child && "props" in child) {
        found.push(...find(child as UiNode, type));
      }
    }
  }
  return found;
}

const answer = (roots: readonly UiNode[]) =>
  formMessage(find(roots[0]!, "Form")[0] as Parameters<typeof formMessage>[0]);

describe("Select with a label where its $state goes", () => {
  it("never binds a state another rewrite declared", () => {
    const { roots, state } = render(
      `Card("x", [Form([Select("Region", ["eu", "us"]), Select("select", "Plan", ["a", "b"]), Decision("Q?", ["yes", "no"]), Select("decision", "Tier", ["c", "d"])])])`,
      { select: "us" },
    );
    expect(Object.keys(state).sort()).toEqual(["decision", "decision2", "select", "select2"]);
    expect(answer(roots)).toBe("Region: us\nPlan: —\nQ? —\nTier: —");
  });

  it("keeps text that is one of the options as the starting value, and a label: given keeps its error", () => {
    expect(render(`Card("x", [Select("Pro", ["Basic", "Pro"])])`).state).toEqual({ select: "Pro" });
    const result = compile(`Card("x", [Select("Plan", ["Basic", "Pro"], label: "Plan")])`);
    expect(result.diagnostics.some((d) => d.severity === "error")).toBe(true);
  });
});

describe("Decision written as a question", () => {
  it("walks a node shared many times once, with or without a question below it", () => {
    const chain = (bottom: string) =>
      [
        `a0 = ${bottom}`,
        ...Array.from({ length: 24 }, (_, i) => `a${i + 1} = Row([a${i}, a${i}])`),
        "Form([a24])",
      ].join("\n");
    let started = performance.now();
    render(chain(`Text("leaf")`));
    expect(performance.now() - started).toBeLessThan(250);
    started = performance.now();
    const { program } = compiled(chain(`Decision("Q?", ["yes", "no"])`));
    const { roots } = evaluate(program, initialState(program));
    expect(performance.now() - started).toBeLessThan(250);
    // Follow one path down: the tree shares each level twice, so a full walk is 2^24 visits.
    let node: UiNode | undefined = roots[0];
    let depth = 0;
    while (node !== undefined && node.type !== "Radio") {
      node = (node.props as { children?: UiNode[] }).children?.[0];
      depth++;
    }
    expect([roots[0]!.type, node?.type, depth]).toEqual(["Form", "Radio", 25]);
  });
});

describe("the retired PullRequest", () => {
  it("shows one ref on one line, and text that names no pull request as it is", () => {
    expect(toMarkdown(render(`PullRequest(["acme/client#7"])`).roots)).toBe(
      "**Pull request:** [acme/client#7](https://github.com/acme/client/pull/7)",
    );
    expect(toMarkdown(render(`PullRequest(["client#7", "acme/client#8"])`).roots)).toContain(
      "- client#7\n",
    );
  });
});

describe("Number()", () => {
  it("reads the number a text input holds", () => {
    const { roots } = render(NUMBER, { ee: 800, fam: 2300 });
    expect(toMarkdown(roots)).toContain("$504,000");
    expect(toMarkdown(roots)).toContain("Each family employee pays $300/mo");
  });

  it("marks an Input whose state was declared a number, so typing keeps it one", () => {
    // Text that spells no number stays text, and the arithmetic says so.
    const { program } = compiled(NUMBER);
    const { roots, diagnostics } = evaluate(program, { ...initialState(program), ee: "8a" });
    expect(diagnostics.map((d) => d.message).join("\n")).toContain("needs a number");
    const inputs = find(roots[0]!, "Input").map((node) => (node.props as { value: unknown }).value);
    expect(inputs).toEqual([
      { kind: "binding", name: "ee", value: "8a", number: true },
      { kind: "binding", name: "fam", value: "2300", number: true },
    ]);
    const text = render(`$name = "x"\nInput($name)`).roots[0]!;
    expect((text.props as { value: unknown }).value).toEqual({
      kind: "binding",
      name: "name",
      value: "x",
    });
  });
});

describe("while streaming", () => {
  it("compiles every prefix of each shape without throwing", () => {
    for (const source of [
      SELECT_KEYED,
      SELECT_LABELLED,
      DECISION_TEXT,
      DECISION_OBJECT,
      CARD_SOURCE,
      PULL_REQUESTS,
    ]) {
      for (let end = 1; end <= source.length; end++)
        expect(() => compileStreaming(source.slice(0, end))).not.toThrow();
    }
  });
});
