// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import {
  deferred,
  makeChangeDetail,
  makeChangeFile,
  makeChangeRow,
  makeFilePatch,
  makeHostRows,
  makeKey,
  makeSourceRows,
  mapKeys,
  PENDING_HOST_ROWS,
} from "../../../test/builders.ts";
import { stubMatchMedia } from "../../../test/jsdom.ts";
import {
  renderSourceControl,
  resetReviewStores,
  type SourceControlHandlers as Handlers,
} from "../../../test/review-harness.ts";
import { changeKeySchema, changeTag, type ChangeKey } from "../../core/ids.ts";
import {
  parseReviewPath,
  reviewPath,
  type ChangeDetail,
  type ChangeFile,
  type ChangeRow,
  type PageSources,
  type ReviewRevision,
  type CheckoutProblem,
  type SourceRows,
} from "../../core/review.ts";
import { shipPath } from "../../core/status.ts";
import { DetailsTab } from "./details.tsx";
import { ReviewPanel as ReviewPage, ReviewSidebar as ChangesSidebar } from "../review-entry.tsx";
import { chooseFilter } from "./sources.ts";
import { OVERSCAN } from "./use-window.ts";

const key = (branch: string, repo = "smsunarto/bb-plugins") => makeKey(branch, repo);

const row = (branch: string, overrides: Partial<ChangeRow> = {}): ChangeRow =>
  makeChangeRow({
    key: key(branch),
    branch,
    line: "Review requested",
    updatedAt: new Date(Date.now() - 3_600_000).toISOString(),
    ...overrides,
  });

const chip = (id: string) => ({ id, label: id, tone: "neutral" as const, icon: null });

const read = makeSourceRows;
/** A host's rows: no checkout of it in trouble. */
const hostRead = makeHostRows;
const HOST_PENDING = PENDING_HOST_ROWS;

const SOURCES: PageSources = {
  hosts: [
    { hostId: "host-a", name: "studio-mac" },
    { hostId: "host-b", name: "build-linux" },
  ],
  accounts: [{ login: "smsunarto", active: true }],
  accountsPending: false,
  accountFailures: [],
};

const revision = (head: string): ReviewRevision => ({
  head,
  base: "base0000",
  source: { kind: "forge", number: 1 },
});

const detail = (
  r: ChangeRow,
  overrides: Partial<Extract<ChangeDetail, { state: "change" }>> = {},
): ChangeDetail =>
  makeChangeDetail({
    row: r,
    head: `${r.branch}-head`,
    files: 2,
    additions: 10,
    deletions: 2,
    revision: revision(`${r.branch}-head`),
    status: { label: "Draft", tone: "draft", number: r.number, noPullRequest: false },
    ...overrides,
  });

const file = (path: string): ChangeFile => makeChangeFile(path, { additions: 3, deletions: 1 });

const emptyPatches = (paths: string[]) => ({
  ok: true as const,
  value: { files: paths.map((path) => makeFilePatch(path, "")) },
});

/** The page and both its sidebars, as bb mounts them for one route, with a subPath tests can move. */
let subPath = "";
const pathListeners = new Set<() => void>();
function moveTo(next: string) {
  subPath = next;
  for (const listener of pathListeners) listener();
}
function Route() {
  const current = useSyncExternalStore(
    (listener) => {
      pathListeners.add(listener);
      return () => pathListeners.delete(listener);
    },
    () => subPath,
  );
  return (
    <>
      <ChangesSidebar subPath={current} />
      <ReviewPage subPath={current} />
      <DetailsTab subPath={current} />
    </>
  );
}

function render(rpc: Partial<Handlers>, start = "") {
  subPath = start;
  return renderSourceControl(
    Route,
    {},
    {
      pageSources: () => SOURCES,
      inbox: ({ keys }) => mapKeys(keys, read([])),
      hostChanges: ({ keys }) => mapKeys(keys, hostRead([])),
      changeDetail: ({ keys }) => mapKeys(keys, { state: "missing" as const, problem: null }),
      checksForChange: ({ keys }) => mapKeys(keys, { read: null, problem: null }),
      changeFiles: () => ({ ok: true as const, files: [], more: false }),
      changePatches: ({ paths }) => emptyPatches(paths),
      changeCommits: () => ({ ok: true as const, commits: [], more: false }),
      ...rpc,
    },
  );
}

const navRows = (slot: ReturnType<typeof render>) =>
  slot.queryAllByTestId("sc-nav-row").map((element) => element.getAttribute("data-key"));

const queueKeys = (slot: ReturnType<typeof render>) =>
  slot.queryAllByTestId("sc-queue-row").map((element) => element.getAttribute("data-key"));

beforeEach(resetReviewStores);
afterEach(cleanup);

test("with one host's read hung, the selected change is usable and that host stays pending", async () => {
  const selected = row("scott/forge-host", {
    number: 482,
    title: "Route gh through the checkout host",
  });
  const local = row("scott/change-view", {
    hostId: "host-a",
    state: "local",
    title: "Change view shell",
  });
  const slot = render(
    {
      inbox: () => ({ smsunarto: read([selected]) }),
      // studio-mac answers from its last read; build-linux has never been read.
      hostChanges: ({ keys }) =>
        Object.fromEntries(
          keys.map((id) => [id, id === "host-a" ? hostRead([local]) : HOST_PENDING]),
        ),
      changeDetail: ({ keys }) => Object.fromEntries(keys.map((k) => [k, detail(selected)])),
      changeFiles: () => ({ ok: true as const, files: [file("src/a.ts")], more: false }),
    },
    reviewPath({ key: selected.key }),
  );
  expect(await slot.findByTestId("sc-review-title")).toHaveProperty(
    "textContent",
    "Route gh through the checkout host",
  );
  await waitFor(() =>
    expect(navRows(slot)).toEqual(expect.arrayContaining([selected.key, local.key])),
  );
  const pending = slot.getAllByTestId("sc-source-pending");
  expect(pending.map((element) => element.getAttribute("data-source"))).toEqual(["host-b"]);
  expect(pending[0]!.textContent).toContain("Still reading build-linux");
  // The selected change's files are usable while build-linux reads.
  expect(await slot.findAllByTestId("sc-file-card")).toHaveLength(1);
  // Stop drops build-linux from the watched keys.
  fireEvent.click(slot.getByRole("button", { name: "Stop" }));
  await waitFor(() => expect(slot.queryAllByTestId("sc-source-pending")).toHaveLength(0));
  expect(slot.getByText("Not reading build-linux")).toBeTruthy();
});

test("a slow checkout's footer line puts the state and age before a long folder name", async () => {
  const local = row("scott/change-view", { hostId: "host-a", state: "local" });
  const at = Date.now() - 180_000;
  const path = "/Users/scott/git/verify-reports-pipeline-with-a-very-long-folder-name";
  const slot = render({
    hostChanges: ({ keys }) =>
      Object.fromEntries(
        keys.map((id) => [
          id,
          id === "host-a"
            ? {
                ...hostRead([local]),
                checkouts: [
                  {
                    path,
                    problem: { kind: "host-slow" as const, host: "studio-mac", path, seconds: 30 },
                    at,
                  },
                ],
              }
            : hostRead([]),
        ]),
      ),
  });
  await waitFor(() => expect(navRows(slot)).toEqual([local.key]));
  const line = await slot.findByTestId("sc-source-problem");
  expect(line.getAttribute("data-source")).toBe("host-a");
  expect(line.textContent).toMatch(
    /^studio-mac slow · read 3 min ago · verify-reports-pipeline-with-a-very-long-folder-name/,
  );
  expect(line.textContent).toContain("studio-mac took longer than 30 s to read verify-reports");
  expect(line.textContent).not.toContain("offline");
});

test("a slow checkout never read yet is still reading, not an error; a failure beside it is counted in its tone", async () => {
  const slow = (path: string, at: number | null) => ({
    path,
    problem: { kind: "host-slow" as const, host: "studio-mac", path, seconds: 30 },
    at,
  });
  const failed = {
    path: "/w/broken",
    problem: { kind: "failed" as const, site: "studio-mac", detail: "boom" },
    at: null,
  };
  let checkouts: CheckoutProblem[] = [slow("/w/verify-cold", null)];
  const slot = render({
    hostChanges: ({ keys }) =>
      Object.fromEntries(
        keys.map((id) => [id, id === "host-a" ? { ...HOST_PENDING, checkouts } : hostRead([])]),
      ),
  });
  const line = await slot.findByTestId("sc-source-problem");
  expect(line.textContent).toMatch(/^studio-mac slow · not read yet · verify-cold/);
  checkouts = [slow("/w/verify-cold", Date.now() - 20_000), failed];
  cleanup();
  resetReviewStores();
  const mixed = render({
    hostChanges: ({ keys }) =>
      Object.fromEntries(
        keys.map((id) => [id, id === "host-a" ? { ...HOST_PENDING, checkouts } : hostRead([])]),
      ),
  });
  // The failure shows without hovering, first, so a narrow nav cuts off the rest instead.
  const both = await mixed.findByTestId("sc-source-problem");
  expect(both.textContent).toMatch(/^studio-mac · 1 couldn't read, 1 slow\./);
  expect(both.textContent).toContain("broken: Reading from studio-mac failed.");
  // Under a minute old, slow shows no age rather than one that sounds fresh.
  checkouts = [slow("/w/verify-cold", Date.now() - 20_000)];
  cleanup();
  resetReviewStores();
  const fresh = render({
    hostChanges: ({ keys }) =>
      Object.fromEntries(
        keys.map((id) => [id, id === "host-a" ? { ...HOST_PENDING, checkouts } : hostRead([])]),
      ),
  });
  expect((await fresh.findByTestId("sc-source-problem")).textContent).toMatch(
    /^studio-mac slow · verify-cold/,
  );
});

test("a host's checkout line shows an age only when every checkout it counts has a read", async () => {
  const slow = (path: string, at: number | null) => ({
    path,
    problem: { kind: "host-slow" as const, host: "studio-mac", path, seconds: 30 },
    at,
  });
  const lineFor = async (checkouts: CheckoutProblem[]) => {
    cleanup();
    resetReviewStores();
    const slot = render({
      hostChanges: ({ keys }) =>
        Object.fromEntries(
          keys.map((id) => [id, id === "host-a" ? { ...HOST_PENDING, checkouts } : hostRead([])]),
        ),
    });
    return (await slot.findByTestId("sc-source-problem")).textContent ?? "";
  };
  const minutes = (count: number) => Date.now() - count * 60_000;
  // Both read: the oldest read is the age.
  expect(await lineFor([slow("/w/a", minutes(3)), slow("/w/b", minutes(5))])).toMatch(
    /^studio-mac slow · read 5 min ago · 2 checkouts\./,
  );
  // One never read: no age would be true of it.
  expect(await lineFor([slow("/w/a", minutes(3)), slow("/w/b", null)])).toMatch(
    /^studio-mac slow · 2 checkouts\./,
  );
  // Every kind at once: the failure leads.
  const failed = (path: string, at: number | null) => ({
    path,
    problem: { kind: "failed" as const, site: "studio-mac", detail: "boom" },
    at,
  });
  const all = [slow("/w/a", minutes(3)), failed("/w/b", minutes(4)), failed("/w/c", null)];
  expect(await lineFor(all)).toMatch(/^studio-mac · 1 couldn't read, 1 slow, 1 not refreshed\./);
});

test("Retry on a host's line reads that host again, and says so until the read ends", async () => {
  const checkouts: CheckoutProblem[] = [
    {
      path: "/w/slow",
      problem: { kind: "host-slow", host: "studio-mac", path: "/w/slow", seconds: 30 },
      at: Date.now() - 60_000,
    },
  ];
  const asked: unknown[] = [];
  let finish = () => {};
  const slot = render({
    hostChanges: ({ keys }) =>
      Object.fromEntries(
        keys.map((id) => [id, id === "host-a" ? { ...HOST_PENDING, checkouts } : hostRead([])]),
      ),
    retryHost: (input) => {
      asked.push(input);
      return new Promise((resolve) => {
        finish = () => resolve({ ok: true as const });
      });
    },
  });
  const line = await slot.findByTestId("sc-source-problem");
  fireEvent.click(within(line).getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(asked).toEqual([{ hostId: "host-a" }]));
  const busy = await within(line).findByRole("button", { name: "Retrying…" });
  expect(busy.hasAttribute("disabled")).toBe(true);
  expect(busy.getAttribute("aria-busy")).toBe("true");
  // The word stays in place under the spinner, so the line beside it keeps its room.
  expect(busy.textContent).toBe("Retry");
  finish();
  await within(line).findByRole("button", { name: "Retry" });
});

test("Retry on an account's line has the server read GitHub again, and says so until it has", async () => {
  const asked: unknown[] = [];
  const done = deferred<{ ok: true }>();
  let problem: SourceRows["problem"] = { kind: "failed", site: "GitHub", detail: "HTTP 502" };
  const slot = render({
    inbox: ({ keys }) => mapKeys(keys, { ...read([row("red")]), problem }),
    retryAccount: (input) => (asked.push(input), done.promise),
  });
  const line = await slot.findByTestId("sc-source-problem");
  fireEvent.click(within(line).getByRole("button", { name: "Retry" }));
  const busy = await within(line).findByRole("button", { name: "Retrying…" });
  expect(busy.hasAttribute("disabled")).toBe(true);
  expect(asked).toEqual([{ login: "smsunarto" }]);
  problem = null;
  done.resolve({ ok: true });
  await waitFor(() => expect(slot.queryByTestId("sc-source-problem")).toBeNull());
});

test("a hostChanges call that never answers blocks neither the inbox rows nor the page", async () => {
  const selected = row("scott/forge-host", { number: 482, title: "Selected change" });
  const slot = render(
    {
      inbox: () => ({ smsunarto: read([selected]) }),
      hostChanges: () => new Promise(() => {}),
      changeDetail: ({ keys }) => Object.fromEntries(keys.map((k) => [k, detail(selected)])),
    },
    reviewPath({ key: selected.key }),
  );
  expect((await slot.findByTestId("sc-review-title")).textContent).toBe("Selected change");
  await waitFor(() => expect(navRows(slot)).toEqual([selected.key]));
  expect(slot.getAllByTestId("sc-source-pending").map((element) => element.textContent)).toEqual([
    "Still reading studio-macStop",
    "Still reading build-linuxStop",
  ]);
});

test("a Change that conflicts with its base says so in the header", async () => {
  const conflicting = row("scott/forge-host", {
    number: 482,
    chips: [{ id: "conflicts", label: "Conflicts with main", tone: "error", icon: "cross" }],
  });
  const ship = shipPath({
    key: conflicting.key,
    branch: null,
    onGitHub: true,
    uncommitted: 0,
    conflicted: false,
    findings: 0,
    pullRequest: {
      number: 482,
      url: "https://github.com/smsunarto/bb-plugins/pull/482",
      title: "t",
      state: "open",
      isDraft: false,
      headRefOid: "c0ffee",
      baseRef: "main",
      reviewDecision: null,
      approvals: 0,
      mergeable: "conflicting",
      additions: 1,
      deletions: 0,
      changedFiles: 1,
      commits: 1,
      checks: { passed: 0, failed: 0, pending: 0 },
    },
  });
  const slot = render(
    {
      inbox: () => ({ smsunarto: read([conflicting]) }),
      changeDetail: ({ keys }) =>
        Object.fromEntries(keys.map((k) => [k, detail(conflicting, { ship })])),
    },
    reviewPath({ key: conflicting.key }),
  );
  const signals = await slot.findByTestId("sc-review-signals");
  expect(signals.textContent).toContain("Conflicts with main");
});

test("the status menu closes the reader's own pull request, and offers nothing on another's", async () => {
  const own = row("scott/own", { number: 7, state: "open" });
  const theirs = row("mira/theirs", { number: 8, state: "open", mine: false, author: "mira" });
  const open = { label: "Open", tone: "open" as const, number: 7, noPullRequest: false };
  const calls: unknown[] = [];
  const slot = render(
    {
      inbox: () => ({ smsunarto: read([own, theirs]) }),
      changeDetail: ({ keys }) =>
        Object.fromEntries(
          keys.map((k) => [k, detail(k === own.key ? own : theirs, { status: open })]),
        ),
      changeForgeAction: (input) => {
        calls.push(input);
        return { status: "done" as const };
      },
    },
    reviewPath({ key: own.key }),
  );
  const chip = await slot.findByTestId("sc-review-state");
  // A pill as tall as the others, with the 44px a finger needs drawn by nothing.
  expect(chip.className).not.toMatch(/(^|\s)(max-md|pointer-coarse):(min-)?h-/);
  expect(chip.className).toContain("max-md:after:-inset-y-2.5");
  act(() => {
    chip.focus();
    fireEvent.keyDown(chip, { key: "Enter" });
  });
  const item = await slot.findByTestId("sc-close-pr", {}, { timeout: 4000 });
  act(() => {
    item.focus();
    fireEvent.keyDown(item, { key: "Enter" });
  });
  // Close asks once more; nothing reaches GitHub until the reader answers.
  const confirm = await slot.findByTestId("sc-close-confirm");
  expect(calls).toHaveLength(0);
  fireEvent.click(within(confirm).getByRole("button", { name: "Close pull request" }));
  await waitFor(() => expect(calls).toHaveLength(1));
  expect(slot.queryByTestId("sc-close-confirm")).toBeNull();
  expect(calls[0]).toEqual({
    key: own.key,
    action: { kind: "close" },
    expected: { number: 7, head: "scott/own-head" },
  });

  act(() => moveTo(reviewPath({ key: theirs.key })));
  await waitFor(() =>
    expect(slot.getByTestId("sc-review-title").textContent).toBe("Title of mira/theirs"),
  );
  expect(slot.getByTestId("sc-review-state").tagName).not.toBe("BUTTON");
});

test("a late changeDetail answer for A never draws in B's pane", async () => {
  const a = row("scott/a", { number: 1, title: "Change A" });
  const b = row("scott/b", { number: 2, title: "Change B" });
  const late = deferred<Record<string, ChangeDetail>>();
  const slot = render(
    {
      inbox: () => ({ smsunarto: read([a, b]) }),
      changeDetail: ({ keys }) =>
        keys.includes(a.key) ? late.promise : Object.fromEntries(keys.map((k) => [k, detail(b)])),
    },
    reviewPath({ key: a.key }),
  );
  expect(await slot.findByTestId("sc-review-loading")).toBeTruthy();
  act(() => moveTo(reviewPath({ key: b.key })));
  // bb holds one read per keyed method: B is read once A's call settles.
  await act(async () => {
    late.resolve({ [a.key]: detail(a) });
    await late.promise;
  });
  expect((await slot.findByTestId("sc-review-title")).textContent).toBe("Change B");
  expect(slot.getByTestId("sc-review-page").textContent).not.toContain("Change A");
});

test("a step along a stack to a Change still being read keeps the stack bar's row on top", async () => {
  const a = row("scott/a", { number: 1, title: "Change A" });
  const b = row("scott/b", { number: 2, title: "Change B" });
  const stack = (current: ChangeRow) =>
    [b, a].map((each) => ({
      key: each.key,
      branch: each.branch,
      number: each.number,
      state: each.state,
      commits: 1,
      current: each.key === current.key,
      unanswered: null,
    }));
  const late = deferred<Record<string, ChangeDetail>>();
  const slot = render(
    {
      inbox: () => ({ smsunarto: read([a, b]) }),
      changeDetail: ({ keys }) =>
        keys.includes(b.key) ? late.promise : { [a.key]: detail(a, { stack: stack(a) }) },
    },
    reviewPath({ key: a.key }),
  );
  const stepper = await slot.findByTestId("sc-stack-stepper");
  expect(stepper.compareDocumentPosition(slot.getByTestId("sc-review-header"))).toBe(
    Node.DOCUMENT_POSITION_FOLLOWING,
  );
  act(() => moveTo(reviewPath({ key: b.key })));
  const loading = await slot.findByTestId("sc-review-loading");
  expect(loading.firstElementChild?.getAttribute("data-testid")).toBe(
    "sc-stack-stepper-placeholder",
  );
  await act(async () => {
    late.resolve({ [b.key]: detail(b, { stack: stack(b) }) });
    await late.promise;
  });
  expect(await slot.findByTestId("sc-stack-stepper")).toBeTruthy();
  expect(slot.queryByTestId("sc-stack-stepper-placeholder")).toBeNull();
});

test("a host chip names its machine on hover, so it reads when squeezed to its icon", async () => {
  const a = row("scott/a", { number: 1, title: "Change A", hostId: "dev-pc" });
  const slot = render({
    inbox: () => ({ smsunarto: read([a]) }),
    changeDetail: ({ keys }) => Object.fromEntries(keys.map((k) => [k, detail(a)])),
  });
  const chip = await slot.findByTestId("sc-host-chip");
  expect(chip.getAttribute("title")).toBe("dev-pc");
  expect(chip.textContent).toBe("dev-pc");
});

test("a move from a stacked Change to a standalone one still being read draws no stack bar row", async () => {
  const a = row("scott/a", { number: 1, title: "Change A" });
  const b = row("scott/b", { number: 2, title: "Change B" });
  const lone = row("scott/lone", { number: 3, title: "Lone change" });
  const stack = [b, a].map((each) => ({
    key: each.key,
    branch: each.branch,
    number: each.number,
    state: each.state,
    commits: 1,
    current: each.key === a.key,
    unanswered: null,
  }));
  const late = deferred<void>();
  const of = (k: string) =>
    k === lone.key ? detail(lone) : detail(k === a.key ? a : b, { stack });
  const slot = render(
    {
      inbox: () => ({ smsunarto: read([a, b, lone]) }),
      // The stepper prefetches B alongside; only the standalone Change's read is held.
      changeDetail: async ({ keys }) => {
        if (keys.includes(lone.key)) await late.promise;
        return Object.fromEntries(keys.map((k) => [k, of(k)]));
      },
    },
    reviewPath({ key: a.key }),
  );
  expect(await slot.findByTestId("sc-stack-stepper")).toBeTruthy();
  act(() => moveTo(reviewPath({ key: lone.key })));
  const loading = await slot.findByTestId("sc-review-loading");
  expect(loading.querySelector('[data-testid="sc-stack-stepper-placeholder"]')).toBeNull();
  await act(async () => {
    late.resolve();
    await late.promise;
  });
  expect((await slot.findByTestId("sc-review-title")).textContent).toBe("Lone change");
  expect(slot.queryByTestId("sc-stack-stepper")).toBeNull();
});

test("late patches for A never draw in B's pane", async () => {
  const a = row("scott/a", { number: 1, title: "Change A" });
  const b = row("scott/b", { number: 2, title: "Change B" });
  const late = deferred<ReturnType<typeof emptyPatches>>();
  const slot = render(
    {
      inbox: () => ({ smsunarto: read([a, b]) }),
      changeDetail: ({ keys }) =>
        Object.fromEntries(keys.map((k) => [k, detail(k === a.key ? a : b)])),
      // Both changes touch the same path, so only the revision tells their patches apart.
      changeFiles: () => ({ ok: true as const, files: [file("src/shared.ts")], more: false }),
      changePatches: ({ key: which, paths }) =>
        which === a.key ? late.promise : emptyPatches(paths),
    },
    reviewPath({ key: a.key }),
  );
  expect(await slot.findByTestId("sc-patch-loading")).toBeTruthy();
  act(() => moveTo(reviewPath({ key: b.key })));
  expect(await slot.findByTestId("sc-patch-empty")).toBeTruthy();
  expect(slot.getByTestId("sc-review-title").textContent).toBe("Change B");
  await act(async () => {
    late.resolve({
      ok: true,
      value: {
        files: [
          {
            path: "src/shared.ts",
            kind: "modified",
            previousPath: null,
            patch: "",
            truncated: true,
          },
        ],
      },
    });
    await late.promise;
  });
  // A's answer said "too large"; B's pane still shows B's own patch.
  expect(slot.getByTestId("sc-patch-empty").textContent).toContain("No text to show");
  expect(slot.getByTestId("sc-review-title").textContent).toBe("Change B");
  const patchCalls = slot.inspection.rpcCalls.filter((call) => call.method === "changePatches");
  expect(patchCalls.map((call) => (call.input as { key: string }).key)).toEqual([a.key, b.key]);
});

/**
 * A window `width` px wide: media queries answer for that width and fire `change` when `resize`
 * crosses them, and the page's ResizeObserver hears of the new width only on `deliver`, a render
 * later, as in a browser.
 */
function stubViewport(width: number) {
  const saved = {
    innerWidth: window.innerWidth,
    matchMedia: window.matchMedia,
    ResizeObserver: globalThis.ResizeObserver,
  };
  let current = width;
  const lists = new Set<{ query: string; matches: boolean; listeners: Set<() => void> }>();
  const evaluate = (query: string) => {
    const max = /max-width:\s*(\d+)px/.exec(query);
    const min = /min-width:\s*(\d+)px/.exec(query);
    if (!max && !min) return false;
    return (!max || current <= Number(max[1])) && (!min || current >= Number(min[1]));
  };
  window.matchMedia = ((query: string) => {
    const list = { query, matches: evaluate(query), listeners: new Set<() => void>() };
    lists.add(list);
    return {
      get matches() {
        return list.matches;
      },
      media: query,
      onchange: null,
      addEventListener: (_: string, listener: () => void) => list.listeners.add(listener),
      removeEventListener: (_: string, listener: () => void) => list.listeners.delete(listener),
      addListener: (listener: () => void) => list.listeners.add(listener),
      removeListener: (listener: () => void) => list.listeners.delete(listener),
      dispatchEvent: () => false,
    };
  }) as unknown as typeof window.matchMedia;
  const observers = new Set<{ callback: ResizeObserverCallback; targets: Set<Element> }>();
  globalThis.ResizeObserver = class {
    private readonly entry: { callback: ResizeObserverCallback; targets: Set<Element> };
    constructor(callback: ResizeObserverCallback) {
      this.entry = { callback, targets: new Set() };
      observers.add(this.entry);
    }
    observe(target: Element) {
      this.entry.targets.add(target);
    }
    unobserve(target: Element) {
      this.entry.targets.delete(target);
    }
    disconnect() {
      observers.delete(this.entry);
    }
  } as unknown as typeof ResizeObserver;
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
  return {
    /** The window resizes: media queries change at once. */
    resize(next: number) {
      current = next;
      Object.defineProperty(window, "innerWidth", { configurable: true, value: next });
      for (const list of lists) {
        const matches = evaluate(list.query);
        if (matches === list.matches) continue;
        list.matches = matches;
        for (const listener of list.listeners) listener();
      }
    },
    /** The ResizeObserver entries for the last resize arrive. */
    deliver(rem = 16) {
      for (const { callback, targets } of observers) {
        const entries = [...targets].map(
          (target) =>
            ({
              target,
              contentRect: target.matches("span[aria-hidden=true].h-0")
                ? { width: rem, height: 0 }
                : { width: current, height: 800 },
            }) as ResizeObserverEntry,
        );
        if (entries.length > 0) callback(entries, {} as ResizeObserver);
      }
    },
    restore() {
      window.matchMedia = saved.matchMedia;
      globalThis.ResizeObserver = saved.ResizeObserver;
      Object.defineProperty(window, "innerWidth", { configurable: true, value: saved.innerWidth });
    },
  };
}

test.each([
  { name: "a phone", width: 402 },
  { name: "a narrow window", width: 700 },
  { name: "a desktop", width: 1440 },
])("on $name the page is the queue and the sidebar the whole list", async ({ width }) => {
  const viewport = stubViewport(width);
  try {
    const failing = row("scott/red", { title: "Red", chips: [chip("failed")] });
    const waiting = row("scott/waiting", { title: "Waiting" });
    const slot = render({ inbox: () => ({ smsunarto: read([failing, waiting]) }) });
    await waitFor(() => expect(navRows(slot)).toHaveLength(2));
    const page = within(slot.getByTestId("sc-review-page"));
    expect(page.queryAllByTestId("sc-nav-row")).toHaveLength(0);
    expect(queueKeys(slot)).toEqual([failing.key]);
    expect(slot.getAllByTestId("sc-changes-nav")).toHaveLength(1);
  } finally {
    viewport.restore();
  }
});

test("the desktop account row keeps its height when no accounts load", async () => {
  const sources = deferred<PageSources>();
  const slot = render({ pageSources: () => sources.promise });
  const row = (await slot.findByTestId("sc-select-toggle")).parentElement!;
  expect(row.classList.contains("min-h-6")).toBe(true);
  await act(async () => {
    sources.resolve({ accounts: [], accountsPending: false, accountFailures: [], hosts: [] });
  });
  await waitFor(() => expect(row.childElementCount).toBe(1));
  expect(slot.getByTestId("sc-select-toggle").parentElement).toBe(row);
  expect(slot.queryByTestId("sc-account-picker")).toBeNull();
});

test("filters count every source's rows once and show only their own", async () => {
  const both = row("scott/both", { asked: false, mine: true });
  const slot = render({
    inbox: () => ({
      smsunarto: read([
        both,
        row("mira/asked", { mine: false, asked: true, author: "mira" }),
        row("jonas/other", { mine: false }),
      ]),
    }),
    // The same Change from a checkout counts once.
    hostChanges: ({ keys }) =>
      Object.fromEntries(
        keys.map((id) => [id, hostRead(id === "host-a" ? [{ ...both, hostId: "host-a" }] : [])]),
      ),
  });
  await waitFor(() => expect(navRows(slot)).toHaveLength(3));
  expect(slot.getByTestId("sc-filter-all").textContent).toBe("All 3");
  expect(slot.getByTestId("sc-filter-mine").textContent).toBe("Mine 1");
  expect(slot.getByTestId("sc-filter-asked").textContent).toBe("Asked 1");
  expect(slot.queryByTestId("sc-filter-pinned")).toBeNull();
  fireEvent.click(slot.getByTestId("sc-filter-asked"));
  await waitFor(() => expect(navRows(slot)).toEqual([key("mira/asked")]));
  // A filter the list no longer has, such as the retired Pinned, chooses All.
  act(() => chooseFilter("pinned"));
  await waitFor(() => expect(navRows(slot)).toHaveLength(3));
  expect(slot.getByTestId("sc-filter-all").getAttribute("data-state")).toBe("on");
});

test("a stack groups its branches top first under one header", async () => {
  const stack = (branch: string, position: number) =>
    row(branch, {
      hostId: "host-a",
      state: "local",
      stack: { id: "host-a:/w/.git:bottom", position, size: 3 },
    });
  const slot = render({
    hostChanges: ({ keys }) =>
      Object.fromEntries(
        keys.map((id) => [
          id,
          hostRead(
            id === "host-a" ? [stack("bottom", 1), stack("top", 3), stack("middle", 2)] : [],
          ),
        ]),
      ),
  });
  expect(await slot.findByText("Stack of 3 · merges bottom first")).toBeTruthy();
  expect(navRows(slot)).toEqual([key("top"), key("middle"), key("bottom")]);
});

test("200 rows mount no more than the visible rows plus 24", async () => {
  const rows = Array.from({ length: 200 }, (_, index) =>
    row(`scott/b${String(index).padStart(3, "0")}`),
  );
  const slot = render({ inbox: () => ({ smsunarto: read(rows) }) });
  await waitFor(() => expect(navRows(slot).length).toBeGreaterThan(0));
  // The window's first height guess is 800 px; a row is 56 px tall.
  const visible = Math.ceil(800 / 56);
  expect(navRows(slot).length).toBeLessThanOrEqual(visible + 2 * OVERSCAN);
  expect(slot.getByRole("radio", { name: "All 200" })).toBeTruthy();
});

test("large text resizes both the mounted rows and the offsets of the virtual list", async () => {
  const viewport = stubViewport(402);
  try {
    const rows = Array.from({ length: 120 }, (_, index) => row(`scott/change-${index}`));
    const slot = render({ inbox: () => ({ smsunarto: read(rows) }) });
    await waitFor(() => expect(navRows(slot).length).toBeGreaterThan(1));
    const geometry = () => {
      const [first, second] = slot
        .queryAllByTestId("sc-nav-row")
        .map((node) => node.closest<HTMLElement>("[data-index]")!);
      const offset = (element: HTMLElement) =>
        parseFloat(element.style.transform.slice("translateY(".length));
      return [parseFloat(first!.style.height), offset(second!) - offset(first!)];
    };
    expect(geometry()).toEqual([60, 60]);
    act(() => viewport.deliver(32));
    await waitFor(() => expect(geometry()).toEqual([120, 120]));
    act(() => viewport.deliver(16));
    await waitFor(() => expect(geometry()).toEqual([60, 60]));
    slot.unmount();
  } finally {
    viewport.restore();
  }
});

test("a row opens the review page at its deep link", async () => {
  const target = row("scott/x y", { title: "Deep link" });
  const slot = render({ inbox: () => ({ smsunarto: read([target]) }) });
  fireEvent.click(await within(slot.getByTestId("sc-changes-nav")).findByText("Deep link"));
  expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({
    method: "toPluginPanel",
    path: "source-control",
    options: { subPath: reviewPath({ key: target.key }) },
  });
});

test("the queue groups by what needs the reader and folds the rest away", async () => {
  const request = row("design/search", {
    number: 28,
    title: "Search",
    asked: true,
    mine: false,
    author: "maya",
  });
  const failing = row("my/red", { number: 31, title: "Red", chips: [chip("failed")] });
  const waiting = row("my/waiting", { number: 33, title: "Waiting", chips: [chip("passed")] });
  let lookedUp = 0;
  const slot = render({
    inbox: () => ({ smsunarto: read([waiting, failing, request]) }),
    hostChanges: () => new Promise(() => {}),
    changeDetail: ({ keys }) => {
      lookedUp += keys.length;
      return mapKeys(keys, detail(request));
    },
  });
  const queue = within(await slot.findByTestId("sc-review-queue"));
  const review = within(await queue.findByRole("region", { name: "Needs your review" }));
  expect(queueKeys(slot)).toEqual([request.key, failing.key]);
  // One repository, so none is named; the heading says why the row is here.
  const button = review.getByRole("button", { name: /^Search/ });
  expect(button.textContent).toBe("Searchmaya");
  expect(button.title).toBe(
    `Search\n${request.repo} #28 · design/search · maya · Review requested`,
  );
  const rest = queue.getByRole("button", { name: /^Everything else ?1$/u });
  expect(rest.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(rest);
  expect(queueKeys(slot)).toEqual([request.key, failing.key, waiting.key]);
  expect(lookedUp).toBe(0);
  // The nav and landing page share one keyed read.
  expect(slot.inspection.rpcCalls.filter((call) => call.method === "inbox")).toHaveLength(1);
  fireEvent.click(button);
  expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({
    method: "toPluginPanel",
    path: "source-control",
    options: { subPath: reviewPath({ key: request.key }) },
  });
});

test("the queue names repositories only when it holds more than one", async () => {
  // Newest first, whatever the clock does between two rows.
  const red = (minute: number) => ({
    chips: [chip("failed")],
    updatedAt: `2026-12-01T00:0${minute}:00Z`,
  });
  const one = row("a", { title: "One", ...red(3) });
  const two = row("b", { title: "Two", ...red(2) });
  const other = { ...row("c", { title: "Three", ...red(1) }), repo: "acme/api" };
  const single = render({ inbox: () => ({ smsunarto: read([one, two]) }) });
  await waitFor(() => expect(queueKeys(single)).toHaveLength(2));
  expect(single.getAllByTestId("sc-queue-row").map((each) => each.textContent)).toEqual([
    "One",
    "Two",
  ]);
  single.unmount();
  const several = render({ inbox: () => ({ smsunarto: read([one, other]) }) });
  await waitFor(() => expect(queueKeys(several)).toHaveLength(2));
  expect(several.getByRole("button", { name: /^Three/ }).textContent).toBe("Threeapi");
});

test("arrow keys, Home and End step through the queue across its groups", async () => {
  const slot = render({
    inbox: () => ({
      smsunarto: read([
        row("ready", { title: "Ready", chips: [chip("ready")] }),
        row("red", { title: "Red", chips: [chip("failed")] }),
        row("quiet", { title: "Quiet" }),
      ]),
    }),
  });
  const queue = within(await slot.findByTestId("sc-review-queue"));
  const ready = await queue.findByRole("button", { name: "Ready" });
  const red = queue.getByRole("button", { name: "Red" });
  const rest = queue.getByRole("button", { name: /^Everything else/ });
  const press = (key: string, init = {}) =>
    fireEvent.keyDown(document.activeElement!, { key, ...init });
  act(() => ready.focus());
  press("ArrowUp");
  expect(document.activeElement).toBe(ready);
  press("ArrowDown");
  expect(document.activeElement).toBe(red);
  // A shortcut that holds a modifier is someone else's.
  press("ArrowDown", { altKey: true });
  expect(document.activeElement).toBe(red);
  press("End");
  expect(document.activeElement).toBe(rest);
  press("ArrowDown");
  expect(document.activeElement).toBe(rest);
  press("Home");
  expect(document.activeElement).toBe(ready);
});

test("returning to the queue keeps the rest unfolded, and the nav's heading leads back", async () => {
  const rows = [row("red", { chips: [chip("failed")] }), row("quiet")];
  const slot = render({ inbox: () => ({ smsunarto: read(rows) }) });
  fireEvent.click(await slot.findByRole("button", { name: /^Everything else ?1$/u }));
  expect(queueKeys(slot)).toHaveLength(2);
  act(() => moveTo(reviewPath({ key: rows[1]!.key })));
  await slot.findByTestId("sc-review-missing");
  fireEvent.click(slot.getByRole("button", { name: "Changes" }));
  expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({
    method: "toPluginPanel",
    path: "source-control",
    options: { subPath: "" },
  });
  act(() => moveTo(""));
  await waitFor(() => expect(queueKeys(slot)).toHaveLength(2));
});

test("the queue says nothing needs the reader only once every source has answered", async () => {
  const host = deferred<Awaited<ReturnType<Handlers["hostChanges"]>>>();
  const slot = render({
    inbox: () => ({ smsunarto: read([row("quiet", { title: "Quiet" })]) }),
    hostChanges: () => host.promise,
  });
  const queue = within(await slot.findByTestId("sc-review-queue"));
  // One line shimmers where the sentence will stand; the rows already read are listed.
  await waitFor(() => expect(queue.getByLabelText("Loading changes").childElementCount).toBe(1));
  expect(queue.queryByText("Nothing needs you")).toBeNull();
  await act(async () => {
    host.resolve({ "host-a": hostRead([]), "host-b": hostRead([]) });
  });
  expect(await queue.findByText("Nothing needs you")).toBeTruthy();
  expect(queue.queryByLabelText("Loading changes")).toBeNull();
});

test("with one source failed and another still being read, the queue keeps its skeleton", async () => {
  const host = deferred<Awaited<ReturnType<Handlers["hostChanges"]>>>();
  const failed = { kind: "failed" as const, site: "GitHub", detail: "HTTP 502" };
  const slot = render({
    inbox: ({ keys }) => mapKeys(keys, { read: null, problem: failed }),
    hostChanges: () => host.promise,
  });
  const queue = within(await slot.findByTestId("sc-review-queue"));
  expect(await queue.findByText("Couldn’t read GitHub")).toBeTruthy();
  expect(queue.getByLabelText("Loading changes")).toBeTruthy();
  // The host has nothing, GitHub is not known: neither "nothing needs you" nor "no changes".
  await act(async () => host.resolve({ "host-a": hostRead([]), "host-b": hostRead([]) }));
  await waitFor(() => expect(queue.queryByLabelText("Loading changes")).toBeNull());
  expect(queue.queryByText(/No open changes|Nothing needs you|No changes match/)).toBeNull();
});

test("a filter that matches nothing says so while a source is in trouble", async () => {
  const problem = { kind: "failed" as const, site: "GitHub", detail: "HTTP 502" };
  const slot = render({
    inbox: ({ keys }) =>
      mapKeys(keys, { ...read([row("red", { chips: [chip("failed")] })]), problem }),
  });
  const queue = within(await slot.findByTestId("sc-review-queue"));
  await waitFor(() => expect(queueKeys(slot)).toHaveLength(1));
  fireEvent.change(slot.getByRole("searchbox", { name: "Filter changes" }), {
    target: { value: "nothing like it" },
  });
  expect(await queue.findByText("No changes match")).toBeTruthy();
  expect(queue.getByText("GitHub couldn’t refresh")).toBeTruthy();
});

test("a source that couldn't refresh keeps its rows in the queue and can be retried there", async () => {
  const red = row("red", { title: "Red", chips: [chip("failed")] });
  let problem: SourceRows["problem"] = { kind: "failed", site: "GitHub", detail: "HTTP 502" };
  const slot = render({
    pageSources: () => ({ ...SOURCES, hosts: [] }),
    inbox: ({ keys }) => mapKeys(keys, { ...read([red]), problem }),
  });
  const queue = within(await slot.findByTestId("sc-review-queue"));
  expect(await queue.findByText("GitHub couldn’t refresh")).toBeTruthy();
  expect(queueKeys(slot)).toEqual([red.key]);
  problem = null;
  fireEvent.click(queue.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(queue.queryByText("GitHub couldn’t refresh")).toBeNull());
  expect(queueKeys(slot)).toEqual([red.key]);
});

test("a disconnect retains the selected diff, announces its age and recovers on reconnect", async () => {
  const selected = row("review/offline", { number: 91, title: "Cached title" });
  let current = selected;
  const slot = render(
    {
      changeDetail: ({ keys }) => mapKeys(keys, detail(current, { at: Date.now() - 180_000 })),
      changeFiles: () => ({ ok: true as const, files: [file("src/api.ts")], more: false }),
    },
    reviewPath({ key: selected.key, tab: "files" }),
  );
  const card = await slot.findByTestId("sc-file-card");
  await slot.setRealtimeConnectionState("reconnecting");
  expect(slot.getByTestId("sc-review-connection").textContent).toContain("Read 3 min ago");
  expect(slot.getByTestId("sc-file-card")).toBe(card);
  expect(slot.getByTestId("sc-review-title").textContent).toBe("Cached title");
  current = { ...current, title: "Refreshed title" };
  await slot.setRealtimeConnectionState("connected");
  await slot.experimental_invalidateRpc([changeTag(selected.key)]);
  await waitFor(() =>
    expect(slot.getByTestId("sc-review-title").textContent).toBe("Refreshed title"),
  );
  expect(slot.queryByTestId("sc-review-connection")).toBeNull();
  expect(slot.getByTestId("sc-file-card")).toBe(card);
});

test("an inbox transport error can be retried without hiding another host's rows", async () => {
  let connected = false;
  const local = row("work/local", { hostId: "host-a" });
  const remote = row("work/remote", { number: 92, mine: false });
  const slot = render({
    pageSources: () => ({ ...SOURCES, hosts: SOURCES.hosts.slice(0, 1) }),
    hostChanges: ({ keys }) => mapKeys(keys, hostRead([local])),
    inbox: ({ keys }) => {
      if (!connected) throw new Error("Inbox read interrupted");
      return mapKeys(keys, read([remote]));
    },
  });
  const notice = await slot.findByTestId("sc-source-problem", {}, { timeout: 5000 });
  expect(notice.textContent).toContain("Couldn't read GitHub (smsunarto)");
  expect(navRows(slot)).toEqual([local.key]);
  connected = true;
  fireEvent.click(within(notice).getByRole("button", { name: "Retry" }));
  await waitFor(() =>
    expect(navRows(slot)).toEqual(expect.arrayContaining([local.key, remote.key])),
  );
  expect(slot.queryByTestId("sc-source-problem")).toBeNull();
});

test("desktop search narrows the queue and nav together, Enter opens and Escape clears", async () => {
  const target = row("calendar/entry", { number: 482, author: "Maya" });
  const other = row("calendar/dates", { number: 490, author: "Maya" });
  const slot = render({ inbox: () => ({ smsunarto: read([target, other]) }) });
  const queue = within(await slot.findByTestId("sc-review-queue"));
  await queue.findByRole("button", { name: /^Everything else ?2$/u });
  const input = slot.getByRole("searchbox", { name: "Filter changes" });
  fireEvent.change(input, { target: { value: "Calendar @maya #48" } });
  expect(navRows(slot)).toEqual([target.key]);
  expect(queueKeys(slot)).toEqual([target.key]);
  fireEvent.keyDown(input, { key: "Enter", isComposing: true });
  expect(slot.inspection.navigateCalls).toHaveLength(0);
  fireEvent.keyDown(input, { key: "Enter" });
  expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({
    method: "toPluginPanel",
    options: { subPath: reviewPath({ key: target.key }) },
  });
  fireEvent.keyDown(input, { key: "Escape" });
  expect(navRows(slot)).toHaveLength(2);
  // The search held the fold open; without it the queue is back to what needs the reader.
  expect(queue.queryByText(other.title)).toBeNull();
  expect(queue.getByText("Nothing needs you")).toBeTruthy();
  fireEvent.change(input, { target: { value: "no such change" } });
  expect(queue.getByText("No changes match")).toBeTruthy();
  fireEvent.click(queue.getByRole("button", { name: "Clear filters" }));
  expect(navRows(slot)).toHaveLength(2);
});

test("deep links round-trip a key and path holding slashes, colons and spaces", () => {
  const changeKey: ChangeKey = changeKeySchema.parse("local:host-1:/Users/me/My Repo/.git:feat/x");
  const location = {
    key: changeKey,
    tab: "commits" as const,
    commit: "abc1234",
    path: "src/a b/c.ts",
    line: 42,
  };
  // bb encodes each segment of the subPath it is handed; the panel gets it encoded.
  const encoded = reviewPath(location).split("/").map(encodeURIComponent).join("/");
  expect(parseReviewPath(encoded)).toEqual(location);
  const files = reviewPath({ key: changeKey });
  expect(parseReviewPath(files.split("/").map(encodeURIComponent).join("/"))).toEqual({
    key: changeKey,
    tab: "overview",
    commit: null,
    path: null,
    line: null,
  });
  expect(parseReviewPath("c/%ZZ/files").key).toBeNull();
});

test("a lockfile starts collapsed and its patch is not read", async () => {
  const target = row("scott/lock", { title: "Bump deps" });
  const slot = render(
    {
      inbox: () => ({ smsunarto: read([target]) }),
      changeDetail: ({ keys }) => Object.fromEntries(keys.map((k) => [k, detail(target)])),
      changeFiles: () => ({
        ok: true as const,
        files: [file("pnpm-lock.yaml"), file("src/app.ts")],
        more: false,
      }),
    },
    reviewPath({ key: target.key }),
  );
  await waitFor(() => expect(slot.getAllByTestId("sc-file-card")).toHaveLength(2));
  const cards = slot.getAllByTestId("sc-file-card");
  // Reading order puts generated files last.
  expect(
    cards.map((card) => [card.getAttribute("data-path"), card.getAttribute("data-open")]),
  ).toEqual([
    ["src/app.ts", "true"],
    ["pnpm-lock.yaml", "false"],
  ]);
  await waitFor(() => expect(slot.getByTestId("sc-patch-empty")).toBeTruthy());
  const asked = slot.inspection.rpcCalls
    .filter((call) => call.method === "changePatches")
    .flatMap((call) => (call.input as { paths: string[] }).paths);
  expect(asked).toEqual(["src/app.ts"]);
  // Opening it reads only it, once.
  fireEvent.click(slot.getByRole("button", { name: /pnpm-lock\.yaml/ }));
  await waitFor(() => expect(slot.getAllByTestId("sc-patch-empty")).toHaveLength(2));
  const after = slot.inspection.rpcCalls.filter((call) => call.method === "changePatches");
  expect(after.map((call) => (call.input as { paths: string[] }).paths)).toEqual([
    ["src/app.ts"],
    ["pnpm-lock.yaml"],
  ]);
});

function mountFixChecks(extra: Partial<Handlers> = {}) {
  const selected = row("scott/forge-host", { number: 482, title: "Checks fail" });
  const head = "abc1234def";
  const check = (name: string, outcome: "passed" | "failed", job: number) => ({
    name,
    workflow: "CI",
    outcome,
    url: `https://github.com/smsunarto/bb-plugins/actions/runs/1/job/${job}`,
    startedAt: null,
    completedAt: null,
  });
  const prompts: { head: string; checks: string[] }[] = [];
  const started: { head: string; projectId: string }[] = [];
  const slot = render(
    {
      inbox: () => ({ smsunarto: read([selected]) }),
      changeDetail: ({ keys }) => mapKeys(keys, detail(selected)),
      checksForChange: ({ keys }) =>
        mapKeys(keys, {
          read: {
            value: {
              head,
              rows: [
                check("lint", "failed", 11),
                check("test", "failed", 12),
                check("build", "passed", 13),
              ],
              more: false,
            },
            at: Date.now(),
          },
          problem: null,
        }),
      fixChecksPrompt: ({ head: at, checks }) => {
        prompts.push({ head: at, checks });
        return {
          ok: true as const,
          prompt: "Fix the failing checks",
          projectId: "proj_1",
          environment: {
            type: "host" as const,
            hostId: "host-a",
            workspace: {
              type: "managed-worktree" as const,
              baseBranch: { kind: "default" as const },
            },
          },
        };
      },
      startFix: ({ head: at, request }) => {
        started.push({ head: at, projectId: request.projectId });
        return { ok: true as const, threadId: "thr_fix" };
      },
      ...extra,
    },
    reviewPath({ key: selected.key }),
  );
  return { selected, head, prompts, started, slot };
}

test.each([
  { name: "Fix sends the failing checks the reader kept to a composed thread", phone: false },
  { name: "Fix opens as a sheet on a phone", phone: true },
])("$name", async ({ phone }) => {
  // bb's compact query: the shared Dialog turns into a drawer with no Radix root under it.
  const restore = phone ? stubMatchMedia((query) => query.includes("max-width: 767px")) : null;
  try {
    const { selected, head, prompts, started, slot } = mountFixChecks();
    expect((await slot.findByTestId("sc-fix-checks")).textContent).toBe("Fix 2 checks");
    // Leaving one out: Fix takes the rest.
    fireEvent.click(slot.getByRole("checkbox", { name: "Include test (CI) in Fix" }));
    expect(slot.getByTestId("sc-fix-checks").textContent).toBe("Fix");
    fireEvent.click(slot.getByTestId("sc-fix-checks"));
    const composer = await slot.findByTestId("bb-new-thread-composer");
    expect(prompts).toEqual([{ head, checks: ["CI:lint"] }]);
    expect(composer.getAttribute("data-default-project-id")).toBe("proj_1");
    expect(composer.getAttribute("data-draft-key")).toBe(
      `source-control-fix:${selected.key}@${head}:CI:lint`,
    );
    expect(slot.getByTestId("sc-fix-dialog").textContent).toContain("failing logs of lint");
    if (!phone) {
      fireEvent.click(slot.getByTestId("bb-new-thread-composer-submit"));
      await waitFor(() => expect(slot.queryByTestId("sc-fix-dialog")).toBeNull());
      expect(started).toEqual([{ head, projectId: "proj_1" }]);
      expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({
        method: "toThread",
        threadId: "thr_fix",
      });
    }
  } finally {
    restore?.();
  }
});

test("Fix says so when the checks moved, and starts nothing", async () => {
  const { slot } = mountFixChecks({
    checksForChange: ({ keys }) =>
      mapKeys(keys, {
        read: {
          value: {
            head: "abc1234def",
            rows: [
              {
                name: "lint",
                workflow: null,
                outcome: "failed" as const,
                url: null,
                startedAt: null,
                completedAt: null,
              },
            ],
            more: false,
          },
          at: Date.now(),
        },
        problem: null,
      }),
    fixChecksPrompt: () => ({
      ok: false as const,
      message: "The pull request has a new head since you looked.",
    }),
  });
  fireEvent.click(await slot.findByTestId("sc-fix-checks"));
  const dialog = await slot.findByTestId("sc-fix-dialog");
  await waitFor(() => expect(dialog.textContent).toContain("has a new head"));
  expect(slot.queryByTestId("bb-new-thread-composer")).toBeNull();
  // Escape closes the dialog and is claimed, so bb does not also leave the page.
  expect(fireEvent.keyDown(document.body, { key: "Escape" })).toBe(false);
  expect(slot.queryByTestId("sc-fix-dialog")).toBeNull();
});
