// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, test } from "vitest";
import { renderSlot, type PluginRpcTestHandlers } from "@get-bb/plugin-sdk/testing/app";
import { EMPTY_GUIDE_VIEW, type GuideView } from "../../core/guide.ts";
import { changeKeySchema, type ChangeKey } from "../../core/ids.ts";
import type { ChangeReview } from "../../core/items.ts";
import {
  reviewPath,
  type ChangeDetail,
  type ChangeFile,
  type ChangeRow,
} from "../../core/review.ts";
import { summarizeRevisionFiles, type StackSummary } from "../../core/stack-summary.ts";
import { sourceControlContract } from "../../contract/rpc.ts";
import { resetPendingViewed } from "../guide-data.ts";
import { resetPendingWrites } from "../review-data.ts";
import { ReviewPanel } from "../review-entry.tsx";
import { resetComposerDrafts } from "./composer-drafts.ts";
import { PatchStore, resetPatchStores } from "./patches.ts";
import { resetNavStores } from "./sources.ts";

const sheet = CSSStyleSheet.prototype as unknown as { replaceSync?: (text: string) => void };
sheet.replaceSync ??= () => {};
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;
Element.prototype.scrollTo ??= () => {};

type Handlers = PluginRpcTestHandlers<typeof sourceControlContract>;

const KEY_TOP = changeKeySchema.parse("gh:acme/engine:scott:scott/cardinal-stack-review");
const KEY_01 = changeKeySchema.parse("gh:acme/engine:scott:scott/cardinal-01-core");
const KEY_02 = changeKeySchema.parse("gh:acme/engine:scott:scott/cardinal-02-wire");
const blob = (tag: string) => tag.repeat(40).slice(0, 40);

function makeFile(
  path: string,
  tag: string,
  additions: number,
  deletions = 0,
  kind: ChangeFile["kind"] = "modified",
): ChangeFile {
  return {
    path,
    kind,
    previousPath: kind === "renamed" ? `old/${path}` : null,
    additions,
    deletions,
    binary: false,
    blob: blob(tag),
  };
}

const FILES_01: ChangeFile[] = [
  makeFile("pkg/cardinal/world.go", "1", 120, 12),
  makeFile("pkg/cardinal/moved.go", "2", 0, 0, "renamed"),
  makeFile("pkg/cardinal/world_test.go", "3", 210, 5, "added"),
  makeFile("pkg/cardinal/testdata/replay.golden", "4", 900, 0, "added"),
  makeFile("pkg/cardinal/wire.gen.go", "5", 1800, 0, "added"),
];

const FILES_02: ChangeFile[] = [makeFile("pkg/wire/codec.go", "6", 85, 4)];

function makeRow(key: ChangeKey, branch: string, number: number | null, pos: number): ChangeRow {
  return {
    key,
    repo: "acme/engine",
    title: number ? `PR #${number}: ${branch}` : branch,
    branch,
    baseRef: pos === 1 ? "main" : "scott/cardinal-01-core",
    number,
    url: null,
    author: "scott",
    state: number ? "draft" : "local",
    mine: true,
    asked: false,
    stack: { id: "stack-cardinal", position: pos, size: 2 },
    hostId: "host-a",
    line: number ? "Draft" : "Local",
    chips: [],
    sort: 5,
    updatedAt: "2026-04-01T00:00:00Z",
  };
}

function makeDetail(key: ChangeKey): ChangeDetail {
  const stack = [
    {
      key: KEY_TOP,
      branch: "scott/cardinal-stack-review",
      number: null,
      state: "local" as const,
      commits: 0,
      current: key === KEY_TOP,
    },
    {
      key: KEY_02,
      branch: "scott/cardinal-02-wire",
      number: 1243,
      state: "draft" as const,
      commits: 3,
      current: key === KEY_02,
    },
    {
      key: KEY_01,
      branch: "scott/cardinal-01-core",
      number: 1242,
      state: "draft" as const,
      commits: 5,
      current: key === KEY_01,
    },
  ];
  if (key === KEY_TOP) {
    return {
      state: "change",
      row: makeRow(KEY_TOP, "scott/cardinal-stack-review", null, 3),
      head: null,
      files: null,
      additions: null,
      deletions: null,
      revision: null,
      stack,
      canMarkReady: false,
      ship: [],
      status: { label: "Empty", tone: "local", number: null, noPullRequest: true },
      problem: null,
      at: Date.now(),
    };
  }
  const is01 = key === KEY_01;
  const files = is01 ? FILES_01 : FILES_02;
  return {
    state: "change",
    row: makeRow(
      key,
      is01 ? "scott/cardinal-01-core" : "scott/cardinal-02-wire",
      is01 ? 1242 : 1243,
      is01 ? 1 : 2,
    ),
    head: is01 ? "1".repeat(40) : "2".repeat(40),
    files: files.length,
    additions: files.reduce((sum, file) => sum + file.additions, 0),
    deletions: files.reduce((sum, file) => sum + file.deletions, 0),
    revision: {
      head: is01 ? "1".repeat(40) : "2".repeat(40),
      base: is01 ? "0".repeat(40) : "1".repeat(40),
      source: { kind: "host", hostId: "host-a", path: "/work/cardinal" },
    },
    stack,
    canMarkReady: true,
    ship: [],
    status: { label: "Draft", tone: "draft", number: is01 ? 1242 : 1243, noPullRequest: false },
    problem: null,
    at: Date.now(),
  };
}

function makeStackSummary(currentKey: ChangeKey): StackSummary {
  const s01 = summarizeRevisionFiles(FILES_01);
  const s02 = summarizeRevisionFiles(FILES_02);
  return {
    stackId: "stack-cardinal",
    loading: false,
    branches: [
      {
        key: KEY_TOP,
        branch: "scott/cardinal-stack-review",
        title: "scott/cardinal-stack-review",
        number: null,
        state: "local",
        commits: 0,
        current: currentKey === KEY_TOP,
        files: 0,
        additions: 0,
        deletions: 0,
        categories: null,
        viewedCode: 0,
        totalCode: 0,
        viewedReviewable: 0,
        totalReviewable: 0,
        viewedTotal: 0,
        openFindings: 0,
        unsentDrafts: 0,
        guidePhase: "none",
      },
      {
        key: KEY_02,
        branch: "scott/cardinal-02-wire",
        title: "PR #1243: scott/cardinal-02-wire",
        number: 1243,
        state: "draft",
        commits: 3,
        current: currentKey === KEY_02,
        files: s02.files,
        additions: s02.additions,
        deletions: s02.deletions,
        categories: s02.categories,
        viewedCode: 0,
        totalCode: 1,
        viewedReviewable: 0,
        totalReviewable: 1,
        viewedTotal: 0,
        openFindings: 2,
        unsentDrafts: 1,
        guidePhase: "none",
      },
      {
        key: KEY_01,
        branch: "scott/cardinal-01-core",
        title: "PR #1242: scott/cardinal-01-core",
        number: 1242,
        state: "draft",
        commits: 5,
        current: currentKey === KEY_01,
        files: s01.files,
        additions: s01.additions,
        deletions: s01.deletions,
        categories: s01.categories,
        viewedCode: 1,
        totalCode: 1,
        viewedReviewable: 2,
        totalReviewable: 2,
        viewedTotal: 2,
        openFindings: 0,
        unsentDrafts: 0,
        guidePhase: "done",
      },
    ],
  };
}

const EMPTY_REVIEW: ChangeReview = {
  items: [],
  drafts: [],
  selected: [],
  runs: [],
  forge: { at: null, problem: null },
  batches: [],
  tray: { destination: "agent", target: null },
  viewer: null,
};

function makeHandlers(guideByKey: Record<string, GuideView> = {}): Partial<Handlers> {
  return {
    changeDetail: ({ keys }) =>
      Object.fromEntries(keys.map((key) => [key, makeDetail(key as ChangeKey)])),
    stackSummary: ({ key }) => makeStackSummary(key as ChangeKey),
    checksForChange: ({ keys }) =>
      Object.fromEntries(keys.map((key) => [key, { read: null, problem: null }])),
    changeFiles: ({ key }) => ({
      ok: true as const,
      files: key === KEY_01 ? FILES_01 : FILES_02,
      more: false,
    }),
    changePatches: ({ paths }) => ({
      ok: true as const,
      value: {
        files: paths.map((path) => ({
          path,
          kind: "modified" as const,
          previousPath: null,
          patch: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+new\n`,
          truncated: false,
        })),
      },
    }),
    reviewForChange: ({ keys }) => Object.fromEntries(keys.map((key) => [key, EMPTY_REVIEW])),
    guideForChange: ({ keys }) =>
      Object.fromEntries(keys.map((key) => [key, guideByKey[key] ?? EMPTY_GUIDE_VIEW])),
    openGuide: ({ key }) => guideByKey[key] ?? EMPTY_GUIDE_VIEW,
    setViewed: () => ({ ok: true as const }),
    setViewedBatch: () => ({ ok: true as const }),
  };
}

beforeEach(() => {
  resetPendingViewed();
  resetPendingWrites();
  resetComposerDrafts();
  resetNavStores();
  resetPatchStores();
});

afterEach(() => {
  cleanup();
});

test("PatchStore isolates large files into dedicated single-file batches", async () => {
  const batches: string[][] = [];
  const store = new PatchStore(async (paths) => {
    batches.push([...paths]);
    return { ok: true, value: { files: [] } };
  });
  store.request("src/a.ts", false);
  store.request("proto/gen/Debug.cs", true);
  store.request("src/b.ts", false);
  await waitFor(() => expect(batches).toHaveLength(2));
  expect(batches).toEqual([["src/a.ts", "src/b.ts"], ["proto/gen/Debug.cs"]]);
});

test("FilesView keeps Code and Tests expanded, folds Generated/Test data/pure renames, filters categories, and bulk-marks viewed", async () => {
  const batchCalls: { marks: { path: string; blob: string }[]; viewed: boolean }[] = [];
  const slot = renderSlot(
    { component: ReviewPanel },
    { subPath: reviewPath({ key: KEY_01, tab: "files" }) },
    {
      experimental_rpcContract: sourceControlContract,
      pluginId: "source-control",
      rpc: {
        ...makeHandlers(),
        setViewedBatch: ({ marks, viewed }) => {
          batchCalls.push({ marks, viewed });
          return { ok: true as const };
        },
      } as Handlers,
    },
  );

  const filesRegion = await slot.findByTestId("sc-files");
  const card = (path: string) =>
    within(filesRegion)
      .getAllByTestId("sc-file-card")
      .find((el) => el.getAttribute("data-path") === path)!;

  // Code and Tests start expanded; Generated, Test data, and pure zero-diff renames start folded.
  expect(card("pkg/cardinal/world.go").getAttribute("data-open")).toBe("true");
  expect(card("pkg/cardinal/world_test.go").getAttribute("data-open")).toBe("true");
  expect(card("pkg/cardinal/moved.go").getAttribute("data-open")).toBe("false");
  expect(card("pkg/cardinal/testdata/replay.golden").getAttribute("data-open")).toBe("false");
  expect(card("pkg/cardinal/wire.gen.go").getAttribute("data-open")).toBe("false");

  // Category groups render in Code -> Tests -> Test data -> Generated order.
  expect(
    within(filesRegion)
      .getAllByTestId("sc-category-group")
      .map((el) => el.getAttribute("data-category")),
  ).toEqual(["code", "test", "testdata", "generated"]);

  // Viewed progress shows reviewable vs total counts when folded noise exists.
  const progress = await slot.findByTestId("sc-viewed-progress");
  expect(progress.textContent).toContain("0 of 2 reviewable · 0/5 total");

  // Category filter pill narrows to Tests only; clicking again returns to All.
  const bar = slot.getByTestId("sc-category-bar");
  const testPill = within(bar)
    .getAllByTestId("sc-category-pill")
    .find((el) => el.getAttribute("data-category") === "test")!;
  fireEvent.click(testPill);
  expect(
    within(filesRegion)
      .getAllByTestId("sc-file-card")
      .map((el) => el.getAttribute("data-path")),
  ).toEqual(["pkg/cardinal/world_test.go"]);
  fireEvent.click(testPill);

  // Hide noise hides Generated and Test data.
  fireEvent.click(slot.getByTestId("sc-toggle-noise"));
  expect(
    within(filesRegion)
      .getAllByTestId("sc-file-card")
      .map((el) => el.getAttribute("data-path")),
  ).toEqual(["pkg/cardinal/world.go", "pkg/cardinal/moved.go", "pkg/cardinal/world_test.go"]);

  // Bulk Mark viewed on Code group calls setViewedBatch once and collapses its cards.
  const codeGroup = within(filesRegion)
    .getAllByTestId("sc-category-group")
    .find((el) => el.getAttribute("data-category") === "code")!;
  fireEvent.click(within(codeGroup).getByTestId("sc-group-mark-viewed"));
  await waitFor(() => expect(batchCalls).toHaveLength(1));
  expect(batchCalls[0]).toEqual({
    viewed: true,
    marks: [
      { path: "pkg/cardinal/world.go", blob: blob("1") },
      { path: "pkg/cardinal/moved.go", blob: blob("2") },
    ],
  });
  expect(card("pkg/cardinal/world.go").getAttribute("data-open")).toBe("false");
});

test("StackStepper steps in merge order with buttons and [ / ] shortcuts, and StackOverview shows stack totals", async () => {
  const slot = renderSlot(
    { component: ReviewPanel },
    { subPath: reviewPath({ key: KEY_01, tab: "files" }) },
    {
      experimental_rpcContract: sourceControlContract,
      pluginId: "source-control",
      rpc: makeHandlers() as Handlers,
    },
  );

  const stepper = await slot.findByTestId("sc-stack-stepper");
  expect(within(stepper).getByTestId("sc-stack-position").textContent).toContain("1 of 2");
  expect(within(stepper).getByTestId("sc-stack-prev").hasAttribute("disabled")).toBe(true);
  // Branch 01 is marked reviewed in makeStackSummary, so right button highlights "Next unreviewed".
  expect(within(stepper).getByTestId("sc-stack-next").textContent).toContain("Next unreviewed");

  // Pressing `]` steps to branch 02 keeping the active `files` tab.
  fireEvent.keyDown(window, { key: "]" });
  expect(slot.navigateCalls.at(-1)).toMatchObject({
    method: "toPluginPanel",
    options: { subPath: reviewPath({ key: KEY_02, tab: "files" }) },
  });

  // Opening Stack Overview from the stepper shows bottom-first branch rows and findings/drafts.
  cleanup();
  const overviewSlot = renderSlot(
    { component: ReviewPanel },
    { subPath: reviewPath({ key: KEY_TOP, tab: "overview" }) },
    {
      experimental_rpcContract: sourceControlContract,
      pluginId: "source-control",
      rpc: makeHandlers() as Handlers,
    },
  );
  // An empty 0-commit top wrapper branch lands straight on StackOverview!
  const overview = await overviewSlot.findByTestId("sc-stack-overview");
  expect(
    within(overview)
      .getAllByTestId("sc-stack-overview-row")
      .map((el) => el.getAttribute("data-branch")),
  ).toEqual(["scott/cardinal-01-core", "scott/cardinal-02-wire"]);
  expect(overview.textContent).toContain("2 findings · 1 draft");
  expect(overview.textContent).toContain("Reviewed");

  fireEvent.click(within(overview).getByTestId("sc-stack-start"));
  expect(overviewSlot.navigateCalls.at(-1)).toMatchObject({
    method: "toPluginPanel",
    options: { subPath: reviewPath({ key: KEY_02, tab: "overview" }) },
  });
});
