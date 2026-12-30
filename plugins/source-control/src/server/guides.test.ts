import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { Effect } from "effect";
import { describe, expect, test, vi } from "vite-plus/test";
import type { ChangeKey } from "../core/ids.ts";
import { ENDED_SILENT } from "../core/guide.ts";
import type { FilesResult, ReviewRevision } from "../core/review.ts";
import {
  createGuides,
  endedProblem,
  expandDirectories,
  guideProblem,
  oneLine,
  OUTPUT_DEADLINE_MS,
} from "./guides.ts";
import { CHECKOUT_GONE } from "./review-change.ts";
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

describe("guideProblem", () => {
  test("keeps moved only for a checkout no thread has any more", () => {
    expect(guideProblem({ kind: "moved", detail: CHECKOUT_GONE })).toEqual({
      kind: "moved",
      detail: CHECKOUT_GONE,
    });
    for (const detail of [
      "This Change is not on GitHub.",
      "The pull request has a newer head. Open it again to read it.",
      "Unknown revision source.",
    ])
      expect(guideProblem({ kind: "moved", detail })).toEqual({ kind: "unavailable", detail });
  });
});

describe("runs on their own", () => {
  const KEY = "gh:smsunarto/bb-plugins:smsunarto:scott/gone" as ChangeKey;
  const revision: ReviewRevision = {
    head: "c0ffee",
    base: "b0",
    source: { kind: "host", hostId: "host-a", path: "/work/gone" },
  };
  const ONE_FILE = {
    ok: true as const,
    more: false,
    files: [
      {
        path: "a.ts",
        kind: "modified" as const,
        previousPath: null,
        additions: 1,
        deletions: 0,
        binary: false,
      },
    ],
  };

  function setup(files: () => Effect.Effect<FilesResult> = () => Effect.succeed(ONE_FILE)) {
    const { bb, harness } = createFakePluginHost({ pluginId: "source-control" });
    const store = openStore(bb);
    const guides = createGuides({
      bb,
      store,
      detail: () => ({ state: "change", revision, row: { branch: "scott/gone" } }) as never,
      refresh: () => Effect.void,
      files,
      invalidate: () => {},
      fork: (work) => void Effect.runFork(work),
      now: () => 1,
      model: async () => ({}),
      worktreeHost: {} as never,
      runsAt: () => ({ kind: "here" }),
      checkoutOf: () => null,
    });
    return { store, guides, harness };
  }

  test("says the checkout moved only when the branch's checkout has no thread any more", async () => {
    const { store, guides } = setup();
    guides.open(KEY);
    await vi.waitFor(() => expect(store.guide(KEY)?.state).toBe("failed"));
    expect(store.guide(KEY)).toMatchObject({
      revision: "c0ffee",
      problem: { kind: "moved", detail: CHECKOUT_GONE },
    });
  });

  test("a file read's moved that is no move is stored as unavailable", async () => {
    const detail = "The pull request has a newer head. Open it again to read it.";
    const { store, guides } = setup(() =>
      Effect.succeed({ ok: false as const, problem: { kind: "moved" as const, detail } }),
    );
    guides.open(KEY);
    await vi.waitFor(() => expect(store.guide(KEY)?.state).toBe("failed"));
    expect(store.guide(KEY)?.problem).toEqual({ kind: "unavailable", detail });
  });

  test("a thread arriving claims only a first run; a failed one waits for the page", async () => {
    const { store, guides } = setup();
    const failed = {
      state: "failed" as const,
      threadId: null,
      revision: "0dd0dd",
      guide: null,
      problem: { kind: "failed" as const, site: "bb", detail: "Quota reached." },
      queuedAt: 1,
      startedAt: 1,
      files: null,
    };
    store.putGuide(KEY, failed);
    guides.open(KEY, { firstOnly: true });
    expect(store.guide(KEY)).toMatchObject({ state: "failed", revision: "0dd0dd" });
    // The page opens at c0ffee: a normal claim.
    expect(guides.open(KEY)).toMatchObject({ state: "running" });
  });

  test("a thread arriving claims a first run for an empty row an earlier version left, but not a settled empty one", () => {
    const { store, guides } = setup();
    const empty = {
      state: "none" as const,
      threadId: null,
      revision: null,
      guide: null,
      problem: null,
      queuedAt: 1,
      startedAt: null,
      files: null,
    };
    // Settled with no files at 0dd0dd: it ran, so the hook leaves it for the page.
    store.putGuide(KEY, { ...empty, revision: "0dd0dd" });
    guides.open(KEY, { firstOnly: true });
    expect(store.guide(KEY)).toMatchObject({ state: "none", revision: "0dd0dd" });
    // Never tried at any head: a first run.
    store.putGuide(KEY, empty);
    expect(guides.open(KEY, { firstOnly: true })).toMatchObject({ state: "running" });
  });

  test("a defect inside a start records the head it tried, so opening again at that head waits", async () => {
    const { store, guides } = setup(() => Effect.die(new Error("boom")));
    guides.open(KEY);
    await vi.waitFor(() => expect(store.guide(KEY)?.state).toBe("failed"));
    expect(store.guide(KEY)?.revision).toBe("c0ffee");
    expect(guides.open(KEY)).toMatchObject({ state: "failed", phase: "failed" });
  });

  test("a stopped run whose last message never comes fails at the deadline instead of running on", async () => {
    vi.useFakeTimers();
    try {
      const { store, guides, harness } = setup();
      // A second deadline on the call, as an earlier version had, would be a platform timer.
      const platformTimeout = vi.spyOn(AbortSignal, "timeout");
      let signal: AbortSignal | undefined;
      harness.sdk.stub("threads.output", (args: { signal?: AbortSignal }) => {
        signal = args.signal;
        return new Promise(() => {});
      });
      store.putGuide(KEY, {
        state: "running",
        threadId: "guide-1",
        revision: "c0ffee",
        guide: null,
        problem: null,
        queuedAt: 1,
        startedAt: 1,
        files: [{ path: "a.ts", blob: null }],
      });
      guides.threadEnded("guide-1");
      await vi.advanceTimersByTimeAsync(OUTPUT_DEADLINE_MS - 1);
      expect(store.guide(KEY)?.state).toBe("running");
      // One deadline: a single timer waits, and the call's own signal is the one it aborts.
      expect(vi.getTimerCount()).toBe(1);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(2);
      expect(signal?.aborted).toBe(true);
      expect(platformTimeout).not.toHaveBeenCalled();
      expect(store.guide(KEY)).toMatchObject({
        state: "failed",
        problem: { kind: "failed", detail: ENDED_SILENT },
      });
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });
});
