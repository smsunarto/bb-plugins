// @vitest-environment jsdom
/** What the review page and the page list show before their reads have answered, and after one failed. */
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { failedRead } from "@bb-plugins/testing/unanswered";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import {
  deferred,
  makeChangeDetail,
  makeChangeReview,
  makeChangeRow,
  makeHostRows,
  makeKey,
  makeSourceRows,
  mapKeys,
} from "../../../test/builders.ts";
import {
  PageWithDetails,
  renderSourceControl,
  resetReviewStores,
  type SourceControlHandlers as Handlers,
} from "../../../test/review-harness.ts";
import { reviewPath, type PageSources, type ReviewTab } from "../../core/review.ts";
import { ReviewPanel, ReviewSidebar } from "../review-entry.tsx";

const KEY = makeKey("scott/route-gh");
const SOURCES: PageSources = {
  hosts: [],
  accounts: [{ login: "smsunarto", active: true }],
  accountsPending: false,
  accountFailures: [],
};
const FAILED = { kind: "failed" as const, site: "GitHub", detail: "HTTP 502" };

const listed = makeChangeRow({ key: KEY, branch: "scott/route-gh", number: 482, state: "open" });
/** A pull request an inbox lists and nothing has read, as the server answers for it. */
const unread = (overrides: Parameters<typeof makeChangeDetail>[0] = {}) =>
  makeChangeDetail({
    row: listed,
    head: null,
    files: null,
    additions: null,
    deletions: null,
    revision: null,
    forge: { state: "unread" },
    ...overrides,
  });

function PageList() {
  return (
    <>
      <ReviewSidebar subPath="" />
      <ReviewPanel subPath="" />
    </>
  );
}

beforeEach(resetReviewStores);
afterEach(cleanup);

const review = (rpc: Partial<Handlers>, tab: ReviewTab = "overview") =>
  renderSourceControl(
    PageWithDetails,
    { subPath: reviewPath({ key: KEY, tab }) },
    {
      changeFiles: () => ({ ok: true as const, files: [], more: false }),
      checksForChange: ({ keys }) => mapKeys(keys, { read: null, problem: null }),
      reviewForChange: ({ keys }) => mapKeys(keys, makeChangeReview()),
      ...rpc,
    },
  );

test("the details' Retry reads the pull request again, and never calls unread comments the last ones", async () => {
  const asked: unknown[] = [];
  const again = deferred<{ ok: true }>();
  const slot = review({
    changeDetail: ({ keys }) =>
      mapKeys(keys, unread({ forge: { state: "failed", at: null, problem: FAILED } })),
    checksForChange: ({ keys }) => mapKeys(keys, { read: null, problem: FAILED }),
    reviewForChange: ({ keys }) =>
      mapKeys(keys, makeChangeReview({ forge: { at: null, problem: FAILED } })),
    refreshChange: (input) => {
      asked.push(input);
      return again.promise;
    },
  });
  const rail = within(await slot.findByTestId("sc-rail-review"));
  expect(await rail.findByText(/Couldn't read the review/)).toBeTruthy();
  expect(rail.queryByText(/last GitHub comments|No comments yet/)).toBeNull();
  fireEvent.click(slot.getByRole("button", { name: "Retry checks" }));
  expect(await slot.findByLabelText("Reading checks")).toBeTruthy();
  expect(await rail.findByLabelText("Reading the review")).toBeTruthy();
  expect(asked).toEqual([{ key: KEY }]);
  // It failed again: both say so, and nothing shimmers on.
  await act(async () => again.resolve({ ok: true }));
  expect(await slot.findByRole("button", { name: "Retry checks" })).toBeTruthy();
  expect(rail.queryByLabelText("Reading the review")).toBeNull();
});

test("a failed refresh of a pull request already read keeps what is on screen", async () => {
  const problem = FAILED;
  const slot = review(
    {
      changeDetail: ({ keys }) =>
        mapKeys(
          keys,
          makeChangeDetail({ row: listed, problem, forge: { state: "failed", at: 1, problem } }),
        ),
      reviewForChange: ({ keys }) => mapKeys(keys, makeChangeReview({ forge: { at: 1, problem } })),
      changeConversation: () => ({
        ok: true as const,
        readAt: 1,
        stale: null,
        description: null,
        items: [],
      }),
    },
    "conversation",
  );
  expect(await slot.findByText("No activity yet.")).toBeTruthy();
  expect(await slot.findByText(/These are the last GitHub comments bb read/)).toBeTruthy();
});

const list = (rpc: Partial<Handlers>) =>
  renderSourceControl(
    PageList,
    {},
    {
      pageSources: () => SOURCES,
      inbox: ({ keys }) => mapKeys(keys, makeSourceRows([])),
      hostChanges: ({ keys }) => mapKeys(keys, makeHostRows([])),
      ...rpc,
    },
  );

test("a failed first read of the sources says so with no counts; Retry goes back to the shimmer", async () => {
  const { read, retry } = failedRead();
  const slot = list({ pageSources: read });
  expect(await slot.findByText("Couldn’t load sources", {}, { timeout: 5_000 })).toBeTruthy();
  expect(slot.getByTestId("sc-filter-all").textContent?.trim()).toBe("All");
  expect(slot.container.querySelector(".animate-pulse")).toBeNull();
  await retry(slot.container);
  expect(slot.getByTestId("sc-changes-nav").querySelector("[aria-busy=true]")).not.toBeNull();
});

const signInsFailed: PageSources = {
  hosts: [],
  accounts: [],
  accountsPending: false,
  accountFailures: [
    {
      hostId: null,
      name: "the bb server",
      problem: { kind: "unavailable", detail: "GitHub CLI timed out." },
    },
  ],
};

test("a failed read of who is signed in says why in the list and the queue, and its Retry reads again", async () => {
  let sources = signInsFailed;
  const again = deferred<{ ok: true }>();
  const slot = list({
    pageSources: () => sources,
    inbox: ({ keys }) => mapKeys(keys, makeSourceRows([listed])),
    retrySignIns: () => again.promise,
  });
  const nav = within(slot.getByTestId("sc-changes-nav"));
  const queue = within(slot.getByTestId("sc-review-queue"));
  const why = /Couldn’t read GitHub accounts on the bb server. GitHub CLI timed out./;
  expect(await nav.findByText(why)).toBeTruthy();
  expect(queue.getByText(why)).toBeTruthy();
  expect(slot.queryByText(/No open changes|Nothing to list yet|Nothing needs you/)).toBeNull();
  expect(slot.getByTestId("sc-filter-all").textContent?.trim()).toBe("All");
  expect(slot.container.querySelector(".animate-pulse")).toBeNull();
  fireEvent.click(queue.getByRole("button", { name: "Retry" }));
  expect(await queue.findByRole("button", { name: "Retrying…" })).toBeTruthy();
  sources = SOURCES;
  await act(async () => again.resolve({ ok: true }));
  expect(await nav.findByTestId("sc-nav-row")).toBeTruthy();
  expect(slot.queryByText(why)).toBeNull();
});
