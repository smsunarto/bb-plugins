/**
 * bb Monokai draws every border utility as a hairline with rules one type
 * heavier than a utility (`:where(.dark) .border-b:not(z)`), so they win in any
 * stylesheet load order. A breakpoint, container, or pointer variant weighs as
 * much as a plain utility, so `border-b @3xl:border-b-0` keeps its border under
 * Monokai unless the theme restates that variant in its own query. A pseudo-class
 * or arbitrary selector variant adds weight and needs nothing.
 *
 * This finds every such variant the workspace's plugins and packages use and
 * fails until bb-monokai.css restates it (see its "Hairline edges" section).
 */
import { describe, expect, test } from "vite-plus/test";
import { globSync, readFileSync } from "node:fs";

const theme = readFileSync("plugins/monokai/themes/bb-monokai.css", "utf8");

// Variants that only add an @media or @container condition, which adds no weight.
const CONDITION =
  String.raw`(?:(?:max-|min-)?(?:sm|md|lg|xl|[2-7]xl)|(?:max|min)-\[[^\]\s]+\]|` +
  String.raw`@(?:max-|min-)?(?:\[[^\]\s]+\]|[0-9]?[a-z]+)(?:\/[a-z0-9-]+)?|` +
  String.raw`(?:any-)?pointer-(?:coarse|fine|none)|portrait|landscape|print|motion-(?:safe|reduce))`;
const UTILITY = new RegExp(
  String.raw`(?<![\w:\-\]/@])((?:${CONDITION}:)+border(?:-[xytrblse])?(?:-0|-2)?)(?![\w\-\[])`,
  "g",
);

function cssClass(name: string): string {
  return `.${name.replace(/[^a-zA-Z0-9_-]/g, (character) => `\\${character}`)}`;
}

function conditionalBorderUtilities(): Map<string, string> {
  const found = new Map<string, string>();
  for (const file of globSync("{plugins,packages}/*/**/*.{ts,tsx}", {
    exclude: ["**/node_modules/**", "**/dist/**"],
  })) {
    if (/(^|\/)(node_modules|dist)\//.test(file) || file.endsWith(".test.ts")) continue;
    for (const match of readFileSync(file, "utf8").matchAll(UTILITY)) {
      if (!found.has(match[1]!)) found.set(match[1]!, file);
    }
  }
  return found;
}

describe("Monokai hairline variants", () => {
  test("finds the variants that weigh as much as a utility, and only those", () => {
    const sample = [
      "border-b @3xl:border-b-0",
      "max-md:pointer-coarse:border-b-0",
      "@min-[28rem]/plugin-detail:border-b-0",
      "first:border-t-0 [&_td]:border-0 group-hover:border-b",
    ].join(" ");
    expect([...sample.matchAll(UTILITY)].map((match) => match[1])).toEqual([
      "@3xl:border-b-0",
      "max-md:pointer-coarse:border-b-0",
      "@min-[28rem]/plugin-detail:border-b-0",
    ]);
  });

  test("bb-monokai.css restates every one the workspace uses", () => {
    const missing = [...conditionalBorderUtilities()]
      .filter(([name]) => !theme.includes(cssClass(name)))
      .map(([name, file]) => `${name} (${file})`);
    if (missing.length > 0) {
      throw new Error(
        `bb-monokai.css does not restate ${missing.join(", ")}. In its "Hairline edges" section, ` +
          "add the rule inside the variant's own @media or @container query, shaped like " +
          String.raw`":where(.dark) .\@2xl\:border-t:not(z) { border-top-width: var(--hairline-width); }"` +
          ", or, for a -0 or -2 width, like the @2xl:border-l-0 rule beside it.",
      );
    }
  });
});
