import { beforeEach, expect, test } from "bun:test";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  clearT3JsonCache,
  mergeProjectScripts,
  parseT3Json,
  readT3JsonAtCheckout,
  readT3JsonForProject,
} from "./t3-json.ts";
import { readResolvedProjectScripts } from "./project-scripts.ts";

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

test("parseT3Json returns empty array for invalid JSON or non-array scripts", () => {
  expect(parseT3Json("{broken")).toEqual([]);
  expect(parseT3Json("null")).toEqual([]);
  expect(parseT3Json(JSON.stringify({ scripts: "nope" }))).toEqual([]);
});

test("mergeProjectScripts overrides t3.json defaults by id or normalized name", () => {
  const fromT3 = parseT3Json(
    JSON.stringify({
      scripts: [
        { id: "dev", name: "Dev", command: "npm run dev", stopOnSettle: true },
        { id: "t3-test", name: "Test Suite", command: "npm test" },
        { id: "t3-lint", name: "Lint", command: "npm run lint" },
      ],
    }),
  );
  const saved = [
    { id: "dev", name: "Dev Server", command: "bun run dev", stopOnSettle: true },
    { id: "custom-test", name: "  test suite ", command: "bun test" },
  ];

  expect(mergeProjectScripts(saved, fromT3)).toEqual([
    saved[0]!,
    saved[1]!,
    { id: "t3-lint", name: "Lint", command: "npm run lint", source: "t3.json" },
  ]);
});

test("readT3JsonAtCheckout decodes base64, coalesces concurrent reads, and degrades gracefully offline", async () => {
  let reads = 0;
  const content = Buffer.from(
    JSON.stringify({ scripts: [{ id: "dev", name: "Dev", command: "bun dev" }] }),
    "utf8",
  ).toString("base64");

  const bb = {
    log: { debug: () => undefined },
    sdk: {
      files: {
        read: async () => {
          reads += 1;
          await new Promise((resolve) => setTimeout(resolve, 10));
          return {
            content,
            contentEncoding: "base64" as const,
            path: "/repo/t3.json",
            sha256: "abc",
            sizeBytes: content.length,
          };
        },
      },
    },
  } as unknown as BbPluginApi;

  const [a, b] = await Promise.all([
    readT3JsonAtCheckout(bb, { hostId: "h1", rootPath: "/repo" }),
    readT3JsonAtCheckout(bb, { hostId: "h1", rootPath: "/repo" }),
  ]);
  expect(reads).toBe(1);
  expect(a).toEqual(b);
  expect(a[0]?.command).toBe("bun dev");

  const offlineBb = {
    log: { debug: () => undefined },
    sdk: {
      files: {
        read: async () => {
          throw new Error("host offline");
        },
      },
    },
  } as unknown as BbPluginApi;

  expect(await readT3JsonAtCheckout(offlineBb, { hostId: "h2", rootPath: "/offline" })).toEqual([]);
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

test("readT3JsonForProject returns empty when SDK is unbound", async () => {
  const bb = {
    log: { debug: () => undefined },
    get sdk() {
      throw new Error("SDK not bound");
    },
  } as unknown as BbPluginApi;

  expect(await readT3JsonForProject(bb, "proj_1")).toEqual([]);
});
