// @vitest-environment jsdom
/** What a review's Files, Overview, Stack, Commits and Ask show before their reads have answered, and after one failed. */
import { act, cleanup, fireEvent, renderHook, waitFor, within } from "@testing-library/react";
import { failedRead, mountUnanswered } from "@bb-plugins/testing/unanswered";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { useLayoutEffect, useState } from "react";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import {
  deferred,
  makeChangeDetail,
  makeChangeReview,
  makeChangeRow,
  makeKey,
  mapKeys,
} from "../../../test/builders.ts";
import {
  renderSourceControl,
  resetReviewStores,
  type SourceControlHandlers as Handlers,
} from "../../../test/review-harness.ts";
import { sourceControlContract } from "../../contract/rpc.ts";
import { emptyCategoryCounts } from "../../core/file-category.ts";
import { EMPTY_GUIDE_VIEW, type GuideView } from "../../core/guide.ts";
import { changeTag, stackSummaryTag, type ChangeKey } from "../../core/ids.ts";
import { reviewPath, type ChangeFile, type ReviewTab } from "../../core/review.ts";
import type { StackBranchSummary, StackSummary } from "../../core/stack-summary.ts";
import { ReviewPanel } from "../review-entry.tsx";
import { useSettled } from "./hooks.ts";

const KEY = makeKey("scott/route-gh");
const FAILED = { kind: "failed" as const, site: "GitHub", detail: "HTTP 502" };
const listed = makeChangeRow({ key: KEY, branch: "scott/route-gh", number: 482, state: "open" });

const blob = (n: number) => `${n}`.repeat(40);
const file = (path: string, n: number): ChangeFile => ({
  path,
  kind: "modified",
  previousPath: null,
  additions: 3,
  deletions: 1,
  binary: false,
  blob: blob(n),
  generated: false,
});
const FILES = [file("src/a.ts", 1), file("src/a.test.ts", 2)];
const VIEWED: GuideView = { ...EMPTY_GUIDE_VIEW, viewed: [{ path: "src/a.ts", blob: blob(1) }] };

const detail = (overrides: Parameters<typeof makeChangeDetail>[0] = {}) =>
  makeChangeDetail({
    row: listed,
    files: 2,
    revision: { head: "c0ffee", base: "main", source: { kind: "forge", number: 482 } },
    ...overrides,
  });

const known: Partial<Handlers> = {
  changeDetail: ({ keys }) => mapKeys(keys, detail()),
  checksForChange: ({ keys }) => mapKeys(keys, { read: null, problem: null }),
  reviewForChange: ({ keys }) => mapKeys(keys, makeChangeReview()),
  changeFiles: () => ({ ok: true as const, files: FILES, more: false }),
  // jsdom cannot lay a diff out: the cards' headers are what these tests read.
  changePatches: () => new Promise(() => {}),
  changeConversation: () => ({
    ok: true as const,
    readAt: 1,
    stale: null,
    description: null,
    items: [],
  }),
  guideForChange: ({ keys }) => mapKeys(keys, VIEWED),
  openGuide: () => VIEWED,
};

const at = (tab: ReviewTab, rest: { path?: string; commit?: string } = {}) => ({
  subPath: reviewPath({ key: KEY, tab, ...rest }),
});
const review = (rpc: Partial<Handlers>, tab: ReviewTab, rest = {}) =>
  renderSourceControl(ReviewPanel, at(tab, rest), { ...known, ...rpc });
const unanswered = (rpc: Partial<Handlers>, tab: ReviewTab, until: string) =>
  mountUnanswered(renderSlot, { component: ReviewPanel }, at(tab), {
    experimental_rpcContract: sourceControlContract,
    pluginId: "source-control",
    rpc: rpc as Handlers,
    until,
  });

type Slot = ReturnType<typeof review>;
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
const cards = (slot: Slot) =>
  slot
    .queryAllByTestId("sc-file-card")
    .map((card) => [card.dataset.path, card.dataset.open, card.dataset.viewed]);
const toolbarRow = (slot: Slot) =>
  slot.getByRole("region", { name: "Code changes" }).firstElementChild!;

beforeEach(() => {
  resetReviewStores();
  // jsdom scrolls nothing.
  Element.prototype.scrollTo = () => {};
});
afterEach(cleanup);

// ── Files and the Overview ─────────────────────────────────────────────

test("the Files tab shows no file as not viewed before the marks are read", async () => {
  const { changeDetail, checksForChange, changeFiles } = known;
  const slot = await unanswered(
    { changeDetail, checksForChange, changeFiles },
    "files",
    "[data-testid=sc-files]",
  );
  expect(slot.getAllByLabelText("Loading files…")).toHaveLength(2);
  expect(slot.queryByText(/viewed/i)).toBeNull();
});

test.each(["files", "overview"] as const)(
  "on the %s tab the files wait for the viewed marks, so no card opens, then folds",
  async (tab) => {
    const guide = deferred<GuideView>();
    const slot = review(
      { guideForChange: ({ keys }) => guide.promise.then((view) => mapKeys(keys, view)) },
      tab,
      { path: "src/a.test.ts" },
    );
    expect(await slot.findAllByLabelText("Loading files…")).toBeTruthy();
    await settle();
    expect(cards(slot)).toEqual([]);
    expect(slot.queryByTestId("sc-viewed-check")).toBeNull();
    expect(slot.queryByTestId("sc-group-mark-viewed")).toBeNull();
    // The toolbar's row stands already, and so does the progress beside the tabs.
    expect(toolbarRow(slot).className).toContain("min-h-11");
    expect(toolbarRow(slot).querySelector(".animate-pulse")).not.toBeNull();
    const progress = () =>
      slot.getByTestId("sc-tab-files").closest("[role=tablist]")!.nextElementSibling!
        .firstElementChild!;
    expect(progress().className).toContain("animate-pulse");
    await act(async () => guide.resolve(VIEWED));
    // The file the link names is still opened, and the viewed one starts folded.
    await waitFor(() =>
      expect(cards(slot).toSorted()).toEqual([
        ["src/a.test.ts", "true", "false"],
        ["src/a.ts", "false", "true"],
      ]),
    );
    expect(toolbarRow(slot).getAttribute("data-testid")).toBe("sc-file-toolbar");
    expect(progress().textContent).toContain("1 of 2 viewed");
    expect(slot.queryByLabelText("Loading files…")).toBeNull();
  },
);

test.each([
  { tab: "files" as const, text: /Couldn't read your viewed files/ },
  { tab: "overview" as const, text: /Couldn't read the guide/ },
])(
  "when the marks can't be read, $tab says so and draws the files with no boxes; Retry keeps them",
  async ({ tab, text }) => {
    const again = deferred<Record<string, GuideView>>();
    let answer = () => Promise.reject<Record<string, GuideView>>(new Error("bb is away"));
    const slot = review({ guideForChange: () => answer() }, tab);
    expect(await slot.findByText(text, {}, { timeout: 5_000 })).toBeTruthy();
    expect(cards(slot).map(([, open, viewed]) => [open, viewed])).toEqual([
      ["true", undefined],
      ["true", undefined],
    ]);
    for (const id of ["sc-viewed-check", "sc-group-mark-viewed", "sc-viewed-progress"])
      expect(slot.queryByTestId(id)).toBeNull();
    const first = slot.getAllByTestId("sc-file-card")[0]!;
    fireEvent.click(within(first).getByRole("button", { name: /src/, expanded: true }));
    expect(first.dataset.open).toBe("false");
    answer = () => again.promise;
    fireEvent.click(slot.getByRole("button", { name: "Try again" }));
    await settle();
    // It is trying: a shimmer in the notice's place, over the same cards, as the reader left them.
    expect(slot.queryByText(text)).toBeNull();
    expect(slot.getAllByTestId("sc-file-card")[0] === first).toBe(true);
    expect(first.dataset.open).toBe("false");
    expect(first.parentElement!.parentElement!.querySelector(".animate-pulse")).not.toBeNull();
    await act(async () => again.resolve(mapKeys([KEY], VIEWED)));
    await waitFor(() => expect(slot.getAllByTestId("sc-viewed-check")).toHaveLength(2));
    expect(slot.getAllByTestId("sc-file-card")[0] === first).toBe(true);
  },
);

test("marks another change could not read are not this one's failure, and wait for its own read", async () => {
  const OTHER = makeKey("scott/other");
  const mine = deferred<Record<string, GuideView>>();
  let first = true;
  let go!: (subPath: string) => void;
  function Steps() {
    const [subPath, set] = useState(reviewPath({ key: OTHER, tab: "files" }));
    useLayoutEffect(() => {
      go = set;
    }, []);
    return <ReviewPanel subPath={subPath} />;
  }
  const drawn: string[] = [];
  const slot = renderSourceControl(
    Steps,
    {},
    {
      ...known,
      changeDetail: ({ keys }) =>
        mapKeys(keys, (key) => detail({ row: { ...listed, key: key as ChangeKey } })),
      guideForChange: ({ keys }) => {
        if (first) return Promise.reject(new Error("bb is away"));
        expect(keys).toContain(KEY);
        return mine.promise;
      },
    },
  );
  await slot.findByText(/Couldn't read your viewed files/, {}, { timeout: 5_000 });
  first = false;
  const watch = new MutationObserver(() => {
    if (slot.queryByText(/Couldn't read/)) drawn.push("failure");
    if (slot.queryByTestId("sc-file-card")) drawn.push("card");
  });
  act(() => go(reviewPath({ key: KEY, tab: "files" })));
  watch.observe(slot.container, { childList: true, subtree: true });
  await slot.findAllByLabelText("Loading files…");
  await settle();
  expect(drawn).toEqual([]);
  watch.disconnect();
  await act(async () => mine.resolve(mapKeys([KEY, OTHER], VIEWED)));
  await waitFor(() => expect(slot.getAllByTestId("sc-viewed-check")).toHaveLength(2));
});

test("files that can't be read say so at once, and nothing shimmers for them, whatever the guide does", async () => {
  const again = deferred<Awaited<ReturnType<Handlers["changeFiles"]>>>();
  let answer: Handlers["changeFiles"] = () => ({ ok: false as const, problem: FAILED });
  const slot = review(
    { guideForChange: () => new Promise(() => {}), changeFiles: (...input) => answer(...input) },
    "files",
  );
  const button = await slot.findByRole("button", { name: "Try again" });
  expect(slot.getByTestId("sc-files").querySelector(".animate-pulse")).toBeNull();
  answer = () => again.promise;
  fireEvent.click(button);
  expect(await slot.findAllByLabelText("Loading files…")).toHaveLength(2);
  expect(slot.queryByRole("button", { name: "Try again" })).toBeNull();
});

test("a commit's files, which have no marks, don't wait for them", async () => {
  const id = "c".repeat(40);
  const host = { kind: "host" as const, hostId: "host-a", path: "/srv/api" };
  const slot = review(
    {
      guideForChange: () => new Promise(() => {}),
      changeDetail: ({ keys }) =>
        mapKeys(keys, detail({ revision: { head: id, base: "b", source: host } })),
      changeCommits: () => ({
        ok: true as const,
        commits: [{ id, subject: "One", createdAt: null, conflicted: false }] as never,
        more: false,
      }),
    },
    "commits",
    { commit: id },
  );
  await waitFor(() => expect(cards(slot)).toHaveLength(2));
  expect(slot.queryByTestId("sc-viewed-check")).toBeNull();
});

test("a pull request GitHub has not answered for keeps the toolbar's row over its files", async () => {
  const slot = review(
    {
      changeDetail: ({ keys }) =>
        mapKeys(keys, detail({ revision: null, forge: { state: "unread" } })),
    },
    "overview",
  );
  await slot.findByLabelText("Loading files…");
  expect(toolbarRow(slot).querySelector(".animate-pulse")).not.toBeNull();
});

test("a file's header shimmers until GitHub's comments are in; a failure says so with a Retry", async () => {
  let forge: ReturnType<typeof makeChangeReview>["forge"] = { at: null, problem: null };
  const again = deferred<{ ok: true }>();
  const slot = review(
    {
      reviewForChange: ({ keys }) => mapKeys(keys, makeChangeReview({ forge })),
      refreshChange: () => again.promise,
    },
    "files",
  );
  expect(await slot.findAllByLabelText("Reading comments")).toHaveLength(2);
  const answer = async (next: typeof forge) => {
    forge = next;
    await slot.experimental_invalidateRpc([`${changeTag(KEY)}:review`]);
  };
  await answer({ at: null, problem: FAILED });
  expect(await slot.findByText(/Couldn't read the comments/)).toBeTruthy();
  expect(slot.queryByLabelText("Reading comments")).toBeNull();
  fireEvent.click(slot.getByRole("button", { name: "Try again" }));
  expect(await slot.findAllByLabelText("Reading comments")).toHaveLength(2);
  expect(slot.queryByText(/Couldn't read the comments/)).toBeNull();
  forge = { at: 1, problem: null };
  await act(async () => again.resolve({ ok: true }));
  await answer(forge);
  await waitFor(() => expect(slot.queryByLabelText("Reading comments")).toBeNull());
  // A later read that fails leaves the comments on screen, and says nothing here.
  await answer({ at: 1, problem: FAILED });
  expect(slot.queryByText(/Couldn't read the comments/)).toBeNull();
});

test("Retry on the comments never shows the old failure while they are read again", async () => {
  let read: Handlers["reviewForChange"] = ({ keys }) =>
    mapKeys(keys, makeChangeReview({ forge: { at: null, problem: FAILED } }));
  const slot = review(
    { reviewForChange: (...input) => read(...input), refreshChange: () => ({ ok: true as const }) },
    "files",
  );
  await slot.findByText(/Couldn't read the comments/);
  const comments = deferred<Awaited<ReturnType<typeof read>>>();
  read = () => comments.promise;
  fireEvent.click(slot.getByRole("button", { name: "Try again" }));
  // The Change's own read is back; the comments' is not.
  await settle();
  expect(slot.queryByText(/Couldn't read the comments/)).toBeNull();
  expect(slot.getAllByLabelText("Reading comments")).toHaveLength(2);
  await act(async () =>
    comments.resolve(mapKeys([KEY], makeChangeReview({ forge: { at: 1, problem: null } }))),
  );
  await waitFor(() => expect(slot.queryByLabelText("Reading comments")).toBeNull());
  expect(slot.queryByText(/Couldn't read the comments/)).toBeNull();
});

test.each([1280, 390])(
  "with no revision yet, the viewed progress has its place while GitHub is asked, %ipx wide",
  async (width) => {
    const was = window.innerWidth;
    window.innerWidth = width;
    try {
      let now = detail({ revision: null, forge: { state: "unread" } });
      const slot = review({ changeDetail: ({ keys }) => mapKeys(keys, now) }, "files");
      await slot.findByLabelText("Loading files…");
      const place = () => slot.container.querySelector(width < 600 ? ".w-10" : ".w-37");
      expect(place()?.className).toContain("animate-pulse");
      now = detail({ revision: null, forge: { state: "read", at: 1 } });
      await slot.experimental_invalidateRpc([changeTag(KEY)]);
      await waitFor(() => expect(place() === null).toBe(true));
    } finally {
      window.innerWidth = was;
    }
  },
);

test("a read has settled for the key it is asked about, and each visit asks again", () => {
  const hook = renderHook(
    ({ key, done }: { key: string | null; done: boolean }) => useSettled(key, done),
    { initialProps: { key: "a" as string | null, done: false } },
  );
  const at = (key: string | null, done: boolean) => {
    hook.rerender({ key, done });
    return hook.result.current;
  };
  expect(hook.result.current).toBe(false);
  expect(at("a", true)).toBe(true);
  // Its Retry keeps what was drawn.
  expect(at("a", false)).toBe(true);
  expect(at("b", false)).toBe(false);
  expect(at("a", false)).toBe(false);
  // With no key there is nothing to wait for, at first as later.
  expect(at(null, false)).toBe(true);
  expect(at("a", false)).toBe(false);
  let renders = 0;
  const none = renderHook(() => {
    renders += 1;
    return useSettled(null, false);
  });
  expect(none.result.current).toBe(true);
  expect(renders).toBe(1);
});

// ── The stack ──────────────────────────────────────────────────────────

const BRANCHES = [KEY, makeKey("scott/two"), makeKey("scott/three")];
/** Top of the stack first, as the server lists it; the page is on the bottom one. */
const stack = BRANCHES.map((key, index) => ({
  key,
  branch: `scott/${["one", "two", "three"][index]}`,
  number: index + 1,
  state: "open" as const,
  commits: 2,
  current: index === 0,
  unanswered: null,
})).toReversed();
/** `viewed` by branch, bottom first: its one file viewed or not, or null while it is measured. */
const summaryOf = (viewed: readonly (boolean | null)[], loading: boolean): StackSummary => ({
  stackId: "s",
  loading,
  branches: stack.map((entry): StackBranchSummary => {
    const seen = viewed[BRANCHES.indexOf(entry.key)]!;
    const n = seen === null ? null : 1;
    const code = { files: 1, additions: 9, deletions: 0 };
    const count = seen ? 1 : 0;
    return {
      ...entry,
      title: entry.branch,
      files: n,
      additions: n,
      deletions: n,
      categories: seen === null ? null : { ...emptyCategoryCounts(), code },
      viewedCode: count,
      totalCode: 1,
      viewedReviewable: count,
      totalReviewable: 1,
      viewedTotal: count,
      openFindings: 0,
      unsentDrafts: 0,
      guidePhase: "none",
    };
  }),
});
const stacked: Handlers["changeDetail"] = ({ keys }) =>
  mapKeys(keys, (key) => detail({ row: { ...listed, key: key as ChangeKey }, stack }));
/** The card over the branches: its counts, button and sizes. */
const head = (slot: Slot) => slot.getByTestId("sc-stack-overview").firstElementChild as HTMLElement;

test("the Stack tab counts nothing as unreviewed, and starts nowhere, before the stack is read", async () => {
  const slot = await unanswered(
    { changeDetail: stacked, checksForChange: known.checksForChange },
    "stack",
    "[data-testid=sc-stack-overview]",
  );
  expect(head(slot).textContent).toContain("6 commits");
  expect(head(slot).textContent).not.toMatch(/\/3|Start|Continue/);
  expect(head(slot).querySelector(".animate-pulse")).not.toBeNull();
});

test("a stack still being measured offers a place to start only once it is known", async () => {
  let summary = summaryOf([true, null, false], true);
  const slot = review({ changeDetail: stacked, stackSummary: () => summary }, "stack");
  await waitFor(() => expect(head(slot).textContent).toContain("Code"));
  expect(slot.queryByTestId("sc-stack-start")).toBeNull();
  expect(head(slot).textContent).not.toMatch(/\d\/3|Calculating/);
  const answer = async (next: StackSummary) => {
    summary = next;
    await slot.experimental_invalidateRpc(BRANCHES.map(stackSummaryTag));
    await settle();
  };
  // The bottom two are known, and the second is where the review goes on.
  await answer(summaryOf([true, false, null], true));
  expect(slot.getByTestId("sc-stack-start").textContent).toBe("Continue review");
  expect(head(slot).textContent).not.toMatch(/\d\/3/);
  // The bottom one is not reviewed, but one above may be: "Start from bottom" could be wrong.
  await answer(summaryOf([false, null, null], true));
  expect(slot.queryByTestId("sc-stack-start")).toBeNull();
  await answer(summaryOf([true, true, false], false));
  expect(head(slot).textContent).toContain("2/3 reviewed");
  expect(head(slot).querySelector(".animate-pulse")).toBeNull();
  fireEvent.click(slot.getByTestId("sc-stack-start"));
  expect(slot.navigateCalls.at(-1)).toMatchObject({
    options: { subPath: reviewPath({ key: BRANCHES[2]!, tab: "files" }) },
  });
});

test("a stack that can't be read says so with no count; Retry shimmers", async () => {
  const { read, retry } = failedRead();
  const slot = review({ changeDetail: stacked, stackSummary: read }, "stack");
  expect(await slot.findByText(/Couldn't read every branch/, {}, { timeout: 5_000 })).toBeTruthy();
  expect(head(slot).textContent).not.toContain("reviewed");
  expect(head(slot).querySelector(".animate-pulse")).toBeNull();
  expect(slot.queryByTestId("sc-stack-start")).toBeNull();
  await retry(slot.container);
  expect(head(slot).querySelector(".animate-pulse")).not.toBeNull();
});

test.each([
  { name: "the first branch", viewed: [null, false, true] },
  { name: "a branch, with none reviewed below it", viewed: [false, null, null] },
])("when $name can't be measured, no button guesses where to start", async ({ viewed }) => {
  const slot = review(
    { changeDetail: stacked, stackSummary: () => summaryOf(viewed, false) },
    "stack",
  );
  await slot.findByText(/Couldn't read every branch/);
  expect(slot.queryByTestId("sc-stack-start")).toBeNull();
  expect(head(slot).querySelector(".animate-pulse")).toBeNull();
});

test("a stack's Retry has the server read its branches again first; a refresh of its own shimmers nothing", async () => {
  const again = deferred<{ ok: true }>();
  const asked: unknown[] = [];
  let answer: () => StackSummary | Promise<StackSummary> = () =>
    summaryOf([true, false, null], false);
  const slot = review(
    {
      changeDetail: stacked,
      stackSummary: () => answer(),
      refreshChange: (input) => {
        asked.push(input);
        return again.promise;
      },
    },
    "stack",
  );
  await slot.findByText(/Couldn't read every branch/);
  const shimmers = () => head(slot).querySelector(".animate-pulse") !== null;
  const background = deferred<StackSummary>();
  answer = () => background.promise;
  const refreshed = slot.experimental_invalidateRpc([stackSummaryTag(BRANCHES[1]!)]);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(shimmers()).toBe(false);
  background.resolve(summaryOf([true, false, null], false));
  await refreshed;
  answer = () => summaryOf([true, false, true], false);
  fireEvent.click(slot.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(shimmers()).toBe(true));
  expect(asked).toEqual([{ key: KEY }]);
  await act(async () => again.resolve({ ok: true }));
  await waitFor(() => expect(head(slot).textContent).toContain("2/3 reviewed"));
  expect(shimmers()).toBe(false);
});

test("one branch that can't be measured says so, and Retry shows that it is trying", async () => {
  let answer: () => StackSummary | Promise<StackSummary> = () =>
    summaryOf([true, false, null], false);
  const slot = review({ changeDetail: stacked, stackSummary: () => answer() }, "stack");
  await slot.findByText(/Couldn't read every branch/);
  expect(slot.getByTestId("sc-stack-start").textContent).toBe("Continue review");
  const again = deferred<StackSummary>();
  answer = () => again.promise;
  fireEvent.click(slot.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(head(slot).querySelector(".animate-pulse")).not.toBeNull());
  // What was read stays.
  expect(slot.getByTestId("sc-stack-start").textContent).toBe("Continue review");
  await act(async () => again.resolve(summaryOf([true, false, true], false)));
  await waitFor(() => expect(head(slot).textContent).toContain("2/3 reviewed"));
});

test("the bar over a stack counts, and names the next unreviewed branch, only once they are read", async () => {
  const first = deferred<StackSummary>();
  let answer: () => StackSummary | Promise<StackSummary> = () => first.promise;
  const slot = review({ changeDetail: stacked, stackSummary: () => answer() }, "files");
  await slot.findByTestId("sc-stack-stepper");
  const position = () => slot.getByTestId("sc-stack-position");
  const shimmers = () => position().querySelector(".animate-pulse") !== null;
  const step = () => slot.getByTestId("sc-stack-next").getAttribute("aria-label");
  expect(shimmers()).toBe(true);
  await act(async () => first.resolve(summaryOf([true, null, false], true)));
  await settle();
  // The second may be reviewed too: the step is the plain next one, and the count waits.
  expect(position().textContent).toBe("1 of 3");
  expect(shimmers()).toBe(true);
  expect(step()).toBe("Next branch (]): scott/two");
  const next = async (summary: StackSummary) => {
    answer = () => summary;
    await slot.experimental_invalidateRpc(BRANCHES.map(stackSummaryTag));
    await settle();
  };
  await next(summaryOf([true, true, false], false));
  expect(position().textContent).toBe("1 of 32/3");
  expect(shimmers()).toBe(false);
  expect(step()).toBe("Next unreviewed: scott/three");
  // One that can't be measured: no count, and nothing is still coming.
  await next(summaryOf([true, null, false], false));
  expect(position().textContent).toBe("1 of 3");
  expect(shimmers()).toBe(false);
  expect(step()).toBe("Next branch (]): scott/two");
});

test("the next branch's marks are read ahead, so a step to it does not wait", async () => {
  const asked = new Set<string>();
  const slot = review(
    {
      changeDetail: stacked,
      stackSummary: () => summaryOf([false, false, false], false),
      guideForChange: ({ keys }) => {
        for (const key of keys) asked.add(key);
        return mapKeys(keys, VIEWED);
      },
    },
    "files",
  );
  await slot.findByTestId("sc-stack-next");
  await waitFor(() => expect([...asked]).toContain(BRANCHES[1]!));
});

// ── Commits ────────────────────────────────────────────────────────────

test("commits load as rows under a heading; Try again after a refusal does so again", async () => {
  type Answer = Awaited<ReturnType<Handlers["changeCommits"]>>;
  let next = deferred<Answer>();
  const slot = review({ changeCommits: () => next.promise }, "commits");
  const rows = await slot.findByLabelText("Loading commits…");
  expect(rows.children).toHaveLength(4);
  // The heading's place, above the card.
  expect(rows.parentElement!.previousElementSibling!.className).toContain("animate-pulse");
  await act(async () => next.resolve({ ok: false, problem: FAILED }));
  const button = await slot.findByRole("button", { name: "Try again" });
  expect(slot.queryByLabelText("Loading commits…")).toBeNull();
  next = deferred<Answer>();
  fireEvent.click(button);
  expect(await slot.findByLabelText("Loading commits…")).toBeTruthy();
  expect(slot.queryByRole("button", { name: "Try again" })).toBeNull();
  await act(async () => next.resolve({ ok: true, commits: [], more: false }));
  expect(await slot.findByText("No commits yet.")).toBeTruthy();
});
