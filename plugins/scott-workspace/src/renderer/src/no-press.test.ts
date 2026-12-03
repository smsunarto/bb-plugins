// A press paints nothing, and a hover that paints waits for a hovering pointer: a phone's tap leaves :hover on the
// control it hit, so an ungated hover fill shows under the finger. scripts/port-css.ts generates these sheets.
import { readFileSync } from "node:fs";
import { parse, type AtRule, type Rule } from "postcss";
import { describe, expect, it } from "vitest";

const SHEETS = [
  "styles.css",
  "TaskPage.css",
  "subtasks.css",
  "Prose.css",
  "layers/QuickAdd.css",
  "layers/Tags.css",
];
const PAINT =
  /^(?:background(?:-color|-image)?|color|box-shadow|border(?:-[a-z]+)*-color|outline-color|filter|text-decoration(?:-color)?|transform|scale)$/;

function rules(file: string): Rule[] {
  const found: Rule[] = [];
  parse(readFileSync(new URL(file, import.meta.url), "utf8")).walkRules((rule) => {
    found.push(rule);
  });
  return found;
}

const paints = (rule: Rule) => rule.some((n) => n.type === "decl" && PAINT.test(n.prop));

function hoverGated(rule: Rule): boolean {
  for (let p = rule.parent; p && p.type !== "root"; p = p.parent)
    if (p.type === "atrule" && (p as AtRule).params.replace(/\s+/g, "") === "(hover:hover)")
      return true;
  return false;
}

describe.each(SHEETS)("%s", (file) => {
  it("paints nothing on :active (a drag keeps its grab cursor)", () => {
    const pressed = rules(file).filter((rule) => rule.selector.includes(":active") && paints(rule));
    expect(pressed.map((rule) => rule.selector)).toEqual([]);
  });

  it("gates every hover that paints or moves behind (hover: hover)", () => {
    const loose = rules(file).filter(
      (rule) => rule.selector.includes(":hover") && paints(rule) && !hoverGated(rule),
    );
    expect(loose.map((rule) => rule.selector)).toEqual([]);
  });
});
