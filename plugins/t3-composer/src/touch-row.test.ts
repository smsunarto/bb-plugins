// @vitest-environment jsdom
// The touch-sized action row is CSS in app.css. jsdom does no layout, so this reads the
// parsed rules for touch screens; the measured widths are in the browser evidence.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/** A style rule and the at-rule preludes around it, outermost first, such as
 * `["@media (pointer: coarse)", "@container t3-composer (max-width: 340px)"]`. */
interface ScopedRule {
  readonly rule: CSSStyleRule;
  readonly scope: readonly string[];
}

let parsed: ScopedRule[] | undefined;

/** Every style rule in app.css, however deeply its grouping rules nest. */
function allRules(): ScopedRule[] {
  if (parsed) return parsed;
  const style = document.createElement("style");
  style.textContent = readFileSync(join(__dirname, "../app.css"), "utf8");
  document.head.append(style);
  const out: ScopedRule[] = [];
  const walk = (rules: CSSRuleList, scope: readonly string[]) => {
    for (const rule of rules) {
      if (rule instanceof CSSStyleRule) out.push({ rule, scope });
      // @media, @container, @supports and @layer blocks all hold `cssRules`.
      else if ("cssRules" in rule) {
        const prelude = rule.cssText.slice(0, rule.cssText.indexOf("{")).trim();
        walk((rule as CSSGroupingRule).cssRules, [...scope, prelude]);
      }
    }
  };
  walk(style.sheet!.cssRules, []);
  style.remove();
  parsed = out;
  return out;
}

/** The style rules whose at-rule scope is exactly `scope`. */
function rulesIn(...scope: string[]): CSSStyleRule[] {
  return allRules()
    .filter((entry) => entry.scope.join("\n") === scope.join("\n"))
    .map((entry) => entry.rule);
}

const COARSE = "@media (pointer: coarse)";
const coarseRules = () => rulesIn(COARSE);
const containerRules = (condition: string) => rulesIn(`@container ${condition}`);
const topLevelRules = () => rulesIn();

const normalize = (text: string) => text.replace(/\s+/g, " ").trim();

/** A selector list's members, split at its top-level commas only. */
function selectorMembers(selectorText: string): string[] {
  const members: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < selectorText.length; i++) {
    const char = selectorText[i];
    if (char === "(" || char === "[") depth++;
    else if (char === ")" || char === "]") depth--;
    else if (char === "," && depth === 0) {
      members.push(normalize(selectorText.slice(start, i)));
      start = i + 1;
    }
  }
  members.push(normalize(selectorText.slice(start)));
  return members;
}

/** The arguments of each `:has(…)` in `selector`, nested ones included. */
function hasArguments(selector: string): string[] {
  const out: string[] = [];
  for (let at = selector.indexOf(":has("); at !== -1; at = selector.indexOf(":has(", at + 1)) {
    let depth = 1;
    let i = at + ":has(".length;
    for (; i < selector.length && depth > 0; i++) {
      if (selector[i] === "(") depth++;
      else if (selector[i] === ")") depth--;
    }
    out.push(selector.slice(at + ":has(".length, i - 1));
  }
  return out;
}

function declaredIn(rules: CSSStyleRule[], selectors: string[], property: string): string {
  const matching = rules.filter(
    (rule) =>
      selectors.every((selector) => rule.selectorText.includes(selector)) &&
      rule.style.getPropertyValue(property) !== "",
  );
  return matching.at(-1)?.style.getPropertyValue(property) ?? "";
}

/** The value the last rule with `selector` as one member of its selector list declares. */
function declaredExactly(rules: CSSStyleRule[], selector: string, property: string): string {
  const matching = rules.filter(
    (rule) =>
      selectorMembers(rule.selectorText).includes(normalize(selector)) &&
      rule.style.getPropertyValue(property) !== "",
  );
  return matching.at(-1)?.style.getPropertyValue(property) ?? "";
}

/** The value the last touch-screen rule naming every `selectors` declares for `property`. */
function declared(selectors: string[], property: string): string {
  return declaredIn(coarseRules(), selectors, property);
}

const ICONS = [
  "[data-t3-composer-actions-menu]",
  "[data-t3-composer-voice]",
  "[data-promptbox-submit-action]",
];
const PILLS = ["[data-t3-composer-controls] button", "[data-t3-permission] button"];

describe("the action row on touch screens", () => {
  it("gives +, the microphone and Send a 44 by 48 target around a 40px circle", () => {
    expect(declared(ICONS, "height")).toBe("48px");
    expect(declared(ICONS, "width")).toBe("44px");
    expect(declared(ICONS, "min-width")).toBe("44px");
    expect(declared(ICONS, "flex-shrink")).toBe("0");
    // 4px top and bottom, 2px sides: a 40px square to paint.
    expect(declared(ICONS, "border-top")).toBe("4px solid transparent");
    expect(declared(ICONS, "border-left")).toBe("2px solid transparent");
    expect(declared(ICONS, "background-clip")).toBe("padding-box");
  });

  it("bounds the model, effort and permission pills", () => {
    expect(declared(PILLS, "height")).toBe("48px");
    expect(declared(PILLS, "min-width")).toBe("44px");
    expect(declared(PILLS, "max-width")).toBe("128px");
    expect(declared(PILLS, "flex-shrink")).toBe("0");
    const model = ["button[data-t3-model-picker-trigger]"];
    expect(declared(model, "min-width")).toBe("64px");
    expect(declared(model, "max-width")).toBe("200px");
  });

  it("truncates the effort word only after the model name reaches its floor", () => {
    const controls = "[data-t3-composer][data-promptbox] [data-t3-composer-controls]";
    const rules = topLevelRules();
    // A factor below 1 would apply only that share of the overflow to effort, so it would
    // still overlap the permission pill.
    expect(
      declaredExactly(rules, `${controls} button[data-t3-model-picker-trigger]`, "flex-shrink"),
    ).toBe("100000");
    expect(
      declaredExactly(rules, `${controls} button[data-t3-traits-trigger]`, "flex-shrink"),
    ).toBe("1");
    // Fine pointers floor it at the glyph-only pill's own 28px; touch keeps its 44px target.
    expect(declaredExactly(rules, `${controls} button[data-t3-traits-trigger]`, "min-width")).toBe(
      "28px",
    );
    expect(
      declaredExactly(coarseRules(), `${controls} button[data-t3-traits-trigger]`, "min-width"),
    ).toBe("44px");
    // No touch rule outranks either factor.
    expect(declared(["button[data-t3-model-picker-trigger]"], "flex-shrink")).toBe("");
    expect(declared(["button[data-t3-traits-trigger]"], "flex-shrink")).toBe("");
  });

  it("keeps the row on one line", () => {
    expect(declared(["[data-t3-composer-controls]"], "flex-wrap")).toBe("nowrap");
  });

  it("gives the prompt-suggestion Use button a 44x48+ target matching the touch row height", () => {
    const accept = ["[data-prompt-suggestion-accept]"];
    const pill = ["[data-prompt-suggestion-accept-pill]"];
    expect(declared(accept, "height")).toBe("48px");
    expect(declared(accept, "min-width")).toBe("44px");
    expect(declared(pill, "height")).toBe("40px");
  });

  it("keeps the fine-pointer action row single-line exactly where the Tab hint shows", () => {
    const tab =
      '[data-t3-composer][data-promptbox] [data-promptbox-action-row][data-prompt-suggestion-offered="tab"]';
    const plainRow = `${tab}:not( :has([data-t3-traits-trigger] > :is([data-t3-traits-speed], [data-t3-traits-agent-switch])) )`;
    // Above 340px for rows without effort glyphs, above 376px for every row: the inverse
    // of where the hint hides (next test), so a hidden hint leaves the row as it was.
    for (const [condition, row] of [
      ["t3-composer (width > 340px)", plainRow],
      ["t3-composer (width > 376px)", tab],
    ] as const) {
      const rules = containerRules(condition);
      expect(declaredExactly(rules, row, "flex-wrap")).toBe("nowrap");
      expect(
        declaredExactly(
          rules,
          `${row} > [data-promptbox-expanded-only][data-promptbox-standard-actions]`,
          "flex-wrap",
        ),
      ).toBe("nowrap");
      expect(
        declaredExactly(
          rules,
          `${row} [data-t3-composer-controls] button[data-t3-model-picker-trigger]`,
          "min-width",
        ),
      ).toBe("48px");
    }
    expect(
      declaredExactly(
        topLevelRules(),
        "[data-t3-composer][data-promptbox] [data-prompt-suggestion-accept]",
        "height",
      ),
    ).toBe("28px");
  });

  it("hides the Tab hint, rather than reflowing the row, in composers too narrow for one line", () => {
    const hint = '[data-t3-composer][data-promptbox] [data-prompt-suggestion-accept="tab"]';
    // The hint hides exactly where the one-line rules stop, so no width gets both or neither.
    expect(declaredExactly(containerRules("t3-composer (max-width: 340px)"), hint, "display")).toBe(
      "none",
    );
    // Fast and Daybreak glyphs widen the effort pill, so the hint gives way sooner beside them.
    expect(
      declaredExactly(
        containerRules("t3-composer (max-width: 376px)"),
        '[data-t3-composer][data-promptbox] [data-promptbox-action-row]:has( [data-t3-traits-trigger] > :is([data-t3-traits-speed], [data-t3-traits-agent-switch]) ) [data-prompt-suggestion-accept="tab"]',
        "display",
      ),
    ).toBe("none");
  });

  it("narrows touch screens' Use button on the narrowest phones instead of hiding it", () => {
    expect(
      declaredExactly(
        rulesIn(COARSE, "@container t3-composer (max-width: 340px)"),
        '[data-t3-composer][data-promptbox] [data-prompt-suggestion-accept="tap"] [data-prompt-suggestion-accept-pill]',
        "padding",
      ),
    ).toBe("0 6px");
    expect(
      allRules().some(
        ({ rule }) =>
          rule.selectorText.includes('[data-prompt-suggestion-accept="tap"]') &&
          rule.style.getPropertyValue("display") === "none",
      ),
    ).toBe(false);
  });

  it("leaves touch screens' 64px model floor and Use button to the coarse rules", () => {
    const model =
      "[data-t3-composer][data-promptbox] [data-t3-composer-controls] button[data-t3-model-picker-trigger]";
    expect(declaredExactly(coarseRules(), model, "min-width")).toBe("64px");
    // The walk reaches rules nested in a grouping rule inside another.
    expect(
      declaredExactly(
        rulesIn(COARSE, "@container t3-composer (max-width: 340px)"),
        model,
        "min-width",
      ),
    ).toBe("48px");

    // Every rule keyed on an offered suggestion, at any depth, is for fine pointers only:
    // touch rows are marked "tap", and only the Tab hint is marked "tab".
    const keyed = allRules().flatMap(({ rule }) =>
      selectorMembers(rule.selectorText).filter(
        (member) =>
          member.includes("data-prompt-suggestion-offered") ||
          hasArguments(member).some((argument) =>
            argument.includes("data-prompt-suggestion-accept"),
          ),
      ),
    );
    expect(keyed.length).toBeGreaterThan(0);
    for (const member of keyed) {
      expect(member).not.toMatch(/\[data-prompt-suggestion-offered(?!="tab"\])/);
      for (const argument of hasArguments(member)) {
        expect(argument).not.toMatch(/\[data-prompt-suggestion-accept(?!="tab"\])/);
      }
    }
  });
});
