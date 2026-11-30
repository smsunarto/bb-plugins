import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { Effect } from "effect";
import { describe, expect, test, vi } from "vitest";
import type { ChangeKey } from "../core/ids.ts";
import type { ReviewRevision } from "../core/review.ts";
import { createGuides, endedProblem, ENDED_SILENT, expandDirectories, oneLine } from "./guides.ts";
import { openStore } from "./store.ts";

const PATHS = ["src/a/one.ts", "src/a/two.ts", "src/b.ts", "README.md", "pnpm-lock.yaml"];
const group = (title: string, ...paths: string[]) => ({
  title,
  intro: "",
  files: paths.map((path) => ({ path })),
});
const shape = (placed: ReturnType<typeof expandDirectories>["placed"]) =>
  placed.map((each) => `${each.title}: ${each.files.map((file) => file.path).join(", ")}`);

describe("expandDirectories", () => {
  test("a directory places its files in path order, except those named on their own", () => {
    const { placed, unknown } = expandDirectories(
      [group("Core", "src/"), group("Two first", "src/a/two.ts"), group("Root", "./")],
      PATHS,
    );
    expect(unknown).toEqual([]);
    expect(shape(placed)).toEqual([
      "Core: src/a/one.ts, src/b.ts",
      "Two first: src/a/two.ts",
      "Root: README.md, pnpm-lock.yaml",
    ]);
  });

  test("a path or directory outside the change is refused; a file named twice is placed once", () => {
    const { placed, unknown } = expandDirectories(
      [group("A", "src/b.ts", "lib/", "nope.ts"), group("B", "src/b.ts")],
      PATHS,
    );
    expect(unknown).toEqual(["lib/", "nope.ts"]);
    expect(shape(placed)).toEqual(["A: src/b.ts", "B: "]);
  });
});

describe("a run that ends without a guide", () => {
  test("says its error first, else its last message on one line, else that it said nothing", () => {
    expect(endedProblem({ error: "  Provider\n overloaded ", said: "ignored" })).toEqual({
      kind: "failed",
      site: "bb",
      detail: "The guide run failed: Provider overloaded",
    });
    expect(endedProblem({ said: "\n⚠ Individual quota reached. Resets in 2h36m8s.\n" })).toEqual({
      kind: "failed",
      site: "bb",
      detail:
        "The guide run stopped without a guide. Its last message: “Individual quota reached. Resets in 2h36m8s.”",
    });
    expect(endedProblem({ said: "  " })).toEqual({
      kind: "failed",
      site: "bb",
      detail: ENDED_SILENT,
    });
    expect(oneLine("x".repeat(1000))).toHaveLength(400);
  });
});

describe("a run that cannot start", () => {
  const KEY = "gh:smsunarto/bb-plugins:smsunarto:scott/gone" as ChangeKey;
  const revision: ReviewRevision = {
    head: "c0ffee",
    base: "b0",
    source: { kind: "host", hostId: "host-a", path: "/work/gone" },
  };

  test("says the checkout moved only when the branch's checkout has no thread any more", async () => {
    const { bb } = createFakePluginHost({ pluginId: "source-control" });
    const store = openStore(bb);
    const guides = createGuides({
      bb,
      store,
      detail: () => ({ state: "change", revision, row: { branch: "scott/gone" } }) as never,
      refresh: () => Effect.void,
      files: () =>
        Effect.succeed({
          ok: true,
          more: false,
          files: [
            {
              path: "a.ts",
              kind: "modified",
              previousPath: null,
              additions: 1,
              deletions: 0,
              binary: false,
            },
          ],
        }),
      invalidate: () => {},
      fork: (work) => void Effect.runFork(work),
      now: () => 1,
      model: async () => ({}),
      worktreeHost: {} as never,
      runsAt: () => ({ kind: "here" }),
    });
    guides.open(KEY);
    await vi.waitFor(() => expect(store.guide(KEY)?.state).toBe("failed"));
    expect(store.guide(KEY)).toMatchObject({
      revision: "c0ffee",
      problem: { kind: "moved", detail: "No thread has this checkout any more." },
    });
  });
});
