import { FRAME_BORDER_CSS } from "../app/frame-border.ts";
import { SEARCH_FIELDS_CSS } from "../app/search-fields.ts";
import { NEW_TAB_LAUNCHER_CSS } from "../app/new-tab-launcher.ts";
import { describe, expect, test } from "vite-plus/test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type CodeThemeRuleFile,
  codeThemeRulesPath,
  readCodeThemeRules,
} from "../scripts/code-theme-rules";
import { auditTheme, renderCodeTheme, renderTheme, roleValues } from "../scripts/generate-theme";
import { workspacePlugins } from "../../../scripts/plugin-package";
import { convertRules, runSyncCodeTheme } from "../scripts/sync-code-theme";

const themePath = fileURLToPath(new URL("../themes/bb-monokai.css", import.meta.url));
const codeThemePath = fileURLToPath(new URL("../themes/bb-monokai-code.json", import.meta.url));
const theme = await readFile(themePath, "utf8");
const codeTheme = await readFile(codeThemePath, "utf8");
const codeThemeRules = readCodeThemeRules().rules;

// Each style rule with the at-rule preludes around it, outermost first. The
// theme has no braces inside strings, so brace depth is the nesting.

// bb marks each plugin's DOM with the id it derives from the package name.
const workspace = workspacePlugins(fileURLToPath(new URL("../../..", import.meta.url)));

describe("bb Monokai stylesheet guardrails", () => {
  test("the shipped CSS tokens are generated from the code-owned roles", () => {
    expect(theme).toBe(renderTheme(theme));
  });

  test("names no plugin id that this repo has renamed or removed", () => {
    const bundledWithBb = ["inline-vis"];
    const known = new Set([...bundledWithBb, ...workspace.map((plugin) => plugin.id)]);
    const named = [...theme.matchAll(/\[data-bb-plugin="([^"]+)"\]/g)].map(([, id = ""]) => id);
    expect(named.length).toBeGreaterThan(0);
    expect(named.filter((id) => !known.has(id))).toEqual([]);
  });
});

describe("bb Monokai contract audit", () => {
  test("the shipped theme follows the shared contract", () => {
    expect(() => auditTheme(theme)).not.toThrow();
  });

  test("rejects an off-contract rendered color", () => {
    const changed = theme.replace("--background: #121213", "--background: #123456");
    expect(() => auditTheme(changed)).toThrow("#123456 is off-contract");
  });
});

describe("bb Monokai selector cost", () => {
  const exception =
    'label:has(> input[aria-label^="Search"]:not([data-bb-control], [data-t3-model-search]))';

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

  test("checks an explicit source outside the checkout without changing vendored rules", async () => {
    const source = await mkdtemp(join(tmpdir(), "monokai-source-"));
    const original = await readFile(codeThemeRulesPath, "utf8");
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
      await expect(runSyncCodeTheme(["--source", source, "--check"])).resolves.toContain("matches");
      await expect(runSyncCodeTheme(["--check"])).rejects.toThrow(
        "--source <editor-theme-directory>",
      );
      await expect(runSyncCodeTheme(["--source", source, "--typo"])).rejects.toThrow();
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

  test("rejects a rule that styles nothing", () => {
    expect(() => renderCodeTheme([{ scope: ["keyword"] }])).toThrow(
      "keyword: a rule with no settings",
    );
  });
});
