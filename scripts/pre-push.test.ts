import { expect, test } from "vite-plus/test";
import { changedFiles, checkTargets, pushedFiles } from "./pre-push";
import { affected, readWorkspaces, type Workspace } from "./workspace-dependencies";

const workspace = (name: string, dir: string, deps: string[] = []): Workspace => ({
  name,
  dir,
  deps,
  scripts: { test: "vp test run", typecheck: "vp check --no-fmt --no-lint" },
});

const ui = workspace("@bb-plugins/ui", "packages/ui");
const editor = workspace("@bb-plugins/markdown-editor", "packages/markdown-editor", [ui.name]);
const genui = workspace("@smsunarto/bb-plugin-genui", "plugins/genui", [ui.name]);
const tasks = workspace("@smsunarto/bb-plugin-scott-tasks", "plugins/scott-tasks", [editor.name]);
const all = [ui, editor, genui, tasks];

test("affected checks also format existing Markdown but never pass removed paths or images", () => {
  const docs = ["README.md", "docs/deleted-repository-guide.md", "docs/media/hero.png"];
  expect(checkTargets(docs, all, true)).toEqual({
    paths: [
      "scripts",
      "vite.config.ts",
      "vite.package.config.ts",
      "vite.browser.config.ts",
      "./README.md",
    ],
    projects: ["repository"],
  });
  expect(checkTargets([...docs, "bun.lock"], all, true)).toEqual({ paths: [], projects: [] });
});

test("workspace Markdown can be a runtime or test input", () => {
  const workspaces = readWorkspaces(process.cwd());
  for (const file of [
    "plugins/captain/README.md",
    "plugins/captain/instructions/crew.md",
    "plugins/captain/skills/captain-ship/SKILL.md",
  ]) {
    const targets = checkTargets(["README.md", file], workspaces);
    expect(targets.projects, file).toContain("captain");
    expect(targets.projects, file).toContain("scott-tasks");
    // Captain has tests that run in Chromium.
    expect(targets.projects, file).toEqual(expect.arrayContaining(["desktop", "phone"]));
    expect(changedFiles(`M\0README.md\0D\0${file}\0`), file).toBe("all");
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

test("a push checks integration consumers and widens if the graph itself could have changed", () => {
  const workspaces = readWorkspaces(process.cwd());
  const targets = checkTargets(["packages/video-player/src/player.ts"], workspaces);
  expect(targets.projects).toContain("genui");
  expect(targets.projects).toContain("gtd-sidebar");
  expect(targets.projects).not.toContain("video-player");
  expect(targets.projects).not.toContain("captain");
  expect(targets.projects).not.toContain("phone");
  for (const path of [
    "plugins/captain/vite.config.ts",
    "bun.lock",
    "packages/missing/src/index.ts",
  ]) {
    expect(checkTargets([path], workspaces)).toEqual({ paths: [], projects: [] });
  }
  expect(checkTargets("all", workspaces)).toEqual({ paths: [], projects: [] });
});
