import { textFilePattern } from "./text-files.ts";

export const MAX_TEXT_BYTES = 1_048_576;

/** The narrow authored directory that the native file API confines each operation to. */
export function documentBoundary(path: string): string | null {
  if (path.includes("\\") || path.split("/").some((s) => !s || s === "." || s === ".."))
    return null;
  if (
    !textFilePattern.test(path) ||
    path.split("/").some((s) => s.startsWith(".bb-tmp") || s === "node_modules" || s === ".git")
  )
    return null;
  if (path === "AGENTS.md" || path === "CLAUDE.md") return ".";
  if (path === ".bb/AGENTS.md") return ".bb";
  const skill = path.match(/^(\.(?:agents|bb|claude|codex)\/skills\/[^/]+)\//);
  return skill?.[1] ?? null;
}
