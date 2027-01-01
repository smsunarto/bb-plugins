// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import {
  makeChangeDetail,
  makeChangeFile,
  makeChangeRow,
  makeFilePatch,
  mapKeys,
} from "../../../test/builders.ts";
import { installJsdomShims } from "../../../test/jsdom.ts";
import {
  renderSourceControl,
  PageWithDetails,
  resetReviewStores,
  type SourceControlHandlers as Handlers,
} from "../../../test/review-harness.ts";
import { EMPTY_GUIDE_VIEW, type GuideView } from "../../core/guide.ts";
import { changeKeySchema, type ChangeKey } from "../../core/ids.ts";
import { EMPTY_REVIEW } from "../../core/items.ts";
import {
  reviewPath,
  type ChangeDetail,
  type ChangeFile,
  type ChangeRow,
} from "../../core/review.ts";
import { summarizeRevisionFiles, type StackSummary } from "../../core/stack-summary.ts";
import { ReviewPanel } from "../review-entry.tsx";
import { resetBulkRuns } from "./bulk-bar.tsx";

installJsdomShims();

const KEY_TOP = changeKeySchema.parse("gh:acme/engine:scott:scott/cardinal-stack-review");
const KEY_01 = changeKeySchema.parse("gh:acme/engine:scott:scott/cardinal-01-core");
const KEY_02 = changeKeySchema.parse("gh:acme/engine:scott:scott/cardinal-02-wire");
const blob = (tag: string) => tag.repeat(40).slice(0, 40);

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

const FILES_01: ChangeFile[] = [
  makeFile("pkg/cardinal/world.go", "1", 120, 12),
  makeFile("pkg/cardinal/moved.go", "2", 0, 0, "renamed"),
  makeFile("pkg/cardinal/world_test.go", "3", 210, 5, "added"),
  makeFile("pkg/cardinal/testdata/replay.golden", "4", 900, 0, "added"),
  makeFile("pkg/cardinal/wire.gen.go", "5", 1800, 0, "added"),
];

const FILES_02: ChangeFile[] = [makeFile("pkg/wire/codec.go", "6", 85, 4)];

const makeRow = (key: ChangeKey, branch: string, number: number | null, pos: number): ChangeRow =>
  makeChangeRow({
    key,
    repo: "acme/engine",
    title: number ? `PR #${number}: ${branch}` : branch,
    branch,
    baseRef: pos === 1 ? "main" : "scott/cardinal-01-core",
    number,
    author: "scott",
    state: number ? "draft" : "local",
    stack: { id: "stack-cardinal", position: pos, size: 2 },
    hostId: "host-a",
    line: number ? "Draft" : "Local",
    sort: 5,
    updatedAt: "2026-04-01T00:00:00Z",
  });

function makeDetail(key: ChangeKey): ChangeDetail {
  const stack = [
    {
      key: KEY_TOP,
      branch: "scott/cardinal-stack-review",
      number: null,
      state: "local" as const,
      commits: 0,
      current: key === KEY_TOP,
      unanswered: null,
    },
    {
      key: KEY_02,
      branch: "scott/cardinal-02-wire",
      number: 1243,
      state: "draft" as const,
      commits: 3,
      current: key === KEY_02,
      unanswered: null,
    },
    {
      key: KEY_01,
      branch: "scott/cardinal-01-core",
      number: 1242,
      state: "draft" as const,
      commits: 5,
      current: key === KEY_01,
      unanswered: null,
    },
  ];
  if (key === KEY_TOP) {
    return makeChangeDetail({
      row: makeRow(KEY_TOP, "scott/cardinal-stack-review", null, 3),
      head: null,
      files: null,
      additions: null,
      deletions: null,
      revision: null,
      stack,
      status: { label: "Empty", tone: "local", number: null, noPullRequest: true },
    });
  }
  const is01 = key === KEY_01;
  const files = is01 ? FILES_01 : FILES_02;
  return makeChangeDetail({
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
    status: { label: "Draft", tone: "draft", number: is01 ? 1242 : 1243, noPullRequest: false },
  });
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
        unanswered: null,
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
        unanswered: null,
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
        unanswered: null,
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

function makeHandlers(guideByKey: Record<string, GuideView> = {}): Partial<Handlers> {
  return {
    changeDetail: ({ keys }) => mapKeys(keys, (key) => makeDetail(key as ChangeKey)),
    stackSummary: ({ key }) => makeStackSummary(key as ChangeKey),
    checksForChange: ({ keys }) => mapKeys(keys, { read: null, problem: null }),
    changeFiles: ({ key }) => ({
      ok: true as const,
      files: key === KEY_01 ? FILES_01 : FILES_02,
      more: false,
    }),
    changePatches: ({ paths }) => ({
      ok: true as const,
      value: {
        files: paths.map((path) =>
          makeFilePatch(
            path,
            `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+new\n`,
          ),
        ),
      },
    }),
    reviewForChange: ({ keys }) => mapKeys(keys, EMPTY_REVIEW),
    guideForChange: ({ keys }) => mapKeys(keys, (key) => guideByKey[key] ?? EMPTY_GUIDE_VIEW),
    openGuide: ({ key }) => guideByKey[key] ?? EMPTY_GUIDE_VIEW,
    setViewed: () => ({ ok: true as const }),
    setViewedBatch: () => ({ ok: true as const }),
  };
}

beforeEach(resetReviewStores);

afterEach(() => {
  cleanup();
  resetBulkRuns();
});

test("StackStepper steps in merge order with buttons and [ / ] shortcuts, and StackOverview shows stack totals", async () => {
  const slot = renderSourceControl(
    ReviewPanel,
    { subPath: reviewPath({ key: KEY_01, tab: "files" }) },
    makeHandlers(),
  );

  const stepper = await slot.findByTestId("sc-stack-stepper");
  // The bar leads the page: above the header, which follows it.
  const header = slot.getByTestId("sc-review-header");
  expect(stepper.compareDocumentPosition(header) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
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
  const overviewSlot = renderSourceControl(
    ReviewPanel,
    { subPath: reviewPath({ key: KEY_TOP, tab: "overview" }) },
    makeHandlers(),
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

// BBP-364 round 6: one bulk run per window across scopes. The rail's question, open while the
// Stack tab's run writes, waits: its confirm is off and clicking it writes nothing.
test("the rail's Close waits while the Stack tab's run writes", async () => {
  const releases: (() => void)[] = [];
  const writes: string[] = [];
  const slot = renderSourceControl(
    PageWithDetails,
    { subPath: reviewPath({ key: KEY_01, tab: "stack" }) },
    {
      ...makeHandlers(),
      changeForgeAction: (input) => {
        writes.push(input.key);
        return new Promise((resolve) => {
          releases.push(() => resolve({ status: "done" as const }));
        });
      },
    },
  );
  const askClose = async (surface: HTMLElement, select: string) => {
    fireEvent.click(within(surface).getByTestId(select));
    const trigger = within(surface).getByTestId("sc-bulk-actions");
    act(() => {
      trigger.focus();
      fireEvent.keyDown(trigger, { key: "Enter" });
    });
    const close = await slot.findByTestId("sc-bulk-close", {}, { timeout: 4000 });
    await waitFor(() => expect(close.getAttribute("data-disabled")).toBeNull());
    act(() => {
      close.focus();
      fireEvent.keyDown(close, { key: "Enter" });
    });
    return within(surface).findByRole("button", { name: "Close 2" });
  };
  const rail = await slot.findByTestId("sc-rail-stack");
  const overview = await slot.findByTestId("sc-stack-overview");
  const railClose = await askClose(rail, "sc-rail-stack-select");
  fireEvent.click(await askClose(overview, "sc-stack-overview-select"));
  await waitFor(() => expect(writes).toHaveLength(2));

  await waitFor(() => expect(railClose).toHaveProperty("disabled", true));
  fireEvent.click(railClose);
  expect(writes).toHaveLength(2);
  act(() => {
    for (const release of releases) release();
  });
  await waitFor(() =>
    expect(within(overview).getByTestId("sc-bulk-outcome").textContent).toMatch(/^Closed /),
  );
  await waitFor(() => expect(railClose).toHaveProperty("disabled", false));
});
