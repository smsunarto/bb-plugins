import * as fs from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { FILES, plugin } from "../../test/fixture.ts";
import { host } from "../../test/host.ts";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, readFileSync: vi.fn(fs.readFileSync) };
});

test("reads one agent file of an installed plugin", async () => {
  const { call } = await host([plugin(FILES)]);
  expect(await call("file", { pluginId: "notes", path: "instructions/open.md" })).toEqual({
    content: "{{count}} notes are open in {{path}}.\n",
    placeholders: ["count", "path"],
    maxChars: null,
  });
  await expect(call("file", { pluginId: "gone", path: "instructions/open.md" })).rejects.toThrow(
    "No installed plugin gone",
  );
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
