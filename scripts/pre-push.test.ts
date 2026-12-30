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

test("the shared dependency graph stays conservative about paths outside packages", () => {
  for (const file of [
    "README.md",
    "bun.lock",
    "package.json",
    "scripts/package-check.ts",
    "tsconfig.base.json",
    "plugins/README.md",
  ]) {
    expect(affected(["plugins/genui/core/streaming.ts", file], all)).toBe("all");
  }
});

test("repository documentation keeps the root checks, even on deletion", () => {
  const root = {
    paths: ["scripts", "vite.config.ts", "vite.package.config.ts"],
    projects: ["repository"],
  };
  for (const file of [
    "README.md",
    "AGENTS.md",
    "RELEASING.md",
    "THIRD_PARTY_NOTICES.md",
    "CHANGELOG.md",
    "plugins/README.md",
    "packages/README.md",
    "docs/guide.md",
    "docs/media/hero.png",
    ".agents/skills/verify-bb-plugins/SKILL.md",
    ".agents/skills/verify-bb-plugins/features/genui.md",
  ]) {
    expect(checkTargets([file], all), file).toEqual(root);
    expect(checkTargets(changedFiles(`D\0${file}\0`), all), file).toEqual(root);
  }
});

test("affected checks also format existing Markdown but never pass removed paths or images", () => {
  const docs = ["README.md", "docs/deleted-repository-guide.md", "docs/media/hero.png"];
  expect(checkTargets(docs, all, true)).toEqual({
    paths: ["scripts", "vite.config.ts", "vite.package.config.ts", "./README.md"],
    projects: ["repository"],
  });
  expect(checkTargets([...docs, "bun.lock"], all, true)).toEqual({ paths: [], projects: [] });
});

test("renaming a document alongside a plugin change keeps checks scoped to that plugin", () => {
  const docs = "D\0docs/old guide.md\0A\0docs/new guide.md\0M\0AGENTS.md\0";
  expect(checkTargets(changedFiles(docs + "M\0plugins/genui/core/streaming.ts\0"), all)).toEqual({
    paths: ["scripts", "vite.config.ts", "vite.package.config.ts", "plugins/genui"],
    projects: ["repository", "genui"],
  });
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
    expect(changedFiles(`M\0README.md\0D\0${file}\0`), file).toBe("all");
  }
});

test("documentation never narrows other repository inputs", () => {
  for (const file of [
    "scripts/captain-eval/worker.md",
    ".agents/GTD_NAMING.md",
    ".agents/skills/verify-bb-plugins/scripts/doctor.ts",
    "docs/example.ts",
    "bun.lock",
  ]) {
    expect(checkTargets(["README.md", file], all), file).toEqual({ paths: [], projects: [] });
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

test("a mixed push checks transitive consumers even through a source-only package", () => {
  const source = { ...ui, scripts: {} };
  expect(
    checkTargets(
      [".agents/skills/shadcn/SKILL.md", "packages/ui/src/button.tsx"],
      [source, editor, tasks],
    ),
  ).toEqual({
    paths: [
      "scripts",
      "vite.config.ts",
      "vite.package.config.ts",
      "packages/markdown-editor",
      "plugins/scott-tasks",
    ],
    projects: ["repository", "markdown-editor", "scott-tasks"],
  });
});

test("a push checks integration consumers and widens if the graph itself could have changed", () => {
  const workspaces = readWorkspaces(process.cwd());
  const targets = checkTargets(["packages/video-player/src/player.ts"], workspaces);
  expect(targets.projects).toContain("genui");
  expect(targets.projects).toContain("gtd-sidebar");
  expect(targets.projects).not.toContain("video-player");
  expect(targets.projects).not.toContain("captain");
  for (const path of [
    "plugins/captain/vite.config.ts",
    "bun.lock",
    "packages/missing/src/index.ts",
  ]) {
    expect(checkTargets([path], workspaces)).toEqual({ paths: [], projects: [] });
  }
  expect(checkTargets("all", workspaces)).toEqual({ paths: [], projects: [] });
});

test("a removed input widens checks even when another file changed", () => {
  const changes = "M\0plugins/x/file with spaces.ts\0A\0plugins/x/new.ts\0";
  expect(changedFiles(changes)).toEqual(["plugins/x/file with spaces.ts", "plugins/x/new.ts"]);
  expect(changedFiles(changes + "D\0plugins/x/old.ts\0")).toBe("all");
});
