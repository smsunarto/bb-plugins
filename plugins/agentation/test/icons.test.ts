import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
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
