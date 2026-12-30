// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { useLayoutEffect, useMemo, useState } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import {
  makeBranch,
  makeChangeDetail,
  makeChangeFile,
  makeChangeReview,
  makeChangeRow,
  makeFilePatch,
  makeKey,
  makePullRequest,
  makeReviewItem,
  mapKeys,
} from "../../../test/builders.ts";
import {
  PageWithDetails,
  renderSourceControl,
  resetReviewStores,
  type SourceControlHandlers as Handlers,
} from "../../../test/review-harness.ts";
import type { PullRequest } from "../../core/change.ts";
import { reviewTag } from "../../core/ids.ts";
import { reviewPath, type ChangeDetail } from "../../core/review.ts";
import { attentionChips, changeState, shipPath, type ChangeSummary } from "../../core/status.ts";
import { useChangeReview } from "../review-data.ts";
import { ReviewPanel, STARTED_CLOSED } from "../review-entry.tsx";
import { DETAILS_TAB, DetailsTab } from "./details.tsx";
import { ReviewHostContext } from "./hooks.ts";
import { usePullRequestRead, type PullRequestRead } from "./pull-request-read.ts";

const toasts = vi.hoisted(() => [] as string[]);
vi.mock("sonner", () => {
  const record = (message: string) => void toasts.push(message);
  return { toast: { success: record, error: record } };
});

const KEY = makeKey("scott/forge-host");
const OTHER = makeKey("scott/other");
const HEAD = "c0ffee";

function detailOf(
  each: string,
  given: { pr?: Partial<PullRequest> | null; ahead?: number; uncommitted?: number } = {},
): Extract<ChangeDetail, { state: "change" }> {
  const key = each === KEY ? KEY : OTHER;
  const branch = key === KEY ? "scott/forge-host" : "scott/other";
  const pullRequest =
    given.pr === null
      ? null
      : makePullRequest({ number: key === KEY ? 482 : 483, isDraft: false, ...given.pr });
  const summary: ChangeSummary = {
    key,
    onGitHub: true,
    branch: makeBranch({
      name: branch,
      head: HEAD,
      ahead: given.ahead ?? 0,
      remote: given.pr === null ? null : { ref: `origin/${branch}`, name: branch },
      status: given.pr === null ? "unpushed" : given.ahead ? "ahead" : "pushed",
    }),
    pullRequest,
    uncommitted: given.uncommitted ?? 0,
    conflicted: false,
    findings: 0,
  };
  return makeChangeDetail({
    row: makeChangeRow({
      key,
      branch,
      title: pullRequest ? `Title of ${branch}` : branch,
      number: pullRequest?.number ?? null,
      url: pullRequest?.url ?? null,
      state: pullRequest ? "open" : "local",
      chips: attentionChips(summary),
    }),
    head: HEAD,
    files: 1,
    ship: shipPath(summary),
    status: changeState(summary),
    revision: { head: HEAD, base: "aaa111", source: { kind: "forge", number: 482 } },
  });
}

const item = makeReviewItem({
  id: "gh:1",
  title: "Why here?",
  anchor: { path: "src/a.ts", line: 1, startLine: null, side: "RIGHT", head: HEAD },
});

const handlers = (
  detail: (key: string) => ChangeDetail,
  extra: Partial<Handlers> = {},
): Partial<Handlers> => ({
  changeDetail: ({ keys }) => mapKeys(keys, detail),
  checksForChange: ({ keys }) => mapKeys(keys, { read: null, problem: null }),
  changeFiles: () => ({ ok: true as const, files: [makeChangeFile("src/a.ts")], more: false }),
  changePatches: () => ({ ok: true as const, value: { files: [makeFilePatch("src/a.ts", "")] } }),
  reviewForChange: ({ keys }) =>
    mapKeys(keys, (key) => makeChangeReview({ items: key === KEY ? [item] : [] })),
  askForChange: ({ keys }) => mapKeys(keys, { threadId: null }),
  ...extra,
});

let moveTo!: (subPath: string) => void;
function Page({ start }: { start: string }) {
  const [subPath, set] = useState(start);
  useLayoutEffect(() => {
    moveTo = set;
  }, []);
  return <PageWithDetails subPath={subPath} />;
}

/** The review as a thread's Review tab hosts it, with no sidebar of bb's beside it. */
function InThread() {
  const host = useMemo(() => ({ go: () => undefined, threadId: "thread-a" }), []);
  return (
    <ReviewHostContext.Provider value={host}>
      <ReviewPanel subPath={reviewPath({ key: KEY })} />
    </ReviewHostContext.Provider>
  );
}

const page = (detail: (key: string) => ChangeDetail, extra?: Partial<Handlers>) =>
  renderSourceControl(Page, { start: reviewPath({ key: KEY }) }, handlers(detail, extra));

beforeEach(() => {
  resetReviewStores();
  toasts.length = 0;
});
afterEach(cleanup);

test("a sidebar nobody can see reads nothing for the open Change", async () => {
  const asked: string[] = [];
  const read = <K extends keyof Handlers>(method: K, handler: Handlers[K]) =>
    ({ [method]: (...args: never[]) => (asked.push(method), (handler as any)(...args)) }) as object;
  const all = handlers((key) => detailOf(key));
  const counted = Object.assign(
    {},
    ...Object.entries(all).map(([method, handler]) => read(method as keyof Handlers, handler!)),
  );
  const open = (tabVisible: boolean) =>
    renderSourceControl(DetailsTab, { subPath: reviewPath({ key: KEY }) }, counted, { tabVisible });
  const hidden = open(false);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(asked).toEqual([]);
  hidden.unmount();
  const shown = open(true);
  expect(await shown.findByText("Why here?")).toBeTruthy();
  expect(asked).toContain("checksForChange");
});

test("the sidebar tab follows the page's Change, and names none on the queue", async () => {
  const slot = page((key) => detailOf(key));
  const tab = within(await slot.findByTestId("sc-details-tab"));
  expect(await tab.findByText("Why here?")).toBeTruthy();

  act(() => moveTo(reviewPath({ key: OTHER })));
  // Not even for a render does the last Change's review stay beside the next one.
  expect(tab.queryByText("Why here?")).toBeNull();
  expect(await tab.findByText(/No comments yet/)).toBeTruthy();

  act(() => moveTo(""));
  expect(tab.getByText("Open a change to see its checks and review.")).toBeTruthy();
  expect(tab.queryByText("Checks")).toBeNull();
});

test("a review's writes leave what is known of the pull request alone, and its Retry reads the comments", async () => {
  const seen = new Set<PullRequestRead>();
  let retry!: () => void;
  const read = detailOf(KEY) as Parameters<typeof usePullRequestRead>[0];
  // As the sidebar tab: no review is shared around it, and a section beside it shows the comments.
  function Shell() {
    const pr = usePullRequestRead(read);
    useLayoutEffect(() => {
      seen.add(pr);
      retry = pr.retry;
    });
    return <Comments />;
  }
  let shown = 0;
  function Comments() {
    const { review } = useChangeReview(KEY);
    return <p>{review ? `read ${review.items[0]?.title}` : null}</p>;
  }
  const slot = renderSourceControl(
    Shell,
    {},
    handlers((key) => detailOf(key), {
      reviewForChange: ({ keys }) =>
        mapKeys(keys, makeChangeReview({ items: [{ ...item, title: `v${++shown}` }] })),
      refreshChange: () => ({ ok: true as const }),
    }),
  );
  await slot.findByText("read v1");
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  seen.clear();
  await slot.experimental_invalidateRpc([reviewTag(KEY)]);
  await slot.findByText("read v2");
  expect(seen.size).toBeLessThanOrEqual(1);
  act(() => retry());
  await slot.findByText("read v3");
});

test("the tab says what it is doing before a Change is read, and why it cannot be", async () => {
  let answer: ChangeDetail = { state: "pending" } as ChangeDetail;
  const pending = renderSourceControl(
    DetailsTab,
    { subPath: reviewPath({ key: KEY }) },
    handlers(() => answer),
  );
  expect(await pending.findByLabelText("Reading this change")).toBeTruthy();
  pending.unmount();
  resetReviewStores();
  answer = { state: "missing", problem: null };
  const missing = renderSourceControl(
    DetailsTab,
    { subPath: reviewPath({ key: OTHER }) },
    handlers(() => answer),
  );
  expect(await missing.findByText("bb doesn't know this change.")).toBeTruthy();
});

test("a browser's first visit closes the sidebar bb opens; later visits leave it as the reader had it", async () => {
  localStorage.removeItem(STARTED_CLOSED);
  const visit = () =>
    renderSourceControl(
      Page,
      { start: reviewPath({ key: KEY }) },
      handlers((key) => detailOf(key)),
      { experimental_panel: { close: () => true } },
    );
  const first = visit();
  await first.findByTestId("sc-review-title");
  act(() => moveTo(""));
  await first.findByTestId("sc-review-queue");
  expect(first.experimental_panelCalls).toEqual([{ method: "close" }]);
  first.unmount();

  const second = visit();
  await second.findByTestId("sc-review-title");
  expect(second.experimental_panelCalls).toEqual([]);
});

test("where nothing can be stored the sidebar is left alone, not closed at every visit", async () => {
  localStorage.removeItem(STARTED_CLOSED);
  const store = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("no storage");
  });
  try {
    const slot = page((key) => detailOf(key));
    await slot.findByTestId("sc-review-title");
    expect(slot.experimental_panelCalls).toEqual([]);
  } finally {
    store.mockRestore();
  }
});

test("with the sidebar closed the header still says what holds the Change back, and a press opens the tab", async () => {
  const slot = page((key) =>
    detailOf(key, {
      pr: {
        checks: { passed: 3, failed: 2, pending: 1 },
        reviewDecision: "changes-requested",
        mergeable: "conflicting",
      },
      ahead: 1,
      uncommitted: 2,
    }),
  );
  const signals = await slot.findByTestId("sc-review-signals");
  await waitFor(() =>
    expect(signals.getAttribute("aria-label")).toBe(
      "Checks and review: Conflicts with main · 2 checks failed · Changes requested · " +
        "1 check running · 2 uncommitted · Unpushed commits · 1 open item",
    ),
  );
  // Where the header has room for one word of it, the tab still lists what nothing else does.
  const branch = await slot.findByTestId("sc-details-branch");
  expect(
    within(branch)
      .getAllByRole("listitem")
      .map((line) => line.textContent),
  ).toEqual(["Conflicts with main", "2 uncommitted", "Unpushed commits"]);
  fireEvent.click(signals);
  expect(slot.experimental_panelCalls).toEqual([
    { method: "openTab", options: { tab: DETAILS_TAB } },
  ]);
  expect(slot.queryByTestId("sc-ship-path")).toBeNull();
});

test("with nothing to say the header adds no button on the page, and keeps the way in beside a thread", async () => {
  const none = {
    reviewForChange: ({ keys }: { keys: string[] }) => mapKeys(keys, makeChangeReview()),
  };
  const slot = page((key) => detailOf(key), none);
  await slot.findByTestId("sc-review-title");
  expect(slot.queryByTestId("sc-review-signals")).toBeNull();
  slot.unmount();

  const beside = renderSourceControl(
    InThread,
    {},
    handlers((key) => detailOf(key), none),
  );
  const button = await beside.findByTestId("sc-review-signals");
  expect(button.textContent).toBe("Checks and review");
  expect(button.getAttribute("aria-expanded")).toBe("false");
  expect(beside.queryByRole("complementary", { name: "Checks and review" })).toBeNull();
  fireEvent.click(button);
  expect(button.getAttribute("aria-expanded")).toBe("true");
  expect(beside.getByRole("complementary", { name: "Checks and review" })).toBeTruthy();
  expect(beside.experimental_panelCalls).toEqual([]);
});

test("the header reads state, number, title; without a pull request it starts with the title and the state follows below", async () => {
  const slot = page((key) => detailOf(key));
  const title = await slot.findByTestId("sc-review-title");
  const state = slot.getByTestId("sc-review-state");
  const line = title.parentElement!;
  expect(line.textContent).toBe("#482Title of scott/forge-host");
  expect(state.compareDocumentPosition(line)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  expect(slot.queryByRole("button", { name: "Back to changes" })).toBeNull();
  expect(slot.queryByRole("button", { name: "Ask agent" })).toBeNull();
  slot.unmount();
  resetReviewStores();

  const local = page((key) => detailOf(key, { pr: null }));
  const branch = await local.findByTestId("sc-review-title");
  expect(branch.parentElement!.textContent).toBe("scott/forge-host");
  expect(branch.compareDocumentPosition(local.getByTestId("sc-review-state"))).toBe(
    Node.DOCUMENT_POSITION_FOLLOWING,
  );
  // The branch is the title: pressing it copies it, and it is not named a second time.
  expect(local.getAllByTestId("sc-copy-branch")).toHaveLength(1);
  expect(branch.contains(local.getByTestId("sc-copy-branch"))).toBe(true);
});

test("pressing the branch name copies it and says so", async () => {
  const slot = page((key) => detailOf(key));
  const branch = await slot.findByRole("button", { name: "Copy branch name scott/forge-host" });
  expect(branch.textContent).toBe("scott/forge-host");
  fireEvent.click(branch);
  await waitFor(() => expect(toasts).toEqual(["Copied branch name"]));
  expect(slot.experimental_clipboardWrites).toHaveLength(1);
});

test("a conversation started from a line can be opened again from the details", async () => {
  const slot = page((key) => detailOf(key), {
    askForChange: ({ keys }) =>
      mapKeys(keys, (key) => ({ threadId: key === KEY ? "ask-1" : null })),
  });
  const row = await slot.findByTestId("sc-open-conversation");
  fireEvent.click(row);
  expect((slot.getByTestId("sc-ask-panel") as HTMLDialogElement).open).toBe(true);
  expect((await slot.findByTestId("bb-thread-chat")).getAttribute("data-thread-id")).toBe("ask-1");
  act(() => moveTo(reviewPath({ key: OTHER })));
  await slot.findByRole("heading", { name: "Title of scott/other" });
  expect(slot.queryByTestId("sc-open-conversation")).toBeNull();
});
