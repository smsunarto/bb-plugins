// @vitest-environment jsdom
// The touch-sized action row is CSS in app.css. jsdom does no layout, so this reads the
// parsed rules for touch screens; the measured widths are in the browser evidence.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

function coarseRules(): CSSStyleRule[] {
  const style = document.createElement("style");
  style.textContent = readFileSync(join(__dirname, "../app.css"), "utf8");
  document.head.append(style);
  const out: CSSStyleRule[] = [];
  for (const rule of style.sheet!.cssRules) {
    if (rule instanceof CSSMediaRule && rule.media.mediaText === "(pointer: coarse)") {
      for (const inner of rule.cssRules) if (inner instanceof CSSStyleRule) out.push(inner);
    }
  }
  style.remove();
  return out;
}

function topLevelRules(): CSSStyleRule[] {
  const style = document.createElement("style");
  style.textContent = readFileSync(join(__dirname, "../app.css"), "utf8");
  document.head.append(style);
  const out: CSSStyleRule[] = [];
  for (const rule of style.sheet!.cssRules) {
    if (rule instanceof CSSStyleRule) out.push(rule);
  }
  style.remove();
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
    expect(declared(model, "flex-shrink")).toBe("1");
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

  it("keeps the fine-pointer action row single-line while the accept control shows", () => {
    const rules = topLevelRules();
    expect(
      declaredIn(
        rules,
        ["[data-promptbox-action-row]:has([data-prompt-suggestion-accept])"],
        "flex-wrap",
      ),
    ).toBe("nowrap");
    expect(
      declaredIn(
        rules,
        [
          "[data-promptbox-action-row]:has([data-prompt-suggestion-accept])",
          "[data-promptbox-expanded-only][data-promptbox-standard-actions]",
        ],
        "flex-wrap",
      ),
    ).toBe("nowrap");
    expect(
      declaredIn(
        rules,
        [
          "[data-promptbox-action-row]:has([data-prompt-suggestion-accept])",
          "button[data-t3-model-picker-trigger]",
        ],
        "min-width",
      ),
    ).toBe("48px");
    expect(declaredIn(rules, ["[data-prompt-suggestion-accept]"], "height")).toBe("28px");
  });
});
