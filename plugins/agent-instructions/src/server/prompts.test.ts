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

test("names plugins that share a display name by their ids", async () => {
  const { call } = await host([
    plugin(FILES, { id: "secrets", name: "Secrets" }),
    plugin(FILES, { id: "scott-secrets", name: "Secrets" }),
    plugin(FILES, { id: "zulu", name: "Zulu" }),
  ]);
  const { plugins } = (await call("plugins")) as { plugins: Array<{ id: string; name: string }> };
  expect(plugins.map((p) => p.name).sort()).toEqual([
    "Secrets (scott-secrets)",
    "Secrets (secrets)",
    "Zulu",
  ]);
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

const PATH = "instructions/tools/notes_find.md";

test("a save writes the file and reloads the plugin that owns it", async () => {
  const notes = plugin(FILES);
  const { call, reloads } = await host([notes]);
  const input = { pluginId: "notes", path: PATH, previous: FILES[PATH], content: "Find notes." };
  expect(await call("save", input)).toEqual({ content: "Find notes.\n", reloadError: null });
  expect(fs.readFileSync(join(notes.rootDir, PATH), "utf8")).toBe("Find notes.\n");
  expect(reloads).toEqual(["notes"]);
});

test("a failed reload keeps the saved file and says why", async () => {
  const notes = plugin(FILES);
  const { call } = await host([notes], async () => {
    throw new Error("notes failed to start");
  });
  const input = { pluginId: "notes", path: PATH, previous: FILES[PATH], content: "Find notes." };
  expect(await call("save", input)).toEqual({
    content: "Find notes.\n",
    reloadError: "notes failed to start",
  });
  expect(fs.readFileSync(join(notes.rootDir, PATH), "utf8")).toBe("Find notes.\n");
});

test("a rejected save neither writes nor reloads", async () => {
  const notes = plugin(FILES);
  const { call, reloads } = await host([notes]);
  const input = { pluginId: "notes", path: PATH, previous: "stale", content: "Find notes." };
  await expect(call("save", input)).rejects.toThrow("changed on disk");
  expect(fs.readFileSync(join(notes.rootDir, PATH), "utf8")).toBe(FILES[PATH]);
  expect(reloads).toEqual([]);
});

test("a save to this plugin's own file does not reload the plugin that is saving", async () => {
  const own = plugin(FILES, { id: "agent-instructions" });
  const { call, reloads } = await host([own]);
  const path = "instructions/open.md";
  const content = "{{count}} open in {{path}}.";
  const input = { pluginId: "agent-instructions", path, previous: FILES[path], content };
  expect(await call("save", input)).toEqual({ content: `${content}\n`, reloadError: null });
  expect(fs.readFileSync(join(own.rootDir, path), "utf8")).toBe(`${content}\n`);
  expect(reloads).toEqual([]);
});
