import { expect, test } from "bun:test";
import { changedFiles, checkTargets, pushedFiles } from "./pre-push";
import { affected, readWorkspaces, type Workspace } from "./workspace-dependencies";

const workspace = (name: string, dir: string, deps: string[] = []): Workspace => ({
  name,
  dir,
  deps,
  scripts: { test: "bun test", typecheck: "tsc --noEmit" },
});

const ui = workspace("@bb-plugins/ui", "packages/ui");
const editor = workspace("@bb-plugins/markdown-editor", "packages/markdown-editor", [ui.name]);
const genui = workspace("@smsunarto/bb-plugin-genui", "plugins/genui", [ui.name]);
const tasks = workspace("@smsunarto/bb-plugin-scott-tasks", "plugins/scott-tasks", [editor.name]);
const all = [ui, editor, genui, tasks];

test("a plugin change checks that plugin alone", () => {
  expect(affected(["plugins/genui/core/streaming.ts"], all)).toEqual(new Set([genui.name]));
});

test("a shared package change checks every package that depends on it, transitively", () => {
  expect(affected(["packages/ui/src/button.tsx"], all)).toEqual(
    new Set([ui.name, editor.name, genui.name, tasks.name]),
  );
  expect(affected(["packages/markdown-editor/src/index.ts"], all)).toEqual(
    new Set([editor.name, tasks.name]),
  );
});

test("a change outside any package checks everything", () => {
  for (const file of [
    "bun.lock",
    "package.json",
    "scripts/package-check.ts",
    "tsconfig.base.json",
    "plugins/README.md",
  ]) {
    expect(affected(["plugins/genui/core/streaming.ts", file], all)).toBe("all");
  }
});

test("the real workspace graph links plugins to the shared packages they import", () => {
  const real = readWorkspaces(process.cwd());
  const scope = affected(["packages/ui/src/button.tsx"], real);
  expect(scope).not.toBe("all");
  expect(scope).toContain("@smsunarto/bb-plugin-genui");
  expect(scope).not.toContain("@bb-plugins/instructions");
});

test("a hook run without git's ref lines checks everything", () => {
  expect(pushedFiles("")).toBe("all");
  expect(pushedFiles("\n")).toBe("all");
});

test("a push includes both checks for transitive consumers, even through a source-only package", () => {
  const source = { ...ui, scripts: {} };
  expect(checkTargets(["packages/ui/src/button.tsx"], [source, editor, tasks])).toEqual([
    "root:typecheck",
    "root:test",
    "markdown-editor:typecheck",
    "markdown-editor:test",
    "scott-tasks:typecheck",
    "scott-tasks:test",
  ]);
});

test("a push checks integration consumers and widens if the graph itself could have changed", () => {
  const workspaces = readWorkspaces(process.cwd());
  const targets = checkTargets(["packages/video-player/src/player.ts"], workspaces);
  expect(targets).toContain("genui:typecheck");
  expect(targets).toContain("gtd-sidebar:test");
  expect(targets).not.toContain("video-player:test");
  expect(targets).not.toContain("captain:test");
  for (const path of ["plugins/captain/moon.yml", "bun.lock", "packages/missing/src/index.ts"]) {
    expect(checkTargets([path], workspaces)).toEqual([":typecheck", ":test"]);
  }
  expect(checkTargets("all", workspaces)).toEqual([":typecheck", ":test"]);
});

test("a removed input widens checks even when another file changed", () => {
  const changes = "M\0plugins/x/file with spaces.ts\0A\0plugins/x/new.ts\0";
  expect(changedFiles(changes)).toEqual(["plugins/x/file with spaces.ts", "plugins/x/new.ts"]);
  expect(changedFiles(changes + "D\0plugins/x/old.ts\0")).toBe("all");
});
