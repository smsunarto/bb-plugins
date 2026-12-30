// @vitest-environment jsdom
/** What the review page and the page list show before their reads have answered, and after one failed. */
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { failedRead, mountUnanswered } from "@bb-plugins/testing/unanswered";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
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
import { sourceControlContract } from "../../contract/rpc.ts";
import { accountTag, changeTag, hostTag, PAGE_SOURCES_TAG } from "../../core/ids.ts";
import { reviewPath, type PageSources, type ReviewTab } from "../../core/review.ts";
import type { StackSummary } from "../../core/stack-summary.ts";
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

const slotOptions = (rpc: Partial<Handlers>, until: string) => ({
  experimental_rpcContract: sourceControlContract,
  pluginId: "source-control",
  rpc,
  until,
});

beforeEach(resetReviewStores);
afterEach(cleanup);

test("the page list claims nothing while a restarted server still asks who is signed in", async () => {
  const pageSources = () => ({
    hosts: [],
    accounts: [],
    accountsPending: true,
    accountFailures: [],
  });
  const slot = await mountUnanswered(
    renderSlot,
    { component: PageList },
    {},
    slotOptions({ pageSources }, "[data-testid=sc-filter-all] .animate-pulse"),
  );
  for (const id of ["sc-changes-nav", "sc-review-queue"])
    expect(slot.getByTestId(id).querySelector("[aria-busy=true] .animate-pulse")).not.toBeNull();
});

test.each(["overview", "files", "commits", "conversation"] as const)(
  "the review page's %s and its details claim nothing before GitHub has answered",
  async (tab) => {
    const slot = await mountUnanswered(
      renderSlot,
      { component: PageWithDetails },
      { subPath: reviewPath({ key: KEY, tab }) },
      slotOptions(
        {
          changeDetail: ({ keys }) => mapKeys(keys, unread()),
          checksForChange: ({ keys }) => mapKeys(keys, { read: null, problem: null }),
          reviewForChange: ({ keys }) =>
            mapKeys(keys, makeChangeReview({ forge: { at: null, problem: null } })),
        },
        "[data-testid=sc-review-title]",
      ),
    );
    expect(slot.container.textContent).not.toMatch(/once b|once it|once the/);
    expect(slot.getByLabelText("Reading checks")).toBeTruthy();
    expect(slot.getByLabelText("Reading the review")).toBeTruthy();
  },
);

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

test("the page's first connection opens with no strip over it; a lost one says so", async () => {
  const slot = renderSourceControl(
    PageWithDetails,
    { subPath: reviewPath({ key: KEY }) },
    { changeDetail: ({ keys }) => mapKeys(keys, makeChangeDetail({ row: listed })) },
    { realtimeConnectionState: "connecting" },
  );
  await slot.findByTestId("sc-review-title");
  expect(slot.queryByTestId("sc-review-connection")).toBeNull();
  await slot.setRealtimeConnectionState("reconnecting");
  expect(slot.getByTestId("sc-review-connection").textContent).toContain("Reconnecting to bb…");
});

test("a branch whose pull request is unread shimmers; one with none says so", async () => {
  const local = makeChangeRow({ key: KEY, branch: "scott/route-gh", number: null, state: "local" });
  let forge: ReturnType<typeof unread>["forge"] = { state: "unread" };
  const slot = review(
    { changeDetail: ({ keys }) => mapKeys(keys, unread({ row: local, forge })) },
    "conversation",
  );
  expect(await slot.findByTestId("sc-conversation-loading")).toBeTruthy();
  expect(slot.queryByText(/has a pull request|no pull request/)).toBeNull();
  forge = { state: "read", at: 1 };
  await slot.experimental_invalidateRpc([changeTag(KEY)]);
  expect(await slot.findByText(/This change has no pull request yet/)).toBeTruthy();
  expect(slot.getByText("Checks run once the branch has a pull request.")).toBeTruthy();
  expect(slot.getByText("No comments yet.")).toBeTruthy();
});

test.each([
  { tab: "conversation" as const, loading: "Reading the conversation", button: "Try again" },
  { tab: "files" as const, loading: "Loading files…", button: "Try again" },
  { tab: "overview" as const, loading: "Loading files…", button: "Try again" },
])(
  "when GitHub never answered, $tab says why; Try again shimmers until it answers",
  async ({ tab, loading, button }) => {
    const failed = { read: null, problem: FAILED };
    let detail = unread({ problem: FAILED, forge: { state: "failed", at: null, problem: FAILED } });
    const again = deferred<{ ok: true }>();
    const slot = review(
      {
        changeDetail: ({ keys }) => mapKeys(keys, detail),
        checksForChange: ({ keys }) => mapKeys(keys, failed),
        reviewForChange: ({ keys }) =>
          mapKeys(keys, makeChangeReview({ forge: { at: null, problem: FAILED } })),
        refreshChange: () => again.promise,
        changeConversation: () => ({
          ok: true as const,
          readAt: 1,
          stale: null,
          description: null,
          items: [],
        }),
      },
      tab,
    );
    const page = within(await slot.findByTestId("sc-review-page"));
    fireEvent.click(await page.findByRole("button", { name: button }));
    expect(await page.findByLabelText(loading)).toBeTruthy();
    expect(page.queryByRole("button", { name: button })).toBeNull();
    detail = makeChangeDetail({ row: listed });
    await act(async () => again.resolve({ ok: true }));
    await waitFor(() => expect(page.queryByLabelText(loading)).toBeNull());
    expect(page.queryByRole("button", { name: button })).toBeNull();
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

test("Retry says it is trying where only the comments and the checks were never read", async () => {
  const again = deferred<{ ok: true }>();
  const slot = review({
    changeDetail: ({ keys }) => mapKeys(keys, makeChangeDetail({ row: listed })),
    checksForChange: ({ keys }) => mapKeys(keys, { read: null, problem: FAILED }),
    reviewForChange: ({ keys }) =>
      mapKeys(keys, makeChangeReview({ forge: { at: null, problem: FAILED } })),
    refreshChange: () => again.promise,
  });
  const rail = within(await slot.findByTestId("sc-rail-review"));
  fireEvent.click(await rail.findByRole("button", { name: "Try again" }));
  expect(await rail.findByLabelText("Reading the review")).toBeTruthy();
  expect(rail.queryByText(/Couldn't read the review/)).toBeNull();
  expect(slot.getByLabelText("Reading checks")).toBeTruthy();
  // It failed again: both say so, each with its Retry.
  await act(async () => again.resolve({ ok: true }));
  expect(await rail.findByRole("button", { name: "Try again" })).toBeTruthy();
  expect(slot.getByRole("button", { name: "Retry checks" })).toBeTruthy();
});

test("no comments is not said while SlopCop has not answered", async () => {
  const answer = deferred<unknown>();
  const slot = review({
    changeDetail: ({ keys }) => mapKeys(keys, makeChangeDetail({ row: listed })),
    // SlopCop's own read: the harness answers every plugin's by its name.
    ...({ pullRequestReview: () => answer.promise } as Partial<Handlers>),
  });
  const rail = within(await slot.findByTestId("sc-rail-review"));
  expect(await rail.findByLabelText("Reading the review")).toBeTruthy();
  expect(rail.queryByText("No comments yet.")).toBeNull();
  await act(async () =>
    answer.resolve({
      state: "none",
      finishedAt: null,
      findings: 0,
      canRunAgain: false,
      reason: null,
    }),
  );
  expect(await rail.findByText("No comments yet.")).toBeTruthy();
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

test("a conversation GitHub refused is shown as being read while Try again runs", async () => {
  const { promise, resolve } = deferred<Awaited<ReturnType<Handlers["changeConversation"]>>>();
  let answer: Handlers["changeConversation"] = () => ({ ok: false as const, problem: FAILED });
  const slot = review(
    {
      changeDetail: ({ keys }) => mapKeys(keys, makeChangeDetail({ row: listed })),
      changeConversation: (...input) => answer(...input),
    },
    "conversation",
  );
  const button = await slot.findByRole("button", { name: "Try again" });
  answer = () => promise;
  fireEvent.click(button);
  expect(await slot.findByTestId("sc-conversation-loading")).toBeTruthy();
  await act(async () =>
    resolve({ ok: true, readAt: 1, stale: null, description: null, items: [] }),
  );
  expect(await slot.findByText("No activity yet.")).toBeTruthy();
});

test("a refresh of the change that failed keeps it, and its Retry says it is trying", async () => {
  const answered = mapKeys([KEY], makeChangeDetail({ row: listed }));
  let answer: () => typeof answered | Promise<typeof answered> = () => answered;
  const slot = review({ changeDetail: () => answer() });
  await slot.findByTestId("sc-review-title");
  answer = () => Promise.reject(new Error("bb is away"));
  await slot.experimental_invalidateRpc([changeTag(KEY)]);
  const strip = within(await slot.findByTestId("sc-review-connection", {}, { timeout: 5_000 }));
  expect(strip.getByText("Couldn’t refresh this change.")).toBeTruthy();
  const held = deferred<typeof answered>();
  answer = () => held.promise;
  fireEvent.click(strip.getByRole("button", { name: "Retry" }));
  expect(await strip.findByRole("button", { name: "Retrying…" })).toBeTruthy();
  expect(slot.getByTestId("sc-review-title")).toBeTruthy();
  await act(async () => held.resolve(answered));
  await waitFor(() => expect(slot.queryByTestId("sc-review-connection")).toBeNull());
});

test.each([
  ["changeDetail", /Couldn't read this change/, "Reading this change"],
  ["checksForChange", /Couldn’t read checks/, "Reading checks"],
] as const)(
  "the page takes no other change's failed %s for its own",
  async (method, says, busy) => {
    const at = (branch: string) => ({ subPath: reviewPath({ key: makeKey(branch) }) });
    let answer: (keys: readonly string[]) => unknown = () => null;
    const good: Partial<Handlers> = {
      changeDetail: ({ keys }) =>
        Object.fromEntries(
          keys.map((key) => [
            key,
            makeChangeDetail({ row: { ...listed, key: key as typeof KEY }, revision: null }),
          ]),
        ),
      checksForChange: ({ keys }) =>
        mapKeys(keys, {
          read: { value: { head: "c0ffee1", rows: [], more: false }, at: 1 },
          problem: null,
        }) as never,
    };
    const slot = renderSourceControl(PageWithDetails, at("scott/one"), {
      changeFiles: () => ({ ok: true as const, files: [], more: false }),
      reviewForChange: ({ keys }) => mapKeys(keys, makeChangeReview()),
      ...good,
      [method]: (input: { keys: string[] }) => answer(input.keys) ?? (good[method] as any)(input),
    } as Partial<Handlers>);
    const go = (branch: string) =>
      act(async () => slot.lifecycle.rerender(<PageWithDetails {...at(branch)} />));
    await slot.findByTestId("sc-review-title");
    await act(async () => {});
    answer = () => Promise.reject(new Error("bb is away"));
    await go("scott/two");
    await waitFor(() => expect(slot.container.textContent).toMatch(says));
    // One already read: nothing of its own was refused, also while it is read again.
    answer = () => new Promise(() => {});
    await go("scott/one");
    await slot.findByTestId("sc-review-title");
    await act(async () => {});
    expect(slot.container.textContent).not.toMatch(/couldn.t re(ad|fresh)/i);
    // One being read for the first time.
    await go("scott/three");
    await act(async () => {});
    expect(slot.container.textContent).not.toMatch(/couldn.t re(ad|fresh)/i);
    expect(slot.getAllByLabelText(busy).length).toBeGreaterThan(0);
  },
);

const stackOf = (unanswered: "unread" | "failed" | null = null) =>
  (["scott/top", "scott/route-gh"] as const).map((branch) => ({
    key: makeKey(branch),
    branch,
    number: null,
    state: "local" as const,
    commits: 2,
    current: branch === "scott/route-gh",
    unanswered: branch === "scott/top" ? unanswered : null,
  }));

test.each([
  { unanswered: "unread" as const, badge: null },
  { unanswered: "failed" as const, badge: "Not read" },
  { unanswered: null, badge: "No PR" },
])("a stack's branch reads $badge when its pull request is $unanswered", async (given) => {
  const slot = review({
    changeDetail: ({ keys }) =>
      mapKeys(keys, makeChangeDetail({ row: listed, stack: stackOf(given.unanswered) })),
    stackSummary: () => null,
  });
  const row = (await slot.findAllByTestId("sc-rail-stack-row"))[0]!;
  const badge = row.querySelector("[data-slot=badge]");
  expect(badge?.textContent ?? null).toBe(given.badge);
  expect(row.querySelector(".animate-pulse") !== null).toBe(given.badge === null);
});

test("a stack's sizes shimmer until the summary answers, and stop when it fails", async () => {
  const summary = deferred<StackSummary | null>();
  const slot = review({
    changeDetail: ({ keys }) => mapKeys(keys, makeChangeDetail({ row: listed, stack: stackOf() })),
    stackSummary: () => summary.promise,
  });
  const rows = () => slot.getAllByTestId("sc-rail-stack-row");
  await slot.findAllByTestId("sc-rail-stack-row");
  expect(rows().map((row) => row.querySelectorAll(".animate-pulse").length)).toEqual([1, 1]);
  await act(async () => summary.reject(new Error("gone")));
  await waitFor(() =>
    expect(rows().map((row) => row.querySelectorAll(".animate-pulse").length)).toEqual([0, 0]),
  );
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

test("Retry after the sources could not refresh says it is trying, in the list and the queue", async () => {
  let answer: () => PageSources | Promise<PageSources> = () => SOURCES;
  const slot = list({ pageSources: () => answer() });
  await waitFor(() => expect(slot.getByTestId("sc-filter-all").textContent).toBe("All 0"));
  answer = () => Promise.reject(new Error("bb is away"));
  await slot.experimental_invalidateRpc([PAGE_SOURCES_TAG]);
  await slot.findByText("Sources couldn’t refresh", {}, { timeout: 5_000 });
  const held = deferred<PageSources>();
  answer = () => held.promise;
  fireEvent.click(slot.getAllByRole("button", { name: "Retry" })[0]!);
  await waitFor(() => expect(slot.getAllByRole("button", { name: "Retrying…" })).toHaveLength(2));
  await act(async () => held.resolve(SOURCES));
  await waitFor(() => expect(slot.queryByText("Sources couldn’t refresh")).toBeNull());
});

test("an account that signs in is being read, whatever another's inbox failed with", async () => {
  let logins = ["one"];
  let answer: () => Promise<never> = () => Promise.reject(new Error("bb is away"));
  const inbox = vi.fn(() => answer());
  const slot = list({
    pageSources: () => ({
      ...SOURCES,
      accounts: logins.map((login) => ({ login, active: login === "one" })),
    }),
    inbox,
  });
  const text = () => slot.container.textContent;
  await waitFor(() => expect(text()).toMatch(/Couldn.t read GitHub/), { timeout: 5_000 });
  answer = () => new Promise(() => {});
  logins = ["one", "two"];
  inbox.mockClear();
  await slot.experimental_invalidateRpc([PAGE_SOURCES_TAG]);
  await waitFor(() => expect(inbox).toHaveBeenCalled());
  expect(text()).not.toMatch(/Couldn.t read/);
});

test("rows and counts on screen stay while a restarted server asks again who is signed in", async () => {
  let sources = SOURCES;
  const slot = list({
    pageSources: () => sources,
    inbox: ({ keys }) => mapKeys(keys, makeSourceRows([listed])),
  });
  await waitFor(() => expect(slot.getByTestId("sc-filter-all").textContent).toBe("All 1"));
  sources = { hosts: [], accounts: [], accountsPending: true, accountFailures: [] };
  await slot.experimental_invalidateRpc([PAGE_SOURCES_TAG]);
  await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
  expect(slot.getAllByTestId("sc-nav-row")).toHaveLength(1);
  expect(slot.getByTestId("sc-filter-all").textContent).toBe("All 1");
  // The check ended, and nobody is signed in any more.
  sources = { hosts: [], accounts: [], accountsPending: false, accountFailures: [] };
  await slot.experimental_invalidateRpc([PAGE_SOURCES_TAG]);
  await waitFor(() => expect(slot.queryByTestId("sc-nav-row")).toBeNull());
});

test("a source being read for the first time shimmers in the list's footer, the counts and the queue's end", async () => {
  const slot = list({
    pageSources: () => ({ ...SOURCES, hosts: [{ hostId: "mac", name: "studio-mac" }] }),
    inbox: ({ keys }) => mapKeys(keys, makeSourceRows([{ ...listed, asked: true, mine: false }])),
    hostChanges: ({ keys }) => mapKeys(keys, { read: null, problem: null, checkouts: [] }),
  });
  const line = await slot.findByTestId("sc-source-pending");
  expect(line.querySelector(".bg-warning")).toBeNull();
  expect(line.querySelector(".animate-pulse")).not.toBeNull();
  expect(slot.getByTestId("sc-filter-all").textContent?.trim()).toBe("All");
  const queue = slot.getByTestId("sc-review-queue");
  expect(queue.textContent).toContain("Needs your review");
  // The last thing in the queue, so nothing below it moves when it goes.
  expect(queue.lastElementChild?.getAttribute("aria-label")).toBe("Loading changes");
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

test("rows on screen stay when a restarted server cannot read who is signed in", async () => {
  let sources = SOURCES;
  const slot = list({
    pageSources: () => sources,
    inbox: ({ keys }) => mapKeys(keys, makeSourceRows([listed])),
  });
  await slot.findByTestId("sc-nav-row");
  sources = signInsFailed;
  await slot.experimental_invalidateRpc([PAGE_SOURCES_TAG]);
  expect(await slot.findByTestId("sc-source-problem")).toBeTruthy();
  expect(slot.getAllByTestId("sc-nav-row")).toHaveLength(1);
});

test("after a failed first read, a restarted server's check is still a first answer; an empty one stays", async () => {
  let sources = signInsFailed;
  const slot = list({ pageSources: () => sources });
  const answer = async (next: PageSources) => {
    sources = next;
    await slot.experimental_invalidateRpc([PAGE_SOURCES_TAG]);
    await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
  };
  const queue = within(slot.getByTestId("sc-review-queue"));
  await queue.findByText(/Couldn’t read GitHub accounts/);
  const pending = { ...signInsFailed, accountsPending: true, accountFailures: [] };
  await answer(pending);
  expect(queue.getByLabelText("Loading changes")).toBeTruthy();
  expect(slot.queryByText(/No open changes|Nothing to list yet/)).toBeNull();
  // Nobody is signed in: an answer, which stays while the server asks again.
  await answer({ ...pending, accountsPending: false });
  expect(queue.getByText("No open changes")).toBeTruthy();
  await answer(pending);
  expect(queue.getByText("No open changes")).toBeTruthy();
});

const inboxFailed = { read: null, problem: FAILED };
const hostFailed = {
  read: null,
  problem: null,
  checkouts: [{ path: "/srv/api", problem: FAILED, at: null }],
};
const RETRIES: {
  what: string;
  failed: Partial<Handlers>;
  retry: keyof Handlers;
  read: keyof Handlers;
  tag: string;
}[] = [
  {
    what: "who is signed in",
    failed: { pageSources: () => signInsFailed },
    retry: "retrySignIns",
    read: "pageSources",
    tag: PAGE_SOURCES_TAG,
  },
  {
    what: "an account",
    failed: { inbox: ({ keys }) => mapKeys(keys, inboxFailed) },
    retry: "retryAccount",
    read: "inbox",
    tag: accountTag("smsunarto"),
  },
  {
    what: "a machine",
    failed: {
      pageSources: () => ({ ...SOURCES, hosts: [{ hostId: "mac", name: "studio-mac" }] }),
      hostChanges: ({ keys }) => mapKeys(keys, hostFailed),
    },
    retry: "retryHost",
    read: "hostChanges",
    tag: hostTag("mac"),
  },
];

test.each(RETRIES)(
  "Retry of $what is trying until the read that brings the answer ends, also when that fails",
  async ({ failed, retry, read }) => {
    const asked = deferred<{ ok: true }>();
    const answer = deferred<never>();
    let hold = false;
    const first = failed[read] as (input: unknown) => unknown;
    const slot = list({
      ...failed,
      [retry]: () => asked.promise,
      [read]: (input: unknown) => (hold ? answer.promise : first(input)),
    });
    const queue = within(slot.getByTestId("sc-review-queue"));
    fireEvent.click(await queue.findByRole("button", { name: "Retry" }));
    expect(await queue.findByRole("button", { name: "Retrying…" })).toBeTruthy();
    hold = true;
    await act(async () => asked.resolve({ ok: true }));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(queue.getByRole("button", { name: "Retrying…" })).toBeTruthy();
    await act(async () => answer.reject(new Error("bb is away")));
    expect(await queue.findByRole("button", { name: "Retry" }, { timeout: 5_000 })).toBeTruthy();
  },
);

test.each(RETRIES)(
  "Retry of $what is trying while a read that the server's notice started runs",
  async ({ failed, retry, read, tag }) => {
    const asked = deferred<{ ok: true }>();
    const first = failed[read] as (input: unknown) => unknown;
    let gate: ReturnType<typeof deferred<void>> | null = null;
    let reads = 0;
    const slot = list({
      ...failed,
      [retry]: () => asked.promise,
      [read]: async (input: unknown) => {
        reads += 1;
        await gate?.promise;
        return first(input);
      },
    });
    const queue = within(slot.getByTestId("sc-review-queue"));
    const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
    /** The server stored new rows: the page reads them, and that read stays open until `end`. */
    const notice = async () => {
      const before = reads;
      const open = (gate = deferred<void>());
      // It stays in its own `act` until that read ends, so nothing may open another before.
      const told = slot.experimental_invalidateRpc([tag]);
      await waitFor(() => expect(reads).toBeGreaterThan(before));
      return {
        end: async () => {
          gate = null;
          open.resolve();
          await told;
        },
      };
    };

    fireEvent.click(await queue.findByRole("button", { name: "Retry" }));
    expect(await queue.findByRole("button", { name: "Retrying…" })).toBeTruthy();
    const stored = await notice();
    asked.resolve({ ok: true });
    await settle();
    expect(queue.getByRole("button", { name: "Retrying…" })).toBeTruthy();
    await stored.end();
    expect(await queue.findByRole("button", { name: "Retry" })).toBeTruthy();
    // A later read belongs to no Retry.
    const later = await notice();
    await settle();
    expect(queue.queryByRole("button", { name: "Retrying…" })).toBeNull();
    await later.end();
  },
);

test("a machine that left the list and came back is not still being retried", async () => {
  const asked = deferred<{ ok: true }>();
  let hosts = [{ hostId: "mac", name: "studio-mac" }];
  const slot = list({
    pageSources: () => ({ ...SOURCES, hosts }),
    hostChanges: ({ keys }) => mapKeys(keys, hostFailed),
    retryHost: () => asked.promise,
  });
  const queue = within(slot.getByTestId("sc-review-queue"));
  fireEvent.click(await queue.findByRole("button", { name: "Retry" }));
  expect(await queue.findByRole("button", { name: "Retrying…" })).toBeTruthy();
  const there = hosts;
  hosts = [];
  await slot.experimental_invalidateRpc([PAGE_SOURCES_TAG]);
  await waitFor(() => expect(queue.queryByRole("button", { name: "Retrying…" })).toBeNull());
  await act(async () => asked.resolve({ ok: true }));
  hosts = there;
  await slot.experimental_invalidateRpc([PAGE_SOURCES_TAG]);
  expect(await queue.findByRole("button", { name: "Retry" })).toBeTruthy();
});
