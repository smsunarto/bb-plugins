/**
 * The pre-push gate. It typechecks and tests the workspace packages a push
 * changes, plus every package that depends on them. Outside the workspaces,
 * repository docs need only the root checks. Other changes check everything.
 *
 * Git passes pre-push stdin through: one
 * `<local ref> <local sha> <remote ref> <remote sha>` line per pushed ref.
 * With no lines, as when the hook runs by hand, everything is checked.
 *
 * Use the same Vite+ projects as CI. Keep git's pushed range independent of
 * working-tree changes, and always include the repository checks.
 */
import { spawnSync } from "node:child_process";
import { existsSync, globSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { parseArgs } from "node:util";
import { BROWSER_TESTS } from "./test-projects";
import { affected, readWorkspaces, type Workspace } from "./workspace-dependencies";

const NO_COMMIT = /^0+$/;

// Root contracts read repository skills. Keep workspace Markdown in the graph:
// plugins load instructions and skills, and Captain even tests its README.
function isRepositoryDoc(file: string): boolean {
  if (file === "docs/media/hero.png") return true;
  return (
    file.endsWith(".md") &&
    (!file.includes("/") ||
      file === "plugins/README.md" ||
      file === "packages/README.md" ||
      file.startsWith("docs/") ||
      file.startsWith(".agents/skills/"))
  );
}

function git(args: string[]): string | undefined {
  const result = spawnSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return result.status === 0 ? result.stdout : undefined;
}

/** --no-renames gives one status and one path per record. A deletion may
 * have removed an edge, so the current graph cannot narrow that push. */
export function changedFiles(diff: string): string[] | "all" {
  const fields = diff.split("\0");
  const files: string[] = [];
  for (let index = 0; index < fields.length - 1; index += 2) {
    const file = fields[index + 1];
    if (!file || (fields[index] === "D" && !isRepositoryDoc(file))) return "all";
    files.push(file);
  }
  return files;
}

/** The files the pushed commits change, or "all" when the range is unknown. */
export function pushedFiles(stdin: string): string[] | "all" {
  const lines = stdin.split("\n").filter((line) => line.trim() !== "");
  if (lines.length === 0) return "all";
  const files = new Set<string>();
  for (const line of lines) {
    const [, local, , remote] = line.trim().split(/\s+/);
    if (local === undefined || remote === undefined) return "all";
    if (NO_COMMIT.test(local)) continue; // Deleting a ref pushes no code.
    const known =
      !NO_COMMIT.test(remote) && git(["cat-file", "-e", `${remote}^{commit}`]) !== undefined;
    const base = known ? remote : git(["merge-base", local, "origin/main"])?.trim();
    if (!base) return "all";
    const diff = git(["diff", "--name-status", "-z", "--no-renames", base, local]);
    if (diff === undefined) return "all";
    const changed = changedFiles(diff);
    if (changed === "all") return "all";
    for (const file of changed) files.add(file);
  }
  return [...files];
}

/** With a head, inspect the committed range. Otherwise include the working tree. */
function branchFiles(base: string, head?: string): string[] | "all" {
  const mergeBase = git(["merge-base", base, head ?? "HEAD"])?.trim();
  if (!mergeBase) return "all";
  const diff = git([
    "diff",
    "--name-status",
    "-z",
    "--no-renames",
    mergeBase,
    ...(head ? [head] : []),
  ]);
  if (diff === undefined) return "all";
  const files = changedFiles(diff);
  if (files === "all" || head) return files;
  const extra = git(["ls-files", "-z", "--others", "--exclude-standard"]);
  return extra === undefined ? "all" : [...files, ...extra.split("\0").filter(Boolean)];
}

export function checkTargets(
  files: string[] | "all",
  workspaces: readonly Workspace[],
  checkDocs = false,
) {
  const inputs = files === "all" ? "all" : files.filter((file) => !isRepositoryDoc(file));
  const scope = inputs === "all" ? "all" : affected(inputs, workspaces);
  const paths: string[] = [];
  const projects: string[] = [];
  if (scope !== "all") {
    paths.push("scripts", "vite.config.ts", "vite.package.config.ts", "vite.browser.config.ts");
    projects.push("repository");
    // Affected checks format existing docs. Pre-push only checks types and runs tests.
    if (checkDocs && files !== "all") {
      for (const file of files) {
        if (isRepositoryDoc(file) && file.endsWith(".md") && existsSync(file))
          paths.push("./" + file);
      }
    }
    for (const workspace of workspaces) {
      if (!scope.has(workspace.name)) continue;
      if ("typecheck" in workspace.scripts) paths.push(workspace.dir);
      if ("test" in workspace.scripts) projects.push(basename(workspace.dir));
    }
    const inBrowser = globSync(`{plugins,packages}/*/{src,test}/${BROWSER_TESTS}`);
    if (
      workspaces.some(
        ({ name, dir }) => scope.has(name) && inBrowser.some((file) => file.startsWith(dir + "/")),
      )
    )
      projects.push("desktop", "phone");
  }
  return { paths, projects };
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: { affected: { type: "boolean" }, base: { type: "string" }, head: { type: "string" } },
  });
  const files = values.affected
    ? branchFiles(values.base ?? "origin/main", values.head)
    : pushedFiles(process.stdin.isTTY ? "" : readFileSync(0, "utf8"));
  const { paths, projects } = checkTargets(files, readWorkspaces(process.cwd()), values.affected);
  for (const args of [
    ["check", ...(values.affected ? ["--quiet"] : ["--no-fmt", "--no-lint"]), ...paths],
    ["test", "run", ...projects.flatMap((name) => ["--project", name])],
  ]) {
    const result = spawnSync(resolve("node_modules/.bin/vp"), args, { stdio: "inherit" });
    if (result.error) throw result.error;
    if (result.status !== 0) process.exit(result.status ?? 1);
  }
}
