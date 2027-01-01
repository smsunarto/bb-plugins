import { Effect } from "effect";
import { describe, expect, onTestFinished, test } from "vite-plus/test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { makeBranch as buildBranch, makeChangeFile } from "../../test/builders.ts";
import type { Branch, Placement, WorkspaceValue } from "../core/change.ts";
import { changeKeySchema, stackSummaryTag } from "../core/ids.ts";
import { type ChangeFile } from "../core/review.ts";
import { isBranchReviewed, summarizeRevisionFiles } from "../core/stack-summary.ts";
import { changeDetail, localMatch } from "./review-change.ts";
import { createStackSummary, withStackSummaryTags } from "./stack-summary.ts";
import { openStore } from "./store.ts";

const blob = (tag: string) => tag.repeat(40).slice(0, 40);

const makeBranch = (name: string, head: string | null, commits: number, moreCommits = 0): Branch =>
  buildBranch({
    name,
    head,
    status: commits > 0 ? "pushed" : "empty",
    push: "none",
    ahead: 0,
    commits: Array.from({ length: commits }, (_, index) => ({
      id: `${head ?? "0"}${index}`,
      subject: `${name} commit ${index}`,
      createdAt: "2026-04-01T00:00:00Z",
      conflicted: false,
    })),
    moreCommits,
  });

const makeFile = (
  path: string,
  tag: string,
  additions: number,
  deletions = 0,
  kind: ChangeFile["kind"] = "modified",
): ChangeFile =>
  makeChangeFile(path, {
    kind,
    previousPath: kind === "renamed" ? `old/${path}` : null,
    additions,
    deletions,
    blob: blob(tag),
  });

const KEY_TOP = changeKeySchema.parse("gh:acme/engine:scott:scott/stack-review");
const KEY_02 = changeKeySchema.parse("gh:acme/engine:scott:scott/02-wire");
const KEY_01 = changeKeySchema.parse("gh:acme/engine:scott:scott/01-core");

const PLACEMENT: Placement = {
  hostId: "host-a",
  hostName: "dev-pc",
  path: "/work/engine-review",
  environmentId: "env-a",
};

const WORKSPACE: WorkspaceValue = {
  provider: "git",
  path: PLACEMENT.path,
  commonDir: "/work/engine/.git",
  checkedOut: "scott/stack-review",
  github: { repo: { owner: "acme", name: "engine" }, headOwner: "scott" },
  uncommitted: [],
  moreUncommitted: 0,
  conflicted: [],
  stacks: [
    {
      key: "scott/01-core",
      branches: [
        makeBranch("scott/stack-review", null, 0),
        makeBranch("scott/02-wire", "2".repeat(40), 3, 2),
        makeBranch("scott/01-core", "1".repeat(40), 4, 0),
      ],
    },
  ],
  target: {
    ref: "origin/main",
    head: "0".repeat(40),
    behind: 0,
    base: null,
    lastFetched: null,
  },
};

describe("store + createStackSummary", () => {
  test("setViewedBatch, revisionSummary, stackOf real commits, and background stack fill", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "source-control" });
    onTestFinished(() => harness.lifecycle.dispose());
    const store = openStore(bb);
    store.setPlacement("thr_1", { state: "checkout", placement: PLACEMENT }, 100);
    store.setLocal(PLACEMENT.hostId, PLACEMENT.path, {
      read: { value: WORKSPACE, at: 100 },
      problem: null,
    });

    // stackOf reports real commit totals (including moreCommits), not hardcoded 0.
    const match = localMatch(store, KEY_02)!;
    const detail = changeDetail(KEY_02, {
      match,
      forge: { read: null, problem: null },
      fromInbox: null,
      forgeOf: store.forge,
      revisionSummary: (base, head) => store.revisionSummary(base, head),
    });
    expect(detail.state).toBe("change");
    if (detail.state === "change") {
      expect(detail.stack?.map((entry) => [entry.branch, entry.commits])).toEqual([
        ["scott/stack-review", 0],
        ["scott/02-wire", 5],
        ["scott/01-core", 4],
      ]);
    }

    // setViewedBatch writes multiple marks atomically and unmarks them cleanly.
    const marks = [
      { path: "pkg/core.go", blob: blob("a") },
      { path: "pkg/core_test.go", blob: blob("b") },
    ];
    expect(store.setViewedBatch(KEY_01, marks, true)).toBe(true);
    expect(store.setViewedBatch(KEY_01, marks, true)).toBe(false);
    expect(store.viewed(KEY_01)).toHaveLength(2);

    // Pre-seed branch 01 summary; branch 02 starts missing and warms in background.
    store.setRevisionSummary(
      "0".repeat(40),
      "1".repeat(40),
      summarizeRevisionFiles([
        makeFile("pkg/core.go", "a", 80, 10),
        makeFile("pkg/core_test.go", "b", 120, 0),
        makeFile("pkg/core.gen.go", "c", 500, 0),
      ]),
    );

    const invalidated: string[][] = [];
    const warmed: string[] = [];
    const pendingJobs: Promise<void>[] = [];
    const api = createStackSummary({
      store,
      paths: { state: () => null },
      warmHostSummary: (key, rev) =>
        Effect.sync(() => {
          warmed.push(`${key}@${rev.base.slice(0, 4)}..${rev.head.slice(0, 4)}`);
          store.setRevisionSummary(
            rev.base,
            rev.head,
            summarizeRevisionFiles([makeFile("pkg/wire.go", "d", 40, 2)]),
          );
        }),
      invalidate: (tags) => invalidated.push([...tags]),
      fork: (work) => {
        pendingJobs.push(Effect.runPromise(work));
      },
      now: () => 1_000,
    });

    const first = api.summary(KEY_01)!;
    expect(first.loading).toBe(true);
    const b01 = first.branches.find((b) => b.key === KEY_01)!;
    const b02 = first.branches.find((b) => b.key === KEY_02)!;
    expect(b01.files).toBe(3);
    expect(b01.viewedCode).toBe(1);
    expect(b01.totalCode).toBe(1);
    expect(b01.viewedReviewable).toBe(2);
    expect(b01.totalReviewable).toBe(2);
    expect(isBranchReviewed(b01)).toBe(true);
    expect(b02.files).toBeNull();

    await Promise.all(pendingJobs);
    expect(warmed).toEqual([`${KEY_02}@1111..2222`]);
    expect(invalidated.at(-1)).toEqual(
      expect.arrayContaining([
        stackSummaryTag(KEY_TOP),
        stackSummaryTag(KEY_02),
        stackSummaryTag(KEY_01),
      ]),
    );

    const second = api.summary(KEY_01)!;
    expect(second.loading).toBe(false);
    expect(second.branches.find((b) => b.key === KEY_02)?.files).toBe(1);
    expect(second.branches.find((b) => b.key === KEY_02)?.categories?.code.additions).toBe(40);

    // Guide / review tag invalidations on any branch expand to all stack-summary tags.
    const expanded = withStackSummaryTags(store, [`change:${KEY_01}:guide`]);
    expect(expanded).toEqual(
      expect.arrayContaining([
        `change:${KEY_01}:guide`,
        stackSummaryTag(KEY_TOP),
        stackSummaryTag(KEY_02),
        stackSummaryTag(KEY_01),
      ]),
    );
  });

  test("a failed branch waits for its cooldown, unless a person asks: then it is read at once", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "source-control" });
    onTestFinished(() => harness.lifecycle.dispose());
    const store = openStore(bb);
    store.setPlacement("thr_1", { state: "checkout", placement: PLACEMENT }, 100);
    store.setLocal(PLACEMENT.hostId, PLACEMENT.path, {
      read: { value: WORKSPACE, at: 100 },
      problem: null,
    });
    let now = 1_000;
    const warmed: string[] = [];
    const told: string[] = [];
    const jobs: Promise<void>[] = [];
    const api = createStackSummary({
      store,
      paths: { state: () => null },
      warmHostSummary: (key) =>
        Effect.suspend(() => {
          warmed.push(key);
          return Effect.fail({ kind: "failed", site: "dev-pc", detail: "No answer." } as const);
        }),
      invalidate: (tags) => told.push(...tags),
      fork: (work) => {
        jobs.push(Effect.runPromise(work));
      },
      now: () => now,
    });
    const read = async () => {
      const { loading } = api.summary(KEY_01)!;
      await Promise.all(jobs);
      return loading;
    };
    expect(await read()).toBe(true);
    expect(warmed.toSorted()).toEqual([KEY_01, KEY_02].toSorted());
    now += 1_000;
    expect(await read()).toBe(false);
    expect(warmed).toHaveLength(2);
    // Asked from any of its branches, the whole stack's readers read again, and find it loading.
    told.length = 0;
    api.retry(KEY_02);
    expect(told).toContain(stackSummaryTag(KEY_01));
    expect(await read()).toBe(true);
    expect(warmed).toHaveLength(4);
    // Its two failed again. Once those are cleared, another Retry has nothing to tell anyone.
    api.retry(KEY_01);
    told.length = 0;
    api.retry(KEY_01);
    expect(told).toEqual([]);
    expect(await read()).toBe(true);
    expect(warmed).toHaveLength(6);
    expect(await read()).toBe(false);
    expect(warmed).toHaveLength(6);
  });
});
