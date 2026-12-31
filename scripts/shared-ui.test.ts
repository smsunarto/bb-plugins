import { expect, test } from "vite-plus/test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { sharedStyles, SHEETS } from "./shared-ui-styles";

function checkUtils(root: string) {
  const path = join(root, "utils.ts");
  if (!existsSync(path)) return;
  const source = readFileSync(path, "utf8");
  expect(source, path).toContain('from "@bb-plugins/ui/utils"');
  expect(source, path).not.toContain("function cn(");
}

test("plugin UI consumers declare @bb-plugins/ui cleanly", () => {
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
