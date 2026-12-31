import { describe, expect, test } from "vite-plus/test";
import { compose, MAX_INSTRUCTIONS_LENGTH, overflowingProviders, type Rule } from "./rules.ts";

const rule = (instructions: string, providers: string[] = [], enabled = true): Rule => ({
  id: `rule_${providers.join("_")}_${instructions.length}`,
  name: "",
  enabled,
  instructions,
  when: { hosts: [], providers, models: [], projects: [] },
});

describe("overflowingProviders", () => {
  test("matches composed lengths at the limit, even with repeated provider ids", () => {
    const rules = [
      rule("  a  ", ["codex", "claude-code", "codex"]),
      rule("b".repeat(MAX_INSTRUCTIONS_LENGTH - 3)),
      rule(" c ", ["claude-code"]),
    ];
    const composedLength = (id: string) =>
      compose(rules, { host: null, provider: { id, model: "any" }, project: { id: "p" } })
        ?.length ?? 0;
    expect(composedLength("codex")).toBe(MAX_INSTRUCTIONS_LENGTH);
    expect(composedLength("claude-code")).toBe(MAX_INSTRUCTIONS_LENGTH + 3);
    expect(overflowingProviders(rules)).toEqual([
      { provider: "claude-code", characters: composedLength("claude-code") },
    ]);
  });
  test("adds unscoped rules to each provider's own rules", () => {
    const shared = rule("s".repeat(16000));
    expect(
      overflowingProviders([
        shared,
        rule("c".repeat(16800), ["codex"]),
        rule("x".repeat(100), ["claude-code"]),
      ]),
    ).toEqual([{ provider: "codex", characters: 16000 + 2 + 16800 }]);
  });
  test("reports every provider once when unscoped rules alone overflow", () => {
    expect(
      overflowingProviders([rule("a".repeat(24000)), rule("b".repeat(9600)), rule("c", ["codex"])]),
    ).toEqual([{ provider: null, characters: 33602 }]);
  });
  test("ignores disabled and blank rules", () => {
    expect(
      overflowingProviders([
        rule("a".repeat(32000)),
        rule("b".repeat(32000), [], false),
        rule("   "),
      ]),
    ).toEqual([]);
  });
});
