import * as fs from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { FILES, plugin } from "./test/installed-plugin.ts";
import { host } from "./test/plugin-host.ts";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, readFileSync: vi.fn(fs.readFileSync) };
});

test("lists plugins with agent text, editable ones first, then by name", async () => {
  const { call } = await host([
    plugin(FILES, {
      id: "alpha",
      name: "Alpha",
      source: "git:https://x/y.git",
      sourceDisplay: "x/y",
    }),
    plugin({}, { id: "silent", name: "Silent", capabilities: [] }),
    plugin(FILES, { id: "zulu", name: "Zulu" }),
    plugin(FILES, { id: "mike", name: null }),
  ]);
  const { plugins } = (await call("plugins")) as { plugins: Array<{ id: string; name: string }> };
  expect(plugins.map((p) => [p.id, p.name])).toEqual([
    ["mike", "mike"],
    ["zulu", "Zulu"],
    ["alpha", "Alpha"],
  ]);
});

test("listing reads each prompt once and opening or saving reads only the selected content", async () => {
  const installed = plugin(FILES);
  const { call } = await host([installed]);
  const reads = vi.mocked(fs.readFileSync).mockClear();
  const paths = () =>
    reads.mock.calls
      .map(([path]) => String(path))
      .filter((path) => path.startsWith(installed.rootDir))
      .sort();
  try {
    await call("plugins");
    expect(paths()).toEqual(
      [
        "instructions/open.md",
        "instructions/tools/notes_find.instructions.md",
        "instructions/tools/notes_find.md",
        "skills/notes/SKILL.md",
      ].map((path) => join(installed.rootDir, path)),
    );
    const ref = { pluginId: "notes", path: "instructions/open.md" };
    const previous = FILES["instructions/open.md"];
    reads.mockClear();
    expect(await call("file", ref)).toMatchObject({ content: previous });
    expect(paths()).toEqual([join(installed.rootDir, ref.path)]);
    reads.mockClear();
    await call("save", { ...ref, previous, content: previous + "More." });
    expect(paths()).toEqual([join(installed.rootDir, ref.path)]);
  } finally {
    reads.mockClear();
  }
});
