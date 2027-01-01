import { expect, test } from "vite-plus/test";
import { execFileSync, spawnSync } from "node:child_process";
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
const BINARY_EXT =
  /\.(?:png|jpe?g|webp|gif|ico|mp4|webm|mov|woff2?|ttf|otf|br|gz|zip|pdf|sqlite|db)$/i;
function candidateFiles(): string[] {
  const tracked = spawnSync("git", ["grep", "-I", "-l", "workaround:"], {
    cwd: root,
    encoding: "utf8",
  });
  const found = new Set<string>(
    (tracked.status === 0 ? tracked.stdout : "").split("\n").filter(Boolean),
  );
  const untracked = execFileSync("git", ["ls-files", "--others", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
  });
  for (const file of untracked.split("\n")) {
    if (file && !BINARY_EXT.test(file) && existsSync(join(root, file))) found.add(file);
  }
  return [...found].sort();
}
const markers = scanMarkers(candidateFiles(), (file) => readFileSync(join(root, file), "utf8"));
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

const mcpFold = workarounds.find(({ id }) => id === "kitchen-sink/mcp-connections-closed");

// Its content script goes quiet when bb's markup changes, so nothing else would notice.
// After a bb upgrade fails this, follow the entry's `verify` step.
test.skipIf(mcpFold === undefined)(
  "the installed bb still draws what the MCP connections fold presses",
  () => {
    const sample =
      '"data-thread-context-card":``,hidden:e,"data-thread-context-card-section":``,"data-bb-plugin-root":``,"data-bb-plugin":p,(`h3`,{className:c,children:(0,r.jsxs)(`button`,{type:`button`,"aria-expanded":!s.collapsed,"aria-controls":i,onClick:()=>s.setCollapsed(!s.collapsed)})})';
    expect(probe(mcpFold!, sample)).toBe("needed");
    for (const part of [
      '"data-thread-context-card":``,hidden:',
      '"data-thread-context-card-section":``',
      '"aria-expanded":!',
    ])
      expect(probe(mcpFold!, sample.replaceAll(part, "changed"))).toBe("unknown");

    let assets: string | null = null;
    try {
      assets = assetText(findBb());
    } catch {
      return;
    }
    expect(probe(mcpFold!, assets)).toBe("needed");
  },
);
