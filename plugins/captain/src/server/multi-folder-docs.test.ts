import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vite-plus/test";

const PLUGIN = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (path: string) => readFileSync(join(PLUGIN, path), "utf8");
/** A real `bb thread show <id> --json` from a crew thread on an isolated bb 0.51.0. */
const THREAD_SHOW = JSON.parse(read("test/fixtures/thread-show.json")) as Record<string, unknown>;

/** Reads a jq-style `.a.b` path from JSON. */
function at(json: unknown, path: string): unknown {
  return path
    .slice(1)
    .split(".")
    .reduce<unknown>(
      (value, key) =>
        value !== null && typeof value === "object"
          ? (value as Record<string, unknown>)[key]
          : undefined,
      json,
    );
}

describe("multi-folder projects", () => {
  test("every .environment selector in the rebase routine resolves in real thread show JSON", () => {
    const routine = read("instructions/routines/rebase-crew-work.md");
    const selectors = [...routine.matchAll(/`(\.environment\.[A-Za-z]+)`/gu)].map((m) => m[1]!);
    expect(new Set(selectors)).toEqual(
      new Set([".environment.hostId", ".environment.path", ".environment.branchName"]),
    );
    for (const selector of selectors) {
      expect(typeof at(THREAD_SHOW, selector), selector).toBe("string");
    }
    // The root holds none of them, so a bare `.hostId` would read null.
    for (const key of ["hostId", "path", "branchName"]) expect(THREAD_SHOW).not.toHaveProperty(key);
  });

  test("crew learn to list their repos and isolate work outside the main one", () => {
    const crew = read("instructions/crew.md");
    expect(crew).toContain('bb environment repos "$BB_ENVIRONMENT_ID" --json');
    expect(crew).toContain("git worktree add -b <branch> <path> origin/main");
    expect(read("instructions/roles/implement.md")).toMatch(/branch, PR and head for each/u);
    expect(read("README.md")).toContain('bb environment repos "$BB_ENVIRONMENT_ID" --json');
  });

  test("Review enumerates independently and Captain checks the inventory", () => {
    const review = read("instructions/roles/review.md");
    expect(review).toContain("Independently enumerate and review every repo");
    expect(review).toContain("bb environment repos <environment id> --json");
    expect(review).toContain("Leave task comments and Implement's report unread");
    const captain = read("instructions/captain.md");
    expect(captain).toContain(
      "Compare Implement's repo inventory with `bb environment repos <environment id> --json`",
    );
  });
});
