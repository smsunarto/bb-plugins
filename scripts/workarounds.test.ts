import { expect, test } from "vite-plus/test";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  assetText,
  findBb,
  probe,
  readRegistry,
  scanMarkers,
  stripBlocks,
  type Workaround,
} from "./workarounds.ts";

const root = resolve(import.meta.dirname, "..");
const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
  cwd: root,
  encoding: "utf8",
})
  .split("\n")
  .filter((file) => file && existsSync(join(root, file)));
const markers = scanMarkers(files, (file) => readFileSync(join(root, file), "utf8"));
const { workarounds } = readRegistry();
const ids = new Set(workarounds.map((entry) => entry.id));

test("every workaround comment names a registered workaround", () => {
  expect(markers.filter((marker) => !ids.has(marker.id))).toEqual([]);
});

test("every workaround can be found: files that exist, fenced blocks, or a manual tag", () => {
  for (const entry of workarounds) {
    for (const file of entry.files ?? []) expect(existsSync(join(root, file))).toBe(true);
    const own = markers.filter((marker) => marker.id === entry.id);
    if (entry.manual) expect(own.some((marker) => marker.kind === "tag")).toBe(true);
    else expect((entry.files ?? []).length + own.length).toBeGreaterThan(0);
  }
});

test("fences are balanced in every file", () => {
  for (const file of new Set(markers.map((marker) => marker.file))) {
    const text = readFileSync(join(root, file), "utf8");
    for (const id of new Set(markers.filter((m) => m.file === file).map((m) => m.id)))
      expect(() => stripBlocks(text, id)).not.toThrow();
  }
});

test("stripping removes a block and its fences, leaving one blank line", () => {
  const text = ["a", "", "// workaround:x begin", "b", "// workaround:x end", "", "c"].join("\n");
  expect(stripBlocks(text, "x")).toBe("a\n\nc");
  expect(stripBlocks(text, "y")).toBe(text);
});

test("a probe reports fixed only on a positive sign of the fix", () => {
  const entry = { probe: { needed: "oldBug", fixed: "newFix" } } as Workaround;
  expect(probe(entry, "newFix oldBug")).toBe("fixed");
  expect(probe(entry, "oldBug")).toBe("needed");
  expect(probe(entry, "renamed by the minifier")).toBe("unknown");
});

/** The installed bb's web bundle, or null where no bb is installed, as in CI. */
function installedAssets(): string | null {
  try {
    return assetText(findBb());
  } catch {
    return null;
  }
}
const assets = installedAssets();
const mcpFold = workarounds.find(({ id }) => id === "kitchen-sink/mcp-connections-closed");

// Its content script goes quiet when bb's markup changes, so nothing else would notice.
// After a bb upgrade fails this, follow the entry's `verify` step.
test.skipIf(assets === null || mcpFold === undefined)(
  "the installed bb still draws what the MCP connections fold presses",
  () => {
    expect(probe(mcpFold!, assets!)).toBe("needed");
    for (const part of [
      '"data-thread-context-card":``,hidden:',
      '"aria-expanded":!',
      "(`h3`,{className:",
    ])
      expect(probe(mcpFold!, assets!.replaceAll(part, "changed"))).toBe("unknown");
  },
);
