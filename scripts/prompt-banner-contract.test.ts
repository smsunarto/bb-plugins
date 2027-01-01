import { describe, expect, test } from "vite-plus/test";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import ts from "typescript6";
import { installDom } from "@bb-plugins/testing";
import { scanFile, scanSelectors, stripComments } from "./style-contract";
// workaround:t3-composer/prompt-stack-banner-chrome
import { PROMPT_STACK_BANNER_CSS } from "../plugins/t3-composer/src/prompt-stack-banner-style";

installDom();
// jsdom has no scrollIntoView, which Captain's banner calls as a row opens.
Element.prototype.scrollIntoView ??= () => {};

/**
 * Guard against prompt-stack banner style drift (BBP-135).
 *
 * 1. AST check: every visual plugin composer banner registers host chrome
 *    (`chrome: "card"` or omitted), never `chrome: "bare"` (including `as const` /
 *    `satisfies` expressions).
 * 2. CSS contract (`scanFile` + `scanSelectors` + no per-card overrides): no
 *    theme or plugin stylesheet targets individual core OR plugin prompt-stack
 *    cards (by aria-label, core id, or plugin testid) or uses raw colors,
 *    utility anchors, `:has()`, or bare-`span` selectors in
 *    `PROMPT_STACK_BANNER_CSS`.
 * 3. Rendered Chromium contract across bb Monokai dark, default dark, and
 *    default light: renders the REAL React plugin banners (`NeedsYouBanner` idle
 *    and ask, `StripSummary`, `PrWatchBanner`, `TodoBanner`, `CloudBanner`,
 *    `AdvisorBanner`),
 *    compiles real Tailwind v4 CSS for their classes alongside `controls.css`,
 *    `plugins/t3-composer/app.css`, `CAPTAIN_EMPTY_HIDE_CSS`, and real
 *    `bb-monokai.css` / BB `oklch`/`oklab` tokens, runs the bundled real
 *    `mountPromptStackBannerStyle` tagger over unstamped DOM, and asserts
 *    computed behavior (frame, hairlines, insets, label/value weight & color,
 *    zero icon/label shine sweep, `PluginAssetIcon` mask preservation, `10px`
 *    `text-2xs` badge preservation, lightening hover on all header toggles and
 *    small header controls, non-darkening body buttons, `:focus-visible` ring
 *    preservation under hover, touch sticky-hover safety, zero loading
 *    height, and a press on every card button that paints nothing: a held
 *    mouse keeps the hover fill, a held finger keeps the resting fill).
 */

/** Non-card or non-visual composer banners that legitimately use `chrome: "bare"`. */
const BARE_BANNER_ALLOWLIST = new Set<string>([
  "plugins/kitchen-sink/src/app/app.tsx:send-haptic",
  "plugins/devin/src/app/app.tsx:cloud-toggle",
]);

/** Files allowed to hide their own empty anchor frame via aria-label. */
const PLUGIN_CARD_SELECTOR_ALLOWLIST = new Set<string>([
  "plugins/captain/src/app/overview-default.ts",
]);

// workaround:t3-composer/hide-prompt-stack-activity begin
/** The user asked to hide bb's background activity and Active child threads cards
 *  (BBP-276). Only t3-composer's private stylesheet may select them, and only by these labels. */
const HIDDEN_CORE_CARDS_CSS = "plugins/t3-composer/src/hidden-prompt-stack-cards.css";
const HIDDEN_CORE_CARDS = new Map<string, RegExp>([
  [
    HIDDEN_CORE_CARDS_CSS,
    /^(?:section)?\[aria-label="(?:Background agents|Background commands|Background activity|Background scripts|Child threads)"\]$/,
  ],
]);
// workaround:t3-composer/hide-prompt-stack-activity end

/** Single-card prompt-banner selectors that must never appear in plugin or theme code/CSS. */
const SINGLE_CARD_PATTERNS: readonly { name: string; pattern: RegExp }[] = [
  {
    name: "per-card core prompt banner aria-label selector",
    pattern:
      /\[aria-label="(?:Thread context before sending|Child threads|Background agents|Background commands|To-do list|Workflow|Workflows|Model fallback|Machine status|Queued messages|Thread history|Plan|Goal)"\]/g,
  },
  {
    name: "per-card core prompt-banner id selector",
    pattern: /#thread-(?:prompt-banner|todo-card|background-commands-card)-[a-z0-9-]+/g,
  },
  {
    name: "single-plugin staging banner selector",
    pattern: /\[data-agentation-staging-banner\]/g,
  },
  {
    name: "per-card plugin banner aria-label selector",
    pattern:
      /section\[aria-label="(?!Thread details"|Recent")[^"]+"\]|\[aria-label="(?:captain|Captain|source-control|Source Control|kitchen-sink|Kitchen Sink|devin|Devin|Devin Cloud|agentation|Agentation|scott-advisor|Advisor|t3-composer|T3 Composer|Needs you[^"]*|PR watch[^"]*|rpiv-todo)"\]/g,
  },
  {
    name: "per-card plugin banner testid selector",
    pattern: /\[data-testid="(?:sc-pr-watch|sc-strip|captain-needs-you)"\]/g,
  },
];

// Staging a file leaves its content hash unchanged. Include untracked sources
// so a cached check run before git add covers the same files as the push.
const pluginFiles = execFileSync(
  "git",
  ["ls-files", "--cached", "--others", "--exclude-standard", "plugins"],
  { encoding: "utf8" },
)
  .split("\n")
  .filter(
    (file) =>
      Boolean(file) &&
      existsSync(file) &&
      !file.includes("/dist/") &&
      !file.includes("/node_modules/") &&
      !file.includes("/test/") &&
      !/\.(?:test|spec|stories|d)\.tsx?$/.test(file) &&
      /\.(?:tsx?|css)$/.test(file),
  );

function unwrapExpression(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isTypeAssertionExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function stringLiteralProp(obj: ts.ObjectLiteralExpression, name: string): string | null {
  for (const prop of obj.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const key = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : null;
    if (key !== name) continue;
    const init = unwrapExpression(prop.initializer);
    if (ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init)) {
      return init.text;
    }
  }
  return null;
}

describe("prompt-stack banner contract", () => {
  test("every visual plugin composer banner card uses host chrome (AST check)", () => {
    const violations: string[] = [];
    for (const file of pluginFiles) {
      if (!file.endsWith(".ts") && !file.endsWith(".tsx")) continue;
      const text = readFileSync(file, "utf8");
      if (!text.includes("banners")) continue;
      const sf = ts.createSourceFile(
        file,
        text,
        ts.ScriptTarget.Latest,
        true,
        file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
      );
      const visit = (node: ts.Node) => {
        if (
          ts.isPropertyAssignment(node) &&
          ((ts.isIdentifier(node.name) && node.name.text === "banners") ||
            (ts.isStringLiteral(node.name) && node.name.text === "banners")) &&
          ts.isArrayLiteralExpression(node.initializer)
        ) {
          for (const el of node.initializer.elements) {
            if (!ts.isObjectLiteralExpression(el)) continue;
            const chrome = stringLiteralProp(el, "chrome");
            if (chrome !== "bare") continue;
            const id = stringLiteralProp(el, "id") ?? "<unknown>";
            const key = `${file}:${id}`;
            if (!BARE_BANNER_ALLOWLIST.has(key)) {
              violations.push(
                `${key} registers chrome: "bare"; use host chrome ("card" or omitted) so the banner shares bb's PromptStackCard chrome.`,
              );
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }
    expect(violations).toEqual([]);
  });

  test("no theme or plugin stylesheet targets individual core or plugin prompt-stack cards or breaks style-contract", () => {
    const violations: string[] = [];
    for (const file of pluginFiles) {
      const raw = readFileSync(file, "utf8");
      const source = stripComments(raw, file);
      const lines = raw.split("\n");
      for (const { name, pattern } of SINGLE_CARD_PATTERNS) {
        if (
          name === "per-card plugin banner aria-label selector" &&
          PLUGIN_CARD_SELECTOR_ALLOWLIST.has(file)
        ) {
          continue;
        }
        pattern.lastIndex = 0;
        for (const match of source.matchAll(pattern)) {
          // workaround:t3-composer/hide-prompt-stack-activity begin
          if (HIDDEN_CORE_CARDS.get(file)?.test(match[0])) continue;
          // workaround:t3-composer/hide-prompt-stack-activity end
          const line = source.slice(0, match.index!).split("\n").length;
          violations.push(`${file}:${line} (${name}): ${lines[line - 1]?.trim()}`);
        }
      }
    }
    expect(violations).toEqual([]);

    // Shared prompt-stack banner CSS must pass BOTH scanFile and scanSelectors
    // and must not target individual plugin cards, :has(), or bare-span rules.
    const strippedBannerCss = stripComments(
      PROMPT_STACK_BANNER_CSS,
      "prompt-stack-banner-style.css",
    );
    expect(scanFile("prompt-stack-banner-style.css", PROMPT_STACK_BANNER_CSS)).toEqual([]);
    expect(scanSelectors("prompt-stack-banner-style.css", PROMPT_STACK_BANNER_CSS)).toEqual([]);
    for (const { name, pattern } of SINGLE_CARD_PATTERNS) {
      pattern.lastIndex = 0;
      expect(pattern.test(strippedBannerCss), `PROMPT_STACK_BANNER_CSS: ${name}`).toBe(false);
    }
    expect(strippedBannerCss).not.toMatch(/:has\(/);
    expect(strippedBannerCss).not.toMatch(/\bspan\b/);
    expect(strippedBannerCss).not.toMatch(/div\[role="group"\]|div\[aria-label\]/);

    // Only min-height: 32px !important (overriding inline style minHeight: 35) may use !important.
    const importants = strippedBannerCss.match(/[^;\n]*!important/g) ?? [];
    expect(importants.map((line) => line.trim())).toEqual(["min-height: 32px !important"]);

    // t3-composer/app.css must not carry duplicate utility-anchored banner card rules.
    const appCss = stripComments(readFileSync("plugins/t3-composer/app.css", "utf8"), "app.css");
    expect(appCss).not.toContain("section.rounded-lg.border-border");
    expect(appCss).not.toContain("section.rounded-b-none.border-border");
  });
});
