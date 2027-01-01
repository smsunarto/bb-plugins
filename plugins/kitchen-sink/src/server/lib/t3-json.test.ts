import { beforeEach, expect, test } from "vite-plus/test";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { clearT3JsonCache, parseT3Json } from "./t3-json.ts";
import type { KitchenSinkContext } from "./context.ts";
import { readResolvedProjectScripts } from "./project-scripts.ts";
import { projectScripts } from "../rpc/project-scripts.ts";
import { saveProjectScript } from "../rpc/save-project-script.ts";

beforeEach(() => {
  clearT3JsonCache();
});

test("parseT3Json parses lifecycle fields, ignores unknown T3 keys, and deduplicates derived ids", () => {
  const raw = JSON.stringify({
    $schema: "https://t3.codes/schema.json",
    scripts: [
      {
        name: "Setup worktree",
        command: "bun install",
        runOnWorktreeCreate: true,
        async: false,
        icon: "wrench",
        keybinding: "cmd+shift+s",
      },
      {
        id: "dev",
        name: "Dev Server",
        command: "bun run dev",
        runOnWorktreeCreate: true,
        stopOnSettle: true,
        previewUrl: "http://localhost:3000",
        autoOpenPreview: true,
      },
      {
        name: "Setup worktree",
        command: "echo duplicate name",
        previewUrl: "javascript:alert(1)",
      },
      {
        name: "Teardown",
        command: "rm -rf .cache",
        runOnSettle: true,
      },
      { name: "   ", command: "ignored" },
      { name: "missing command" },
    ],
  });

  const scripts = parseT3Json(raw);
  expect(scripts).toEqual([
    {
      id: "t3-setup-worktree",
      name: "Setup worktree",
      command: "bun install",
      runOnWorktreeCreate: true,
      async: false,
      source: "t3.json",
    },
    {
      id: "dev",
      name: "Dev Server",
      command: "bun run dev",
      runOnWorktreeCreate: true,
      stopOnSettle: true,
      previewUrl: "http://localhost:3000",
      autoOpenPreview: true,
      source: "t3.json",
    },
    {
      id: "t3-setup-worktree-2",
      name: "Setup worktree",
      command: "echo duplicate name",
      source: "t3.json",
    },
    {
      id: "t3-teardown",
      name: "Teardown",
      command: "rm -rf .cache",
      runOnSettle: true,
      source: "t3.json",
    },
  ]);
});

test("scripts say when t3.json could not be read, unless some are saved or the file is missing", async () => {
  const scriptsWith = (saved: object[], failure: object) => {
    const bb = {
      log: { debug: () => undefined },
      storage: { kv: { get: async () => saved } },
      sdk: {
        projects: {
          get: async () => ({
            sources: [{ hostId: crypto.randomUUID(), path: "/work/repo", isDefault: true }],
          }),
        },
        files: { read: () => Promise.reject(failure) },
      },
    } as unknown as BbPluginApi;
    return projectScripts({ bb } as KitchenSinkContext, { projectId: "proj_1" });
  };
  const asleep = new Error("host offline");
  const saved = { id: "dev", name: "Dev", command: "bun dev" };
  await expect(scriptsWith([], asleep)).rejects.toThrow("Could not read t3.json");
  expect(await scriptsWith([saved], asleep)).toEqual({ scripts: [saved] });
  expect(await scriptsWith([], { status: 404 })).toEqual({ scripts: [] });

  const lastOneDeleted = await saveProjectScript(
    {
      bb: {
        storage: { kv: { get: async () => [saved], delete: async () => {} } },
        sdk: { projects: { get: () => Promise.reject(asleep) } },
      },
    } as unknown as KitchenSinkContext,
    { projectId: "proj_1", edit: { kind: "delete", scriptId: "dev" } },
  );
  expect(lastOneDeleted).toEqual({ scripts: [], unread: true });
});

test("readResolvedProjectScripts merges KV overrides over project source t3.json", async () => {
  const kv = new Map<string, unknown>([
    ["project-scripts:proj_1", [{ id: "dev", name: "Dev", command: "bun run dev:override" }]],
  ]);
  const bb = {
    log: { debug: () => undefined },
    storage: { kv: { get: async (key: string) => kv.get(key) } },
    sdk: {
      projects: {
        get: async () => ({
          id: "proj_1",
          sources: [{ hostId: "host_1", path: "/work/repo", isDefault: true }],
        }),
      },
      files: {
        read: async ({ path }: { path: string }) => {
          expect(path).toBe("/work/repo/t3.json");
          return {
            content: JSON.stringify({
              scripts: [
                { id: "dev", name: "Dev", command: "npm run dev" },
                { id: "setup", name: "Setup", command: "bun install", runOnWorktreeCreate: true },
              ],
            }),
            contentEncoding: "utf8" as const,
          };
        },
      },
    },
  } as unknown as BbPluginApi;

  const scripts = await readResolvedProjectScripts(bb, "proj_1");
  expect(scripts).toEqual([
    { id: "dev", name: "Dev", command: "bun run dev:override" },
    {
      id: "setup",
      name: "Setup",
      command: "bun install",
      runOnWorktreeCreate: true,
      source: "t3.json",
    },
  ]);
});
