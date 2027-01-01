import { expect, onTestFinished, test } from "vite-plus/test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describePlugin, readAgentFile } from "./agent-text.ts";
import { FILES, plugin } from "./test/installed-plugin.ts";

test("lists every tool and agent file, and which tool text lives in code", () => {
  expect(describePlugin(plugin(FILES))).toEqual({
    id: "notes",
    name: "Notes",
    status: "running",
    readOnly: null,
    tools: [
      {
        name: "notes_find",
        live: "Find a note.",
        file: "instructions/tools/notes_find.md",
        drift: false,
      },
      { name: "notes_code", live: "Defined in code.", file: null, drift: false },
    ],
    files: [
      { path: "instructions/open.md", kind: "prompt", tool: null, chars: 37 },
      {
        path: "instructions/tools/notes_find.instructions.md",
        kind: "tool-instructions",
        tool: "notes_find",
        chars: 22,
      },
      {
        path: "instructions/tools/notes_find.md",
        kind: "tool-description",
        tool: "notes_find",
        chars: 12,
      },
      { path: "skills/notes/SKILL.md", kind: "skill", tool: null, chars: 41 },
    ],
  });
});

test("a symlinked directory cannot reach files outside the plugin", () => {
  const outside = mkdtempSync(join(tmpdir(), "prompt-editor-outside-"));
  onTestFinished(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, "secret.md"), "secret\n");
  const p = plugin({ "instructions/open.md": "Open.\n" });
  symlinkSync(outside, join(p.rootDir, "skills"));
  expect(describePlugin(p)?.files.map((f) => f.path)).toEqual(["instructions/open.md"]);
  expect(() => readAgentFile(p, "skills/secret.md")).toThrow(
    "notes has no agent file skills/secret.md",
  );
});
