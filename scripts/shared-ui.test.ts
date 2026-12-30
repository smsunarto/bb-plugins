import { expect, test } from "vite-plus/test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { sharedStyles, SHEETS } from "./shared-ui-styles";
import { BANNER_HOVER } from "../packages/ui/src/banner-hover";
import { styles } from "../packages/ui/src/styles";

function checkUtils(root: string) {
  const path = join(root, "utils.ts");
  if (!existsSync(path)) return;
  const source = readFileSync(path, "utf8");
  expect(source, path).toContain('from "@bb-plugins/ui/utils"');
  expect(source, path).not.toContain("function cn(");
}

function checkControls(root: string) {
  for (const [name, extension] of [
    ["button", "tsx"],
    ["input", "tsx"],
    ["textarea", "tsx"],
    ["motion", "ts"],
  ]) {
    const path = join(root, `${name}.${extension}`);
    if (!existsSync(path)) continue;
    const source = readFileSync(path, "utf8");
    expect(source, path).toContain(`from "@bb-plugins/ui/${name}"`);
    expect(source, path).not.toMatch(/(?:function\s|forwardRef|\bcva\()/);
  }
}

test("plugin UI consumers declare @bb-plugins/ui cleanly and never fork shared controls", () => {
  let consumers = 0;
  for (const id of readdirSync("plugins")) {
    const root = join("plugins", id);
    const manifest = join(root, "package.json");
    if (!existsSync(manifest)) continue;
    const pkg = JSON.parse(readFileSync(manifest, "utf8"));
    const inDeps = Boolean(pkg.dependencies?.["@bb-plugins/ui"]);
    const inDevDeps = Boolean(pkg.devDependencies?.["@bb-plugins/ui"]);
    if (!inDeps && !inDevDeps) continue;
    consumers += 1;
    if (pkg.private === true) {
      expect(inDeps, `${id}: private plugin should keep @bb-plugins/ui in devDependencies`).toBe(
        false,
      );
    } else {
      expect(inDeps, `${id}: public plugin must declare @bb-plugins/ui in dependencies`).toBe(true);
      expect(pkg.bundledDependencies, `${id}: public plugin must bundle @bb-plugins/ui`).toContain(
        "@bb-plugins/ui",
      );
    }
    for (const directory of ["lib", "src/app/lib"]) checkUtils(join(root, directory));
    for (const directory of ["components/ui", "src/app/components/ui"])
      checkControls(join(root, directory));
  }
  expect(consumers).toBeGreaterThan(0);
});

test("shared selectors match their content fingerprint", () => {
  for (const [css, classes] of SHEETS) {
    const sheet = readFileSync(`packages/ui/src/${css}`, "utf8");
    const result = sharedStyles(sheet);
    expect(result.css).toBe(sheet);
    expect(result.classes).toBe(readFileSync(`packages/ui/src/${classes}`, "utf8"));
    expect(sharedStyles(sheet + "\n/* changed */").classes).not.toBe(result.classes);
  }
  const source = readFileSync("packages/ui/src/controls.css", "utf8");

  // controls.css banner-hover custom properties stay in lockstep with BANNER_HOVER,
  // bound specifically to the light base rule and the .dark rule (swapping them fails).
  const bannerHoverClass = styles["banner-hover"];
  const rules = [...source.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]+)\}/g)].map(
    ([, selector, body]) => ({
      selector: selector!.replace(/\s+/g, " ").trim(),
      // Formatting may wrap a long value inside its parentheses.
      body: body!.replace(/\s+/g, " ").replace(/\( /g, "(").replace(/ \)/g, ")").trim(),
    }),
  );
  const lightRule = rules.find((r) => r.selector === `.${bannerHoverClass}`);
  const darkRule = rules.find((r) => r.selector === `.dark .${bannerHoverClass}`);
  expect(lightRule, "light banner-hover rule").toBeDefined();
  expect(darkRule, "dark banner-hover rule").toBeDefined();
  expect(lightRule!.body).toContain(`--bb-banner-hover-bg: ${BANNER_HOVER.lightBg};`);
  expect(lightRule!.body).toContain(`--bb-banner-hover-shadow: ${BANNER_HOVER.lightShadow};`);
  expect(lightRule!.body).toContain(`--bb-banner-hover-border: ${BANNER_HOVER.lightBorder};`);
  expect(lightRule!.body).toContain(
    `--bb-banner-hover-primary-bg: ${BANNER_HOVER.lightPrimaryBg};`,
  );
  expect(darkRule!.body).toContain(`--bb-banner-hover-bg: ${BANNER_HOVER.darkBg};`);
  expect(darkRule!.body).toContain(`--bb-banner-hover-shadow: ${BANNER_HOVER.darkShadow};`);
  expect(darkRule!.body).toContain(`--bb-banner-hover-primary-bg: ${BANNER_HOVER.darkPrimaryBg};`);
});

/** The index just past the `}` that closes the block whose `{` follows `from`. */
function blockEnd(source: string, from: number) {
  let depth = 0;
  for (let i = source.indexOf("{", from); i !== -1 && i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}" && --depth === 0) return i + 1;
  }
  return -1;
}

const buttonVariants = [
  "default",
  "destructive",
  "outline",
  "ghost",
  "secondary",
  "plain",
  "link",
  "danger",
] as const satisfies readonly (keyof typeof styles)[];

/** A sheet's rules, checked for presses, without those that wait for a hovering pointer. */
function ungatedRules(sheet: string) {
  const source = readFileSync(`packages/ui/src/${sheet}`, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  // No fill, flash, or scale on pointer-down, click, or tap, by mouse or touch.
  expect(source, sheet).not.toMatch(/:active\b/);
  // Chrome Android keeps :hover on the last button tapped, so an ungated hover
  // fill would stay behind after a tap.
  let ungated = source;
  for (let at = ungated.indexOf("@media (hover: hover)"); at !== -1;) {
    const close = blockEnd(ungated, at);
    expect(close).toBeGreaterThan(at);
    ungated = ungated.slice(0, at) + ungated.slice(close);
    at = ungated.indexOf("@media (hover: hover)");
  }
  return ungated;
}

test("no sidebar row or header paints a press, and hover waits for a hovering pointer", () => {
  expect(ungatedRules("sidebar-list.css")).not.toMatch(/:hover\b/);
});

test("no button variant paints a press, and hover waits for a hovering pointer", () => {
  const ungated = ungatedRules("controls.css");
  for (const variant of buttonVariants) {
    expect(ungated, `${variant} hover outside (hover: hover)`).not.toMatch(
      new RegExp(`\\.${styles[variant]}(?:\\.[\\w-]+|:where\\([^)]*\\))*:hover`),
    );
  }
});
