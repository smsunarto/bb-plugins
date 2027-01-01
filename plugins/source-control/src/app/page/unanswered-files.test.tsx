// @vitest-environment jsdom
/** What a review's Files, Overview, Stack, Commits and Ask show before their reads have answered, and after one failed. */
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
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
import { emptyCategoryCounts } from "../../core/file-category.ts";
import { EMPTY_GUIDE_VIEW, type GuideView } from "../../core/guide.ts";
import { changeTag, stackSummaryTag, type ChangeKey } from "../../core/ids.ts";
import { reviewPath, type ChangeFile, type ReviewTab } from "../../core/review.ts";
import type { StackBranchSummary, StackSummary } from "../../core/stack-summary.ts";
import { ReviewPanel } from "../review-entry.tsx";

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
