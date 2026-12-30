// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import { useLayoutEffect, useState } from "react";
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
import { changeKeySchema, changeTag, type ChangeKey } from "../../core/ids.ts";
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
import { PatchStore } from "./patches.ts";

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
  const slot = renderSourceControl(
    ReviewPanel,
    { subPath: reviewPath({ key: KEY_01, tab: "files" }) },
    {
      ...makeHandlers(),
      setViewedBatch: ({ marks, viewed }) => {
        batchCalls.push({ marks, viewed });
        return { ok: true as const };
      },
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

  expect(progress.title).toBe("Code: 0/2 · Tests: 0/1 · Test data: 0/1 · Generated: 0/1");

  // Filters stay reachable while reading and support toggling a category back off.
  const options = async () => {
    fireEvent.keyDown(slot.getByRole("button", { name: "Diff options" }), { key: "Enter" });
    return within(await slot.findByTestId("sc-category-bar"));
  };
  fireEvent.click((await options()).getByText("Tests"));
  expect(
    within(filesRegion)
      .getAllByTestId("sc-file-card")
      .map((el) => el.getAttribute("data-path")),
  ).toEqual(["pkg/cardinal/world_test.go"]);
  fireEvent.click((await options()).getByText("Tests"));

  // Hide noise hides Generated and Test data.
  fireEvent.click((await options()).getByText("Hide generated and test data"));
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
  expect(progress.title).toBe("Code: 2/2 · Tests: 0/1 · Test data: 0/1 · Generated: 0/1");
  expect(progress.textContent).toContain("1 of 2 reviewable · 2/5 total");
  expect(card("pkg/cardinal/world.go").getAttribute("data-open")).toBe("false");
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

// BBP-364 rounds 2-3: a run started on the Stack tab keeps its bar and outcome when a refresh
// folds the stack, until the reader dismisses the outcome.
test("the Stack tab keeps a bulk run and its outcome when a refresh folds the stack", async () => {
  let folded = false;
  let reads = 0;
  const releases: (() => void)[] = [];
  const writes: string[] = [];
  const slot = renderSourceControl(
    ReviewPanel,
    { subPath: reviewPath({ key: KEY_01, tab: "stack" }) },
    {
      ...makeHandlers(),
      changeDetail: ({ keys }) => {
        reads += 1;
        return mapKeys(keys, (key) => {
          const detail = makeDetail(key as ChangeKey);
          return folded && detail.state === "change" ? { ...detail, stack: null } : detail;
        });
      },
      changeForgeAction: (input) => {
        writes.push(input.key);
        return new Promise((resolve) => {
          releases.push(() => resolve({ status: "done" as const }));
        });
      },
    },
  );
  const overview = await slot.findByTestId("sc-stack-overview");
  fireEvent.click(within(overview).getByTestId("sc-stack-overview-select"));
  await waitFor(() =>
    expect(within(overview).getByTestId("sc-bulk-count").textContent).toBe("2 selected"),
  );
  const trigger = within(overview).getByTestId("sc-bulk-actions");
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
  fireEvent.click(await slot.findByRole("button", { name: "Close 2" }));
  await waitFor(() => expect(writes).toHaveLength(2));

  folded = true;
  const before = reads;
  await slot.experimental_invalidateRpc([changeTag(KEY_01)]);
  await waitFor(() => expect(reads).toBeGreaterThan(before));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  expect(slot.getByTestId("sc-stack-overview")).toBeTruthy();
  expect(slot.getByTestId("sc-bulk-bar")).toBeTruthy();
  act(() => {
    for (const release of releases) release();
  });
  await waitFor(() => expect(slot.getByTestId("sc-bulk-outcome").textContent).toMatch(/^Closed /));
  fireEvent.click(slot.getByRole("button", { name: "Dismiss" }));
  await waitFor(() => expect(slot.queryByTestId("sc-stack-overview")).toBeNull());
});

// BBP-364 round 5: the overview Overview or Files shows while a wrapper has no revision is for
// reading. It offers no Select, and neither keys nor modified clicks start one, so no run can
// outlive it onto another tab.
test.each(["overview", "files"] as const)(
  "the wrapper's automatic overview on %s offers no Select",
  async (tab) => {
    const slot = renderSourceControl(
      ReviewPanel,
      { subPath: reviewPath({ key: KEY_TOP, tab }) },
      makeHandlers(),
    );
    const overview = await slot.findByTestId("sc-stack-overview");
    expect(within(overview).queryByTestId("sc-stack-overview-select")).toBeNull();
    const [row] = within(overview).getAllByTestId("sc-stack-overview-row");
    fireEvent.keyDown(row!, { key: "x" });
    fireEvent.keyDown(row!, { key: "a", metaKey: true });
    fireEvent.keyDown(row!, { key: "a", ctrlKey: true });
    const navigations = slot.navigateCalls.length;
    fireEvent.click(row!, { shiftKey: true });
    expect(slot.navigateCalls.length).toBe(navigations + 1);
    expect(within(overview).queryByRole("checkbox")).toBeNull();
    expect(slot.queryByTestId("sc-bulk-bar")).toBeNull();
  },
);

// BBP-364 round 4: the pin holds the overview only on the tab the run started on, so a run started
// on a branch's Stack tab does not take over its Overview tab.
test("a run pinned on the Stack tab leaves the Overview tab alone", async () => {
  const releases: (() => void)[] = [];
  const writes: string[] = [];
  let setSubPath!: (next: string) => void;
  function Harness() {
    const [subPath, set] = useState(reviewPath({ key: KEY_01, tab: "stack" }));
    useLayoutEffect(() => {
      setSubPath = set;
    }, []);
    return <ReviewPanel subPath={subPath} />;
  }
  const slot = renderSourceControl(
    Harness,
    {},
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
  const overview = await slot.findByTestId("sc-stack-overview");
  fireEvent.click(within(overview).getByTestId("sc-stack-overview-select"));
  const trigger = within(overview).getByTestId("sc-bulk-actions");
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
  fireEvent.click(await slot.findByRole("button", { name: "Close 2" }));
  await waitFor(() => expect(writes).toHaveLength(2));

  act(() => setSubPath(reviewPath({ key: KEY_01, tab: "overview" })));
  await waitFor(() =>
    expect(slot.getByRole("tab", { name: "Overview" }).getAttribute("aria-selected")).toBe("true"),
  );
  expect(slot.queryByTestId("sc-stack-overview")).toBeNull();
  act(() => {
    for (const release of releases) release();
  });
});

// BBP-364 round 6: a run belongs to its scope, not to the bar that started it. Leaving the Stack
// tab mid-run unmounts the bar; coming back re-attaches to the run, and its outcome shows. The
// Stack tab stays listed while the run holds it, even when a refresh folds the stack meanwhile.
test.each([
  ["", false],
  [" while the stack folds", true],
] as const)(
  "a Close started on the Stack tab shows its outcome after a trip to Overview and back%s",
  async (_, fold) => {
    let folded = false;
    let reads = 0;
    const releases: (() => void)[] = [];
    const writes: string[] = [];
    let setSubPath!: (next: string) => void;
    function Harness() {
      const [subPath, set] = useState(reviewPath({ key: KEY_01, tab: "stack" }));
      useLayoutEffect(() => {
        setSubPath = set;
      }, []);
      return <ReviewPanel subPath={subPath} />;
    }
    const slot = renderSourceControl(
      Harness,
      {},
      {
        ...makeHandlers(),
        changeDetail: ({ keys }) => {
          reads += 1;
          return mapKeys(keys, (key) => {
            const detail = makeDetail(key as ChangeKey);
            return folded && detail.state === "change" ? { ...detail, stack: null } : detail;
          });
        },
        changeForgeAction: (input) => {
          writes.push(input.key);
          return new Promise((resolve) => {
            releases.push(() => resolve({ status: "done" as const }));
          });
        },
      },
    );
    const overview = await slot.findByTestId("sc-stack-overview");
    fireEvent.click(within(overview).getByTestId("sc-stack-overview-select"));
    const trigger = within(overview).getByTestId("sc-bulk-actions");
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
    fireEvent.click(await slot.findByRole("button", { name: "Close 2" }));
    await waitFor(() => expect(writes).toHaveLength(2));

    act(() => setSubPath(reviewPath({ key: KEY_01, tab: "overview" })));
    await waitFor(() => expect(slot.queryByTestId("sc-stack-overview")).toBeNull());
    if (fold) {
      folded = true;
      const before = reads;
      await slot.experimental_invalidateRpc([changeTag(KEY_01)]);
      await waitFor(() => expect(reads).toBeGreaterThan(before));
      await waitFor(() => expect(slot.queryByTestId("sc-stack-stepper")).toBeNull());
    }
    // The way back stays: the Stack tab is listed while its run or outcome waits.
    expect(slot.getByRole("tab", { name: /^Stack/ })).toBeTruthy();
    act(() => setSubPath(reviewPath({ key: KEY_01, tab: "stack" })));
    const back = await slot.findByTestId("sc-stack-overview");
    // The bar is back with the run still going, and the selection held meanwhile.
    await waitFor(() => expect(within(back).getByTestId("sc-bulk-bar")).toBeTruthy());
    expect(within(back).getByTestId("sc-stack-overview-select")).toHaveProperty("disabled", true);
    act(() => {
      for (const release of releases) release();
    });
    await waitFor(() =>
      expect(within(back).getByTestId("sc-bulk-outcome").textContent).toMatch(/^Closed /),
    );
    fireEvent.click(slot.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(slot.queryByTestId("sc-bulk-bar")).toBeNull());
  },
);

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
