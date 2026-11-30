import { expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { sharedStyles } from "./shared-ui-styles";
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
  const source = readFileSync("packages/ui/src/controls.css", "utf8");
  const result = sharedStyles(source);
  expect(result.css).toBe(source);
  expect(result.classes).toBe(readFileSync("packages/ui/src/styles.ts", "utf8"));
  expect(sharedStyles(source + "\n/* changed */").classes).not.toBe(result.classes);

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

const pressVariants = [
  "default",
  "destructive",
  "outline",
  "ghost",
  "secondary",
  "plain",
  "link",
  "danger",
] as const satisfies readonly (keyof typeof styles)[];

test("each button variant has a coarse-pointer press that outranks its hover", () => {
  const source = readFileSync("packages/ui/src/controls.css", "utf8").replace(
    /\/\*[\s\S]*?\*\//g,
    "",
  );
  const start = source.indexOf("@media (pointer: coarse) {");
  expect(start, "coarse press block").toBeGreaterThan(-1);
  const end = blockEnd(source, start);
  expect(end, "coarse press block closes").toBeGreaterThan(start);
  const block = source.slice(start, end);
  const layerEnd = source.indexOf("@layer utilities");
  // Inside @layer components, after every hover and open rule it has to beat on source order.
  expect(end).toBeLessThan(layerEnd);
  // Rules under (hover: hover) never match where a finger is the only pointer.
  let later = source.slice(end, layerEnd);
  for (let at = later.indexOf("@media (hover: hover)"); at !== -1;) {
    const close = blockEnd(later, at);
    expect(close).toBeGreaterThan(at);
    later = later.slice(0, at) + later.slice(close);
    at = later.indexOf("@media (hover: hover)");
  }
  for (const variant of pressVariants) {
    const name = styles[variant];
    expect(block, variant).toContain(`.${name}:active`);
    // A hover rule for the same variant later in the layer would win on source order.
    expect(later, `${variant} hover after its press`).not.toMatch(
      new RegExp(`\\.${name}(?:\\.[\\w-]+|:where\\([^)]*\\))*:hover`),
    );
  }
  // .ghost.danger:hover has three classes; the press needs as many to win.
  expect(block).toContain(`.${styles.ghost}.${styles.danger}:active`);
  // !important: a caller's transition-* utility outranks the components layer.
  expect(block).toMatch(
    new RegExp(`\\.${styles.motion}:active \\{\\s*transition-duration: 0ms !important;`),
  );
  // Colour only: BBP-166 found that clip-path and pseudo-elements move the hit area,
  // and 9ce143f78 dropped the press shift as a shake.
  expect(block).not.toMatch(/clip-path|::?after|::?before|translate|scale|transform/);
});
