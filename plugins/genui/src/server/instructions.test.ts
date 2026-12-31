import { describe, expect, it } from "vite-plus/test";
import { ACTIONS } from "../core/language/builtins";
import { TAUGHT_COMPONENTS } from "../core/catalog";
import {
  collectLoads,
  compile,
  dataKey,
  evaluate,
  formatDiagnostics,
  initialState,
  type LoadedData,
} from "../core/language";
import {
  AGENT_INSTRUCTIONS,
  AGENT_INSTRUCTIONS_WEB_OFF,
  assertInstructionLimit,
  UI_INDEX,
  referenceFor,
  WEB_LOOKUPS_OFF,
} from "./instructions";

describe("agent instructions", () => {
  it("rejects oversized rendered text with the editable source filename", () => {
    expect(() => assertInstructionLimit("inline-ui", "x".repeat(32768), 32768)).not.toThrow();
    expect(() => assertInstructionLimit("inline-ui", "x".repeat(32769), 32768)).toThrow(
      "instructions/inline-ui.md renders 32769 characters; BB allows 32768",
    );
  });
  // BB refuses a tool whose instructions pass 4096 characters (the plugin then
  // fails to load) and truncates the configure and contributed sections past 32768.
  it("fit BB's per-section caps", () => {
    expect(AGENT_INSTRUCTIONS.length).toBeLessThanOrEqual(32768);
    expect(AGENT_INSTRUCTIONS_WEB_OFF.length).toBeLessThanOrEqual(32768);
    expect(UI_INDEX.length).toBeLessThanOrEqual(4096);
    expect(UI_INDEX.length + AGENT_INSTRUCTIONS_WEB_OFF.length).toBeLessThan(4000);
    expect(UI_INDEX).not.toContain("Slider(");
  });

  // A replace that silently matches nothing would keep teaching Map while lookups are off.
  it("swap the Map example for the off note while web lookups are off", () => {
    expect(AGENT_INSTRUCTIONS_WEB_OFF).toContain(WEB_LOOKUPS_OFF);
    expect(referenceFor("recipes", false)).toContain(WEB_LOOKUPS_OFF);
    expect(referenceFor("recipes", false)).not.toContain("Map(");
    expect(referenceFor("recipes", true)).toContain("Map(");
  });

  // The small index points at the same catalog that renders the full reference.
  it("list every component and action the parser accepts", () => {
    const reference = referenceFor("syntax", true);
    for (const name of [...TAUGHT_COMPONENTS, ...Object.keys(ACTIONS)]) {
      expect(UI_INDEX, name).toContain(name);
      expect(reference, name).toContain(`${name}(`);
    }
  });

  it("carry examples that compile and render without errors", () => {
    const examples = [
      // The thread instructions fence their spec without a language: it goes to render_ui.
      ...AGENT_INSTRUCTIONS.matchAll(/^```\n([\s\S]*?)\n```/gm),
      ...`${referenceFor("recipes", true)}\n${referenceFor("code-work", true)}`.matchAll(
        /```ui\n([\s\S]*?)\n```/g,
      ),
    ].map((match) => match[1]);
    expect(examples[0]).toContain('Card("Window"');
    expect(examples.length).toBeGreaterThan(3);
    for (const example of examples) {
      const compiled = compile(example);
      expect(formatDiagnostics(compiled.diagnostics), example).toBe("");
      const program = compiled.program!;
      // Example paths are illustrative: each Load reads as an empty report.
      const data = new Map<string, LoadedData>(
        collectLoads(program).map((request) => [dataKey(request), { ok: true, value: [] }]),
      );
      const { diagnostics } = evaluate(program, initialState(program, data), data);
      expect(diagnostics, example).toEqual([]);
    }
  });
});
