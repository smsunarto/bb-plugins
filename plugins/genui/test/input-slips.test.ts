import { describe, expect, it } from "vite-plus/test";
import { checkSpec } from "./server";
import {
  compile,
  evaluate,
  formatDiagnostics,
  formMessage,
  initialState,
} from "../src/core/language/index";
import type { UiNode } from "../src/core/language/types";

// The block an agent wrote in a WoW Captain thread (BBP-9). It failed with
// "`TextArea` value must be a state variable" and "`TextInput` is not a
// component" followed by every component name.
const CAPTAIN_FORM = `Form("What should I start?", [
  TextArea({name: "work", label: "Work to start", placeholder: "e.g. Tune my EllesmereUI action bars and unit frames for the healer preset"}),
  TextInput({name: "repo", label: "Repo or project (Tasks key), if any", placeholder: "e.g. ~/git/wow-ui or WOW"}),
  TextArea({name: "rules", label: "Standing rules for me (optional, saved to CAPTAIN.md)", placeholder: "e.g. Always run review before shipping; never touch my live SavedVariables"})
])`;

const errors = (source: string) =>
  compile(source)
    .diagnostics.filter((d) => d.severity === "error")
    .map((d) => d.message);

function render(source: string, edit?: Record<string, string>) {
  const result = compile(source);
  if (result.program === null) throw new Error(formatDiagnostics(result.diagnostics));
  const state = { ...initialState(result.program), ...edit };
  const { roots, diagnostics } = evaluate(result.program, state);
  expect(diagnostics).toEqual([]);
  return { roots, state, warnings: result.diagnostics.map((d) => d.message) };
}

function find(node: UiNode, type: string): UiNode[] {
  const found = node.type === type ? [node] : [];
  const props = node.props as Record<string, unknown>;
  for (const value of Object.values(props)) {
    for (const child of Array.isArray(value) ? value : [value]) {
      if (typeof child === "object" && child !== null && "type" in child && "props" in child) {
        found.push(...find(child as UiNode, type));
      }
    }
  }
  return found;
}

describe("the Captain form as the agent sees it", () => {
  it("passes check_ui and reports what was corrected", async () => {
    const { ok, report } = await checkSpec(CAPTAIN_FORM, async () => {
      throw new Error("no files");
    });
    expect(ok).toBe(true);
    expect(report).toMatch(/`TextInput` is written `Input`/);
  });
});

describe("config-object field names", () => {
  const message = (source: string, edit: Record<string, string>) => {
    const { roots } = render(source, edit);
    const [form] = find(roots[0], "Form");
    return formMessage(form as Parameters<typeof formMessage>[0]);
  };

  it("keeps non-ASCII field names apart", () => {
    const source =
      'Card("x", [Form([Input({name: "имя", label: "Name"}), Input({name: "город", label: "City"})])])';
    const { state } = render(source);
    expect(Object.keys(state)).toHaveLength(2);
    const [name, city] = Object.keys(state);
    expect(message(source, { [name]: "Alice", [city]: "Paris" })).toBe("Name: Alice\nCity: Paris");
  });
});

describe("options given by name", () => {
  it("keeps the error for a positional value list beside named options", () => {
    expect(errors('Card("x", [Checklist(["a"], options: ["a", "b"])])').join("\n")).toMatch(
      /must be a state variable/,
    );
    expect(errors('Card("x", [Checklist(["a"], ["a", "b"])])').join("\n")).toMatch(
      /must be a state variable/,
    );
  });
});

describe("inputs given a literal value", () => {
  it("does not take a label-like literal for a value", () => {
    expect(errors('Card("x", [Input("Email")])').join("\n")).toMatch(/must be a state variable/);
    expect(errors('Card("x", [Choice("Plan", ["Basic", "Pro"])])').join("\n")).toMatch(
      /must be a state variable/,
    );
  });
});

describe("an unknown component name", () => {
  it("suggests the closest components instead of listing all of them", () => {
    const [message] = errors('Card("x", [DatePicker($day)])');
    expect(message).toMatch(/`DateInput`/);
    expect(message).not.toMatch(/Components:/);
    expect(message.length).toBeLessThan(200);
  });
});
