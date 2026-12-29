import { FRAME_BORDER_CSS } from "../app/frame-border.ts";
import { SEARCH_FIELDS_CSS } from "../app/search-fields.ts";
import { NEW_TAB_LAUNCHER_CSS } from "../app/new-tab-launcher.ts";
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Page } from "playwright-core";
import {
  type CodeThemeRuleFile,
  codeThemeRulesPath,
  readCodeThemeRules,
} from "../scripts/code-theme-rules";
import { auditTheme, renderCodeTheme, renderTheme, roleValues } from "../scripts/generate-theme";
import { workspacePlugins } from "../../../scripts/plugin-package";
import { convertRules } from "../scripts/sync-code-theme";

const themePath = fileURLToPath(new URL("../themes/bb-monokai.css", import.meta.url));
const codeThemePath = fileURLToPath(new URL("../themes/bb-monokai-code.json", import.meta.url));
const theme = await readFile(themePath, "utf8");
const codeTheme = await readFile(codeThemePath, "utf8");
const codeThemeRules = readCodeThemeRules().rules;
const diffHeaderCss = await readFile(new URL("../app/diff-header.css", import.meta.url), "utf8");

// Each style rule with the at-rule preludes around it, outermost first. The
// theme has no braces inside strings, so brace depth is the nesting.
function styleRules(css: string): Array<{ selector: string; atRules: string[]; body: string }> {
  const rules: Array<{ selector: string; atRules: string[]; body: string }> = [];
  const open: string[] = [];
  for (const [, text = "", brace] of css
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .matchAll(/([^{}]*)([{}])/g)) {
    if (brace === "{") {
      open.push(text.trim().replace(/\s+/g, " "));
      continue;
    }
    const selector = open.pop() ?? "";
    if (!selector.startsWith("@")) rules.push({ selector, atRules: [...open], body: text });
  }
  return rules;
}

async function inChromium<T>(body: string, read: (page: Page) => Promise<T>): Promise<T> {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent(
      `<!doctype html><html class="dark"><style>${theme}</style><body>${body}</body></html>`,
    );
    return await read(page);
  } finally {
    await browser.close();
  }
}

// bb marks each plugin's DOM with the id it derives from the package name.
const workspace = workspacePlugins(fileURLToPath(new URL("../../..", import.meta.url)));

describe("bb Monokai stylesheet guardrails", () => {
  test("the shipped CSS tokens are generated from the code-owned roles", () => {
    expect(theme).toBe(renderTheme(theme));
  });

  test("never uses bare [aria-invalid] or [data-invalid] presence selectors", () => {
    // Valid fields render aria-invalid="false", so a bare presence selector would paint them red.
    expect(theme.replace(/\/\*[\s\S]*?\*\//g, "")).not.toMatch(/\[(?:aria|data)-invalid\]/);
  });

  test("lifts a hovered desktop Send segment to compact Send's 20% hover", () => {
    const alpha = (hex: string) => Number.parseInt(hex.slice(7, 9), 16) / 255;
    // bb's segment hover is `!bg-background/15` over the wrapper's fill.
    const lift = 0.15 * alpha(roleValues["layer.sendSegmentLift"]);
    const hovered = 1 - (1 - alpha(roleValues["layer.selected"])) * (1 - lift);
    expect(hovered).toBeCloseTo(alpha(roleValues["layer.active"]), 2);
  });

  test("limits only inline-vis frames to assistant prose width", () => {
    const fork = workspace.find((plugin) => plugin.directory === "t3-inline-vis");
    const overrides = styleRules(theme).filter((rule) =>
      rule.body.includes("--md-wide-block-max:"),
    );
    expect(overrides.map((rule) => rule.selector)).toEqual([
      `.dark [data-message-column="assistant"] :is([data-bb-plugin="inline-vis"], [data-bb-plugin="${fork?.id}"]) > [data-wide-block="fill"]`,
    ]);
    expect(overrides[0]?.body).toContain("--md-wide-block-max: 100% !important");
  });

  test("names no plugin id that this repo has renamed or removed", () => {
    const bundledWithBb = ["inline-vis"];
    const known = new Set([...bundledWithBb, ...workspace.map((plugin) => plugin.id)]);
    const named = [...theme.matchAll(/\[data-bb-plugin="([^"]+)"\]/g)].map(([, id = ""]) => id);
    expect(named.length).toBeGreaterThan(0);
    expect(named.filter((id) => !known.has(id))).toEqual([]);
  });

  /* workaround:monokai/lazy-work-image begin */
  test("reserves space for lazy work previews without resizing other zoom images", () => {
    const previews = styleRules(theme).filter(
      ({ selector, body }) => selector.includes("img") && body.includes("aspect-ratio:"),
    );
    expect(previews.map(({ selector }) => selector)).toEqual([
      '.dark button[aria-label^="Open image preview: "] > img[loading="lazy"]:not([width])',
    ]);
    expect(previews[0]?.body).toContain("aspect-ratio: 3 / 2");
  });

  test("frames a work image only where bb gives it no size", async () => {
    const pictures = [
      [100, 200],
      [150, 150],
      [300, 100],
    ] as const;
    // ImageWorkRowBody's <img> attributes: bb 0.52.0 always sends `lazy` alone;
    // 0.52.1 sends `eager`, then `lazy` with the size once the image has loaded.
    const states = {
      "0.52.0": () => 'loading="lazy"',
      "0.52.1 unsized": () => 'loading="eager"',
      "0.52.1 loaded": (width: number, height: number) =>
        `loading="lazy" width="${width}" height="${height}"`,
    };
    const rows = Object.entries(states).flatMap(([state, attributes]) =>
      pictures.map(([width, height]) => {
        const svg = `<svg xmlns='http://www.w3.org/2000/svg' width='${width}' height='${height}'/>`;
        return `<button aria-label="Open image preview: a.png"><img data-state="${state}" src="data:image/svg+xml,${encodeURIComponent(svg)}" ${attributes(width, height)}></button>`;
      }),
    );
    const heights = await inChromium(
      `<style>button { display: block; width: 300px; border: 0; padding: 0 }
        img { display: block; width: 100%; height: auto }</style>${rows.join("")}`,
      async (page) => {
        const images = page.locator("img");
        await images.evaluateAll((all) =>
          Promise.all(all.map((image) => (image as HTMLImageElement).decode())),
        );
        return images.evaluateAll((all) =>
          all.map((image) => [
            image.getAttribute("data-state"),
            image.getBoundingClientRect().height,
          ]),
        );
      },
    );
    const ownShapes = [600, 300, 100];
    expect(heights).toEqual([
      ...[200, 200, 200].map((height) => ["0.52.0", height]),
      ...ownShapes.map((height) => ["0.52.1 unsized", height]),
      ...ownShapes.map((height) => ["0.52.1 loaded", height]),
    ]);
  });
  /* workaround:monokai/lazy-work-image end */

  test("draws the same task checkbox in tight and loose lists", async () => {
    const item = (checked: string) => `<input type="checkbox" disabled ${checked}> Task`;
    const list = (wrap: (html: string) => string) =>
      `<ul>${["", "checked"].map((checked) => `<li class="task-list-item">${wrap(item(checked))}</li>`).join("")}</ul>`;
    const boxes = await inChromium(
      `<div data-message-column="assistant" class="group/message"><div data-markdown-preview>
        ${list((html) => html)}${list((html) => `<p>${html}</p>`)}</div></div>`,
      (page) =>
        page.locator("input").evaluateAll((all) =>
          all.map((box) => {
            const { appearance, width, maskImage } = getComputedStyle(box);
            return { appearance, width, maskImage };
          }),
        ),
    );
    const [open, done, looseOpen, looseDone] = boxes;
    expect(open).toMatchObject({ appearance: "none", width: "14px" });
    expect(done?.maskImage).not.toBe(open?.maskImage);
    expect([looseOpen, looseDone]).toEqual([open, done]);
  });

  test("leaves bb's scroll floor container unpadded", () => {
    // bb sizes the timeline's scroll floor to its container's full height, so
    // block padding there adds scroll past the stream and lifts the composer.
    const floorContainer = styleRules(theme).filter(
      (rule) =>
        rule.selector.endsWith(" .thread-scrollbar > div") &&
        /padding(-top|-bottom|-block)?:|border(-top|-bottom|-block)?(-width)?:/.test(rule.body),
    );
    expect(floorContainer).toEqual([]);
  });

  test("draws full-box hairlines as rings WebKit cannot drop at 3x", () => {
    const rules = styleRules(theme);
    // WebKit rounds a one-device-pixel border's outer and inner edges apart, so a
    // side on a half device pixel paints at zero width. Full-box hairlines are
    // inset rings; only boxes a ring cannot replace keep the border width.
    const fullBox = rules.filter((rule) => /^\s*border: var\(--hairline-width\)/m.test(rule.body));
    expect(fullBox.map((rule) => rule.selector).sort()).toEqual([
      ".dark img[data-markdown-image], .dark button.cursor-zoom-in.border", // an img covers an inset ring
    ]);
    expect(theme).not.toMatch(/inset 0 0 0 var\(--hairline-width\)/);
  });

  test("does not override host motion on compact drawers", () => {
    const blocks = Array.from(
      theme
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .matchAll(/([^{}]*\[data-(?:persistent-drawer|vaul)-[^{}]*)\{([^{}]*)\}/g),
      ([, selector = "", body = ""]) => ({ selector: selector.trim(), body }),
    );
    expect(blocks.length).toBeGreaterThan(0);
    expect(
      blocks.filter(
        (block) =>
          /^\s*(transform|transition|max-height|will-change):/m.test(block.body) ||
          (!block.selector.includes("handle") && /^\s*margin/m.test(block.body)),
      ),
    ).toEqual([]);
  });

  test("never paints the halftone and the phone sidebar toggle copy on one pseudo-element host", () => {
    // Both jobs need ::before and ::after. Sharing a host merged their
    // declarations: the toggle wore the dither's masks and the dither vanished.
    const host = (selector: string): string[] =>
      selector
        .split(",")
        .filter((part) => /::(before|after)\s*$/.test(part))
        .map((part) =>
          part
            .replace(/::(before|after)\s*$/, "")
            .replace(/\[data-testid="app-layout-content-shell"\]/g, "[data-app-content-shell]")
            .replace(/\.dark(\[[^\]]+\]|:not\([^)]*\))*/g, "")
            .replace(/\[data-sidebar="inset"\] > /g, "")
            .trim(),
        );
    const rules = styleRules(theme);
    const halftone = new Set(
      rules
        .filter(({ body }) => body.includes("--bb-monokai-halftone"))
        .flatMap((r) => host(r.selector)),
    );
    const toggle = new Set(
      rules
        .filter(({ selector }) => selector.includes('[data-testid="app-layout-content-shell"]::'))
        .flatMap((r) => host(r.selector)),
    );
    expect(halftone.size).toBeGreaterThan(0);
    expect(toggle.size).toBeGreaterThan(0);
    expect([...halftone].filter((h) => toggle.has(h))).toEqual([]);
  });

  test("gates outer sidebar transitions to desktop widths", () => {
    const motion = styleRules(theme).filter(
      ({ selector, body }) =>
        /\b(?:transition|animation)(?:-[\w-]+)?:/.test(body) &&
        (selector.includes('[data-side="left"]') ||
          selector.includes('[id^="thread-detail-timeline-panel"]') ||
          selector.includes('[id^="thread-detail-secondary-panel"]')),
    );
    expect(motion.length).toBeGreaterThan(0);
    for (const rule of motion) expect(rule.atRules[0]).toStartWith("@media (min-width: 768px)");
  });

  test("rejects an unresolved placeholder outside the generated token block", () => {
    expect(() => renderTheme(`${theme}\n.x { color: {{text.foreign}}; }\n`)).toThrow(
      "Theme CSS contains unresolved placeholder(s): {{text.foreign}}",
    );
  });

  test("rejects a rendered hex outside the generated token block", () => {
    expect(() => renderTheme(`${theme}\n.x { color: #181818; }\n`)).toThrow(
      "Theme CSS contains rendered hex(es) outside @monokai-tokens: #181818. Use CSS custom properties from .dark.",
    );
  });

  test("gates every hover fill behind a hover-capable pointer", () => {
    const hoverRules = [theme, diffHeaderCss]
      .flatMap(styleRules)
      .filter((rule) => rule.selector.includes(":hover"));
    expect(hoverRules.length).toBeGreaterThan(0);
    expect(hoverRules.filter((rule) => !rule.atRules.includes("@media (hover: hover)"))).toEqual(
      [],
    );
  });

  test("guards AI Elements thread rules against scope, theme, and selector-cost regressions", () => {
    const rules = styleRules(theme).filter(
      (rule) => !rule.atRules.some((at) => at.startsWith("@keyframes")),
    );
    const traceRules = rules.filter((rule) =>
      /data-monokai-trace-|data-timeline-row-list|group\\\/timeline-row|Scroll to latest event|thread-unread-divider|plan-steps-body/.test(
        rule.selector,
      ),
    );
    expect(traceRules.length).toBeGreaterThan(20);
    // Every individual comma-separated selector in every trace rule must be .dark-scoped,
    // avoid bare tag-bucketed `> div`/`> span`/` pre`, and add zero universal-bucket `*` selectors.
    for (const rule of traceRules) {
      for (const branch of rule.selector.split(",")) {
        const trimmed = branch.trim();
        expect(trimmed).toContain(".dark");
        expect(trimmed).not.toMatch(/\*\s*$/);
      }
      expect(rule.selector).not.toMatch(/>\s*(?:div|span)\s*(?:,|$)/);
      expect(rule.selector).not.toMatch(/\bpre\s*(?:,|$)/);
      // No tool-card inset border rings (normalize multi-line box-shadow).
      // Only the 3x DPR circular ScrollToBottomButton keeps an inset hairline ring.
      const normalizedBody = rule.body.replace(/\s+/g, " ");
      if (!rule.selector.includes('button[aria-label="Scroll to latest event"]')) {
        expect(normalizedBody).not.toContain("box-shadow: inset 0 0 0 var(--hairline-ring-width)");
      }
    }
    // Keep total `*=` substring selectors at or below the pre-BBP-133 baseline
    // (37), plus one: scrollers that draw their own mask keep it.
    const substringCount = (theme.replace(/\/\*[\s\S]*?\*\//g, "").match(/\*=/g) ?? []).length;
    expect(substringCount).toBeLessThanOrEqual(38);
  });
});

describe("bb Monokai contract audit", () => {
  test("the shipped theme follows the shared contract", () => {
    expect(() => auditTheme(theme)).not.toThrow();
  });

  test("rejects flattening an in-flow surface or repainting composer layout", () => {
    expect(() =>
      auditTheme(
        theme.replace(
          "--agent-surface-background: #ebebec0f",
          "--agent-surface-background: #262626",
        ),
      ),
    ).toThrow("--agent-surface-background: expected #ebebec0f");
    expect(() =>
      auditTheme(
        theme.replace(
          "[data-promptbox-editor-scroll] {\n  background-color: transparent",
          "[data-promptbox-editor-scroll] {\n  background-color: var(--agent-surface-background)",
        ),
      ),
    ).toThrow("background-color: expected transparent");
  });

  test("derives occluding fallbacks and keeps sticky headers opaque", () => {
    // 4% and 6% shell ink over the panel, byte-rounded in sRGB.
    expect(theme).toContain("--surface-recessed-solid: #1b1b1c");
    expect(theme).toContain("--surface-raised-solid: #1f1f20");
    expect(() =>
      auditTheme(
        theme.replace(
          "background-color: var(--surface-raised-solid)",
          "background-color: var(--agent-surface-background)",
        ),
      ),
    ).toThrow("background-color: expected var(--surface-raised-solid)");
  });

  test("rejects an off-contract rendered color", () => {
    const changed = theme.replace("--background: #121213", "--background: #123456");
    expect(() => auditTheme(changed)).toThrow("#123456 is off-contract");
  });

  test("rejects a missing token that would leak a bb default", () => {
    const changed = theme.replace("  --trees-status-added-override: #3fa266;\n", "");
    expect(() => auditTheme(changed)).toThrow(
      "--trees-status-added-override: MISSING (bb default leaks in)",
    );
  });

  test("rejects a contract color assigned to the wrong role", () => {
    const changed = theme.replace(
      "--trees-status-modified-override: #f1b467",
      "--trees-status-modified-override: #3fa266",
    );
    expect(() => auditTheme(changed)).toThrow(
      "--trees-status-modified-override: expected #f1b467, got #3fa266",
    );
  });

  test("rejects an attribute selector that changes case", () => {
    // bb labels the button "Stop run". aria-label matching is case-sensitive.
    const changed = theme.replaceAll('aria-label="Stop run"', 'aria-label="stop run"');
    expect(() => auditTheme(changed)).toThrow(
      '.dark [data-promptbox-submit-action][aria-label="Stop run"]: expected one rule, found 0',
    );
  });

  test("rejects an illegible registered foreground/background pair", () => {
    const changed = theme.replace("--primary-foreground: #181818", "--primary-foreground: #e3e3dd");
    expect(() => auditTheme(changed)).toThrow("--primary-foreground on --primary:");
  });

  test("holds machine globes to the 3:1 non-text floor on the sidebar", () => {
    const changed = theme.replace("--machine-1: #2987f8", "--machine-1: #e3e3dd1f");
    expect(() => auditTheme(changed)).toThrow("--machine-1 on --sidebar: 1.28:1 (needs 3.0:1)");
  });
});

describe("bb Monokai selector cost", () => {
  const exception =
    'label:has(> input[aria-label^="Search"]:not([data-bb-control], [data-t3-model-search]))';

  test("ships no :has() selectors outside the direct child search label", () => {
    // Blink re-checks a :has() subject when DOM beneath it changes, so every
    // rule made streamed timeline tokens restyle part of the page. Anchor on a
    // bb hook, or tag the element from a content script that already finds it
    // (app/diff-header.ts, app/terminal-appearance.ts).
    for (const css of [theme.replaceAll(exception, ""), diffHeaderCss])
      expect(css.replace(/\/\*[\s\S]*?\*\//g, "").match(/[^\n]*:has\([^\n]*/g)).toBeNull();
  });

  test("reserves the same direct child search label in both stylesheets", () => {
    expect(FRAME_BORDER_CSS).not.toContain(":has(");
    expect(NEW_TAB_LAUNCHER_CSS).not.toContain(":has(");
    expect(theme).toContain(exception);
    expect(SEARCH_FIELDS_CSS).toContain(exception);
    expect(SEARCH_FIELDS_CSS.replaceAll(exception, "")).not.toContain(":has(");
  });
});

describe("bb Monokai code theme", () => {
  test("the shipped JSON is generated from the vendored rules and the palette", () => {
    expect(codeTheme).toBe(`${JSON.stringify(renderCodeTheme(codeThemeRules), null, 2)}\n`);
  });

  test("it carries the shape bb parses and hands to Shiki", () => {
    const parsed = JSON.parse(codeTheme) as ReturnType<typeof renderCodeTheme>;
    expect(parsed.name.length).toBeGreaterThan(0);
    expect(parsed.type).toBe("dark");
    // Without these two Shiki falls back to a scopeless token rule, and this
    // theme has none — the code surface would render on bb's default ground.
    expect(parsed.colors["editor.background"]).toBe("#181818");
    expect(parsed.colors["editor.foreground"]).toBe("#e3e3dd");
    expect(parsed.tokenColors.length).toBeGreaterThan(0);
  });

  test("it maps Monaco tokens onto the matching TextMate roles", () => {
    const parsed = JSON.parse(codeTheme) as ReturnType<typeof renderCodeTheme>;
    const foregroundByScope = new Map(
      parsed.tokenColors.flatMap((rule) => {
        const scopes = Array.isArray(rule.scope) ? rule.scope : [rule.scope];
        return scopes.map((scope) => [scope, rule.settings.foreground] as const);
      }),
    );

    expect(foregroundByScope.get("type.yaml")).toBe("#9ddd54");
    expect(foregroundByScope.get("keyword.yaml")).toBe("#a895fe");
    expect(foregroundByScope.get("comment.yaml")).toBe("#7c7865");
    expect(foregroundByScope.get("comment")).toBe("#beb89999");
    expect(foregroundByScope.get("tag")).toBe("#fe5d86");
    expect(foregroundByScope.get("attribute.name")).toBe("#51dae9");
    expect(foregroundByScope.get("attribute.value")).toBe("#f7d05c");
    expect(foregroundByScope.get("attribute.value.number")).toBe("#a895fe");
    expect(foregroundByScope.get("attribute.value.number.css")).toBe("#a895fe");
    expect(foregroundByScope.get("attribute.value.hex.scss")).toBe("#a895fe");
    expect(foregroundByScope.get("attribute.value.unit.less")).toBe("#a895fe");
    expect(foregroundByScope.get("number.ts")).toBe("#a895fe");
    expect(foregroundByScope.get("number.hex.js")).toBe("#a895fe");
    expect(foregroundByScope.get("regexp.ts")).toBe("#f7d05c");
    expect(foregroundByScope.get("regexp.escape.control.js")).toBe("#a895fe");
    expect(foregroundByScope.get("string.escape.ts")).toBe("#a895fe");
    expect(foregroundByScope.get("identifier.ts")).toBe("#e3e3dd");
    expect(foregroundByScope.get("type.identifier.ts")).toBe("#e3e3dd");
    expect(foregroundByScope.get("delimiter")).toBe("#e3e3dd");
  });

  test("vendors editor colors as palette roles", () => {
    expect(
      convertRules([
        { scope: "markup.heading, entity.name.section", settings: { foreground: "#9DDD54" } },
        { scope: ["comment"], settings: { foreground: "#BEB89999", fontStyle: "italic" } },
      ]),
    ).toEqual([
      { scope: ["markup.heading", "entity.name.section"], foreground: "code.entity" },
      { scope: ["comment"], foreground: "text.comment60", fontStyle: "italic" },
    ]);
  });

  test("checks an explicit source outside the checkout without changing vendored rules", async () => {
    const source = await mkdtemp(join(tmpdir(), "monokai-source-"));
    const original = await readFile(codeThemeRulesPath, "utf8");
    const script = fileURLToPath(new URL("../scripts/sync-code-theme.ts", import.meta.url));
    try {
      const { rules } = JSON.parse(original) as CodeThemeRuleFile;
      const tokenColors = rules.map(({ scope, foreground, background, fontStyle }) => ({
        scope,
        settings: {
          foreground: foreground ? roleValues[foreground as keyof typeof roleValues] : undefined,
          background: background ? roleValues[background as keyof typeof roleValues] : undefined,
          fontStyle,
        },
      }));
      await mkdir(join(source, "themes"));
      await writeFile(
        join(source, "themes/generated-textmate.json"),
        JSON.stringify({ tokenColors }),
      );
      await writeFile(join(source, "themes/Cursor Monokai-color-theme.json"), '{"tokenColors":[]}');
      const checked = spawnSync(process.execPath, [script, "--source", source, "--check"], {
        encoding: "utf8",
      });
      expect(checked.stderr).toBe("");
      expect(checked.status).toBe(0);
      const missing = spawnSync(process.execPath, [script, "--check"], { encoding: "utf8" });
      expect(missing.status).not.toBe(0);
      expect(missing.stderr).toContain("--source <editor-theme-directory>");
      const unknown = spawnSync(process.execPath, [script, "--source", source, "--typo"], {
        encoding: "utf8",
      });
      expect(unknown.status).not.toBe(0);
      expect(await readFile(codeThemeRulesPath, "utf8")).toBe(original);
    } finally {
      await rm(source, { recursive: true, force: true });
    }
  });

  test("stops the sync on an editor color with no token role", () => {
    expect(() => convertRules([{ scope: "keyword", settings: { foreground: "#88C0D0" } }])).toThrow(
      "#88C0D0 on keyword has no role. Amend CONTRACT.md and the palette before syncing.",
    );
  });

  test("rejects a chrome-only role on a token", () => {
    expect(() => renderCodeTheme([{ scope: ["keyword"], foreground: "accent.base" }])).toThrow(
      "keyword: accent.base is not a token role",
    );
  });

  test("rejects an unregistered role on a token", () => {
    expect(() => renderCodeTheme([{ scope: ["keyword"], background: "code.foreign" }])).toThrow(
      "keyword: code.foreign is not a token role",
    );
  });

  test("rejects a rule that styles nothing", () => {
    expect(() => renderCodeTheme([{ scope: ["keyword"] }])).toThrow(
      "keyword: a rule with no settings",
    );
  });

  test("rejects a rule that scopes nothing", () => {
    expect(() => renderCodeTheme([{ scope: [], foreground: "code.keyword" }])).toThrow(
      "a rule carries no scope",
    );
  });
});
