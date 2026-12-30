import { expect, test } from "vite-plus/test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = fileURLToPath(new URL("../src", import.meta.url));
const VERTICAL = /<Separator\b[^>]*orientation="vertical"[^>]*>/g;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return entry.name.endsWith(".tsx") ? [path] : [];
  });
}

// The kit's vertical Separator sets `align-self: stretch` so it spans its row.
// A height pins a shorter rule to the row's top, and `self-*` stops it short:
// every vertical divider in kitchen-sink runs the full height of its row.
test("every vertical Separator stretches the full height of its row", () => {
  const offenders: string[] = [];
  for (const file of sources(SRC)) {
    for (const [tag] of readFileSync(file, "utf8").matchAll(VERTICAL)) {
      const className = /className="([^"]*)"/.exec(tag)?.[1] ?? "";
      if (/(^|\s)(h-|max-h-|min-h-|self-)/.test(className)) {
        offenders.push(`${relative(SRC, file)}: ${tag}`);
      }
    }
  }
  expect(offenders).toEqual([]);
});
