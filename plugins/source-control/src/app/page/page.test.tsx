// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { afterEach, beforeEach, expect, test } from "vitest";
import { renderSlot, type PluginRpcTestHandlers } from "@get-bb/plugin-sdk/testing/app";
import { changeKeySchema, type ChangeKey } from "../../core/ids.ts";
import {
  parseReviewPath,
  reviewPath,
  type ChangeDetail,
  type ChangeFile,
  type ChangeRow,
  type PageSources,
  type ReviewRevision,
  type CheckoutProblem,
  type HostRows,
  type SourceRows,
} from "../../core/review.ts";
import { sourceControlContract } from "../../contract/rpc.ts";
import { shipPath } from "../../core/status.ts";
import { ReviewPanel as ReviewPage, ReviewSidebar as ChangesSidebar } from "../review-entry.tsx";
import { resetComposerDrafts } from "./composer-drafts.ts";
import { chooseFilter, resetNavStores } from "./sources.ts";
import { resetPatchStores } from "./patches.ts";
import { OVERSCAN } from "./use-window.ts";

const key = (branch: string, repo = "smsunarto/bb-plugins") =>
  changeKeySchema.parse(`gh:${repo}:smsunarto:${branch}`);

function row(branch: string, overrides: Partial<ChangeRow> = {}): ChangeRow {
  return {
    key: key(branch),
    repo: "smsunarto/bb-plugins",
    title: `Title of ${branch}`,
    branch,
    baseRef: "main",
    number: null,
    url: null,
    author: "smsunarto",
    state: "open",
    mine: true,
    asked: false,
    stack: null,
    hostId: null,
    line: "Review requested",
    chips: [],
    sort: 6,
    updatedAt: new Date(Date.now() - 3_600_000).toISOString(),
    ...overrides,
  };
}

const read = (rows: ChangeRow[]): SourceRows => ({ read: { rows, at: Date.now() }, problem: null });
const PENDING: SourceRows = { read: null, problem: null };
/** A host's rows: no checkout of it in trouble. */
const hostRead = (rows: ChangeRow[]): HostRows => ({ ...read(rows), checkouts: [] });
const HOST_PENDING: HostRows = { ...PENDING, checkouts: [] };

const SOURCES: PageSources = {
  hosts: [
    { hostId: "host-a", name: "studio-mac" },
    { hostId: "host-b", name: "build-linux" },
  ],
  accounts: [{ login: "smsunarto", active: true }],
};

const revision = (head: string): ReviewRevision => ({
  head,
  base: "base0000",
  source: { kind: "forge", number: 1 },
});

function detail(
  r: ChangeRow,
  overrides: Partial<Extract<ChangeDetail, { state: "change" }>> = {},
): ChangeDetail {
  return {
    state: "change",
    row: r,
    head: `${r.branch}-head`,
    files: 2,
    additions: 10,
    deletions: 2,
    revision: revision(`${r.branch}-head`),
    stack: null,
    canMarkReady: false,
    ship: [],
    status: { label: "Draft", tone: "draft", number: r.number, noPullRequest: false },
    problem: null,
    at: Date.now(),
    ...overrides,
  };
}

const file = (path: string): ChangeFile => ({
  path,
  kind: "modified",
  previousPath: null,
  additions: 3,
  deletions: 1,
  binary: false,
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => (resolve = settle));
  return { promise, resolve };
}

const emptyPatches = (paths: string[]) => ({
  ok: true as const,
  value: {
    files: paths.map((path) => ({
      path,
      kind: "modified" as const,
      previousPath: null,
      patch: "",
      truncated: false,
    })),
  },
});

/** The page and its sidebar, as bb mounts them for one route, with a subPath tests can move. */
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
    </>
  );
}

type Handlers = PluginRpcTestHandlers<typeof sourceControlContract>;

function render(rpc: Partial<Handlers>, start = "") {
  subPath = start;
  return renderSlot(
    { component: Route },
    {},
    {
      experimental_rpcContract: sourceControlContract,
      pluginId: "source-control",
      rpc: {
        pageSources: () => SOURCES,
        inbox: ({ keys }) => Object.fromEntries(keys.map((login) => [login, read([])])),
        hostChanges: ({ keys }) => Object.fromEntries(keys.map((id) => [id, hostRead([])])),
        changeDetail: ({ keys }) =>
          Object.fromEntries(keys.map((k) => [k, { state: "missing", problem: null }])),
        checksForChange: ({ keys }) =>
          Object.fromEntries(keys.map((k) => [k, { read: null, problem: null }])),
        changeFiles: () => ({ ok: true as const, files: [], more: false }),
        changePatches: ({ paths }) => emptyPatches(paths),
        changeCommits: () => ({ ok: true as const, commits: [], more: false }),
        ...rpc,
      } as Handlers,
    },
  );
}

const navRows = (slot: ReturnType<typeof render>) =>
  slot.queryAllByTestId("sc-nav-row").map((element) => element.getAttribute("data-key"));

beforeEach(() => {
  localStorage.clear();
  resetNavStores();
  resetPatchStores();
  resetComposerDrafts();
});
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
  resetNavStores();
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
  resetNavStores();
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
    resetNavStores();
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

test("a Change that conflicts with its base says so in the header and on the ship path", async () => {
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
  expect((await slot.findByTestId("sc-review-conflicts")).textContent).toBe("Conflicts with main");
  expect(slot.getByTestId("sc-review-page").textContent).toContain("MergedConflicts with main");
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
  act(() => {
    chip.focus();
    fireEvent.keyDown(chip, { key: "Enter" });
  });
  const item = await slot.findByTestId("sc-close-pr", {}, { timeout: 4000 });
  act(() => {
    item.focus();
    fireEvent.keyDown(item, { key: "Enter" });
  });
  await waitFor(() => expect(calls).toHaveLength(1));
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
    deliver() {
      for (const { callback, targets } of observers) {
        const entries = [...targets].map(
          (target) =>
            ({ target, contentRect: { width: current, height: 800 } }) as ResizeObserverEntry,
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

const sidebarRows = (slot: ReturnType<typeof render>) =>
  navRows(slot).length -
  slot.getByTestId("sc-review-page").querySelectorAll("[data-testid=sc-nav-row]").length;

test("on a phone with no Change chosen, the page renders the Changes list with full row titles", async () => {
  const title =
    "fix(cli/docker): absolutize projectDir in NewClientConfig to stop relative world_path resolving";
  // A phone-wide page: with no Change chosen, it is the Changes list.
  const viewport = stubViewport(402);
  try {
    const slot = render({
      inbox: () => ({ smsunarto: read([row("scott/long", { title })]) }),
    });
    // The phone page's list only: the sidebar drawer leaves the list to the page.
    await waitFor(() => expect(navRows(slot)).toHaveLength(1));
    for (const each of slot.getAllByTestId("sc-nav-row")) {
      const span = each.querySelector(`[title="${title}"]`);
      expect(span?.textContent).toBe(title);
    }
    expect(slot.getAllByTestId("sc-nav-scroll")).toHaveLength(1);
    expect(
      slot.getByTestId("sc-review-page").querySelector("[data-testid=sc-nav-row]"),
    ).not.toBeNull();
  } finally {
    viewport.restore();
  }
});

test("the sidebar keeps the Changes list unless it is a drawer beside the page's own list", async () => {
  const width = window.innerWidth;
  const listed = row("scott/listed", { title: "Listed" });
  const inbox = () => ({ smsunarto: read([listed]) });
  try {
    // A desktop sidebar beside a phone-narrow page stays inline, so it keeps its list.
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 402 });
    const inline = render({ inbox });
    await waitFor(() => expect(navRows(inline)).toHaveLength(2));
    expect(sidebarRows(inline)).toBe(1);
    inline.unmount();
  } finally {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
  }
  // Compact viewport but wider than a phone page: the page shows no list, so the drawer must.
  const wideViewport = stubViewport(700);
  try {
    const wide = render({ inbox });
    await waitFor(() => expect(navRows(wide)).toHaveLength(1));
    expect(wide.getByTestId("sc-review-empty")).toBeTruthy();
    expect(sidebarRows(wide)).toBe(1);
    wide.unmount();
  } finally {
    wideViewport.restore();
  }
  // A phone with a Change open: the page shows the review, the drawer the list to switch from.
  const phoneViewport = stubViewport(402);
  try {
    const phone = render({ inbox });
    await waitFor(() => expect(navRows(phone)).toHaveLength(1));
    expect(sidebarRows(phone)).toBe(0);
    act(() => moveTo(reviewPath({ key: listed.key })));
    await waitFor(() => expect(sidebarRows(phone)).toBe(1));
    // Back to the list: the page draws it again and the sidebar steps aside.
    act(() => moveTo(""));
    await waitFor(() => expect(sidebarRows(phone)).toBe(0));
    expect(navRows(phone)).toHaveLength(1);
  } finally {
    phoneViewport.restore();
  }
});

test("resizing to a phone shows one list, the page's, from the resize's first render", async () => {
  const inbox = () => ({ smsunarto: read([row("scott/listed", { title: "Listed" })]) });
  const viewport = stubViewport(1440);
  try {
    // Both slots stay mounted throughout, as bb keeps them across a window resize.
    const slot = render({ inbox });
    await waitFor(() => expect(navRows(slot)).toHaveLength(1));
    expect(slot.getByTestId("sc-review-empty")).toBeTruthy();
    expect(sidebarRows(slot)).toBe(1);
    for (let round = 0; round < 2; round += 1) {
      // The media queries change first: before its ResizeObserver width, the page is the list,
      // and the drawer leaves it to the page. One list, never the placeholder.
      act(() => viewport.resize(390));
      expect(slot.queryByTestId("sc-review-empty")).toBeNull();
      expect(navRows(slot)).toHaveLength(1);
      expect(sidebarRows(slot)).toBe(0);
      // The page's measured width agrees a render later: still one list, on the page.
      act(() => viewport.deliver());
      await waitFor(() => expect(navRows(slot)).toHaveLength(1));
      expect(sidebarRows(slot)).toBe(0);
      // Back to desktop: the inline sidebar has the list beside the placeholder.
      act(() => viewport.resize(1440));
      act(() => viewport.deliver());
      await waitFor(() => expect(slot.getByTestId("sc-review-empty")).toBeTruthy());
      expect(sidebarRows(slot)).toBe(1);
      expect(navRows(slot)).toHaveLength(1);
    }
  } finally {
    viewport.restore();
  }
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
  expect(slot.getByText("All 200")).toBeTruthy();
});

test("a row opens the review page at its deep link", async () => {
  const target = row("scott/x y", { title: "Deep link" });
  const slot = render({ inbox: () => ({ smsunarto: read([target]) }) });
  fireEvent.click(await slot.findByText("Deep link"));
  expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({
    method: "toPluginPanel",
    path: "source-control",
    options: { subPath: reviewPath({ key: target.key }) },
  });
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

test("Fix sends the failing checks the reader kept to a composed thread", async () => {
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
      changeDetail: ({ keys }) => Object.fromEntries(keys.map((k) => [k, detail(selected)])),
      checksForChange: ({ keys }) =>
        Object.fromEntries(
          keys.map((k) => [
            k,
            {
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
            },
          ]),
        ),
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
    },
    reviewPath({ key: selected.key }),
  );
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
  fireEvent.click(slot.getByTestId("bb-new-thread-composer-submit"));
  await waitFor(() => expect(slot.queryByTestId("sc-fix-dialog")).toBeNull());
  expect(started).toEqual([{ head, projectId: "proj_1" }]);
  expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({
    method: "toThread",
    threadId: "thr_fix",
  });
});

test("Fix opens as a sheet on a phone", async () => {
  // bb's compact query: the shared Dialog turns into a drawer with no Radix root under it.
  const matchMedia = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: query.includes("max-width: 767px"),
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
  try {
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
        changeDetail: ({ keys }) => Object.fromEntries(keys.map((k) => [k, detail(selected)])),
        checksForChange: ({ keys }) =>
          Object.fromEntries(
            keys.map((k) => [
              k,
              {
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
              },
            ]),
          ),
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
      },
      reviewPath({ key: selected.key }),
    );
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
  } finally {
    window.matchMedia = matchMedia;
  }
});

test("Fix says so when the checks moved, and starts nothing", async () => {
  const selected = row("scott/forge-host", { number: 482, title: "Checks fail" });
  const slot = render(
    {
      inbox: () => ({ smsunarto: read([selected]) }),
      changeDetail: ({ keys }) => Object.fromEntries(keys.map((k) => [k, detail(selected)])),
      checksForChange: ({ keys }) =>
        Object.fromEntries(
          keys.map((k) => [
            k,
            {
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
            },
          ]),
        ),
      fixChecksPrompt: () => ({
        ok: false as const,
        message: "The pull request has a new head since you looked.",
      }),
    },
    reviewPath({ key: selected.key }),
  );
  fireEvent.click(await slot.findByTestId("sc-fix-checks"));
  const dialog = await slot.findByTestId("sc-fix-dialog");
  await waitFor(() => expect(dialog.textContent).toContain("has a new head"));
  expect(slot.queryByTestId("bb-new-thread-composer")).toBeNull();
  // Escape closes the dialog and is claimed, so bb does not also leave the page.
  expect(fireEvent.keyDown(document.body, { key: "Escape" })).toBe(false);
  expect(slot.queryByTestId("sc-fix-dialog")).toBeNull();
});
