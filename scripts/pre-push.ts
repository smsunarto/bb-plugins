/**
 * The pre-push gate. It typechecks and tests the workspace packages a push
 * changes, plus every package that depends on them. A change anywhere else,
 * such as root config, the lockfile, or scripts/, checks everything.
 *
 * lefthook passes git's pre-push stdin through: one
 * `<local ref> <local sha> <remote ref> <remote sha>` line per pushed ref.
 * With no lines, as when the hook runs by hand, everything is checked.
 *
 * Use the same Moon targets as CI. Keep git's pushed range independent of
 * working-tree changes, and always include the repository checks.
 */
import { basename } from "node:path";
import { affected, readWorkspaces, type Workspace } from "./workspace-dependencies";

const NO_COMMIT = /^0+$/;

function git(args: string[]): string | undefined {
  const result = Bun.spawnSync(["git", ...args], { stderr: "ignore" });
  return result.exitCode === 0 ? result.stdout.toString() : undefined;
}

/** --no-renames gives one status and one path per record. A deletion may
 * have removed an edge, so the current graph cannot narrow that push. */
export function changedFiles(diff: string): string[] | "all" {
  const fields = diff.split("\0");
  const files: string[] = [];
  for (let index = 0; index < fields.length - 1; index += 2) {
    const file = fields[index + 1];
    if (fields[index] === "D" || !file) return "all";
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

export function checkTargets(files: string[] | "all", workspaces: readonly Workspace[]): string[] {
  const scope = files === "all" ? "all" : affected(files, workspaces);
  if (scope === "all") return [":typecheck", ":test"];
  const targets = ["root:typecheck", "root:test"];
  for (const workspace of workspaces) {
    if (!scope.has(workspace.name)) continue;
    for (const script of ["typecheck", "test"]) {
      if (script in workspace.scripts) targets.push(`${basename(workspace.dir)}:${script}`);
    }
  }
  return targets;
}

if (import.meta.main) {
  // From a terminal, as when run by hand, there is no range to read.
  const files = pushedFiles(process.stdin.isTTY ? "" : await Bun.stdin.text());
  const targets = checkTargets(files, readWorkspaces(process.cwd()));
  const concurrency = process.env.MOON_CONCURRENCY || "3";
  const { exitCode } = Bun.spawnSync(
    ["bun", "run", "moon", "run", "--concurrency", concurrency, ...targets],
    { stdio: ["inherit", "inherit", "inherit"] },
  );
  process.exitCode = exitCode ?? 1;
}
