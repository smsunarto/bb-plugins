// @vitest-environment jsdom
/** What a thread's tab, strip, header button, chat cards and send tray show before their reads have answered, and after one failed. */
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { useLayoutEffect } from "react";
import { failedRead, mountUnanswered } from "@bb-plugins/testing/unanswered";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";
import {
  deferred,
  makeBranch,
  makeChangeDetail,
  makeChangeReview,
  makeChangeRow,
  makeCheckoutChange,
  makeKey,
  makePullRequest,
  makeReviewItem,
  makeWorkspace,
  mapKeys,
} from "../../test/builders.ts";
import {
  renderSourceControl,
  resetReviewStores,
  type SourceControlHandlers as Handlers,
} from "../../test/review-harness.ts";
import { installJsdomShims } from "../../test/jsdom.ts";
import { sourceControlContract } from "../contract/rpc.ts";
import type { CheckoutChange, ThreadChange } from "../core/change.ts";
import { checkoutWorkKey } from "../core/checkout-work.ts";
import { changeKeySchema, reviewTag, threadTag } from "../core/ids.ts";
import type { ChangeReview } from "../core/items.ts";
import { BaseCard } from "./base-card.tsx";
import { ChangeDirective } from "./chat-card.tsx";
import { StripSummary } from "./composer-strip.tsx";
import { UncommittedDiff } from "./file-cards.tsx";
import { FixDialog } from "./fix-dialog.tsx";
import { LandedDirective } from "./landed-card.tsx";
import { LegacyReviewDirective } from "./legacy-card.tsx";
import { OtherMachinesCard } from "./other-machines.tsx";
import { githubBlocked, SendControls, useSendControls } from "./send.tsx";
import { headerActionItem, useHeaderActionData } from "./thread-info.tsx";

installJsdomShims();
const app = await loadPluginApp(() => import("./app.tsx"));
const tab = app.tabs.find((each) => each.id === "changes")!;

const BRANCH = "scott/forge-host";
const KEY = makeKey(BRANCH);
const LOCAL_KEY = changeKeySchema.parse("local:host-a:/work/.git:scott/local");
const NONE = { read: null, problem: null };
const OFFLINE = { kind: "host-offline", host: "studio-mac" } as const;
const props = { threadId: "thread-a", environment: { id: "env" } };
const STRIP = { ...props, segments: [], isExpanded: false } as never;
const message = { id: "m1", threadId: "thread-a", turnId: null, projectId: null };
const pulse = (root: Element) => root.querySelector(".animate-pulse");

const card = (attributes: Record<string, string>) => ({
  attributes,
  source: "",
  message,
  openWorkspaceFile: null,
});
const options = (rpc: Partial<Handlers> = {}) => ({
  experimental_rpcContract: sourceControlContract,
  pluginId: "source-control",
  rpc,
});
/** The thread's branch, beside a file it has not committed. */
const working = makeWorkspace({ uncommitted: [{ path: "src/a.ts", kind: "modified" }] });
/** The thread's checkout is read; GitHub has not been. */
const unreadForge = (overrides: Parameters<typeof makeCheckoutChange>[0] = {}): CheckoutChange =>
  makeCheckoutChange({ forge: NONE, workspace: working, ...overrides });
/** A branch with nothing of its own left here, which may have merged. */
const empty = makeWorkspace({ branch: makeBranch({ name: BRANCH, ahead: 0, commits: [] }) });
const threadRow = (row: ThreadChange): Partial<Handlers> => ({
  changeForThread: ({ keys }) => mapKeys(keys, row),
});
const detail = makeChangeDetail({ row: makeChangeRow({ key: KEY, branch: BRANCH }) });
const unreadReview = makeChangeReview({ forge: { at: null, problem: null } });

beforeEach(resetReviewStores);
afterEach(cleanup);

// ── Nothing has answered ───────────────────────────────────────────────

test("the tab claims nothing before the checkout is read, nor before GitHub is", async () => {
  const cold = await mountUnanswered(renderSlot, tab, props, options());
  expect(cold.getByTestId("sc-loading").querySelectorAll(".animate-pulse").length).toBeGreaterThan(
    3,
  );
  cleanup();
  const slot = await mountUnanswered(renderSlot, tab, props, options(threadRow(unreadForge())));
  expect(slot.container.textContent).toContain("Move gh to the host");
  expect(slot.container.textContent).not.toMatch(/Unknown|Reading the pull request/);
  expect(slot.getByLabelText("Reading the findings").className).toContain("animate-pulse");
});

test("the strip claims nothing before the checkout is read, nor before GitHub is", async () => {
  const strip = { component: StripSummary };
  const cold = await mountUnanswered(renderSlot, strip, STRIP, options());
  expect(pulse(cold.getByTestId("sc-strip-loading"))).not.toBeNull();
  cleanup();
  const slot = await mountUnanswered(renderSlot, strip, STRIP, options(threadRow(unreadForge())));
  const row = slot.getByTestId("sc-strip");
  // This checkout's own step is known; the pull request, its checks and its merge are not.
  expect(row.textContent).toBe("Unpushed");
  expect(row.querySelectorAll(".animate-pulse")).toHaveLength(3);
  expect(row.getAttribute("aria-label")).toContain("Reading the pull request");
});

describe("a chat card claims nothing, and holds its loaded size", () => {
  const targets = encodeURIComponent(JSON.stringify([{ pr: "acme/api#1" }, { pr: "acme/api#2" }]));
  test.each([
    ["the thread's own work", ChangeDirective, {}, 1],
    ["a change", ChangeDirective, { key: encodeURIComponent(KEY), revision: "c0ffee1" }, 1],
    ["a checkout", ChangeDirective, { path: "/work/api" }, 1],
    ["a pull request", ChangeDirective, { pr: "acme/api#12" }, 1],
    ["an old card of several", LegacyReviewDirective, { targets }, 2],
  ] as const)("%s", async (_name, component, attributes, cards) => {
    const slot = await mountUnanswered(
      renderSlot,
      { component },
      card(attributes as Record<string, string>),
      options(),
    );
    expect(slot.getAllByTestId("sc-card-loading")).toHaveLength(cards);
  });

  test("what landed, whose Archive waits for the check", async () => {
    const thread = {
      status: "ready",
      thread: { id: "thread-a", projectId: "p", archivedAt: null, workEnvironmentIds: [] },
    };
    const slot = await mountUnanswered(
      renderSlot,
      { component: LandedDirective },
      card({ prs: "acme/api#42" }),
      { ...options(), threads: { "thread-a": thread } },
    );
    expect(slot.getByLabelText("Checking").className).toContain("animate-pulse");
    for (const button of slot.queryAllByRole("button"))
      expect((button as HTMLButtonElement).disabled).toBe(true);
  });
});

// ── The tab ────────────────────────────────────────────────────────────

test("the tab keeps the last good read while a thread is placed again, and says a failed one failed", async () => {
  let row: ThreadChange = makeCheckoutChange();
  const { read, retry } = failedRead();
  let fail = false;
  const slot = renderSourceControl(tab.component as never, props, {
    ...threadRow(row),
    changeForThread: ({ keys }) => (fail ? (read() as never) : mapKeys(keys, row)),
    reviewForChange: ({ keys }) => mapKeys(keys, makeChangeReview()),
  });
  await slot.findByText("Move gh to the host");
  row = { state: "pending" };
  await slot.experimental_invalidateRpc([threadTag("thread-a")]);
  expect(slot.queryByTestId("sc-loading")).toBeNull();
  expect(slot.getByText("Move gh to the host")).toBeTruthy();
  cleanup();
  localStorage.clear();
  fail = true;
  const failed = renderSourceControl(tab.component as never, props, {
    changeForThread: () => read() as never,
  });
  await retry(failed.container, "ry");
  expect(failed.getByTestId("sc-loading")).toBeTruthy();
});

test("the findings say they could not be read, and try again", async () => {
  const { read, retry } = failedRead();
  const slot = renderSourceControl(tab.component as never, props, {
    ...threadRow(makeCheckoutChange({ workspace: working, pullRequest: makePullRequest() })),
    publishRequests: () => ({ requests: [] }),
    reviewForChange: () => read() as never,
  });
  await retry(slot.container, "Retry reading the findings");
  expect(slot.getByLabelText("Reading the findings")).toBeTruthy();
});

test("the findings stop loading when GitHub could not be read for this thread", async () => {
  const problem = { kind: "failed", site: "GitHub", detail: "HTTP 502" } as const;
  const row = makeCheckoutChange({ forge: { read: null, problem } });
  const slot = renderSourceControl(tab.component as never, props, {
    ...threadRow(row),
    reviewForChange: ({ keys }) => mapKeys(keys, unreadReview),
  });
  await slot.findByText("Move gh to the host");
  await waitFor(() => expect(slot.queryByLabelText("Reading the findings")).toBeNull());
});

test("Create PR waits until bb knows whether a thread already works on it", async () => {
  const requests = deferred<{ requests: [] }>();
  const slot = renderSourceControl(tab.component as never, props, {
    ...threadRow(makeCheckoutChange()),
    reviewForChange: ({ keys }) => mapKeys(keys, makeChangeReview()),
    publishRequests: () => requests.promise,
  });
  await slot.findByText("Move gh to the host");
  const name = `Create PR for ${BRANCH}`;
  expect(slot.queryByRole("button", { name })).toBeNull();
  await act(async () => requests.resolve({ requests: [] }));
  expect(await slot.findByRole("button", { name })).toBeTruthy();
});

const patchOf = (path: string) => ({
  path,
  kind: "modified" as const,
  previousPath: null,
  patch: "",
  truncated: false,
});

test("a file changed since the diffs were read is loading, not gone", async () => {
  let answer: object = { ok: true, value: { files: [patchOf("src/a.ts")] } };
  const slot = renderSourceControl(
    UncommittedDiff,
    { threadId: "thread-a", path: "src/b.ts" },
    { patches: (() => answer) as never },
  );
  await slot.findByText(/no uncommitted change now/);
  const again = deferred<object>();
  answer = again.promise;
  const reading = slot.experimental_invalidateRpc([threadTag("thread-a")]);
  expect(await slot.findByLabelText("Loading the diff…")).toBeTruthy();
  expect(slot.queryByText(/no uncommitted change now/)).toBeNull();
  await act(async () => again.resolve({ ok: true, value: { files: [] } }));
  await reading;
  expect(await slot.findByText(/no uncommitted change now/)).toBeTruthy();
});

test("a diff's and a history's Try again go back to loading", async () => {
  let answer: () => unknown = () => ({ ok: false, problem: OFFLINE });
  const diff = renderSourceControl(
    UncommittedDiff,
    { threadId: "thread-a", path: "src/b.ts" },
    { patches: (() => answer()) as never },
  );
  await diff.findByText(/studio-mac is not answering/);
  answer = () => new Promise(() => {});
  fireEvent.click(diff.getByRole("button"));
  expect(await diff.findByLabelText("Loading the diff…")).toBeTruthy();
  expect(diff.queryByText(/not answering/)).toBeNull();
  cleanup();

  answer = () => ({ ok: false, problem: OFFLINE });
  const target = {
    ref: "origin/main",
    head: "b".repeat(40),
    behind: 0,
    base: { id: "a".repeat(40), subject: "Base" },
    lastFetched: null,
  };
  const history = renderSourceControl(
    BaseCard as never,
    { threadId: "thread-a", target, now: 1, className: "" } as never,
    { baseHistory: (() => answer()) as never },
  );
  fireEvent.click(history.getByRole("button", { name: /Common base/ }));
  await history.findByText(/studio-mac is not answering/);
  answer = () => new Promise(() => {});
  fireEvent.click(history.getByRole("button", { name: "Try again" }));
  expect(await history.findByLabelText("Loading history")).toBeTruthy();
  expect(history.queryByText(/not answering/)).toBeNull();
});

test("a commit's files go back to loading when they are tried again", async () => {
  let answer: () => unknown = () => ({ ok: false, problem: OFFLINE });
  const slot = renderSourceControl(tab.component as never, props, {
    ...threadRow(makeCheckoutChange()),
    patches: (() => answer()) as never,
    publishRequests: () => ({ requests: [] }),
    reviewForChange: ({ keys }) => mapKeys(keys, makeChangeReview()),
  });
  fireEvent.click(await slot.findByRole("button", { name: /Move gh to the host/ }));
  await slot.findByText(/studio-mac is not answering/);
  answer = () => new Promise(() => {});
  fireEvent.click(slot.getByRole("button", { name: "Try again" }));
  expect(await slot.findByLabelText("Loading changes…")).toBeTruthy();
  expect(slot.queryByText(/not answering/)).toBeNull();
});

test("a patch file's summary shimmers until the file is read", async () => {
  const slot = await mountUnanswered(
    renderSlot,
    app.fileOpeners.find((each) => each.id === "patch")!,
    {
      path: "work/change.patch",
      source: {
        kind: "thread-storage",
        threadId: "thread-a",
        environmentId: null,
        projectId: null,
      },
      Original: () => null,
    },
  );
  expect(slot.container.textContent).not.toContain("Reading the patch");
  expect(pulse(slot.container)).not.toBeNull();
});

test("Fix failing checks holds the composer's place with a shimmer alone", async () => {
  const checks = [{ id: "1", name: "lint", outcome: "failed" }];
  renderSourceControl(
    FixDialog as never,
    {
      target: { changeKey: KEY, head: "c0ffee1", checks },
      onClose: () => {},
    } as never,
    { fixChecksPrompt: () => new Promise<never>(() => {}) },
  );
  const loading = await within(document.body).findByLabelText("Fetching the failing logs");
  expect(pulse(loading)).not.toBeNull();
  expect(loading.textContent).toBe("");
});

test("a machine's checkout bb has not read yet is loading, not missing", async () => {
  const checkouts = (unread?: true) => ({
    hosts: [
      {
        hostId: "host-b",
        name: "build-linux",
        checkouts: [{ path: "/home/scott/api", repo: null, ...(unread ? { unread } : {}) }],
      },
    ],
  });
  let hosts = checkouts(true);
  const slot = renderSourceControl(
    OtherMachinesCard as never,
    { hostId: "host-a", repo: "acme/api", changeKey: null, now: 1, className: "" } as never,
    {
      checkoutHosts: () => hosts,
      hostChanges: ({ keys }) =>
        mapKeys(keys, { read: { rows: [], at: 1 }, problem: null, checkouts: [] }),
    },
  );
  fireEvent.click(await slot.findByRole("button", { name: /Other machines/ }));
  await waitFor(() => expect(slot.container.textContent).toContain("build-linux"));
  await act(async () => {});
  expect(slot.container.textContent).not.toContain("No checkout of");
  expect(pulse(slot.container)).not.toBeNull();
  hosts = checkouts();
  await slot.experimental_invalidateRpc(null);
  expect(await slot.findByText(/No checkout of acme\/api here/)).toBeTruthy();
});

// ── The header button ──────────────────────────────────────────────────

describe("the header button", () => {
  function button(id: string, row: ThreadChange | undefined, environment: unknown) {
    const shown: { current: ReturnType<typeof useHeaderActionData> } = { current: {} };
    function Probe() {
      const data = useHeaderActionData({ threadIds: [id], experimental_threads: threads });
      useLayoutEffect(() => {
        shown.current = data;
      });
      return null;
    }
    const threads = [{ id, environment }] as never;
    const slot = renderSourceControl(
      Probe,
      {},
      {
        changeForThread: () => (row ? { [id]: row } : new Promise<never>(() => {})),
      },
    );
    const item = () =>
      headerActionItem({
        thread: { id, environment },
        data: shown.current,
        panel: {},
      } as never)?.label ?? null;
    return { item, slot };
  }
  const NEUTRAL = "View in Source Control";
  const ready = { id: "env", status: "ready" };

  test("is there while bb makes the thread a checkout, and stays; one already there waits for its read", async () => {
    // A project's own folder may turn out to hold nothing of the thread's: no button to take back.
    expect(button("folder", undefined, ready).item()).toBeNull();
    expect(button("folder", undefined, null).item()).toBeNull();
    const pending = { state: "pending" } as const;
    const making = button("making", pending, { ...ready, status: "provisioning" });
    await act(async () => {});
    expect(making.item()).toBe(NEUTRAL);
    cleanup();
    // Made, and not read yet.
    const made = button("making", pending, ready);
    await act(async () => {});
    expect(made.item()).toBe(NEUTRAL);
    cleanup();
    const failed = button("making", { state: "none", reason: "Setup failed" }, ready);
    await waitFor(() => expect(failed.item()).toBeNull());
  });

  test("says how a branch with nothing left stands only once GitHub answered", async () => {
    const waiting = button("merged", unreadForge({ workspace: empty }), ready);
    await act(async () => {});
    expect(waiting.item()).toBe(NEUTRAL);
    cleanup();
    const pullRequest = makePullRequest({ state: "merged", isDraft: false });
    const read = button("merged", makeCheckoutChange({ workspace: empty, pullRequest }), ready);
    await waitFor(() => expect(read.item()).toBe("#482 · Merged"));
  });
});

// ── Chat cards ─────────────────────────────────────────────────────────

const change = { key: encodeURIComponent(KEY), revision: "c0ffee1" };
const cardRpc = (rpc: Partial<Handlers> = {}): Partial<Handlers> => ({
  ...threadRow(makeCheckoutChange()),
  changeDetail: ({ keys }) => mapKeys(keys, detail),
  checksForChange: ({ keys }) => mapKeys(keys, NONE),
  reviewForChange: ({ keys }) => mapKeys(keys, makeChangeReview()),
  ...rpc,
});

test("a change card draws once, with its findings, its actions and its pull request", async () => {
  const review = deferred<Record<string, ChangeReview>>();
  const row = deferred<Record<string, ThreadChange>>();
  const known: { forge: typeof detail.forge } = { forge: { state: "unread" } };
  const slot = renderSourceControl(
    ChangeDirective,
    card(change),
    cardRpc({
      changeForThread: () => row.promise,
      reviewForChange: () => review.promise,
      changeDetail: ({ keys }) => mapKeys(keys, { ...detail, ...known }),
    }),
  );
  const loading = () => slot.queryByTestId("sc-card-loading");
  await waitFor(() => expect(loading()).not.toBeNull());
  await act(async () => row.resolve({ "thread-a": makeCheckoutChange() }));
  expect(loading()).not.toBeNull();
  await act(async () => review.resolve({ [KEY]: makeChangeReview({ items: [makeReviewItem()] }) }));
  expect(loading()).not.toBeNull();
  known.forge = { state: "read", at: 1 };
  await slot.experimental_invalidateRpc(null);
  const drawn = await slot.findByTestId("sc-card");
  expect(within(drawn).getAllByTestId("sc-finding")).toHaveLength(1);
  expect(within(drawn).getByTestId("sc-card-ship-to-main")).toBeTruthy();
});

test("a change card whose findings failed says so, and stays drawn while it tries again", async () => {
  const { read, retry } = failedRead();
  const slot = renderSourceControl(
    ChangeDirective,
    card(change),
    cardRpc({ reviewForChange: () => read() as never }),
  );
  await retry(slot.container, "Retry reading the findings");
  expect(slot.getByTestId("sc-card")).toBeTruthy();
  expect(slot.queryByTestId("sc-card-loading")).toBeNull();
});

test("a thread's card says nothing is left to ship only once GitHub answered", async () => {
  let row = unreadForge({ workspace: empty });
  const slot = renderSourceControl(
    ChangeDirective,
    card({}),
    cardRpc({ changeForThread: ({ keys }) => mapKeys(keys, row) }),
  );
  await waitFor(() => expect(slot.getByTestId("sc-card-loading")).toBeTruthy());
  await act(async () => {});
  expect(slot.queryByTestId("sc-card-clean")).toBeNull();
  row = makeCheckoutChange({ workspace: empty });
  await slot.experimental_invalidateRpc([threadTag("thread-a")]);
  expect(await slot.findByTestId("sc-card-clean")).toBeTruthy();
});

test("a card for uncommitted files alone stays hidden while GitHub is unread", async () => {
  const files = [{ path: "src/a.ts", kind: "modified" as const }];
  const row = unreadForge({ workspace: { ...empty, uncommitted: files } });
  const cards = [
    [{}, cardRpc(threadRow(row))],
    [
      { path: "/work/api" },
      { workAtCheckout: ({ keys }) => mapKeys(keys, { row, reviewable: false }) },
    ],
  ] as [Record<string, string>, Partial<Handlers>][];
  for (const [attributes, rpc] of cards) {
    const slot = renderSourceControl(ChangeDirective, card(attributes), rpc);
    expect(await slot.findByTestId("sc-card-hidden")).toBeTruthy();
    expect(slot.queryByTestId("sc-card-loading")).toBeNull();
    cleanup();
  }
});

test("a checkout bb could not read says why, and Try again reads that checkout again", async () => {
  const path = "/work/api";
  const row = makeCheckoutChange({ local: { read: null, problem: OFFLINE }, forge: NONE });
  const refreshed: unknown[] = [];
  const again = deferred<{ ok: true }>();
  const slot = renderSourceControl(ChangeDirective, card({ path }), {
    workAtCheckout: ({ keys }) => mapKeys(keys, { row, reviewable: false }),
    refreshThread: (input) => {
      refreshed.push(input);
      return again.promise;
    },
  });
  const failed = await slot.findByTestId("sc-card-failed");
  expect(failed.textContent).toContain("studio-mac is not answering");
  fireEvent.click(within(failed).getByRole("button", { name: "Try again" }));
  expect(await slot.findByTestId("sc-card-loading")).toBeTruthy();
  const at = checkoutWorkKey({ threadId: "thread-a", path, branch: null });
  expect(refreshed).toEqual([{ threadId: "thread-a", reprobe: true, at }]);
  await act(async () => again.resolve({ ok: true }));
  expect(await slot.findByTestId("sc-card-failed")).toBeTruthy();
});

test("a checkout still being read is not an error", async () => {
  const problem = {
    kind: "host-slow",
    host: "studio-mac",
    path: "/work/api",
    seconds: 30,
  } as const;
  const row = makeCheckoutChange({ local: { read: null, problem }, forge: NONE });
  const slot = renderSourceControl(ChangeDirective, card({}), cardRpc(threadRow(row)));
  expect((await slot.findByTestId("sc-card-failed")).textContent).toContain("Still reading");
  expect(slot.queryByRole("alert")).toBeNull();
});

test("bb's first connection is not a lost one on a checkout's card", async () => {
  const only = makeBranch({ name: BRANCH });
  const row = makeCheckoutChange({ workspace: makeWorkspace({ branch: only }) });
  const slot = renderSourceControl(
    ChangeDirective,
    card({ path: "/work/api" }),
    { workAtCheckout: ({ keys }) => mapKeys(keys, { row, reviewable: false }) },
    { realtimeConnectionState: "connecting" },
  );
  await slot.findByTestId("sc-card-branch");
  expect(slot.queryByTestId("sc-card-stale")).toBeNull();
  await slot.setRealtimeConnectionState("reconnecting");
  expect(slot.getByTestId("sc-card-stale").textContent).toContain("Reconnecting to bb…");
});

// ── Sending ────────────────────────────────────────────────────────────

function Send({ number }: { number: number | null }) {
  return (
    <SendControls controls={useSendControls(KEY, number, "c0ffee1")} isDraft={false} size="row" />
  );
}
const item = makeReviewItem({ id: "f1" });
const saved = makeChangeReview({
  items: [item],
  selected: ["f1"],
  tray: { destination: "github", target: { kind: "thread", threadId: "thr_kept" } },
});

test("Send claims nothing before the review is read, and writes nothing over the saved choice", async () => {
  const slot = await mountUnanswered(
    renderSlot,
    { component: Send },
    { number: 482 },
    options({
      setTray: () => {
        throw new Error("Nothing may be saved yet.");
      },
    }),
  );
  const send = slot.getByTestId("sc-send") as HTMLButtonElement;
  expect(send.disabled).toBe(true);
  expect(pulse(send)).not.toBeNull();
  for (const id of ["sc-destination-agent", "sc-destination-github"]) {
    const choice = slot.getByTestId(id) as HTMLButtonElement;
    expect(choice.disabled).toBe(true);
    expect(choice.getAttribute("data-state")).toBe("off");
    fireEvent.click(choice);
  }
  expect(slot.inspection.rpcCalls?.some((call) => call.method === "setTray") ?? false).toBe(false);
});

test("GitHub says it has no pull request only once it answered", async () => {
  let review = { ...saved, forge: unreadReview.forge };
  const slot = renderSourceControl(
    Send,
    { number: null },
    {
      reviewForChange: ({ keys }) => mapKeys(keys, review),
    },
  );
  await slot.findByTestId("sc-destination-github");
  await act(async () => {});
  // The saved choice is GitHub: neither is pressed until bb knows it can take the review.
  expect(slot.getByTestId("sc-destination-agent").getAttribute("data-state")).toBe("off");
  review = saved;
  await slot.experimental_invalidateRpc([reviewTag(KEY)]);
  await waitFor(() =>
    expect(slot.getByTestId("sc-destination-agent").getAttribute("data-state")).toBe("on"),
  );
  const none = "This change has no pull request on GitHub yet.";
  const problem = { kind: "failed", site: "GitHub", detail: "HTTP 502" } as const;
  expect(githubBlocked(KEY, null, unreadReview.forge)).toBe("Reading the pull request");
  expect(githubBlocked(KEY, null, { at: null, problem })).toContain(
    "Couldn't read the pull request.",
  );
  expect(githubBlocked(KEY, null, { at: 1, problem: null })).toBe(none);
  // A branch only a machine has: there is nothing on GitHub to wait for.
  expect(githubBlocked(LOCAL_KEY, null, unreadReview.forge)).toBe(none);
});

test("the tray says the review could not be read, and tries again", async () => {
  const { read, retry } = failedRead();
  const slot = renderSourceControl(
    Send,
    { number: 482 },
    {
      reviewForChange: () => read() as never,
    },
  );
  await waitFor(() =>
    expect((slot.getByTestId("sc-send") as HTMLButtonElement).disabled).toBe(false),
  );
  fireEvent.click(slot.getByTestId("sc-send"));
  const tray = await slot.findByTestId("sc-tray");
  expect(tray.textContent).toContain("Couldn't read this review.");
  await retry(document.body, "Try again");
  expect(
    slot.getByLabelText("Reading this review").querySelectorAll(".animate-pulse"),
  ).toHaveLength(2);
});

test("the tray's recipient shimmers while threads are listed, and says when they could not be", async () => {
  const review = makeChangeReview({ items: [item], selected: ["f1"] });
  const { read, retry } = failedRead();
  const slot = renderSourceControl(
    Send,
    { number: 482 },
    {
      reviewForChange: ({ keys }) => mapKeys(keys, review),
      agentTargets: () => read() as never,
    },
  );
  await waitFor(() => expect(slot.getByTestId("sc-send").textContent).toContain("Send 1"));
  fireEvent.click(slot.getByTestId("sc-send"));
  const recipient = await slot.findByTestId("sc-tray-recipient");
  await waitFor(() => expect(recipient.textContent).toContain("Couldn't list threads"));
  await retry(document.body, "Try again");
  expect(recipient.textContent).toBe("");
  expect(pulse(recipient)).not.toBeNull();
  expect(pulse(slot.getByTestId("sc-tray-note"))).not.toBeNull();
});
