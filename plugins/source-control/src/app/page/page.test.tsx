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
  type SourceRows,
} from "../../core/review.ts";
import { DetailsTab } from "./details.tsx";
import { ReviewPanel as ReviewPage, ReviewSidebar as ChangesSidebar } from "../review-entry.tsx";
import { chooseFilter } from "./sources.ts";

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
