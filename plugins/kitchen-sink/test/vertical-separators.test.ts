import { expect, test } from "bun:test";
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

// The kit's vertical Separator sets `align-self: stretch`, which beats the
// row's `items-center`. A rule given a height can't stretch, so it falls to
// the row's top: give it `self-center`, or drop the height to span the row.
test("every vertical Separator with a height is centred in its row", () => {
  const offenders: string[] = [];
  for (const file of sources(SRC)) {
    for (const [tag] of readFileSync(file, "utf8").matchAll(VERTICAL)) {
      const className = /className="([^"]*)"/.exec(tag)?.[1] ?? "";
      const sized = /(^|\s)h-/.test(className);
      if (sized && !/(^|\s)self-center(\s|$)/.test(className)) {
        offenders.push(`${relative(SRC, file)}: ${tag}`);
      }
    }
  }
  expect(offenders).toEqual([]);
});
