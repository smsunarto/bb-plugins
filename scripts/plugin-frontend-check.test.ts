import { afterEach, expect, test } from "vite-plus/test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { rebuildPackedFrontend, selectFrontendDirectories } from "./plugin-frontend-check";

const fixtures: string[] = [];
afterEach(() => {
  for (const fixture of fixtures.splice(0)) rmSync(fixture, { recursive: true, force: true });
});

function fixture(helper: string): string {
  const dir = mkdtempSync(join(tmpdir(), "bb-frontend-fixture-"));
  fixtures.push(dir);
  mkdirSync(join(dir, "dist"));
  mkdirSync(join(dir, "lib"));
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      name: "bb-plugin-frontend-fixture",
      version: "1.0.0",
      type: "module",
      // Consumer installs must not resolve this development-only dependency.
      devDependencies: { "@get-bb/plugin-sdk": "0.0.0-unpublished-fixture" },
      files: ["dist", "app.ts", "lib", "tsconfig.json"],
      bb: {
        name: "Frontend fixture",
        description: "Tests packed frontend rebuilds.",
        branding: { icon: "Code" },
        server: "./dist/server.js",
        app: "./app.ts",
      },
    }),
  );
  writeFileSync(join(dir, "dist/server.js"), "export default function () {}\n");
  writeFileSync(
    join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        paths: { "@/*": ["./*"] },
      },
    }),
  );
  writeFileSync(
    join(dir, "app.ts"),
    `import { definePluginApp } from '@get-bb/plugin-sdk/app';
import { label } from './lib/helper';
export default definePluginApp({ sidebar: { title: label } });\n`,
  );
  writeFileSync(join(dir, "lib/helper.ts"), helper);
  return dir;
}

test("packed app rebuild uses relative imports and bb's frontend SDK shim", () => {
  const dir = fixture(`import type { BbPluginApi } from '@get-bb/plugin-sdk';
export const label = 'clean-install-regression-marker';\n`);
  expect(rebuildPackedFrontend(dir)).toContain("clean-install-regression-marker");
}, 60_000);

test("rejects the transitive backend SDK import from issue 128", () => {
  const dir = fixture(`import { defineRpcContract } from '@get-bb/plugin-sdk';
export const label = String(defineRpcContract({}));\n`);
  expect(() => rebuildPackedFrontend(dir)).toThrow('Could not resolve "@get-bb/plugin-sdk"');
}, 60_000);

test("rejects workspace aliases even when the config ships inside node_modules", () => {
  const dir = fixture("export const label = 'workspace-alias';\n");
  writeFileSync(join(dir, "app.ts"), "export { label as default } from '@/lib/helper';\n");
  expect(() => rebuildPackedFrontend(dir)).toThrow('Could not resolve "@/lib/helper"');
}, 60_000);

test("--all discovers publishable frontends and excludes private and server-only plugins", () => {
  const root = mkdtempSync(join(tmpdir(), "bb-frontend-selection-"));
  fixtures.push(root);
  for (const [name, extra] of Object.entries({
    frontend: { bb: { app: "./app.ts" } },
    private: { private: true, bb: { app: "./app.ts" } },
    server: { bb: { server: "./server.ts" } },
  })) {
    const dir = join(root, "plugins", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: `bb-plugin-${name}`, ...extra }),
    );
  }
  expect(selectFrontendDirectories(["--all"], root)).toEqual([join(root, "plugins/frontend")]);
});

test("retains multiple explicit directories and rejects ambiguous options", () => {
  expect(selectFrontendDirectories(["plugins/a", "plugins/b"])).toEqual([
    resolve("plugins/a"),
    resolve("plugins/b"),
  ]);
  for (const args of [[], ["--all", "plugins/a"], ["--unknown"]]) {
    expect(() => selectFrontendDirectories(args)).toThrow("Usage:");
  }
});
