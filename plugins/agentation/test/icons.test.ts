import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "vite-plus/test";
import { fileURLToPath } from "node:url";

import * as icons from "../lib/icons.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
  bb: { branding: { experimental_icons: Record<string, string> } };
};
const declared = manifest.bb.branding.experimental_icons;

test("every plugin glyph names a declared icon asset", () => {
  for (const name of Object.values(icons)) {
    const [pluginId, key] = name.split("/");
    assert.equal(pluginId, "agentation", name);
    const asset = declared[key ?? ""];
    assert.ok(asset, `${name} is not declared in bb.branding.experimental_icons`);
    assert.ok(existsSync(join(root, asset)), `${asset} is missing`);
  }
});

// bb draws an unknown name as its Zap glyph, the Skills icon. Plugin UI must
// not pass a literal name; it goes through lib/icons.ts or names a glyph bb
// ships (ArrowUp, Trash2).
test("plugin UI uses only declared or shipped icon names", () => {
  const shipped = new Set(["ArrowUp", "Trash2"]);
  const sources = [
    "app.tsx",
    ...readdirSync(join(root, "components")).map((file) => `components/${file}`),
  ];
  for (const source of sources) {
    const text = readFileSync(join(root, source), "utf8");
    for (const match of text.matchAll(/\bicon:\s*"([^"]+)"|\bname="([^"]+)"/gu)) {
      const name = match[1] ?? match[2] ?? "";
      assert.ok(shipped.has(name), `${source} uses unchecked icon name "${name}"`);
    }
  }
});
