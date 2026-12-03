// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render as rtlRender,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { DEFAULT_ICON_GLYPH } from "../contract/icon.ts";
import type { QueueItem } from "../contract/queue.ts";
import { activeTasksTag, asksTag, captainContract, type CaptainTaskItem } from "../contract/rpc.ts";
import {
  toShipPreview,
  type ShipDiffResult,
  type ShipReviewResult,
  type ShipSummary,
} from "../contract/ship.ts";
import { TAP, TEXT_ACTION_PRESS } from "./banner-tokens.ts";
import { clearSessionNotes, stopFormPoll } from "./banner-actions.tsx";
import { planReserve, useNow } from "./banner.tsx";
import { resetDraftCache } from "./other-drafts.ts";
import { normalizeAnswer } from "../contract/ask-answer.ts";
import { ANSWER_CASES } from "../../test/answer-cases.ts";

// Wrap the SDK's UrlLink, keeping its behavior, so a test can tell it from a plain anchor.
vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => {
  const sdk = await importOriginal<typeof import("@get-bb/plugin-sdk/app")>();
  const { createElement } = await import("react");
  const SdkUrlLink: typeof sdk.UrlLink = (props) =>
    createElement(sdk.UrlLink, { ...props, "data-sdk-url-link": "" } as typeof props);
  return { ...sdk, UrlLink: SdkUrlLink };
});

/** Whether `element` is rendered by the SDK's UrlLink, not a plain anchor. */
function isSdkUrlLink(element: HTMLElement): boolean {
  return element.tagName === "A" && element.hasAttribute("data-sdk-url-link");
}

const app = await loadPluginApp(() => import("./app.tsx"));

/** Open a Remind me later menu from the keyboard and pick one of its presets. */
function snoozeWith(trigger: HTMLElement, preset: string): void {
  act(() => trigger.focus());
  fireEvent.keyDown(trigger, { key: "Enter" });
  const item = within(document.body)
    .getAllByRole("menuitem")
    .find((entry) => entry.textContent?.startsWith(preset));
  if (item === undefined) throw new Error(`no ${preset} in the snooze menu`);
  fireEvent.click(item);
}
const banner = app.composerCustomizations.find((each) => each.id === "needs-you")!.banners![0]!;

afterEach(() => {
  stopFormPoll();
  cleanup();
  window.sessionStorage.clear();
  clearSessionNotes();
  window.localStorage.clear();
  resetDraftCache();
});

const CAPTAIN = "thr_captain";
const NOW = Date.now();

const decision: QueueItem = {
  kind: "ask",
  key: "ask:a1",
  id: "a1",
  askKind: "decision",
  text: "Pick the cache backend",
  detail: "Builds re-download deps. Redis is shared.",
  options: ["Redis", "SQLite", "No cache"],
  task: "PLUG-8",
  since: NOW - 40 * 60_000,
  answer: null,
  snoozedUntil: null,
  skipOrder: null,
};
const access: QueueItem = {
  ...decision,
  key: "ask:a2",
  id: "a2",
  askKind: "access",
  text: "Grant the crew a deploy key",
  options: ["Grant read-only", "Grant read-write"],
};

type Calls = { method: string; input: unknown }[];

type ActiveTasksListing = {
  tasks: CaptainTaskItem[];
  total: number;
  truncated: boolean;
  crewError: string | null;
  unavailable: string[];
  owners: "ready" | "pending" | "failed";
};

function render(
  threadId: string,
  asks: QueueItem[] | (() => QueueItem[]),
  options: {
    captains?: string[];
    crew?: QueueItem[];
    crewFails?: boolean;
    tasks?: CaptainTaskItem[] | (() => CaptainTaskItem[]);
    tasksFails?: boolean | (() => boolean);
    tasksListing?: () => ActiveTasksListing | Promise<ActiveTasksListing>;
    sdk?: unknown;
    resolve?: (input: {
      askId: string;
      answer: string;
    }) => Promise<{ state: "answered"; warnings: string[] }>;
    panelTabs?: unknown;
    shipReview?: (input: {
      captainId: string;
      askId: string;
    }) => ShipReviewResult | Promise<ShipReviewResult>;
    shipDiff?: (input: {
      captainId: string;
      askId: string;
      path: string | null;
    }) => ShipDiffResult | Promise<ShipDiffResult>;
  } = {},
) {
  const calls: Calls = [];
  const log =
    <T,>(method: string, result: (input: never) => T) =>
    (input: never) => {
      calls.push({ method, input });
      return result(input);
    };
  const slot = renderSlot(banner as never, {} as never, {
    experimental_rpcContract: captainContract,
    composer: { scope: { kind: "thread", threadId } },
    experimental_panel: { openTab: () => true },
    // bb handles every link it is handed, so jsdom never navigates.
    openUrl: () => true,
    rpc: {
      captains: log("captains", () => ({ ids: options.captains ?? [CAPTAIN] })),
      asks: log("asks", () => ({ items: typeof asks === "function" ? asks() : asks })),
      crew: log("crew", () => {
        if (options.crewFails) throw new Error("bb did not answer");
        return { items: options.crew ?? [] };
      }),
      activeTasks: log("activeTasks", () => {
        if (options.tasksListing) return options.tasksListing();
        const fails =
          typeof options.tasksFails === "function" ? options.tasksFails() : options.tasksFails;
        if (fails) throw new Error("Tasks did not answer");
        const list = typeof options.tasks === "function" ? options.tasks() : (options.tasks ?? []);
        return {
          tasks: list,
          total: list.length,
          truncated: false,
          crewError: null,
          unavailable: [],
          owners: "ready" as const,
        };
      }),
      resolveAsk: log(
        "resolveAsk",
        (input) => options.resolve?.(input) ?? { state: "answered", warnings: [] },
      ),
      defer: log("defer", () => ({ snoozedUntil: null, skipOrder: null })),
      shipReview: log(
        "shipReview",
        (input) =>
          options.shipReview?.(input) ?? { summary: null, unavailableReason: "no test fixture" },
      ),
      shipDiff: log(
        "shipDiff",
        (input) =>
          options.shipDiff?.(input) ?? {
            head: null,
            files: [],
            truncated: false,
            unavailableReason: "no diff fixture",
          },
      ),
    } as never,
    ...(options.sdk === undefined ? {} : { sdk: options.sdk as never }),
    ...(options.panelTabs === undefined
      ? {}
      : { experimental_panelTabs: options.panelTabs as never }),
  });
  return { slot, calls, of: (method: string) => calls.filter((call) => call.method === method) };
}

test("on a thread that is not a Captain, the banner reads only the Captain list and draws nothing", async () => {
  const { slot, calls } = render("thr_other", [decision]);
  await waitFor(() => expect(calls.map((call) => call.method)).toEqual(["captains"]));
  await new Promise((settle) => setTimeout(settle, 30));
  expect(slot.queryByTestId("captain-needs-you")).toBeNull();
  expect(calls.map((call) => call.method)).toEqual(["captains"]);
});

test("two items show readable tabs in queue order and one answer panel", async () => {
  const { slot, of } = render(CAPTAIN, [decision, access]);
  const tabs = await slot.findAllByRole("tab");
  expect(tabs.map((tab) => tab.textContent)).toEqual([
    "Grant the crew a deploy key40m",
    "Pick the cache backend40m",
  ]);
  expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");
  expect(slot.getByRole("tabpanel").textContent).toContain("PLUG-8");
  expect(slot.getByRole("button", { name: "Grant read-only Recommended" })).toBeDefined();
  expect(of("crew")).toHaveLength(1);

  act(() => tabs[1]!.click());
  expect(tabs[1]?.getAttribute("aria-selected")).toBe("true");
  expect(slot.queryByRole("button", { name: /Grant read-only/u })).toBeNull();
  act(() => slot.getByRole("button", { name: "SQLite" }).click());
  await waitFor(() =>
    expect(of("resolveAsk").map(({ input }) => input)).toEqual([{ askId: "a1", answer: "SQLite" }]),
  );
});

test("a lone item uses a single-line header with no redundant tab chip or duplicate title", async () => {
  const { slot } = render(CAPTAIN, [decision]);
  const card = await slot.findByTestId("captain-needs-you");
  expect(slot.queryByRole("tablist")).toBeNull();
  expect(slot.queryByRole("tab")).toBeNull();
  expect(slot.getAllByText("Pick the cache backend")).toHaveLength(1);
  expect(card.textContent).toContain("1waiting");
  expect(card.textContent).toContain("40m");
});

test("arrow keys choose among three or more asks and keep tab focus", async () => {
  const third = { ...decision, key: "ask:a3", id: "a3", text: "Third ask" } as const;
  const later = { ...decision, key: "ask:a4", id: "a4", snoozedUntil: NOW + 60_000 } as const;
  const { slot } = render(CAPTAIN, [decision, access, third, later]);
  const tabs = await slot.findAllByRole("tab");
  expect(tabs).toHaveLength(3);
  expect(slot.getByText("1 later")).toBeDefined();
  act(() => tabs[0]!.focus());
  fireEvent.keyDown(tabs[0]!, { key: "ArrowLeft" });
  expect(document.activeElement).toBe(tabs[2]);
  expect(tabs[2]?.getAttribute("aria-selected")).toBe("true");
  expect(slot.getByRole("tabpanel").textContent).toContain("Third ask");
  fireEvent.keyDown(tabs[2]!, { key: "ArrowRight" });
  expect(document.activeElement).toBe(tabs[0]);
});

test("keys: a number answers, S skips, L hides it, Enter on the banner picks the recommended", async () => {
  const { slot, of } = render(CAPTAIN, [decision]);
  const card = await slot.findByTestId("captain-needs-you");
  act(() => card.focus());
  fireEvent.keyDown(card, { key: "s" });
  fireEvent.keyDown(card, { key: "L" });
  await waitFor(() =>
    expect(of("defer").map((call) => call.input)).toEqual([
      { captainId: CAPTAIN, key: "ask:a1", action: "skip" },
      { captainId: CAPTAIN, key: "ask:a1", action: "later" },
    ]),
  );
  // Later hid the only item, so a number has nothing left to answer.
  fireEvent.keyDown(card, { key: "2" });
  expect(of("resolveAsk")).toEqual([]);
  cleanup();
  const again = render(CAPTAIN, [decision]);
  const fresh = await again.slot.findByTestId("captain-needs-you");
  act(() => fresh.focus());
  fireEvent.keyDown(fresh, { key: "2" });
  await waitFor(() =>
    expect(again.of("resolveAsk").map((call) => call.input)).toEqual([
      { askId: "a1", answer: "SQLite" },
    ]),
  );
});

test("answer shortcuts use accessible attributes, with a labeled Remind me later and no visible Skip", async () => {
  const { slot } = render(CAPTAIN, [decision]);
  await slot.findByTestId("captain-needs-you");
  ["Redis", "SQLite", "No cache"].forEach((name, index) => {
    const button = slot.getByRole("button", { name: new RegExp(name, "u") });
    expect(button.getAttribute("aria-keyshortcuts")).toBe(String(index + 1));
    expect(button.getAttribute("title")).toContain(`(${index + 1})`);
    expect(button.textContent).not.toMatch(/\d/u);
  });
  const later = slot.getByRole("button", { name: "Remind me later" });
  expect(later.getAttribute("aria-keyshortcuts")).toBe("L");
  expect(later.getAttribute("title")).toContain("(L: in 1 hour)");
  expect(later.textContent).toBe("Remind me later");
  expect(slot.queryByRole("button", { name: "Skip" })).toBeNull();
});

test("unfocused and pointer-focused controls do not arm letter or number shortcuts", async () => {
  const { slot, of } = render(CAPTAIN, [decision]);
  const card = await slot.findByTestId("captain-needs-you");
  fireEvent.keyDown(card, { key: "1" });
  const later = slot.getByRole("button", { name: "Remind me later" });
  fireEvent.pointerDown(later);
  const matches = later.matches.bind(later);
  const pointerFocus = vi
    .spyOn(later, "matches")
    .mockImplementation((selector) => (selector === ":focus-visible" ? false : matches(selector)));
  act(() => later.focus());
  fireEvent.keyDown(later, { key: "L" });
  fireEvent.keyDown(later, { key: "2" });
  pointerFocus.mockRestore();
  expect(of("resolveAsk")).toEqual([]);
  expect(of("defer")).toEqual([]);
});

test("Enter picks the recommended option only when the banner itself has focus", async () => {
  const { slot, of } = render(CAPTAIN, [decision]);
  const card = await slot.findByTestId("captain-needs-you");
  fireEvent.keyDown(slot.getByRole("button", { name: "Other…" }), { key: "Enter" });
  act(() => card.focus());
  fireEvent.keyDown(card, { key: "Enter" });
  await waitFor(() =>
    expect(of("resolveAsk").map((call) => call.input)).toEqual([{ askId: "a1", answer: "Redis" }]),
  );
});

test("Other… answers in words; typing in it is not a key shortcut", async () => {
  const { slot, of } = render(CAPTAIN, [decision]);
  await slot.findByTestId("captain-needs-you");
  act(() => slot.getByRole("button", { name: "Other…" }).click());
  const box = slot.getByRole("textbox", { name: "Your answer" });
  fireEvent.keyDown(box, { key: "1" });
  fireEvent.change(box, { target: { value: "Use the shared cache" } });
  fireEvent.submit(box.closest("form")!);
  await waitFor(() =>
    expect(of("resolveAsk").map((call) => call.input)).toEqual([
      { askId: "a1", answer: "Use the shared cache" },
    ]),
  );
});

test("an answer the Captain does not have yet shows Sending… and no answer buttons", async () => {
  const { slot } = render(CAPTAIN, [{ ...decision, answer: "SQLite" } as QueueItem]);
  const card = await slot.findByTestId("captain-needs-you");
  expect(card.textContent).toContain('Answered "SQLite" · Sending…');
  expect(slot.queryByRole("button", { name: /Redis/u })).toBeNull();
  expect(slot.queryByRole("button", { name: "Remind me later" })).toBeNull();
});

test("a ship ask offers no Other…, shows its reviewable work, and opens diffs in bb", async () => {
  const head = "99067ca2ac4a992b01eaef221a8728122aad0213";
  const summary: ShipSummary = {
    path: "pr",
    head,
    mergeBase: "0".repeat(40),
    targetBranch: "main",
    repo: "smsunarto/bb-plugins",
    crewBranch: "scott/bbp-155",
    pr: {
      number: 285,
      title: "fix(captain): direct-ship script follow-ups (BBP-155)",
      url: "https://github.com/smsunarto/bb-plugins/pull/285",
      state: "draft",
      baseBranch: "main",
      headSha: head,
    },
    verdict: "passed",
    reviewRounds: 1,
    note: null,
    commits: [{ sha: head, subject: "fix(captain): address direct-ship follow-ups" }],
    commitsTruncated: false,
    files: [
      {
        path: "plugins/captain/skills/captain-ship/SKILL.md",
        previousPath: null,
        status: "modified",
        additions: 3,
        deletions: 3,
        binary: false,
      },
      {
        path: "plugins/captain/skills/captain-ship/scripts/direct-ship.mjs",
        previousPath: null,
        status: "modified",
        additions: 132,
        deletions: 39,
        binary: false,
      },
    ],
    filesTruncated: false,
    totalAdditions: 135,
    totalDeletions: 42,
    checks: {
      status: "passed",
      passed: 4,
      pending: 0,
      failed: 0,
      total: 4,
      items: [{ name: "Test", state: "passed", url: null }],
    },
    checksCapturedAt: NOW - 60_000,
    checksStale: false,
    headMoved: null,
    unavailableReason: null,
    diffAvailable: true,
  };
  const shipItem: QueueItem = {
    ...decision,
    askKind: "ship",
    text: "Ship BBP-155: Direct-ship script follow-ups",
    detail: `Review passed at ${head}. Ships PR #285 into main. Ship lets the Captain ship it at that head. Hold keeps it open.`,
    options: ["Ship", "Hold"],
    head,
    verdict: "passed",
    shipPath: "pr",
    ship: toShipPreview(summary),
  };
  const { slot, of } = render(CAPTAIN, [shipItem], {
    shipReview: () => ({ summary, unavailableReason: null }),
    shipDiff: ({ path }) => ({
      head,
      files: summary.files
        .filter((file) => path === null || file.path === path)
        .map((file) =>
          Object.assign({}, file, {
            patch: `@@ -1,1 +1,2 @@\n-old\n+new in ${file.path}`,
            truncated: false,
            unavailableReason: null,
          }),
        ),
      truncated: false,
      unavailableReason: null,
    }),
  });
  const card = await slot.findByTestId("captain-needs-you");
  expect(slot.queryByRole("button", { name: "Other…" })).toBeNull();
  // Slim preview renders immediately before shipReview resolves.
  expect(card.textContent).not.toContain("Ship lets the Captain ship it");
  const pathLine = slot.getByTestId("ship-path-line");
  expect(pathLine.textContent).toContain("Ships PR #285 into main");
  const prLink = within(pathLine).getByRole("link", { name: "Open PR #285 on GitHub" });
  expect(prLink.getAttribute("href")).toBe("https://github.com/smsunarto/bb-plugins/pull/285");
  // The same GitHub PR link the in-progress rows use: browser-owned, so bb opens github.com outside bb.
  expect(prLink.getAttribute("data-testid")).toBe("ship-pr-link");
  expect(isSdkUrlLink(prLink)).toBe(true);
  expect(prLink.getAttribute("target")).toBe("_blank");
  expect(prLink.getAttribute("rel")).toContain("noopener");
  expect(prLink.textContent).toBe("PR #285");
  expect(card.textContent).toContain("Review passed · 1 round");
  // Wait for shipReview to resolve and hydrate commits + files.
  await slot.findByText("fix(captain): address direct-ship follow-ups");
  // A clean CI pass is the expected case, so the ask does not say it.
  expect(card.textContent).not.toContain("checks passed");
  expect(slot.queryByTestId("ship-checks-badge")).toBeNull();
  // The counts row has no commit count: View diff and the dialog's Commits tab reach them.
  expect(slot.getByTestId("ship-work-summary").textContent).not.toMatch(/commit/u);
  expect(card.textContent).toContain("+132");
  expect(card.textContent).toContain("−39");

  // Clicking a file opens the in-bb diff dialog for that exact file.
  fireEvent.click(
    slot.getByRole("button", {
      name: "Open diff for plugins/captain/skills/captain-ship/SKILL.md",
    }),
  );
  const diffEl = await slot.findByTestId("bb-diff");
  expect(diffEl.getAttribute("data-path")).toBe("plugins/captain/skills/captain-ship/SKILL.md");
  expect(of("shipDiff").at(-1)?.input).toEqual({
    captainId: CAPTAIN,
    askId: "a1",
    path: "plugins/captain/skills/captain-ship/SKILL.md",
  });

  // Switching to All files loads the whole diff, with Ship first in the dialog footer.
  fireEvent.click(slot.getByRole("tab", { name: "All files (2)" }));
  await waitFor(() => expect(slot.getAllByTestId("bb-diff")).toHaveLength(2));
  const dialog = slot.getByRole("dialog");
  const footerButtons = [...dialog.querySelectorAll("button")].map((b) => b.textContent?.trim());
  const shipIdx = footerButtons.indexOf("Ship");
  const dontShipIdx = footerButtons.indexOf("Don’t ship");
  expect(shipIdx).toBeGreaterThan(-1);
  expect(dontShipIdx).toBeGreaterThan(shipIdx);

  // M4: Commits tab in the dialog shows commits (accessible from phones too).
  fireEvent.click(slot.getByRole("tab", { name: "Commits (1)" }));
  const commitsPanel = await slot.findByTestId("ship-dialog-commits");
  expect(commitsPanel.textContent).toContain("fix(captain): address direct-ship follow-ups");

  // H1 / M6: keyboard shortcuts (1, 2, L, S) fired inside the portalled diff dialog must NOT answer or snooze.
  // Await async RPC settling so this test fails if the portal containment guard is removed.
  const closeBtn = slot.getAllByRole("button", { name: /^Close$/ })[0]!;
  act(() => closeBtn.focus());
  for (const key of ["1", "2", "l", "s"]) {
    fireEvent.keyDown(closeBtn, { key });
  }
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 25));
  });
  expect(of("resolveAsk")).toEqual([]);
  expect(of("defer")).toEqual([]);

  // L3: closing the dialog returns focus inside the banner (never drops focus to document.body).
  fireEvent.click(closeBtn);
  await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
  expect(document.activeElement).not.toBe(document.body);
  expect(card.contains(document.activeElement)).toBe(true);
});

/**
 * Lays the detail box out as a browser would, in lines of 16px: collapsed it
 * shows two of the content's lines and scrolls the rest; open it shows them
 * all, so open it never looks clipped. The ResizeObserver reports after each
 * layout, as the browser's does.
 */
function layOut(layout: { lines: number; content: number; horizontalOverflow?: boolean }) {
  const observers = new Set<{ callback: ResizeObserverCallback; targets: Set<Element> }>();
  const box = (element: Element) =>
    element.hasAttribute("data-detail-box")
      ? element.parentElement?.querySelector("[aria-expanded=true]")
        ? layout.content
        : Math.min(layout.lines, layout.content)
      : null;
  const report = (observer: { callback: ResizeObserverCallback; targets: Set<Element> }) =>
    observer.callback(
      [...observer.targets].map((target) => ({ target }) as ResizeObserverEntry),
      {} as ResizeObserver,
    );
  const previous = globalThis.ResizeObserver;
  // jsdom lays nothing out; these stand in for its zero heights on `Element` until `restore`.
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return (box(this) ?? 0) * 16;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return box(this) === null ? 0 : layout.content * 16;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "scrollWidth", {
    configurable: true,
    get(this: HTMLElement) {
      return box(this) !== null && layout.horizontalOverflow ? 480 : 280;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get: () => 280,
  });
  globalThis.ResizeObserver = class {
    readonly entry: { callback: ResizeObserverCallback; targets: Set<Element> };
    constructor(callback: ResizeObserverCallback) {
      this.entry = { callback, targets: new Set() };
      observers.add(this.entry);
    }
    observe(target: Element) {
      this.entry.targets.add(target);
      report(this.entry);
    }
    unobserve() {}
    disconnect() {
      observers.delete(this.entry);
    }
  };
  return {
    /** Lay out again at a new width or with new content, and report it. */
    relayout(next: { lines: number; content: number }) {
      Object.assign(layout, next);
      act(() => observers.forEach(report));
    },
    /** Report as the browser does, between layout and paint: outside React, with no render after. */
    measure(next: { lines: number; content: number }) {
      Object.assign(layout, next);
      observers.forEach(report);
    },
    /** Lay out anew without reporting, as content that leaves the box its size. */
    resize(next: { lines: number; content: number }) {
      Object.assign(layout, next);
    },
    restore() {
      globalThis.ResizeObserver = previous;
      const prototype = HTMLElement.prototype as Partial<
        Record<"clientHeight" | "scrollHeight" | "clientWidth" | "scrollWidth", number>
      >;
      delete prototype.clientHeight;
      delete prototype.scrollHeight;
      delete prototype.clientWidth;
      delete prototype.scrollWidth;
    },
  };
}

test("More shows only when the two-line box cuts the detail off, and follows new content", async () => {
  const layout = layOut({ lines: 2, content: 2 });
  try {
    const { slot } = render(CAPTAIN, [decision]);
    const card = await slot.findByTestId("captain-needs-you");
    // The detail shows collapsed, with nothing to open.
    expect(card.textContent).toContain("Builds re-download deps.");
    expect(slot.queryByRole("button", { name: "More" })).toBeNull();
    // Content grows under a box that stays two lines tall.
    layout.relayout({ lines: 2, content: 4 });
    const more = slot.getByRole("button", { name: "More" });
    act(() => more.click());
    expect(slot.getByRole("button", { name: "Less" }).getAttribute("aria-expanded")).toBe("true");
    expect(card.textContent).toContain("Redis is shared.");
  } finally {
    layout.restore();
  }
});

test("More shows in the same paint as the clipped text: the measure itself shows it", async () => {
  const layout = layOut({ lines: 0, content: 0 });
  try {
    const { slot } = render(CAPTAIN, [decision]);
    await slot.findByTestId("captain-needs-you");
    expect(slot.queryByRole("button", { name: "More" })).toBeNull();
    // bb's renderer fills the box after the first commit; the browser measures before it paints.
    layout.measure({ lines: 2, content: 4 });
    expect(slot.getByRole("button", { name: "More" })).not.toBeNull();
  } finally {
    layout.restore();
  }
});

test("with nothing to measure the detail by, More stays hidden", async () => {
  const { slot } = render(CAPTAIN, [decision]);
  const card = await slot.findByTestId("captain-needs-you");
  expect(card.textContent).toContain("Builds re-download deps.");
  expect(slot.queryByRole("button", { name: /More|Less/u })).toBeNull();
});

test("a code block, diagram, table or image in two lines that fit still offers More", async () => {
  /** bb's renderer frames code and diagrams with a header of buttons. */
  const blocks: Record<string, () => Element> = {
    framed: () => {
      const frame = document.createElement("div");
      frame.innerHTML =
        "<div><span>sh</span><div><button>Copy code</button></div></div><pre><code>bun test</code></pre>";
      return frame;
    },
    table: () => document.createElement("table"),
    image: () => document.createElement("img"),
  };
  for (const [kind, block] of Object.entries(blocks)) {
    const layout = layOut({ lines: 2, content: 2 });
    try {
      const { slot } = render(CAPTAIN, [decision]);
      const card = await slot.findByTestId("captain-needs-you");
      expect(slot.queryByRole("button", { name: "More" }), kind).toBeNull();
      // The block arrives with bb's renderer, after the first commit; the box takes its size.
      card.querySelector("[data-detail-box] [data-testid=bb-markdown]")!.append(block());
      layout.relayout({ lines: 2, content: 2 });
      expect(slot.queryByRole("button", { name: "More" }), kind).not.toBeNull();
    } finally {
      layout.restore();
      cleanup();
    }
  }
});

test("new detail text under a box that keeps its size is measured afresh", async () => {
  const layout = layOut({ lines: 2, content: 2 });
  let detail = decision.detail;
  try {
    const { slot } = render(CAPTAIN, () => [{ ...decision, detail } as QueueItem]);
    const card = await slot.findByTestId("captain-needs-you");
    expect(slot.queryByRole("button", { name: "More" })).toBeNull();
    // A refetch brings a longer detail for the same ask; the two-line box stays two lines tall.
    detail =
      "Builds re-download deps. Redis is shared. SQLite is per runner, and it needs no network.";
    layout.resize({ lines: 2, content: 4 });
    await slot.experimental_invalidateRpc([asksTag(CAPTAIN)]);
    await waitFor(() => expect(card.textContent).toContain("needs no network"));
    expect(slot.getByRole("button", { name: "More" })).not.toBeNull();
  } finally {
    layout.restore();
  }
});

test("scrolling the open detail keeps its place", async () => {
  const layout = layOut({ lines: 2, content: 12 });
  try {
    const { slot } = render(CAPTAIN, [decision]);
    const card = await slot.findByTestId("captain-needs-you");
    const box = card.querySelector<HTMLElement>("[data-detail-box]")!;
    let scrollTop = 0;
    Object.defineProperty(box, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
    });
    act(() => slot.getByRole("button", { name: "More" }).click());
    scrollTop = 48;
    fireEvent.scroll(box);
    expect(scrollTop).toBe(48);
    expect(slot.getByRole("button", { name: "Less" })).not.toBeNull();
  } finally {
    layout.restore();
  }
});

test("Less keeps focus: the open detail fits its box, yet the toggle stays and reads More", async () => {
  const layout = layOut({ lines: 2, content: 4 });
  try {
    const { slot } = render(CAPTAIN, [decision]);
    await slot.findByTestId("captain-needs-you");
    act(() => slot.getByRole("button", { name: "More" }).click());
    // Open, the box holds every line, as it does in a browser.
    layout.relayout({ lines: 2, content: 4 });
    const less = slot.getByRole("button", { name: "Less" });
    act(() => less.focus());
    act(() => less.click());
    expect(document.activeElement).toBe(less);
    expect(less.textContent).toBe("More");
    expect(less.getAttribute("aria-expanded")).toBe("false");
  } finally {
    layout.restore();
  }
});

test("when Less finds the preview now fits, More goes and focus moves to the banner", async () => {
  const layout = layOut({ lines: 2, content: 4 });
  try {
    const { slot, of } = render(CAPTAIN, [decision]);
    const card = await slot.findByTestId("captain-needs-you");
    act(() => slot.getByRole("button", { name: "More" }).click());
    // Wider while open, or shorter after a refetch: two lines now hold it all.
    layout.relayout({ lines: 4, content: 4 });
    const less = slot.getByRole("button", { name: "Less" });
    act(() => less.focus());
    act(() => less.click());
    expect(slot.queryByRole("button", { name: /More|Less/u })).toBeNull();
    expect(document.activeElement).toBe(card);
    // The next Enter was meant for the toggle: it answers nothing.
    fireEvent.keyDown(card, { key: "Enter" });
    await new Promise((settle) => setTimeout(settle, 30));
    expect(of("resolveAsk")).toEqual([]);
  } finally {
    layout.restore();
  }
});

test("a held Enter that repeats onto the banner answers nothing", async () => {
  const { slot, of } = render(CAPTAIN, [decision]);
  const card = await slot.findByTestId("captain-needs-you");
  act(() => card.focus());
  fireEvent.keyDown(card, { key: "Enter", repeat: true });
  await new Promise((settle) => setTimeout(settle, 30));
  expect(of("resolveAsk")).toEqual([]);
});

test("the next item starts collapsed, whatever the last one showed", async () => {
  const layout = layOut({ lines: 2, content: 4 });
  try {
    const { slot } = render(CAPTAIN, [decision, access]);
    const card = await slot.findByTestId("captain-needs-you");
    expect(card.textContent).toContain("Grant the crew a deploy key");
    act(() => slot.getByRole("button", { name: "More" }).click());
    act(() => slot.getByRole("tab", { name: /Pick the cache backend/u }).click());
    await waitFor(() => expect(card.textContent).toContain("Pick the cache backend"));
    expect(slot.getByRole("button", { name: "More" }).getAttribute("aria-expanded")).toBe("false");
  } finally {
    layout.restore();
  }
});

test("a collapsed detail shows its first lines again, however the open one was scrolled", async () => {
  const layout = layOut({ lines: 2, content: 12 });
  try {
    const { slot } = render(CAPTAIN, [decision]);
    const card = await slot.findByTestId("captain-needs-you");
    const box = card.querySelector<HTMLElement>("[data-detail-box]")!;
    let scrollTop = 0;
    Object.defineProperty(box, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
    });
    act(() => slot.getByRole("button", { name: "More" }).click());
    scrollTop = 120;
    act(() => slot.getByRole("button", { name: "Less" }).click());
    expect(scrollTop).toBe(0);
  } finally {
    layout.restore();
  }
});

/**
 * A link past the shown lines of a collapsed detail, focused by `how`. `box`
 * is the clipped element the browser scrolls to show it: the detail box, or a
 * collapsed plan's line-clamped text.
 */
function focusHiddenLink(
  card: HTMLElement,
  how: "keyboard" | "pointer",
  box = card.querySelector<HTMLElement>("[data-detail-box]")!,
) {
  const link = document.createElement("a");
  link.href = "#thread";
  link.textContent = "thr_crew";
  const matches = link.matches.bind(link);
  Object.defineProperty(link, "matches", {
    value: (selector: string) =>
      selector === ":focus-visible" ? how === "keyboard" : matches(selector),
  });
  const scrollIntoView = vi.fn();
  link.scrollIntoView = scrollIntoView;
  box.append(link);
  let scrollTop = 0;
  Object.defineProperty(box, "scrollTop", {
    configurable: true,
    get: () => scrollTop,
    set: (value: number) => {
      scrollTop = value;
    },
  });
  act(() => link.focus());
  // The browser scrolls the clipped box to bring the focused link into view.
  scrollTop = 32;
  fireEvent.scroll(box);
  return { link, scrollTop: () => scrollTop, scrollIntoView };
}

test("Tab onto a link hidden in the collapsed detail opens it", async () => {
  const layout = layOut({ lines: 2, content: 4 });
  try {
    const { slot } = render(CAPTAIN, [decision]);
    const card = await slot.findByTestId("captain-needs-you");
    focusHiddenLink(card, "keyboard");
    expect(slot.getByRole("button", { name: "Less" }).getAttribute("aria-expanded")).toBe("true");
  } finally {
    layout.restore();
  }
});

test("a click on a chip in the collapsed detail acts and leaves the detail as it was", async () => {
  const layout = layOut({ lines: 2, content: 4 });
  try {
    const { slot } = render(CAPTAIN, [decision]);
    const card = await slot.findByTestId("captain-needs-you");
    const { link, scrollTop } = focusHiddenLink(card, "pointer");
    const clicks: Event[] = [];
    link.addEventListener("click", (event) => {
      event.preventDefault();
      clicks.push(event);
    });
    act(() => link.click());
    expect(clicks).toHaveLength(1);
    expect(slot.getByRole("button", { name: "More" }).getAttribute("aria-expanded")).toBe("false");
    expect(scrollTop()).toBe(0);
  } finally {
    layout.restore();
  }
});

const planDecision = {
  ...decision,
  text: "Approve the plan · Board drag reorder",
  options: ["Approve", "Revise"],
};

/** The collapsed plan's line-clamped text, which scrolls apart from its wrapper. */
function clampedPlan(card: HTMLElement) {
  const clamp = card.querySelector<HTMLElement>("[data-plan-preview] [class*='line-clamp-']");
  expect(clamp).not.toBeNull();
  return clamp!;
}

test("Tab onto a link hidden in the collapsed plan opens the plan", async () => {
  const { slot } = render(CAPTAIN, [planDecision]);
  const card = await slot.findByTestId("captain-needs-you");
  const read = slot.getByRole("button", { name: "Read plan" });
  expect(read.getAttribute("aria-expanded")).toBe("false");
  focusHiddenLink(card, "keyboard", clampedPlan(card));
  expect(read.getAttribute("aria-expanded")).toBe("true");
});

test("a link Tab reveals far down a long plan is scrolled into view once the plan opens", async () => {
  const detail = Array.from({ length: 40 }, (_, index) => `Step ${index + 1}.`).join("\n\n");
  const { slot } = render(CAPTAIN, [{ ...planDecision, detail }]);
  const card = await slot.findByTestId("captain-needs-you");
  const read = slot.getByRole("button", { name: "Read plan" });
  const { link, scrollIntoView } = focusHiddenLink(card, "keyboard", clampedPlan(card));
  expect(read.getAttribute("aria-expanded")).toBe("true");
  expect(document.activeElement).toBe(link);
  expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
  // The open plan scrolls in its own box, which now holds the link.
  const box = document.getElementById(read.getAttribute("aria-controls")!)!;
  expect(box.contains(link)).toBe(true);
  expect(scrollIntoView.mock.contexts).toEqual([link]);
});

test("a table scrolling sideways inside the collapsed plan leaves it closed", async () => {
  const { slot } = render(CAPTAIN, [planDecision]);
  const card = await slot.findByTestId("captain-needs-you");
  const clamp = clampedPlan(card);
  const table = document.createElement("div");
  table.style.overflowX = "auto";
  const link = document.createElement("a");
  link.href = "#cell";
  link.textContent = "cell";
  const matches = link.matches.bind(link);
  Object.defineProperty(link, "matches", {
    value: (selector: string) => (selector === ":focus-visible" ? true : matches(selector)),
  });
  table.append(link);
  clamp.prepend(table);
  act(() => link.focus());
  table.scrollLeft = 40;
  fireEvent.scroll(table);
  expect(slot.getByRole("button", { name: "Read plan" }).getAttribute("aria-expanded")).toBe(
    "false",
  );
});

test("a pointer focus on a link in the collapsed plan leaves it closed at its first lines", async () => {
  const { slot } = render(CAPTAIN, [planDecision]);
  const card = await slot.findByTestId("captain-needs-you");
  const { scrollTop } = focusHiddenLink(card, "pointer", clampedPlan(card));
  expect(slot.getByRole("button", { name: "Read plan" }).getAttribute("aria-expanded")).toBe(
    "false",
  );
  expect(scrollTop()).toBe(0);
});

test("an item that arrives while the snooze menu is open is not the one snoozed", async () => {
  let asks: QueueItem[] = [decision];
  const { slot, of } = render(CAPTAIN, () => asks);
  await slot.findByText("Pick the cache backend");
  const trigger = slot.getByRole("button", { name: "Remind me later" });
  act(() => trigger.focus());
  fireEvent.keyDown(trigger, { key: "Enter" });
  await within(document.body).findAllByRole("menuitem");
  // An access ask outranks the decision, so it takes the banner while the menu is open.
  asks = [decision, access];
  await slot.experimental_invalidateRpc([asksTag(CAPTAIN)]);
  await waitFor(() =>
    expect(slot.getByTestId("captain-needs-you").textContent).toContain("deploy key"),
  );
  const item = within(document.body)
    .getAllByRole("menuitem")
    .find((entry) => entry.textContent?.startsWith("In 1 hour"))!;
  fireEvent.click(item);
  await waitFor(() =>
    expect(of("defer").map((call) => (call.input as { key: string }).key)).toEqual(["ask:a1"]),
  );
});

test("Remind me later's menu snoozes the item on show until the picked preset", async () => {
  const { slot, of } = render(CAPTAIN, [decision]);
  await slot.findByTestId("captain-needs-you");
  const before = Date.now();
  snoozeWith(slot.getByRole("button", { name: "Remind me later" }), "Tomorrow 9 AM");
  await waitFor(() =>
    expect(of("defer").map((call) => call.input)).toEqual([
      { captainId: CAPTAIN, key: "ask:a1", action: "later", until: expect.any(Number) },
    ]),
  );
  const until = (of("defer")[0]!.input as { until: number }).until;
  const tomorrow = new Date(before);
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(9, 0, 0, 0);
  expect(until).toBe(tomorrow.getTime());
});

test("an empty queue is one clear line with an action that opens Captain Overview", async () => {
  const { slot, calls } = render(CAPTAIN, []);
  const overview = await slot.findByRole("button", { name: "Overview" });
  const row = overview.parentElement!;
  expect(row.textContent).toBe("All clearOverview");
  expect(row.querySelector("ul")).toBeNull();
  fireEvent.click(overview);
  expect(slot.experimental_panelCalls).toEqual([
    {
      method: "openTab",
      options: {
        tab: {
          id: "overview",
          context: { kind: "thread" },
          availability: "fixed",
        },
      },
    },
  ]);
  expect(calls.map(({ method }) => method).sort()).toEqual([
    "activeTasks",
    "asks",
    "captains",
    "crew",
  ]);
});

test("unavailable crew does not report All clear", async () => {
  const { slot } = render(CAPTAIN, [], { crewFails: true });
  await slot.findByText("Crew status unavailable");
  expect(slot.queryByText("All clear")).toBeNull();
  expect(slot.getByRole("button", { name: "Overview" })).toBeDefined();
});

test("a blocked crew row opens its thread", async () => {
  const blocked: QueueItem = {
    kind: "blocked",
    key: "blocked:int_1",
    threadId: "thr_crew",
    title: "secrets request: UNITY_TOKEN",
    interactionKind: "plugin",
    task: "PLUG-19",
    role: "Implement",
    since: NOW,
    snoozedUntil: null,
    skipOrder: null,
  };
  const { slot } = render(CAPTAIN, [decision], { crew: [blocked] });
  await slot.findByRole("button", { name: "Open thread" });
  act(() => slot.getByRole("button", { name: /Open thread/u }).click());
  expect(slot.inspection.navigateCalls).toEqual([
    expect.objectContaining({ method: "toThread", threadId: "thr_crew" }),
  ]);
});

test("when the crew read fails, asks still show, the card says so, and Skip still works", async () => {
  const { slot, of } = render(CAPTAIN, [decision], { crewFails: true });
  const card = await slot.findByTestId("captain-needs-you");
  await waitFor(() => expect(card.textContent).toContain("crew not read"));
  expect(card.textContent).toContain("Pick the cache backend");
  act(() => card.focus());
  fireEvent.keyDown(card, { key: "s" });
  await waitFor(() =>
    expect(of("defer").map((call) => call.input)).toEqual([
      { captainId: CAPTAIN, key: "ask:a1", action: "skip" },
    ]),
  );
  expect(card.textContent).toContain("Pick the cache backend");
});

test("an errored Captain thread's Retry re-submits its failed turn", async () => {
  const retried: unknown[] = [];
  const errored: QueueItem = {
    kind: "health",
    key: `health:${CAPTAIN}:7000`,
    title: "Captain thread errored",
    detail: null,
    task: null,
    since: NOW,
    action: { kind: "retry-thread", threadId: CAPTAIN },
    snoozedUntil: null,
    skipOrder: null,
  };
  const { slot } = render(CAPTAIN, [decision], {
    crew: [errored],
    sdk: {
      threads: {
        retry: async (args: unknown) => {
          retried.push(args);
          return {};
        },
      },
    },
  });
  await slot.findByRole("button", { name: "Retry" });
  const retry = slot.getByRole("button", { name: /Retry/u });
  // Retry is the only action, not a recommendation among options.
  expect(retry.textContent).not.toContain("Recommended");
  act(() => retry.click());
  await waitFor(() => expect(retried).toEqual([{ threadId: CAPTAIN }]));
});

const infoOpen = {
  open: true,
  selectedKey: "info",
  tabs: [{ key: "info", title: "Info", status: null, closable: false, detail: { kind: "info" } }],
};

test("a Captain's panel already open at mount keeps its tab: that open was before the banner", async () => {
  const { slot, of } = render(CAPTAIN, [decision], { panelTabs: infoOpen });
  await waitFor(() => expect(of("asks").length).toBeGreaterThan(0));
  await new Promise((settle) => setTimeout(settle, 30));
  expect(slot.inspection.experimental_panelCalls).toEqual([]);
});

test("a Captain's closed panel is never opened by the banner", async () => {
  const { slot, of } = render(CAPTAIN, [decision], {
    panelTabs: { open: false, selectedKey: null, tabs: [] },
  });
  await waitFor(() => expect(of("asks").length).toBeGreaterThan(0));
  await new Promise((settle) => setTimeout(settle, 30));
  expect(slot.inspection.experimental_panelCalls).toEqual([]);
});

test("a ship panel does not answer on implicit Enter, uses plain action labels with tooltips, and Ship/Don't ship + shortcuts work", async () => {
  const ship = { ...decision, askKind: "ship", options: ["Ship", "Hold"] } as const;
  const { slot, of } = render(CAPTAIN, [{ ...ship, options: [...ship.options] }]);
  const card = await slot.findByTestId("captain-needs-you");
  act(() => card.focus());
  fireEvent.keyDown(card, { key: "Enter" });
  expect(of("resolveAsk")).toEqual([]);
  const shipBtn = slot.getByRole("button", { name: "Ship Recommended" });
  const dontShipBtn = slot.getByRole("button", { name: "Don’t ship" });
  const remindBtn = slot.getByRole("button", { name: "Remind me later" });
  expect(shipBtn.getAttribute("title")).toContain("(1)");
  expect(dontShipBtn.getAttribute("title")).toContain("(2)");
  expect(remindBtn.getAttribute("title")).toContain("(L: in 1 hour)");
  fireEvent.click(dontShipBtn);
  await waitFor(() =>
    expect(of("resolveAsk").map(({ input }) => input)).toEqual([{ askId: "a1", answer: "Hold" }]),
  );
});

test("compatibility: a pre-rename ship ask with legacy option renders Ship and submits Ship", async () => {
  const legacy = { ...decision, askKind: "ship" as const, options: ["Merge", "Hold"] };
  const { slot, of } = render(CAPTAIN, [legacy]);
  const shipBtn = await slot.findByRole("button", { name: "Ship Recommended" });
  fireEvent.click(shipBtn);
  await waitFor(() =>
    expect(of("resolveAsk").map(({ input }) => input)).toEqual([{ askId: "a1", answer: "Ship" }]),
  );
});

test.each([
  { status: "passed" as const, expectedText: null, variantStatus: "passed" },
  { status: "pending" as const, expectedText: "1/3 checks pending", variantStatus: "pending" },
  { status: "failed" as const, expectedText: "1 check failed (Test)", variantStatus: "failed" },
])(
  "ship ask says CI only when it is not a clean pass ($status) and demotes Ship on failure",
  async ({ status, expectedText, variantStatus }) => {
    const head = "a".repeat(40);
    const summary: ShipSummary = {
      path: "direct",
      head,
      mergeBase: "0".repeat(40),
      targetBranch: "main",
      repo: "smsunarto/bb-plugins",
      crewBranch: "scott/direct",
      pr: null,
      verdict: "passed",
      reviewRounds: status === "passed" ? 2 : null,
      note: null,
      commits: [{ sha: head, subject: "feat: direct ship change" }],
      commitsTruncated: false,
      files: [
        {
          path: "src/index.ts",
          previousPath: null,
          status: "modified",
          additions: 5,
          deletions: 1,
          binary: false,
        },
      ],
      filesTruncated: false,
      totalAdditions: 5,
      totalDeletions: 1,
      checks: {
        status,
        passed: status === "passed" ? 3 : 2,
        pending: status === "pending" ? 1 : 0,
        failed: status === "failed" ? 1 : 0,
        total: 3,
        items: [
          { name: "Lint", state: "passed", url: null },
          { name: "Build", state: "passed", url: null },
          { name: "Test", state: status, url: null },
        ],
      },
      checksCapturedAt: NOW - 30_000,
      checksStale: false,
      headMoved: null,
      unavailableReason: null,
      diffAvailable: true,
    };
    const shipItem: QueueItem = {
      ...decision,
      askKind: "ship",
      options: ["Ship", "Hold"],
      head,
      verdict: "passed",
      shipPath: "direct",
      ship: toShipPreview(summary),
    };
    const { slot } = render(CAPTAIN, [shipItem], {
      shipReview: () => ({ summary, unavailableReason: null }),
    });
    await slot.findByTestId("ship-worklist");
    const badge = slot.queryByTestId("ship-checks-badge");
    if (expectedText === null) {
      // A fresh all-passed result is not said: only trouble is.
      expect(badge).toBeNull();
      expect(slot.getByTestId("captain-ship-ask").textContent).not.toContain("checks passed");
    } else {
      expect(badge?.getAttribute("data-check-status")).toBe(variantStatus);
      expect(badge?.textContent).toContain(expectedText);
    }
    // Direct ship states the direct path plainly and never implies a PR.
    const pathLine = slot.getByTestId("ship-path-line");
    expect(pathLine.textContent).toContain("Ships directly to main, no PR");
    expect(within(pathLine).queryByRole("link")).toBeNull();
    // Review rounds render when known, and omit when null.
    const shipText = slot.getByTestId("captain-ship-ask").textContent ?? "";
    if (status === "passed") {
      expect(shipText).toContain("Review passed · 2 rounds");
      expect(slot.getByRole("button", { name: "Ship Recommended" })).toBeTruthy();
    } else if (status === "failed") {
      expect(shipText).toContain("Review passed");
      expect(shipText).not.toContain("rounds");
      // Failed checks demote Ship from primary/recommended.
      expect(slot.queryByRole("button", { name: "Ship Recommended" })).toBeNull();
      expect(slot.getByRole("button", { name: "Ship" })).toBeTruthy();
    }
  },
);

test("ship ask labels stale snapshot checks and demotes Ship when head moved", async () => {
  const head = "1".repeat(40);
  const moved = "9".repeat(40);
  const summary: ShipSummary = {
    path: "direct",
    head,
    mergeBase: "0".repeat(40),
    targetBranch: "main",
    repo: "smsunarto/bb-plugins",
    crewBranch: "scott/moved",
    pr: null,
    verdict: "passed",
    reviewRounds: 1,
    note: null,
    commits: [{ sha: head, subject: "reviewed commit" }],
    commitsTruncated: false,
    files: [
      {
        path: "src/reviewed.ts",
        previousPath: null,
        status: "added",
        additions: 12,
        deletions: 0,
        binary: false,
      },
    ],
    filesTruncated: false,
    totalAdditions: 12,
    totalDeletions: 0,
    checks: {
      status: "passed",
      passed: 2,
      pending: 0,
      failed: 0,
      total: 2,
      items: [{ name: "Test", state: "passed", url: null }],
    },
    checksCapturedAt: Date.UTC(2026, 10, 28, 14, 30),
    checksStale: true,
    headMoved: { currentHead: moved, source: "branch" },
    unavailableReason: null,
    diffAvailable: true,
  };
  const shipItem: QueueItem = {
    ...decision,
    askKind: "ship",
    options: ["Ship", "Hold"],
    head,
    verdict: "passed",
    shipPath: "direct",
    ship: toShipPreview(summary),
  };
  const { slot } = render(CAPTAIN, [shipItem], {
    shipReview: () => ({ summary, unavailableReason: null }),
  });
  const card = await slot.findByTestId("captain-ship-ask");
  expect(card.textContent).toContain("Branch moved to 9999999");
  expect(card.textContent).toContain("showing reviewed 1111111 only");
  await slot.findByText("reviewed.ts");
  const checksBadge = slot.getByTestId("ship-checks-badge");
  expect(checksBadge.getAttribute("data-check-stale")).toBe("true");
  expect(checksBadge.textContent).toContain("stale");
  // Head moved demotes Ship from primary/recommended.
  expect(slot.queryByRole("button", { name: "Ship Recommended" })).toBeNull();
  expect(slot.getByRole("button", { name: "Ship" })).toBeTruthy();
});

test("M7/L2/M3: shipReview error marks preview checks stale with visible reason, reserves skeleton rows, and hides free-text note", async () => {
  const head = "2".repeat(40);
  const summary: ShipSummary = {
    path: "direct",
    head,
    mergeBase: "1".repeat(40),
    targetBranch: "main",
    repo: "smsunarto/bb-plugins",
    crewBranch: "crew/m7",
    pr: null,
    verdict: "passed",
    reviewRounds: 1,
    note: "Ships PR #999 into main.",
    commits: [
      { sha: head, subject: "feat: first" },
      { sha: "3".repeat(40), subject: "feat: second" },
    ],
    commitsTruncated: false,
    files: [
      {
        path: "src/a.ts",
        previousPath: null,
        status: "modified",
        additions: 5,
        deletions: 1,
        binary: false,
      },
      {
        path: "src/b.ts",
        previousPath: null,
        status: "added",
        additions: 10,
        deletions: 0,
        binary: false,
      },
    ],
    filesTruncated: false,
    totalAdditions: 15,
    totalDeletions: 1,
    checks: {
      status: "passed",
      passed: 6,
      pending: 0,
      failed: 0,
      total: 6,
      items: [{ name: "Test", state: "passed", url: null }],
    },
    checksCapturedAt: Date.UTC(2026, 10, 28, 14, 30),
    checksStale: false,
    headMoved: null,
    unavailableReason: null,
    diffAvailable: true,
  };
  const shipItem: QueueItem = {
    ...decision,
    askKind: "ship",
    options: ["Ship", "Hold"],
    head,
    verdict: "passed",
    shipPath: "direct",
    ship: toShipPreview(summary),
  };
  let rejectGate!: (error: Error) => void;
  const pending = new Promise<never>((_resolve, reject) => {
    rejectGate = reject;
  });
  const { slot } = render(CAPTAIN, [shipItem], {
    shipReview: () => pending,
  });
  // L2: while shipReview is pending, DesktopWorkListSkeleton reserves commit & file rows.
  const skeleton = await slot.findByTestId("ship-worklist-skeleton");
  expect(skeleton.querySelectorAll("li")).toHaveLength(4);

  // M7 / r3 L1: when shipReview rejects, Ship is demoted, checks badge turns stale, Retry & reason are visible,
  // and the work list + dialog Commits tab show an error with Retry instead of pulsing skeletons.
  rejectGate(new Error("gh auth expired"));
  const reason = await slot.findByTestId("ship-error-reason");
  expect(reason.textContent).toContain("gh auth expired");
  expect(slot.queryByTestId("ship-worklist-skeleton")).toBeNull();
  const worklistErr = slot.getByTestId("ship-worklist-error");
  expect(worklistErr.textContent).toContain("gh auth expired");
  const checksBadge = slot.getByTestId("ship-checks-badge");
  expect(checksBadge.getAttribute("data-check-stale")).toBe("true");
  expect(checksBadge.textContent).toContain("stale");
  expect(slot.getAllByRole("button", { name: "Retry" }).length).toBeGreaterThanOrEqual(1);
  expect(slot.queryByRole("button", { name: "Ship Recommended" })).toBeNull();
  expect(slot.getByRole("button", { name: "Ship" })).toBeTruthy();
  // M3: free-text note naming PR #999 never renders on the direct banner.
  expect(slot.getByTestId("captain-ship-ask").textContent).not.toContain("PR #999");

  // r3 L1: opening the Commits tab when shipReview failed shows an error with Retry (not "Loading commits").
  fireEvent.click(slot.getByRole("button", { name: "View diff" }));
  fireEvent.click(await slot.findByRole("tab", { name: "Commits (2)" }));
  const commitsErr = await slot.findByTestId("ship-dialog-commits-error");
  expect(commitsErr.textContent).toContain("gh auth expired");
  expect(slot.queryByLabelText("Loading commits")).toBeNull();
});

test("r3 L2: stale 'none' checks on a repo with no CI shows stale label and Retry alongside demoted Ship", async () => {
  const head = "4".repeat(40);
  const summary: ShipSummary = {
    path: "direct",
    head,
    mergeBase: "3".repeat(40),
    targetBranch: "main",
    repo: "smsunarto/bb-plugins",
    crewBranch: "crew/no-ci",
    pr: null,
    verdict: "passed",
    reviewRounds: 1,
    note: null,
    commits: [{ sha: head, subject: "chore: no-ci repo change" }],
    commitsTruncated: false,
    files: [
      {
        path: "src/no-ci.ts",
        previousPath: null,
        status: "modified",
        additions: 3,
        deletions: 1,
        binary: false,
      },
    ],
    filesTruncated: false,
    totalAdditions: 3,
    totalDeletions: 1,
    checks: { status: "none", passed: 0, pending: 0, failed: 0, total: 0, items: [] },
    checksCapturedAt: Date.UTC(2026, 10, 28, 14, 30),
    checksStale: true,
    headMoved: null,
    unavailableReason: null,
    diffAvailable: true,
  };
  const shipItem: QueueItem = {
    ...decision,
    askKind: "ship",
    options: ["Ship", "Hold"],
    head,
    verdict: "passed",
    shipPath: "direct",
    ship: toShipPreview(summary),
  };
  const { slot } = render(CAPTAIN, [shipItem], {
    shipReview: () => ({ summary, unavailableReason: null }),
  });
  await slot.findByText("chore: no-ci repo change");
  const checksBadge = slot.getByTestId("ship-checks-badge");
  expect(checksBadge.getAttribute("data-check-stale")).toBe("true");
  expect(checksBadge.textContent).toContain("No CI checks (stale");
  expect(slot.getByRole("button", { name: "Retry" })).toBeTruthy();
  expect(slot.queryByRole("button", { name: "Ship Recommended" })).toBeNull();
});

test("a Plan decision opens its full detail from the action row", async () => {
  const plan = {
    ...decision,
    text: "Approve the plan · Board drag reorder",
    options: ["Approve", "Revise"],
  };
  const { slot } = render(CAPTAIN, [plan]);
  const read = await slot.findByRole("button", { name: "Read plan" });
  expect(read.getAttribute("aria-expanded")).toBe("false");
  expect(slot.queryByRole("tablist")).toBeNull();
  act(() => read.click());
  expect(read.getAttribute("aria-expanded")).toBe("true");
  const details = document.getElementById(read.getAttribute("aria-controls")!);
  expect(details?.textContent).toContain(plan.detail);
});

test("two in-flight answers each have a selectable Sending panel until delivered", async () => {
  const delivered = new Set<string>();
  const release = new Map<string, () => void>();
  const { slot } = render(
    CAPTAIN,
    () => [decision, access].filter((item) => !delivered.has(item.id)),
    {
      resolve: ({ askId }) =>
        new Promise((done) => {
          release.set(askId, () => {
            delivered.add(askId);
            done({ state: "answered", warnings: [] });
          });
        }),
    },
  );
  fireEvent.click(await slot.findByRole("button", { name: "Grant read-write" }));
  fireEvent.click(await slot.findByRole("button", { name: "SQLite" }));
  const decisionTab = await slot.findByRole("tab", { name: /Pick the cache/u });
  const accessTab = slot.getByRole("tab", { name: /Grant the crew/u });
  fireEvent.click(decisionTab);
  const panel = slot.getByRole("tabpanel");
  expect(panel.textContent).toContain('Answered "SQLite"');
  expect(panel.getAttribute("aria-labelledby")).toBe(decisionTab.id);

  act(() => decisionTab.focus());
  fireEvent.keyDown(decisionTab, { key: "ArrowRight" });
  expect(document.activeElement).toBe(accessTab);
  expect(accessTab.getAttribute("aria-selected")).toBe("true");
  expect(panel.getAttribute("aria-labelledby")).toBe(accessTab.id);
  expect(panel.textContent).toContain('Answered "Grant read-write"');

  await act(async () => release.get("a2")!());
  await slot.experimental_invalidateRpc([asksTag(CAPTAIN)]);
  await waitFor(() => expect(slot.queryByRole("tablist")).toBeNull());
  expect(slot.getByTestId("captain-needs-you").textContent).toContain('Answered "SQLite"');
  await act(async () => release.get("a1")!());
  await slot.experimental_invalidateRpc([asksTag(CAPTAIN)]);
  await waitFor(() => expect(slot.queryByTestId("captain-needs-you")).toBeNull());
});

test("a short plain line has neither fade nor More", async () => {
  const layout = layOut({ lines: 1, content: 1 });
  try {
    const { slot } = render(CAPTAIN, [decision]);
    const card = await slot.findByTestId("captain-needs-you");
    expect(slot.queryByRole("button", { name: "More" })).toBeNull();
    expect(card.querySelector("[data-preview-fade]")).toBeNull();
  } finally {
    layout.restore();
  }
});

test.each([
  ["Mermaid", "<div><div><button>Expand diagram</button></div></div>"],
  ["code", "<button>Copy</button><pre><code>bun test</code></pre>"],
])("a single-line %s preview that hides part of the block offers More", async (_kind, markup) => {
  const layout = layOut({ lines: 1, content: 1 });
  try {
    const { slot } = render(CAPTAIN, [decision]);
    const card = await slot.findByTestId("captain-needs-you");
    const frame = document.createElement("div");
    frame.innerHTML = markup;
    card.querySelector("[data-detail-box]")!.append(frame);
    layout.relayout({ lines: 1, content: 1 });
    expect(slot.getByRole("button", { name: "More" })).toBeDefined();
    expect(card.querySelector("[data-preview-fade]")).toBeNull();
  } finally {
    layout.restore();
  }
});

test("a single line clipped horizontally offers More", async () => {
  const layout = layOut({ lines: 1, content: 1, horizontalOverflow: true });
  try {
    const { slot } = render(CAPTAIN, [decision]);
    await slot.findByTestId("captain-needs-you");
    fireEvent.click(slot.getByRole("button", { name: "More" }));
    expect(slot.getByRole("button", { name: "Less" })).toBeDefined();
  } finally {
    layout.restore();
  }
});

test("Remind me later and Dismiss come before the accessible pen button and Other replaces the action row", async () => {
  const { slot } = render(CAPTAIN, [decision]);
  const trigger = await slot.findByRole("button", { name: "Other…" });
  const later = slot.getByRole("button", { name: "Remind me later" });
  const dismiss = slot.getByRole("button", { name: "Dismiss" });
  expect(later.nextElementSibling).toBe(dismiss);
  expect(dismiss.nextElementSibling).toBe(trigger);
  expect(trigger.querySelector("svg[aria-hidden=true]")).not.toBeNull();
  fireEvent.click(trigger);
  const input = slot.getByRole("textbox", { name: "Your answer" });
  expect(document.activeElement).toBe(input);
  expect(slot.queryByRole("button", { name: "Remind me later" })).toBeNull();
  expect(slot.queryByRole("button", { name: "SQLite" })).toBeNull();
  fireEvent.keyDown(input, { key: "Escape" });
  const returned = slot.getByRole("button", { name: "Other…" });
  expect(document.activeElement).toBe(returned);
  fireEvent.click(returned);
  fireEvent.click(slot.getByRole("button", { name: "Cancel" }));
  expect(document.activeElement).toBe(slot.getByRole("button", { name: "Other…" }));
});

test("a rejected typed answer leaves the draft focused in the answer row", async () => {
  let fail!: (error: Error) => void;
  const { slot } = render(CAPTAIN, [decision], {
    resolve: () =>
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
  });
  fireEvent.click(await slot.findByRole("button", { name: "Other…" }));
  const input = slot.getByRole("textbox", { name: "Your answer" }) as HTMLInputElement;
  fireEvent.change(input, { target: { value: "Keep it local" } });
  fireEvent.submit(input.form!);
  expect(input.readOnly).toBe(true);
  expect(document.activeElement).toBe(input);
  await waitFor(() => expect(fail).toBeTypeOf("function"));
  await act(async () => fail(new Error("Try again")));
  await slot.findByText("Try again");
  expect(input.value).toBe("Keep it local");
  expect(input.readOnly).toBe(false);
  expect(document.activeElement).toBe(input);
});

test("a long typed answer over several lines goes whole, with a count and no cut", async () => {
  const { slot, of } = render(CAPTAIN, [decision]);
  fireEvent.click(await slot.findByRole("button", { name: "Other…" }));
  const box = slot.getByRole("textbox", { name: "Your answer" }) as HTMLTextAreaElement;
  expect(box.tagName).toBe("TEXTAREA");
  expect(box.hasAttribute("maxlength")).toBe(false);
  const answer = Array.from({ length: 50 }, (_, line) => `Line ${line}: ${"why ".repeat(14)}`)
    .join("\n")
    .slice(0, 3_000);
  fireEvent.change(box, { target: { value: answer } });
  expect(box.value).toBe(answer);
  expect(slot.getByText(`${answer.length.toLocaleString("en-US")} / 4,000`)).toBeDefined();
  // Shift+Enter is a new line; Enter sends.
  fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
  expect(of("resolveAsk")).toHaveLength(0);
  fireEvent.keyDown(box, { key: "Enter" });
  await waitFor(() => expect(of("resolveAsk").at(-1)?.input).toEqual({ askId: "a1", answer }));
});

test("Retry on an undelivered answer's health row sends the recorded answer by the ask's id", async () => {
  const undelivered: QueueItem = {
    kind: "health",
    key: "health:answer:a1",
    title: "Answer not delivered",
    detail: "Pick the cache backend · aaaa… · 6 sends failed",
    task: "PLUG-8",
    since: NOW,
    action: { kind: "retry-answer", askId: "a1" },
    snoozedUntil: null,
    skipOrder: null,
  };
  const { slot, of } = render(CAPTAIN, [undelivered]);
  const retry = await slot.findByRole("button", { name: /Retry/u });
  act(() => retry.click());
  await waitFor(() =>
    expect(of("resolveAsk").map((call) => call.input)).toEqual([{ askId: "a1" }]),
  );
});

describe("Other… applies the answer rule", () => {
  test.each(ANSWER_CASES)("$name", async (each) => {
    const { slot, of } = render(CAPTAIN, [decision]);
    fireEvent.click(await slot.findByRole("button", { name: "Other…" }));
    const box = slot.getByRole("textbox", { name: "Your answer" }) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: each.raw } });
    const send = slot.getByRole("button", { name: "Send" });
    if ("stored" in each) {
      expect(box.hasAttribute("aria-invalid")).toBe(false);
      fireEvent.click(send);
      // Sent as typed; the server's normalizing makes it what is stored.
      await waitFor(() => expect(of("resolveAsk")).toHaveLength(1));
      const sent = of("resolveAsk")[0]?.input as { answer: string } | undefined;
      expect(normalizeAnswer(sent?.answer ?? "")).toBe(each.stored);
      return;
    }
    expect(send.hasAttribute("disabled")).toBe(true);
    if (each.cut !== null) {
      expect(slot.getByText(new RegExp(`Too long to send: ${each.cut}$`, "u"))).toBeDefined();
    }
    fireEvent.keyDown(box, { key: "Enter" });
    fireEvent.submit(box.form!);
    expect(of("resolveAsk")).toHaveLength(0);
    expect(box.value).toBe(each.raw.replace(/\r\n?/gu, "\n"));
  });
});

test("an answer past the limit keeps every character and refuses to send, saying why", async () => {
  const { slot, of } = render(CAPTAIN, [decision]);
  fireEvent.click(await slot.findByRole("button", { name: "Other…" }));
  const box = slot.getByRole("textbox", { name: "Your answer" }) as HTMLTextAreaElement;
  const answer = "a".repeat(4_005);
  fireEvent.change(box, { target: { value: answer } });
  expect(box.value).toHaveLength(4_005);
  expect(box.getAttribute("aria-invalid")).toBe("true");
  expect(slot.getByText(/4,005 \/ 4,000 · Too long to send: cut 5 characters/u)).toBeDefined();
  expect(slot.getByRole("button", { name: "Send" }).hasAttribute("disabled")).toBe(true);
  fireEvent.keyDown(box, { key: "Enter" });
  fireEvent.submit(box.form!);
  expect(of("resolveAsk")).toHaveLength(0);
  // Typing a number in the box types it; it answers nothing.
  fireEvent.keyDown(box, { key: "1" });
  expect(of("resolveAsk")).toHaveLength(0);
});

test("exactly 4,000 characters sends; on a touch keyboard Return is a new line", async () => {
  const realMatchMedia = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: query.includes("coarse"),
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  try {
    const { slot, of } = render(CAPTAIN, [decision]);
    fireEvent.click(await slot.findByRole("button", { name: "Other…" }));
    const box = slot.getByRole("textbox", { name: "Your answer" }) as HTMLTextAreaElement;
    const answer = "b".repeat(4_000);
    fireEvent.change(box, { target: { value: answer } });
    expect(slot.getByText("4,000 / 4,000")).toBeDefined();
    expect(box.hasAttribute("aria-invalid")).toBe(false);
    // Return is the keyboard's own: it is not prevented and sends nothing.
    expect(fireEvent.keyDown(box, { key: "Enter" })).toBe(true);
    expect(of("resolveAsk")).toHaveLength(0);
    fireEvent.click(slot.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(of("resolveAsk").at(-1)?.input).toEqual({ askId: "a1", answer }));
  } finally {
    window.matchMedia = realMatchMedia;
  }
});

function delayedAnswer() {
  type Acknowledgement = { state: "answered"; warnings: string[] };
  let resolve!: (result: Acknowledgement) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<Acknowledgement>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

test("refreshing the final ask away keeps focus on the banner through All clear", async () => {
  const response = delayedAnswer();
  let items = [decision];
  const { slot, of } = render(CAPTAIN, () => items, { resolve: () => response.promise });
  fireEvent.click(await slot.findByRole("button", { name: "Other…" }));
  const input = slot.getByRole("textbox", { name: "Your answer" }) as HTMLInputElement;
  fireEvent.change(input, { target: { value: "Use the shared cache" } });
  fireEvent.submit(input.form!);
  await waitFor(() => expect(of("resolveAsk")).toHaveLength(1));
  items = [];
  await slot.experimental_invalidateRpc([asksTag(CAPTAIN)]);
  const status = await slot.findByText("All clear");
  expect(document.activeElement).not.toBe(document.body);
  expect(document.activeElement?.contains(status)).toBe(true);
  await act(async () => response.resolve({ state: "answered", warnings: [] }));
});

test("revisiting a typed answer blocks a second answer until the refreshed queue arrives", async () => {
  const response = delayedAnswer();
  const { slot, of } = render(CAPTAIN, [decision, access], { resolve: () => response.promise });
  fireEvent.click(await slot.findByRole("button", { name: "Other…" }));
  const input = slot.getByRole("textbox", { name: "Your answer" }) as HTMLInputElement;
  fireEvent.change(input, { target: { value: "Read-only for a day" } });
  fireEvent.submit(input.form!);
  await waitFor(() => expect(of("resolveAsk")).toHaveLength(1));
  fireEvent.click(slot.getByRole("tab", { name: /Pick the cache/u }));
  expect(slot.getByRole("button", { name: "SQLite" })).toBeDefined();
  fireEvent.click(slot.getByRole("tab", { name: /Grant the crew/u }));
  expect(slot.queryByRole("button", { name: /Grant read-only/u })).toBeNull();
  await act(async () => response.resolve({ state: "answered", warnings: [] }));
  expect(slot.queryByRole("button", { name: /Grant read-only/u })).toBeNull();
  expect(of("resolveAsk")).toHaveLength(1);
});

test.each(["answered", "failed"] as const)(
  "Other on a second ask stays editable and focused when the first submit is %s",
  async (result) => {
    const response = delayedAnswer();
    const { slot, of } = render(CAPTAIN, [decision, access], {
      resolve: () => response.promise,
    });
    fireEvent.click(await slot.findByRole("button", { name: "Other…" }));
    const first = slot.getByRole("textbox", { name: "Your answer" }) as HTMLInputElement;
    fireEvent.change(first, { target: { value: "Read-only, for one day" } });
    fireEvent.submit(first.form!);
    await waitFor(() => expect(of("resolveAsk")).toHaveLength(1));

    fireEvent.click(slot.getByRole("tab", { name: /Pick the cache/u }));
    fireEvent.click(slot.getByRole("button", { name: "Other…" }));
    const second = slot.getByRole("textbox", { name: "Your answer" }) as HTMLInputElement;
    fireEvent.change(second, { target: { value: "Use the shared cache" } });
    const editableWhileFirstPending = !second.readOnly;
    const canCancelWhileFirstPending = !slot
      .getByRole("button", { name: "Cancel" })
      .hasAttribute("disabled");
    await act(async () => {
      if (result === "failed") response.reject(new Error("Access answer failed"));
      else response.resolve({ state: "answered", warnings: [] });
    });

    expect(document.activeElement).toBe(second);
    expect(second.value).toBe("Use the shared cache");
    expect(slot.queryByText("Access answer failed")).toBeNull();
    expect(editableWhileFirstPending).toBe(true);
    expect(canCancelWhileFirstPending).toBe(true);
  },
);

test("refresh removing the submitting editor restores focus and arms the next ask's shortcuts", async () => {
  const response = delayedAnswer();
  let recorded = false;
  const { slot, of } = render(CAPTAIN, () => [decision, ...(recorded ? [] : [access])], {
    resolve: ({ askId }) =>
      askId === access.id ? response.promise : Promise.resolve({ state: "answered", warnings: [] }),
  });
  fireEvent.click(await slot.findByRole("button", { name: "Other…" }));
  const first = slot.getByRole("textbox", { name: "Your answer" }) as HTMLInputElement;
  fireEvent.change(first, { target: { value: "Read-only, for one day" } });
  fireEvent.submit(first.form!);
  await waitFor(() => expect(of("resolveAsk")).toHaveLength(1));
  recorded = true;
  await slot.experimental_invalidateRpc([asksTag(CAPTAIN)]);
  await waitFor(() => expect(slot.queryByRole("textbox")).toBeNull());

  const next = slot.getByTestId("captain-needs-you");
  expect(document.activeElement).toBe(next);
  fireEvent.keyDown(next, { key: "2" });
  await waitFor(() =>
    expect(of("resolveAsk").at(-1)?.input).toEqual({ askId: "a1", answer: "SQLite" }),
  );
  await act(async () => response.resolve({ state: "answered", warnings: [] }));
});

test.each([
  { state: "empty", items: [] },
  { state: "populated", items: [decision] },
])("an asks refresh error reports stale status and keeps the $state queue", async ({ items }) => {
  let failing = false;
  const { slot } = render(CAPTAIN, () => {
    if (failing) throw new Error("Asks RPC unavailable");
    return items;
  });
  if (items.length) await slot.findByText("Pick the cache backend");
  else await slot.findByText("All clear");

  failing = true;
  await slot.experimental_invalidateRpc([asksTag(CAPTAIN)]);
  const stale = await slot.findByText("Couldn’t refresh asks");
  expect(slot.queryByText("All clear")).toBeNull();
  if (items.length) {
    expect(slot.getByText("Pick the cache backend")).toBeDefined();
  } else {
    const icon = stale.parentElement?.querySelector("[data-icon]");
    expect(icon?.getAttribute("data-icon")).toBe("AlertTriangle");
    expect(icon?.className).toContain("text-warning-text");
    expect(stale.className).toContain("font-medium");
  }

  failing = false;
  await slot.experimental_invalidateRpc([asksTag(CAPTAIN)]);
  await waitFor(() => expect(slot.queryByText("Couldn’t refresh asks")).toBeNull());
  if (!items.length) {
    const label = await slot.findByText("All clear");
    expect(label.parentElement?.querySelector("[data-icon]")?.getAttribute("data-icon")).toBe(
      DEFAULT_ICON_GLYPH,
    );
  }
});

test("clearing the final ask while crew is still loading leaves only an empty frame that overview-default hides", async () => {
  const { watchNewTabClicks } = await import("./overview-default.ts");
  const controller = new AbortController();
  const dispose = watchNewTabClicks(document, controller.signal);

  let resolveCrew!: (value: { items: QueueItem[] }) => void;
  const crewPromise = new Promise<{ items: QueueItem[] }>((resolve) => {
    resolveCrew = resolve;
  });
  let currentAsks: QueueItem[] = [decision];
  const slot = renderSlot(banner as never, {} as never, {
    experimental_rpcContract: captainContract,
    composer: { scope: { kind: "thread", threadId: CAPTAIN } },
    experimental_panel: { openTab: () => true },
    rpc: {
      captains: () => ({ ids: [CAPTAIN] }),
      asks: () => ({ items: currentAsks }),
      crew: () => crewPromise,
      defer: () => ({ snoozedUntil: null, skipOrder: null }),
    } as never,
  });

  // Ask renders while crew is still pending, mounting Queue and setting root.
  await slot.findByTestId("captain-needs-you");
  // Deferring the final ask clears items while crew has not resolved yet.
  currentAsks = [];
  snoozeWith(slot.getByRole("button", { name: "Remind me later" }), "In 1 hour");
  await waitFor(() => expect(slot.queryByTestId("captain-needs-you")).toBeNull());

  // Wrap rendered children in BB's host <section aria-label="captain"> to verify
  // the overview-default CSS rule hides the card while only the hidden anchor and
  // empty focus-keeping <div data-bb-plugin="captain"> remain.
  const hostSection = document.createElement("section");
  hostSection.setAttribute("aria-label", "captain");
  hostSection.append(...Array.from(slot.container.childNodes));
  document.body.append(hostSection);

  const emptyFrame = hostSection.querySelector('[data-bb-plugin="captain"]');
  expect(emptyFrame?.childNodes).toHaveLength(0);
  expect(
    hostSection.querySelector(
      ':scope > [data-captain-overview-anchor] + [data-bb-plugin="captain"]:empty:last-child',
    ),
  ).toBe(emptyFrame);

  slot.container.append(...Array.from(hostSection.childNodes));
  hostSection.remove();
  await act(async () => resolveCrew({ items: [] }));
  await slot.findByText("All clear");
  dispose();
});

test("useNow gates its 30s interval on document.visibilityState and active flag", () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  let visibility: DocumentVisibilityState = "visible";
  const original = Object.getOwnPropertyDescriptor(document, "visibilityState");
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibility,
  });
  function Clock({ active }: { active: boolean }) {
    const now = useNow([], active);
    return <span data-testid="now">{now}</span>;
  }
  try {
    const view = rtlRender(<Clock active={true} />);
    const shown = () => Number(view.getByTestId("now").textContent);
    expect(shown()).toBe(1_000_000);

    // Visible + active: ticks every 30s.
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(shown()).toBe(1_030_000);

    // Hidden: stops ticking while hidden.
    visibility = "hidden";
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
      vi.advanceTimersByTime(120_000);
    });
    expect(shown()).toBe(1_030_000);

    // Becoming visible again refreshes immediately and resumes 30s interval.
    visibility = "visible";
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(shown()).toBe(1_150_000);
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(shown()).toBe(1_180_000);

    // Inactive surface: stops ticking even when document is visible.
    view.rerender(<Clock active={false} />);
    act(() => {
      vi.advanceTimersByTime(120_000);
    });
    expect(shown()).toBe(1_180_000);
    view.unmount();
  } finally {
    if (original) Object.defineProperty(document, "visibilityState", original);
    else delete (document as { visibilityState?: unknown }).visibilityState;
    vi.useRealTimers();
  }
});

const activeTasksFixture: CaptainTaskItem[] = [
  {
    key: "BBP-155",
    title: "Direct-ship script follow-ups",
    status: "in_review",
    ready: true,
    crew: null,
    updatedAt: NOW - 10_000,
  },
  {
    key: "BBP-158",
    title: "Ship asks show reviewable work",
    status: "in_review",
    ready: false,
    crew: { threadId: "thr_review_158", role: "Review", state: "working" },
    updatedAt: NOW - 20_000,
  },
  {
    key: "BBP-162",
    title: "Captain banner mobile layout",
    status: "in_progress",
    ready: false,
    crew: { threadId: "thr_impl_162", role: "Implement", state: "working" },
    updatedAt: NOW - 30_000,
  },
  {
    key: "BBP-170",
    title: "Backlog item stays out of banner",
    status: "todo",
    ready: false,
    crew: null,
    updatedAt: NOW - 40_000,
  },
];

test("with no open ask and only todo/backlog tasks, the banner still reads All clear", async () => {
  const { slot } = render(CAPTAIN, [], { tasks: [activeTasksFixture[3]!] });
  await slot.findByText("All clear");
  expect(slot.queryByTestId("captain-in-progress")).toBeNull();
});

test("with no open ask, in-progress and in-review tasks replace All clear and open their task or crew thread", async () => {
  const { slot } = render(CAPTAIN, [], { tasks: activeTasksFixture });
  const section = await slot.findByTestId("captain-in-progress");
  expect(slot.queryByText("All clear")).toBeNull();
  expect(section.textContent).toContain("In progress");
  expect(section.textContent).toContain("3");

  const list = slot.getByTestId("captain-in-progress-list");
  expect(list.textContent).toContain("BBP-155");
  expect(within(list).getByTitle("Waiting on ship").textContent).toBe("Ready");
  expect(list.textContent).toContain("BBP-158");
  expect(list.textContent).toContain("Reviewing");
  expect(list.textContent).toContain("BBP-162");
  expect(list.textContent).toContain("Working");
  expect(list.textContent).not.toContain("BBP-170");

  // Task link opens the task in Tasks.
  const taskLink = slot.getByRole("link", { name: /BBP-162/u });
  expect(taskLink.getAttribute("href")).toBe("/plugins/scott-tasks/tasks/task/BBP-162");

  // Crew button opens the crew thread.
  fireEvent.click(slot.getByRole("button", { name: /open BBP-162's Implement thread/u }));
  expect(slot.inspection.navigateCalls).toEqual([
    expect.objectContaining({ method: "toThread", threadId: "thr_impl_162" }),
  ]);

  // Header collapses and re-expands the list; Overview still opens the Overview tab.
  const toggle = slot.getByRole("button", { name: /In progress 3/u });
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(slot.queryByTestId("captain-in-progress-list")).toBeNull();
  fireEvent.click(toggle);
  expect(slot.getByTestId("captain-in-progress-list")).toBeDefined();

  fireEvent.click(slot.getByRole("button", { name: "Overview" }));
  expect(slot.experimental_panelCalls).toEqual([
    {
      method: "openTab",
      options: {
        tab: { id: "overview", context: { kind: "thread" }, availability: "fixed" },
      },
    },
  ]);
});

const PR_CHANGE_KEY = "gh:smsunarto/bb-plugins:smsunarto:scott/bbp-203";
const PR_CHANGE_HREF =
  "/plugins/source-control/source-control/c/gh%253Asmsunarto%252Fbb-plugins%253Asmsunarto%253Ascott%252Fbbp-203/overview";
const DIRECT_COMPARE_HREF =
  "https://github.com/smsunarto/bb-plugins/compare/main...0123456789abcdef0123456789abcdef01234567";

const PR_LINK = {
  kind: "change",
  key: PR_CHANGE_KEY,
  href: PR_CHANGE_HREF,
  label: "PR #42",
} as const;
const DIRECT_LINK = {
  kind: "external",
  href: DIRECT_COMPARE_HREF,
  label: "main...0123456",
} as const;

function waitingOnShip(key: string, overrides: Partial<CaptainTaskItem> = {}): CaptainTaskItem {
  return {
    key,
    title: `${key} waits on ship`,
    status: "in_review",
    ready: true,
    crew: null,
    updatedAt: NOW - 5_000,
    ...overrides,
  };
}

test("a waiting-on-ship row opens its change: the Source Control page for a PR, the pinned compare for a direct ship", async () => {
  const { slot } = render(CAPTAIN, [], {
    tasks: [
      waitingOnShip("BBP-301", { sourceControl: PR_LINK }),
      waitingOnShip("BBP-302", {
        crew: { threadId: "thr_impl_302", role: "Implement", state: "idle" },
        sourceControl: DIRECT_LINK,
      }),
    ],
  });
  await slot.findByTestId("captain-in-progress-list");

  const pr = slot.getByRole("link", { name: /BBP-301/u });
  expect(pr.getAttribute("href")).toBe(PR_CHANGE_HREF);
  expect(pr.getAttribute("title")).toContain("Open PR #42 in Source Control");
  const direct = slot.getByRole("link", { name: /BBP-302/u });
  expect(direct.getAttribute("href")).toBe(DIRECT_COMPARE_HREF);
  expect(direct.getAttribute("title")).toContain("Compare main...0123456 on GitHub");

  // Each opens through bb, so the external compare never navigates bb away.
  fireEvent.click(pr);
  fireEvent.click(direct);
  // The crew control still opens the crew thread.
  fireEvent.click(slot.getByRole("button", { name: /open BBP-302's Implement thread/u }));
  expect(slot.inspection.navigateCalls).toEqual([
    { method: "openUrl", url: PR_CHANGE_HREF },
    { method: "openUrl", url: DIRECT_COMPARE_HREF },
    expect.objectContaining({ method: "toThread", threadId: "thr_impl_302" }),
  ]);
});

test("a waiting-on-ship row with no resolvable change, and every other row, still opens the task", async () => {
  const { slot } = render(CAPTAIN, [], {
    tasks: [
      waitingOnShip("BBP-311"),
      // Ready, but its crew is not idle: not waiting on ship yet.
      waitingOnShip("BBP-312", {
        crew: { threadId: "thr_impl_312", role: "Implement", state: "working" },
        sourceControl: PR_LINK,
      }),
      waitingOnShip("BBP-314", {
        crew: { threadId: "thr_impl_314", role: "Implement", state: "needs-input" },
        sourceControl: PR_LINK,
      }),
      waitingOnShip("BBP-315", {
        crew: { threadId: "thr_impl_315", role: "Implement", state: "errored" },
        sourceControl: DIRECT_LINK,
      }),
      waitingOnShip("BBP-313", { ready: false, status: "in_progress", sourceControl: PR_LINK }),
    ],
  });
  await slot.findByTestId("captain-in-progress-list");

  const keys = ["BBP-311", "BBP-312", "BBP-314", "BBP-315", "BBP-313"];
  for (const key of keys) {
    const row = slot.getByRole("link", { name: new RegExp(key, "u") });
    expect(row.getAttribute("href")).toBe(`/plugins/scott-tasks/tasks/task/${key}`);
    fireEvent.click(row);
  }
  expect(slot.inspection.navigateCalls).toEqual(
    keys.map((key) => ({ method: "openUrl", url: `/plugins/scott-tasks/tasks/task/${key}` })),
  );
});

test("a focused waiting-on-ship row keeps focus when its change link arrives", async () => {
  let link: CaptainTaskItem["sourceControl"];
  const { slot } = render(CAPTAIN, [], {
    tasks: () => [waitingOnShip("BBP-321", link === undefined ? {} : { sourceControl: link })],
  });
  const row = await slot.findByRole("link", { name: /BBP-321/u });
  expect(row.getAttribute("href")).toBe("/plugins/scott-tasks/tasks/task/BBP-321");
  row.focus();
  expect(document.activeElement).toBe(row);

  link = PR_LINK;
  await slot.behavior.experimental_invalidateRpc([activeTasksTag(CAPTAIN)]);
  await waitFor(() => expect(row.getAttribute("href")).toBe(PR_CHANGE_HREF));
  expect(slot.getByRole("link", { name: /BBP-321/u })).toBe(row);
  expect(document.activeElement).toBe(row);
});

const PR_42 = { number: 42, url: "https://github.com/smsunarto/bb-plugins/pull/42" } as const;

test("a waiting-on-ship row with a PR links that PR on GitHub, in the browser, beside the row link", async () => {
  const { slot } = render(CAPTAIN, [], {
    tasks: [
      waitingOnShip("BBP-331", { sourceControl: PR_LINK, pullRequests: [PR_42] }),
      waitingOnShip("BBP-332", {
        crew: { threadId: "thr_impl_332", role: "Implement", state: "idle" },
        sourceControl: PR_LINK,
        pullRequests: [{ number: 377, url: "https://github.com/smsunarto/bb-plugins/pull/377" }],
      }),
    ],
  });
  await slot.findByTestId("captain-in-progress-list");

  const row = slot.getByRole("link", { name: /BBP-331/u });
  const pr = slot.getByRole("link", { name: "PR #42 on GitHub" });
  expect(pr.getAttribute("data-testid")).toBe("captain-task-pr-link");
  expect(isSdkUrlLink(pr)).toBe(true);
  // One PR: no overflow.
  expect(slot.queryByTestId("captain-task-pr-overflow")).toBeNull();
  expect(pr.getAttribute("href")).toBe(PR_42.url);
  // An explicit target keeps the anchor browser-owned: github.com opens in the browser, not in bb.
  expect(pr.getAttribute("target")).toBe("_blank");
  expect(pr.getAttribute("rel")).toContain("noopener");
  expect(pr.textContent).toBe("PR #42");
  // The row still opens its change.
  expect(row.getAttribute("href")).toBe(PR_CHANGE_HREF);
  // A sibling after the row link, never nested in it: its own focus stop, in reading order.
  expect(row.contains(pr)).toBe(false);
  expect(pr.parentElement).toBe(row.parentElement);
  expect(row.compareDocumentPosition(pr) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  pr.focus();
  expect(document.activeElement).toBe(pr);
  row.focus();
  expect(document.activeElement).toBe(row);

  // Clicking the PR link opens no row: bb records no navigation of its own.
  fireEvent.click(pr);
  expect(slot.inspection.navigateCalls).toEqual([]);

  // With a crew, the PR link still ends the row, after the crew control.
  const crewRow = slot.getByRole("link", { name: /BBP-332/u });
  const crewPr = slot.getByRole("link", { name: "PR #377 on GitHub" });
  const crewButton = slot.getByRole("button", { name: /open BBP-332's Implement thread/u });
  expect(
    crewRow.compareDocumentPosition(crewButton) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(
    crewButton.compareDocumentPosition(crewPr) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(crewPr.parentElement?.lastElementChild).toBe(crewPr);
  fireEvent.click(crewPr);
  fireEvent.click(crewRow);
  expect(slot.inspection.navigateCalls).toEqual([{ method: "openUrl", url: PR_CHANGE_HREF }]);
});

const PR_43 = { number: 43, url: "https://github.com/smsunarto/bb-plugins/pull/43" } as const;

test("a row with several candidate PRs links the first and lists every one behind +N", async () => {
  const { slot } = render(CAPTAIN, [], {
    tasks: [waitingOnShip("BBP-335", { sourceControl: PR_LINK, pullRequests: [PR_42, PR_43] })],
  });
  await slot.findByTestId("captain-in-progress-list");

  const row = slot.getByRole("link", { name: /BBP-335/u });
  const first = slot.getByRole("link", { name: "PR #42 on GitHub" });
  expect(isSdkUrlLink(first)).toBe(true);
  expect(first.textContent).toBe("PR #42");
  expect(slot.queryByRole("link", { name: "PR #43 on GitHub" })).toBeNull();

  const more = slot.getByRole("button", { name: "+1 more PR: #43" });
  expect(more.textContent).toBe("+1");
  expect(more.getAttribute("aria-haspopup")).toBe("menu");
  for (const token of `${TEXT_ACTION_PRESS} ${TAP}`.split(" ")) {
    expect(more.classList.contains(token)).toBe(true);
  }
  // Both are siblings after the row link, in reading order, each its own focus stop.
  expect(row.contains(first) || row.contains(more)).toBe(false);
  expect(first.compareDocumentPosition(more) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(more.parentElement?.lastElementChild).toBe(more);

  act(() => more.focus());
  fireEvent.keyDown(more, { key: "Enter" });
  const items = within(document.body).getAllByRole("menuitem");
  expect(items.map((item) => item.getAttribute("aria-label"))).toEqual([
    "PR #42 on GitHub",
    "PR #43 on GitHub",
  ]);
  for (const [item, pr] of items.map((item, index) => [item, [PR_42, PR_43][index]!] as const)) {
    expect(isSdkUrlLink(item)).toBe(true);
    expect(item.getAttribute("href")).toBe(pr.url);
    expect(item.getAttribute("target")).toBe("_blank");
    expect(item.getAttribute("rel")).toContain("noopener");
  }
  // Each opens in the browser: bb records no navigation, and the row does not open.
  fireEvent.click(items[1]!);
  fireEvent.click(first);
  expect(slot.inspection.navigateCalls).toEqual([]);
});

test("the row's PR link takes the banner's text-action press and hover, and the title truncates before it", async () => {
  const { slot } = render(CAPTAIN, [], {
    tasks: [
      waitingOnShip("BBP-333", {
        sourceControl: PR_LINK,
        pullRequests: [PR_42],
        crew: { threadId: "thr_s333", role: "Implement", state: "idle" },
      }),
    ],
  });
  const pr = await slot.findByRole("link", { name: "PR #42 on GitHub" });
  for (const token of `${TEXT_ACTION_PRESS} ${TAP}`.split(" ")) {
    expect(pr.classList.contains(token)).toBe(true);
  }
  expect(pr.classList.contains("shrink-0")).toBe(true);
  const title = slot.getByText("BBP-333 waits on ship");
  expect(title.classList.contains("truncate")).toBe(true);
  // How much of the title stays on a narrow row is measured in Chromium: in-progress-layout.test.tsx.
});

test("rows with no PR, a direct ship, or not yet waiting on ship show no PR link and keep their click", async () => {
  const { slot } = render(CAPTAIN, [], {
    tasks: [
      // Direct ship: the snapshot names no PR, the row opens its compare.
      waitingOnShip("BBP-341", { sourceControl: DIRECT_LINK }),
      // Waiting on ship with no ship ask at its head yet: no PR, the row opens the task.
      waitingOnShip("BBP-342"),
      // A PR on record, but its crew still works: not waiting on ship.
      waitingOnShip("BBP-343", {
        crew: { threadId: "thr_impl_343", role: "Implement", state: "working" },
        sourceControl: PR_LINK,
        pullRequests: [PR_42],
      }),
      waitingOnShip("BBP-344", {
        ready: false,
        status: "in_progress",
        sourceControl: PR_LINK,
        pullRequests: [PR_42],
      }),
    ],
  });
  await slot.findByTestId("captain-in-progress-list");
  expect(slot.queryByTestId("captain-task-pr-link")).toBeNull();
  expect(slot.queryByRole("link", { name: /on GitHub/u })).toBeNull();

  const expected = {
    "BBP-341": DIRECT_COMPARE_HREF,
    "BBP-342": "/plugins/scott-tasks/tasks/task/BBP-342",
    "BBP-343": "/plugins/scott-tasks/tasks/task/BBP-343",
    "BBP-344": "/plugins/scott-tasks/tasks/task/BBP-344",
  };
  for (const [key, href] of Object.entries(expected)) {
    const row = slot.getByRole("link", { name: new RegExp(key, "u") });
    expect(row.getAttribute("href")).toBe(href);
    fireEvent.click(row);
  }
  expect(slot.inspection.navigateCalls).toEqual(
    Object.values(expected).map((url) => ({ method: "openUrl", url })),
  );
});

test("when an ask is open, it takes priority and the in-progress task list stays reachable from the header", async () => {
  const { slot } = render(CAPTAIN, [decision], { tasks: activeTasksFixture });
  await slot.findByTestId("captain-needs-you");
  expect(slot.getByText("Pick the cache backend")).toBeDefined();
  expect(slot.queryByTestId("captain-in-progress-list")).toBeNull();

  const toggle = slot.getByRole("button", { name: "3 in progress" });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");

  const list = slot.getByTestId("captain-in-progress-list");
  expect(list.textContent).toContain("BBP-158");
  expect(list.textContent).toContain("Reviewing");
  expect(slot.getByText("Pick the cache backend")).toBeDefined();

  fireEvent.click(slot.getByRole("button", { name: /open BBP-158's Review thread/u }));
  expect(slot.inspection.navigateCalls).toEqual([
    expect.objectContaining({ method: "toThread", threadId: "thr_review_158" }),
  ]);
});

test("loading, failed, and incomplete activeTasks states never falsely report All clear", async () => {
  // Loading state reserves the row with aria-busy and never shows All clear.
  let resolveTasks: (listing: ActiveTasksListing) => void = () => undefined;
  const loadingView = render(CAPTAIN, [], {
    tasksListing: () =>
      new Promise<ActiveTasksListing>((resolve) => {
        resolveTasks = resolve;
      }),
  });
  const loadingRow = await loadingView.slot.findByTestId("captain-tasks-loading");
  expect(loadingRow.getAttribute("aria-busy")).toBe("true");
  expect(loadingView.slot.queryByText("All clear")).toBeNull();
  resolveTasks({
    tasks: [],
    total: 0,
    truncated: false,
    crewError: null,
    unavailable: [],
    owners: "ready",
  });
  await loadingView.slot.findByText("All clear");
  cleanup();

  // Failed initial read shows error with Retry and recovers when Retry succeeds.
  let shouldFail = true;
  const failedView = render(CAPTAIN, [], { tasksFails: () => shouldFail });
  await failedView.slot.findByText("Couldn’t load tasks");
  expect(failedView.slot.queryByText("All clear")).toBeNull();
  shouldFail = false;
  fireEvent.click(failedView.slot.getByRole("button", { name: "Retry" }));
  await failedView.slot.findByText("All clear");
  cleanup();

  // Incomplete states with no active tasks never claim All clear.
  const incompleteCases: [ActiveTasksListing, string][] = [
    [
      {
        tasks: [],
        total: 0,
        truncated: false,
        crewError: null,
        unavailable: [],
        owners: "pending",
      },
      "Matching older tasks…",
    ],
    [
      {
        tasks: [],
        total: 0,
        truncated: false,
        crewError: null,
        unavailable: [],
        owners: "failed",
      },
      "Couldn’t match older tasks yet",
    ],
    [
      {
        tasks: [],
        total: 0,
        truncated: false,
        crewError: null,
        unavailable: ["WebApp"],
        owners: "ready",
      },
      "Couldn’t load WebApp",
    ],
    [
      {
        tasks: [],
        total: 0,
        truncated: false,
        crewError: "crew snapshot timed out",
        unavailable: [],
        owners: "ready",
      },
      "Crew unavailable",
    ],
  ];
  for (const [listing, expected] of incompleteCases) {
    const view = render(CAPTAIN, [], { tasksListing: () => listing });
    await view.slot.findByText(expected);
    expect(view.slot.queryByText("All clear")).toBeNull();
    cleanup();
  }

  // Active tasks with crewError still list the tasks and label Crew unavailable.
  const partialView = render(CAPTAIN, [], {
    tasksListing: () => ({
      tasks: [{ ...activeTasksFixture[2]!, crew: null }],
      total: 1,
      truncated: false,
      crewError: "bb threads offline",
      unavailable: [],
      owners: "ready",
    }),
  });
  const list = await partialView.slot.findByTestId("captain-in-progress-list");
  expect(list.textContent).toContain("Crew unavailable");
  expect(list.textContent).toContain("BBP-162");
});

test("active tasks preserve server order and label errored, needs-input, ship, and working states", async () => {
  const orderedFromServer: CaptainTaskItem[] = [
    {
      key: "BBP-205",
      title: "Errored crew run",
      status: "in_progress",
      ready: false,
      crew: { threadId: "thr_err", role: "Implement", state: "errored" },
      updatedAt: NOW - 5_000,
    },
    {
      key: "BBP-204",
      title: "Needs user input",
      status: "in_progress",
      ready: false,
      crew: { threadId: "thr_ni", role: "Implement", state: "needs-input" },
      updatedAt: NOW - 4_000,
    },
    {
      key: "BBP-203",
      title: "Ready to ship",
      status: "in_review",
      ready: true,
      crew: null,
      updatedAt: NOW - 3_000,
    },
    {
      key: "BBP-202",
      title: "Implement running",
      status: "in_progress",
      ready: false,
      crew: { threadId: "thr_w", role: "Implement", state: "working" },
      updatedAt: NOW - 2_000,
    },
    {
      key: "BBP-201",
      title: "Plain in progress",
      status: "in_progress",
      ready: false,
      crew: null,
      updatedAt: NOW - 1_000,
    },
  ];
  const { slot } = render(CAPTAIN, [], { tasks: orderedFromServer });
  const list = await slot.findByTestId("captain-in-progress-list");
  const links = Array.from(list.querySelectorAll("a"));
  expect(links.map((link) => link.getAttribute("href"))).toEqual([
    "/plugins/scott-tasks/tasks/task/BBP-205",
    "/plugins/scott-tasks/tasks/task/BBP-204",
    "/plugins/scott-tasks/tasks/task/BBP-203",
    "/plugins/scott-tasks/tasks/task/BBP-202",
    "/plugins/scott-tasks/tasks/task/BBP-201",
  ]);
  expect(
    slot.getByRole("button", { name: "Errored: open BBP-205's Implement thread" }),
  ).toBeDefined();
  expect(
    slot.getByRole("button", { name: "Needs you: open BBP-204's Implement thread" }),
  ).toBeDefined();
  // The short status shows; the full wording stays in its tooltip.
  expect(slot.getByTitle("Waiting on ship").textContent).toBe("Ready");
  expect(
    slot.getByRole("link", { name: /^BBP-203 Ready to ship ?Ready$/u }).getAttribute("href"),
  ).toBe("/plugins/scott-tasks/tasks/task/BBP-203");
  fireEvent.click(slot.getByRole("button", { name: "Working: open BBP-202's Implement thread" }));
  expect(slot.inspection.navigateCalls).toEqual([
    expect.objectContaining({ method: "toThread", threadId: "thr_w" }),
  ]);
});

test("unknown_method from a stale server shows the failed state rather than All clear", async () => {
  const { slot } = render(CAPTAIN, [], {
    tasksListing: () => {
      throw Object.assign(new Error('rpc method "activeTasks" is not registered'), {
        code: "unknown_method",
      });
    },
  });
  await slot.findByText("Couldn’t load tasks");
  expect(slot.queryByText("All clear")).toBeNull();
  expect(slot.getByRole("button", { name: "Retry" })).toBeDefined();
});

test("collapsed list header and open-ask toggle surface degraded cues and Retry", async () => {
  // 1. Collapsed idle list still surfaces a refresh failure cue in the header.
  let failRefresh = false;
  const idle = render(CAPTAIN, [], {
    tasks: activeTasksFixture,
    tasksFails: () => failRefresh,
  });
  const headerToggle = await idle.slot.findByRole("button", { name: /In progress 3/u });
  fireEvent.click(headerToggle);
  expect(headerToggle.getAttribute("aria-expanded")).toBe("false");
  failRefresh = true;
  await idle.slot.behavior.experimental_invalidateRpc([activeTasksTag(CAPTAIN)]);
  await waitFor(() => expect(headerToggle.textContent).toContain("Couldn’t refresh tasks"));
  // Expanding shows the Retry control and recovers.
  fireEvent.click(headerToggle);
  failRefresh = false;
  fireEvent.click(idle.slot.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(headerToggle.textContent).not.toContain("Couldn’t refresh tasks"));
  cleanup();

  // 2. Open ask + initial activeTasks failure still renders a degraded toggle with Retry.
  let failAskTasks = true;
  const askView = render(CAPTAIN, [decision], {
    tasks: activeTasksFixture,
    tasksFails: () => failAskTasks,
  });
  const degradedToggle = await askView.slot.findByRole("button", { name: /Couldn’t load tasks/u });
  expect(degradedToggle.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(degradedToggle);
  const panel = askView.slot.getByTestId("captain-in-progress-list");
  expect(panel.textContent).toContain("Couldn’t load tasks");
  failAskTasks = false;
  fireEvent.click(askView.slot.getByRole("button", { name: "Retry" }));
  await askView.slot.findByRole("button", { name: "3 in progress" });
  cleanup();

  // 3. Open ask + crewError shows degraded cue in the "N in progress" toggle's accessible name.
  const crewDown = render(CAPTAIN, [decision], {
    tasksListing: () => ({
      tasks: activeTasksFixture.slice(0, 3),
      total: 3,
      truncated: false,
      crewError: "crew offline",
      unavailable: [],
      owners: "ready",
    }),
  });
  const toggleWithCue = await crewDown.slot.findByRole("button", {
    name: /3 in progress, Crew unavailable/u,
  });
  expect(toggleWithCue.getAttribute("aria-expanded")).toBe("false");
});

test("loading placeholder reserves rows using saved collapse state and last known count", async () => {
  // First load records 3 active tasks while expanded.
  const first = render(CAPTAIN, [], { tasks: activeTasksFixture });
  await first.slot.findByTestId("captain-in-progress-list");
  cleanup();

  // Next mount while loading reserves 3 shimmer rows (matching expanded state).
  const loadingExpanded = render(CAPTAIN, [], {
    tasksListing: () => new Promise<ActiveTasksListing>(() => undefined),
  });
  const expandedRows = await loadingExpanded.slot.findByTestId("captain-tasks-loading-rows");
  expect(expandedRows.querySelectorAll("li")).toHaveLength(3);
  cleanup();

  // Collapsing saves open=false; next mount while loading reserves only the header row.
  const collapse = render(CAPTAIN, [], { tasks: activeTasksFixture });
  const toggle = await collapse.slot.findByRole("button", { name: /In progress 3/u });
  fireEvent.click(toggle);
  cleanup();

  const loadingCollapsed = render(CAPTAIN, [], {
    tasksListing: () => new Promise<ActiveTasksListing>(() => undefined),
  });
  await loadingCollapsed.slot.findByTestId("captain-tasks-loading");
  expect(loadingCollapsed.slot.queryByTestId("captain-tasks-loading-rows")).toBeNull();
});

test("in-progress collapse state persists per Captain thread in localStorage", async () => {
  const first = render(CAPTAIN, [], {
    captains: [CAPTAIN, "thr_other_cap"],
    tasks: activeTasksFixture,
  });
  const toggle = await first.slot.findByRole("button", { name: /In progress 3/u });
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  cleanup();

  // Remounting the same Captain keeps the list collapsed.
  const remount = render(CAPTAIN, [], {
    captains: [CAPTAIN, "thr_other_cap"],
    tasks: activeTasksFixture,
  });
  const remountToggle = await remount.slot.findByRole("button", { name: /In progress 3/u });
  expect(remountToggle.getAttribute("aria-expanded")).toBe("false");
  expect(remount.slot.queryByTestId("captain-in-progress-list")).toBeNull();
  cleanup();

  // A different Captain thread starts expanded independently.
  const other = render("thr_other_cap", [], {
    captains: [CAPTAIN, "thr_other_cap"],
    tasks: activeTasksFixture,
  });
  const otherToggle = await other.slot.findByRole("button", { name: /In progress 3/u });
  expect(otherToggle.getAttribute("aria-expanded")).toBe("true");
});

test("header keeps age outside aria-live, matches toggle DOM order to visual order, and returns focus when toggle or row unmounts", async () => {
  // 1. Lone ask: age is outside aria-live="polite".
  const lone = render(CAPTAIN, [decision], { tasks: activeTasksFixture });
  const card = await lone.slot.findByTestId("captain-needs-you");
  const live = card.querySelector('[aria-live="polite"]')!;
  expect(live.textContent).toContain("1");
  expect(live.textContent).toContain("waiting");
  expect(live.textContent).not.toContain("40m");
  cleanup();

  // 2. Multi-tab header: InProgressToggle precedes tablist in DOM order (matching visual order).
  const multi = render(CAPTAIN, [decision, access], { tasks: activeTasksFixture });
  await multi.slot.findByTestId("captain-needs-you");
  const toggleBtn = multi.slot.getByRole("button", { name: "3 in progress" });
  const tablist = multi.slot.getByRole("tablist");
  expect(
    Boolean(toggleBtn.compareDocumentPosition(tablist) & Node.DOCUMENT_POSITION_FOLLOWING),
  ).toBe(true);
  cleanup();

  // 3. Focused InProgressToggle unmounting returns focus to the banner root.
  let currentTasks: CaptainTaskItem[] = activeTasksFixture;
  const toggleFocus = render(CAPTAIN, [decision], { tasks: () => currentTasks });
  const toolbar = await toggleFocus.slot.findByTestId("captain-needs-you");
  const headerToggle = toggleFocus.slot.getByRole("button", { name: "3 in progress" });
  headerToggle.focus();
  expect(document.activeElement).toBe(headerToggle);
  currentTasks = [];
  await toggleFocus.slot.behavior.experimental_invalidateRpc([activeTasksTag(CAPTAIN)]);
  await waitFor(() =>
    expect(toggleFocus.slot.queryByRole("button", { name: /in progress/u })).toBeNull(),
  );
  expect(document.activeElement).toBe(toolbar);
  cleanup();

  // 4. Focused task row unmounting returns focus to the banner frame.
  let idleTasks: CaptainTaskItem[] = activeTasksFixture;
  const rowFocus = render(CAPTAIN, [], { tasks: () => idleTasks });
  const rowLink = await rowFocus.slot.findByRole("link", { name: /BBP-162/u });
  const bannerFrame = rowFocus.slot.container.querySelector('[data-bb-plugin="captain"]')!;
  rowLink.focus();
  expect(document.activeElement).toBe(rowLink);
  idleTasks = [];
  await rowFocus.slot.behavior.experimental_invalidateRpc([activeTasksTag(CAPTAIN)]);
  await rowFocus.slot.findByText("All clear");
  expect(document.activeElement).toBe(bannerFrame);
});

test("blocked crew item exposes Open thread and Remind me later without Other", async () => {
  const blocked: QueueItem = {
    kind: "blocked",
    key: "blocked:int_mobile",
    threadId: "thr_crew_m",
    title: "secrets request: API_KEY",
    interactionKind: "secret",
    task: "BBP-162",
    role: "Implement",
    since: NOW - 10_000,
    snoozedUntil: null,
    skipOrder: null,
  };
  const { slot, calls } = render(CAPTAIN, [], { crew: [blocked] });
  await slot.findByTestId("captain-needs-you");
  expect(slot.queryByRole("button", { name: "Other…" })).toBeNull();
  fireEvent.click(slot.getByRole("button", { name: "Open thread" }));
  expect(slot.inspection.navigateCalls).toEqual([
    expect.objectContaining({ method: "toThread", threadId: "thr_crew_m" }),
  ]);
  snoozeWith(slot.getByRole("button", { name: "Remind me later" }), "In 1 hour");
  await waitFor(() =>
    expect(calls).toContainEqual({
      method: "defer",
      input: {
        captainId: CAPTAIN,
        key: "blocked:int_mobile",
        action: "later",
        until: expect.any(Number),
      },
    }),
  );
});

test("collapse then expand preserves lastCount so reloading still reserves loading rows", async () => {
  // Repro A: first load records 3 tasks, collapse then expand must not overwrite lastCount with 0.
  const first = render(CAPTAIN, [], { tasks: activeTasksFixture });
  const toggle = await first.slot.findByRole("button", { name: /In progress 3/u });
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  cleanup();

  const loading = render(CAPTAIN, [], {
    tasksListing: () => new Promise<ActiveTasksListing>(() => undefined),
  });
  const loadingRows = await loading.slot.findByTestId("captain-tasks-loading-rows");
  expect(loadingRows.querySelectorAll("li")).toHaveLength(3);
});

test("an active task count change after collapse keeps the idle list collapsed across remounts", async () => {
  // Repro B: collapsing then receiving a new active task count must not restore open=true.
  const extraTask: CaptainTaskItem = {
    ...activeTasksFixture[2]!,
    key: "BBP-199",
    title: "Fourth active task",
  };
  let currentTasks: CaptainTaskItem[] = activeTasksFixture;
  const first = render(CAPTAIN, [], { tasks: () => currentTasks });
  const toggle = await first.slot.findByRole("button", { name: /In progress 3/u });
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");

  currentTasks = [...activeTasksFixture, extraTask];
  await first.slot.behavior.experimental_invalidateRpc([activeTasksTag(CAPTAIN)]);
  await first.slot.findByRole("button", { name: /In progress 4/u });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  cleanup();

  const remount = render(CAPTAIN, [], { tasks: () => currentTasks });
  const remountToggle = await remount.slot.findByRole("button", { name: /In progress 4/u });
  expect(remountToggle.getAttribute("aria-expanded")).toBe("false");
  expect(remount.slot.queryByTestId("captain-in-progress-list")).toBeNull();
});

test("with an ask open on a phone, the in-progress toggle opens Overview instead of expanding inline", async () => {
  const realMatchMedia = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: query.includes("639px") || query.includes("coarse"),
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  try {
    const plan = {
      ...decision,
      text: "Approve the plan · Narrow banner read",
      options: ["Approve", "Revise"],
    };
    const { slot } = render(CAPTAIN, [plan], { tasks: activeTasksFixture });
    const toggle = await slot.findByRole("button", { name: /3 in progress, open Overview/u });
    expect(toggle.getAttribute("aria-expanded")).toBeNull();
    expect(toggle.getAttribute("aria-controls")).toBeNull();
    fireEvent.click(toggle);
    expect(slot.queryByTestId("captain-in-progress-list")).toBeNull();
    expect(slot.experimental_panelCalls).toEqual([
      {
        method: "openTab",
        options: {
          tab: { id: "overview", context: { kind: "thread" }, availability: "fixed" },
        },
      },
    ]);
  } finally {
    window.matchMedia = realMatchMedia;
  }
});

test("with an ask open, the header keeps a loading placeholder toggle so height stays constant", async () => {
  let resolveTasks!: (value: ActiveTasksListing) => void;
  const { slot } = render(CAPTAIN, [decision], {
    tasksListing: () =>
      new Promise<ActiveTasksListing>((resolve) => {
        resolveTasks = resolve;
      }),
  });
  const loadingToggle = await slot.findByRole("button", { name: /Loading active tasks/u });
  expect(loadingToggle.getAttribute("aria-busy")).toBe("true");
  expect(loadingToggle.textContent).toContain("in progress");

  resolveTasks({
    tasks: activeTasksFixture.slice(0, 3),
    total: 3,
    truncated: false,
    crewError: null,
    unavailable: [],
    owners: "ready",
  });
  const loadedToggle = await slot.findByRole("button", { name: "3 in progress" });
  expect(loadedToggle.getAttribute("aria-busy")).toBeNull();
});

test("with everything snoozed, All clear keeps an `N later` chip that opens Overview's Snoozed", async () => {
  const snoozed = { ...decision, snoozedUntil: Date.now() + 3_600_000 };
  const { slot } = render(CAPTAIN, [snoozed]);
  await slot.findByText("All clear");
  const chip = await slot.findByTestId("captain-later-chip");
  expect(chip.textContent).toContain("1 later");
  fireEvent.click(chip);
  expect(slot.experimental_panelCalls).toEqual([
    expect.objectContaining({
      method: "openTab",
      options: { tab: expect.objectContaining({ id: "overview" }) },
    }),
  ]);
});

test("Pick a time… snoozes until the local date and time typed", async () => {
  const { slot, of } = render(CAPTAIN, [decision]);
  await slot.findByTestId("captain-needs-you");
  snoozeWith(slot.getByRole("button", { name: "Remind me later" }), "Pick a time…");
  const dialog = await within(document.body).findByTestId("captain-snooze-pick");
  const input = within(dialog).getByLabelText("Until");
  const next = new Date();
  next.setDate(next.getDate() + 2);
  next.setHours(14, 30, 0, 0);
  const pad = (value: number) => String(value).padStart(2, "0");
  fireEvent.change(input, {
    target: {
      value: `${next.getFullYear()}-${pad(next.getMonth() + 1)}-${pad(next.getDate())}T14:30`,
    },
  });
  fireEvent.click(within(dialog).getByRole("button", { name: "Snooze" }));
  await waitFor(() =>
    expect(of("defer").map((call) => call.input)).toEqual([
      { captainId: CAPTAIN, key: "ask:a1", action: "later", until: next.getTime() },
    ]),
  );
});

describe("Other… drafts", () => {
  test("a half-typed answer survives a remount and a reload, and goes once sent", async () => {
    const first = render(CAPTAIN, [decision]);
    await first.slot.findByTestId("captain-needs-you");
    act(() => first.slot.getByRole("button", { name: "Other…" }).click());
    fireEvent.change(first.slot.getByRole("textbox", { name: "Your answer" }), {
      target: { value: "Valkey, if" },
    });
    cleanup();
    // A reload: nothing kept in memory, only what localStorage holds.
    resetDraftCache();
    const second = render(CAPTAIN, [decision]);
    await second.slot.findByTestId("captain-needs-you");
    const other = second.slot.getByRole("button", { name: "Other…" });
    expect(other.hasAttribute("data-captain-other-draft")).toBe(true);
    act(() => other.click());
    const box = second.slot.getByRole("textbox", { name: "Your answer" }) as HTMLInputElement;
    expect(box.value).toBe("Valkey, if");
    fireEvent.change(box, { target: { value: "Valkey, if it is free" } });
    fireEvent.submit(box.closest("form")!);
    await waitFor(() =>
      expect(second.of("resolveAsk").map((call) => call.input)).toEqual([
        { askId: "a1", answer: "Valkey, if it is free" },
      ]),
    );
    await waitFor(() =>
      expect(Object.keys(window.localStorage).some((key) => key.includes("other-draft"))).toBe(
        false,
      ),
    );
  });

  test("Alt-click and Shift-click put an option in Other… instead of sending it", async () => {
    const { slot, of } = render(CAPTAIN, [decision]);
    await slot.findByTestId("captain-needs-you");
    const sqlite = slot.getByRole("button", { name: /SQLite/u });
    expect(sqlite.getAttribute("title")).toContain("Alt- or Shift-click");
    fireEvent.click(sqlite, { altKey: true });
    const box = slot.getByRole("textbox", { name: "Your answer" }) as HTMLInputElement;
    expect(box.value).toBe("SQLite ");
    expect(document.activeElement).toBe(box);
    expect(box.selectionStart).toBe("SQLite ".length);
    fireEvent.keyDown(box, { key: "Escape" });
    fireEvent.click(slot.getByRole("button", { name: /Redis/u }), { shiftKey: true });
    expect((slot.getByRole("textbox", { name: "Your answer" }) as HTMLInputElement).value).toBe(
      "Redis ",
    );
    expect(of("resolveAsk")).toEqual([]);
  });

  test("on a ship ask Shift-click prefills Hold, never Ship, and typed words never ship", async () => {
    const ship = { ...decision, askKind: "ship" as const, options: ["Ship", "Hold"] };
    const { slot, of } = render(CAPTAIN, [ship]);
    await slot.findByTestId("captain-needs-you");
    expect(
      slot.getByRole("button", { name: "Ship Recommended" }).getAttribute("title"),
    ).not.toContain("Shift-click");
    fireEvent.click(slot.getByRole("button", { name: "Don’t ship" }), { shiftKey: true });
    const box = slot.getByRole("textbox", { name: "Your answer" }) as HTMLInputElement;
    expect(box.value).toBe("Hold ");
    fireEvent.change(box, { target: { value: "Ship" } });
    fireEvent.submit(box.closest("form")!);
    await slot.findByText(/Ship only with the Ship button/u);
    expect(of("resolveAsk")).toEqual([]);
    fireEvent.change(box, { target: { value: "Hold until CI is green" } });
    fireEvent.submit(box.closest("form")!);
    await waitFor(() =>
      expect(of("resolveAsk").map((call) => call.input)).toEqual([
        { askId: "a1", answer: "Hold until CI is green" },
      ]),
    );
  });
});

test("an option's detail is in its tooltip, and each tab previews its whole line, task, kind and age", async () => {
  const detailed = { ...decision, optionDetails: ["Shared by every builder", null, null] };
  const later = { ...decision, key: "ask:a9", id: "a9", text: "Pick the queue backend for builds" };
  const { slot } = render(CAPTAIN, [detailed, { ...later, since: NOW - 5 * 60_000 }]);
  await slot.findByTestId("captain-needs-you");
  const redis = slot.getByRole("button", { name: /Redis/u });
  expect(redis.getAttribute("title")).toContain("Redis — Shared by every builder (1)");
  const tab = slot.getAllByRole("tab")[1]!;
  act(() => tab.focus());
  fireEvent.pointerMove(tab);
  fireEvent.focus(tab);
  const preview = await within(document.body).findByTestId("captain-tab-preview", undefined, {
    timeout: 2_000,
  });
  expect(preview.textContent).toContain("Pick the queue backend for builds");
  expect(preview.textContent).toMatch(/PLUG-8 · decision ask · 5m ago/u);
});

test("in the banner a working crew shows its elapsed time and a reported crew waits on the Captain", async () => {
  const tasks: CaptainTaskItem[] = [
    {
      key: "BBP-301",
      title: "Port the build",
      status: "in_progress",
      ready: false,
      crew: { threadId: "thr_w", role: "Implement", state: "working", since: Date.now() - 125_000 },
      updatedAt: NOW,
    },
    {
      key: "BBP-302",
      title: "Fix the flake",
      status: "in_progress",
      ready: false,
      crew: { threadId: "thr_r", role: "Review", state: "idle", since: NOW, reportedAt: NOW },
      updatedAt: NOW,
    },
  ];
  const { slot } = render(CAPTAIN, [], { tasks });
  const list = await slot.findByTestId("captain-in-progress-list");
  expect(list.querySelector("[data-captain-elapsed]")?.textContent).toMatch(/^2m 0\ds$/u);
  const reported = within(list).getByRole("button", {
    name: "Needs Captain: open BBP-302's Review thread",
  });
  // Short status with a compact age: "Needs Captain · 5m", never "5m ago".
  expect(reported.textContent).toMatch(/^Needs Captain·(now|\d+[smhd])$/u);
});

test("each in-progress row is one line: key beside title, a short status, full wording in its label", async () => {
  const long =
    "Convex P0: foundations, auth bridge, and the schema migration that every later Convex task waits on";
  const tasks: CaptainTaskItem[] = [
    {
      key: "GAMESTUDIO-37",
      title: long,
      status: "in_review",
      ready: true,
      crew: { threadId: "thr_ship", role: "Implement", state: "idle", since: NOW, reportedAt: NOW },
      updatedAt: NOW,
      pullRequests: [
        { number: 377, url: "https://github.com/smsunarto/bb-plugins/pull/377" },
        { number: 378, url: "https://github.com/smsunarto/bb-plugins/pull/378" },
      ],
    },
    {
      key: "GAMESTUDIO-13",
      title: "Agents can obtain a provider key without the user pasting it",
      status: "in_progress",
      ready: false,
      crew: {
        threadId: "thr_cap",
        role: "Implement",
        state: "idle",
        since: NOW - 6 * 86_400_000,
        reportedAt: NOW - 6 * 86_400_000,
      },
      updatedAt: NOW,
    },
  ];
  const { slot } = render(CAPTAIN, [], { tasks });
  const list = await slot.findByTestId("captain-in-progress-list");
  const lines = within(list).getAllByTestId("captain-task-row-line");
  expect(lines.map((line) => line.textContent)).toEqual([
    `GAMESTUDIO-37${long}`,
    "GAMESTUDIO-13Agents can obtain a provider key without the user pasting it",
  ]);
  // Whether they fit on one line is measured in Chromium: in-progress-layout.test.tsx.
  // Each control's name starts with its visible label; the full wording is its tooltip.
  const ship = within(list).getByRole("button", {
    name: "Ready: open GAMESTUDIO-37's Implement thread",
  });
  expect(ship.textContent).toBe("Ready");
  expect(ship.getAttribute("title")).toMatch(
    /^Ready: open GAMESTUDIO-37's Implement thread · Waiting on ship/u,
  );
  const captain = within(list).getByRole("button", {
    name: "Needs Captain: open GAMESTUDIO-13's Implement thread",
  });
  expect(captain.textContent).toMatch(/^Needs Captain·\d+d$/u);
  expect(captain.getAttribute("title")).toMatch(
    /^Needs Captain: open GAMESTUDIO-13's Implement thread · Implement waiting on Captain/u,
  );
  for (const control of within(list).getAllByRole("button")) {
    const visible = control.textContent!.split("·")[0]!.trim();
    expect(control.getAttribute("aria-label")?.startsWith(visible), visible).toBe(true);
    expect(control.getAttribute("title")?.startsWith(visible), visible).toBe(true);
  }
  expect(within(list).getByRole("button", { name: "+1 more PR: #378" })).toBeDefined();
  const prLink = within(list).getByTestId("captain-task-pr-link");
  expect(prLink.getAttribute("aria-label")).toBe("PR #377 on GitHub");
  expect(prLink.getAttribute("title")).toBe("Open PR #377 on GitHub");
  // The PR link and its +N overflow still sit on the ready row.
  expect(within(list).getByTestId("captain-task-pr-link").textContent).toContain("PR #377");
  expect(within(list).getByTestId("captain-task-pr-overflow").textContent).toBe("+1");
});

describe("a plan ask", () => {
  const planAsk: QueueItem = {
    ...decision,
    key: "ask:a9",
    id: "a9",
    askKind: "plan",
    text: "Approve the plan for plan asks",
    detail: "## Plan\n\n1. Add the kind.\n2. Render the banner.\n3. Write the docs.",
    options: ["Approve", "Request changes", "Hold"],
    task: "BBP-268",
  };

  test("shows its title, task key and plan, with Approve, Request changes and Hold and no Other…", async () => {
    const { slot } = render(CAPTAIN, [planAsk]);
    const card = await slot.findByTestId("captain-needs-you");
    expect(card.textContent).toContain("Approve the plan for plan asks");
    expect(card.textContent).toContain("BBP-268");
    const preview = card.querySelector<HTMLElement>("[data-plan-preview]");
    expect(preview?.textContent).toContain("Add the kind.");
    // While bb's Markdown loads, a hidden copy of the shown lines holds the box's
    // height; the browser wraps it at the box's width under the same clamp.
    const reserve = preview?.querySelector("[data-plan-reserve]");
    expect(reserve?.getAttribute("aria-hidden")).toBe("true");
    expect(
      [...(reserve?.firstElementChild?.children ?? [])].map((line) => line.textContent),
    ).toEqual(["Plan", "1. Add the kind.", "2. Render the banner.", "3. Write the docs."]);
    for (const name of ["Approve", "Request changes", "Hold", "Read plan"]) {
      expect(slot.getByRole("button", { name })).toBeDefined();
    }
    expect(slot.queryByRole("button", { name: "Other…" })).toBeNull();
    expect(slot.queryByText("Recommended")).toBeNull();
    expect(card.getAttribute("aria-keyshortcuts")).toBe("1 2 3 L");
  });

  test("Approve and Hold answer at once", async () => {
    const { slot, of } = render(CAPTAIN, [planAsk]);
    const hold = await slot.findByRole("button", { name: "Hold" });
    act(() => hold.click());
    await waitFor(() =>
      expect(of("resolveAsk").map(({ input }) => input)).toEqual([{ askId: "a9", answer: "Hold" }]),
    );
    cleanup();
    const again = render(CAPTAIN, [planAsk]);
    const approve = await again.slot.findByRole("button", { name: "Approve" });
    act(() => approve.click());
    await waitFor(() =>
      expect(again.of("resolveAsk").map(({ input }) => input)).toEqual([
        { askId: "a9", answer: "Approve" },
      ]),
    );
  });

  test("Request changes opens a focused box; Ctrl-Enter sends the feedback with the answer", async () => {
    const { slot, of } = render(CAPTAIN, [planAsk]);
    const changes = await slot.findByRole("button", { name: "Request changes" });
    act(() => changes.click());
    const box = slot.getByRole("textbox", { name: "What should change in the plan" });
    expect(document.activeElement).toBe(box);
    expect(of("resolveAsk")).toEqual([]);
    fireEvent.change(box, {
      target: { value: "  Split the store change\ninto its own commit.  " },
    });
    // Plain Enter adds a line; it never sends.
    fireEvent.keyDown(box, { key: "Enter" });
    expect(of("resolveAsk")).toEqual([]);
    fireEvent.keyDown(box, { key: "Enter", ctrlKey: true });
    await waitFor(() =>
      expect(of("resolveAsk").map(({ input }) => input)).toEqual([
        {
          askId: "a9",
          answer: "Request changes",
          feedback: "Split the store change\ninto its own commit.",
        },
      ]),
    );
    await waitFor(() =>
      expect(slot.getByTestId("captain-needs-you").textContent).toContain(
        'Answered "Request changes" · Sending…',
      ),
    );
  });

  test("⌘-Enter sends too, from the Send button's row as well as the box", async () => {
    const { slot, of } = render(CAPTAIN, [planAsk]);
    const changes = await slot.findByRole("button", { name: "Request changes" });
    act(() => changes.click());
    const box = slot.getByRole("textbox", { name: "What should change in the plan" });
    fireEvent.change(box, { target: { value: "Drop step 3." } });
    fireEvent.keyDown(slot.getByRole("button", { name: "Send changes" }), {
      key: "Enter",
      metaKey: true,
    });
    await waitFor(() =>
      expect(of("resolveAsk").map(({ input }) => input)).toEqual([
        { askId: "a9", answer: "Request changes", feedback: "Drop step 3." },
      ]),
    );
  });

  test("empty feedback is refused: Send stays disabled and Ctrl-Enter says why", async () => {
    const { slot, of } = render(CAPTAIN, [planAsk]);
    const changes = await slot.findByRole("button", { name: "Request changes" });
    act(() => changes.click());
    const box = slot.getByRole("textbox", { name: "What should change in the plan" });
    fireEvent.change(box, { target: { value: "   \n " } });
    expect(slot.getByRole("button", { name: "Send changes" }).hasAttribute("disabled")).toBe(true);
    fireEvent.keyDown(box, { key: "Enter", ctrlKey: true });
    expect(slot.getByRole("alert").textContent).toBe("Say what should change before sending.");
    expect(box.getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(box);
    fireEvent.change(box, { target: { value: "x" } });
    expect(slot.queryByRole("alert")).toBeNull();
    expect(of("resolveAsk")).toEqual([]);
  });

  test("Escape cancels without answering and gives focus back to Request changes", async () => {
    const { slot, of } = render(CAPTAIN, [planAsk]);
    const changes = await slot.findByRole("button", { name: "Request changes" });
    act(() => changes.click());
    const box = slot.getByRole("textbox", { name: "What should change in the plan" });
    fireEvent.change(box, { target: { value: "half a thought" } });
    fireEvent.keyDown(box, { key: "Escape" });
    expect(slot.queryByRole("textbox")).toBeNull();
    expect(document.activeElement).toBe(slot.getByRole("button", { name: "Request changes" }));
    expect(of("resolveAsk")).toEqual([]);
    expect(of("defer")).toEqual([]);
  });

  test("the plan opens and closes while the box is open, keeping the draft", async () => {
    const { slot } = render(CAPTAIN, [planAsk]);
    const changes = await slot.findByRole("button", { name: "Request changes" });
    act(() => changes.click());
    const box = slot.getByRole("textbox", { name: "What should change in the plan" });
    fireEvent.change(box, { target: { value: "Step 3 first." } });
    const read = slot.getByRole("button", { name: "Read plan" });
    act(() => read.click());
    expect(read.getAttribute("aria-expanded")).toBe("true");
    expect(document.getElementById(read.getAttribute("aria-controls")!)).not.toBeNull();
    expect(
      (slot.getByRole("textbox", { name: "What should change in the plan" }) as HTMLTextAreaElement)
        .value,
    ).toBe("Step 3 first.");
  });

  test("keys: 2 opens the box, 1 approves, 3 holds; Enter on the banner never approves", async () => {
    const { slot, of } = render(CAPTAIN, [planAsk]);
    const card = await slot.findByTestId("captain-needs-you");
    act(() => card.focus());
    fireEvent.keyDown(card, { key: "Enter" });
    expect(of("resolveAsk")).toEqual([]);
    fireEvent.keyDown(card, { key: "2" });
    const box = slot.getByRole("textbox", { name: "What should change in the plan" });
    expect(document.activeElement).toBe(box);
    // Typing in the box is never a shortcut.
    fireEvent.keyDown(box, { key: "1" });
    expect(of("resolveAsk")).toEqual([]);
    fireEvent.keyDown(box, { key: "Escape" });
    act(() => card.focus());
    fireEvent.keyDown(card, { key: "3" });
    await waitFor(() =>
      expect(of("resolveAsk").map(({ input }) => input)).toEqual([{ askId: "a9", answer: "Hold" }]),
    );
  });

  test("a refused send keeps the box and its text", async () => {
    const { slot } = render(CAPTAIN, [planAsk], {
      resolve: () => Promise.reject(new Error('a9 was already answered "Approve"')),
    });
    const changes = await slot.findByRole("button", { name: "Request changes" });
    act(() => changes.click());
    const box = slot.getByRole("textbox", { name: "What should change in the plan" });
    fireEvent.change(box, { target: { value: "Keep it" } });
    act(() => slot.getByRole("button", { name: "Send changes" }).click());
    await waitFor(() =>
      expect(slot.getByTestId("captain-needs-you").textContent).toContain("already answered"),
    );
    expect(
      (slot.getByRole("textbox", { name: "What should change in the plan" }) as HTMLTextAreaElement)
        .value,
    ).toBe("Keep it");
  });
});

describe("a crew thread's plan-mode request", () => {
  const planReview: QueueItem = {
    kind: "blocked",
    key: "blocked:pint_plan",
    threadId: "thr_crew",
    title: "approval: plan",
    interactionKind: "approval",
    plan: "## Plan\n\n1. Read the brief.\n2. Write the code.",
    task: "BBP-268",
    role: "Implement",
    since: NOW - 5 * 60_000,
    formIndex: 0,
    snoozedUntil: null,
    skipOrder: null,
  };

  test("shows the plan inline with a button to the thread's own form, and no answers", async () => {
    const { slot, of } = render(CAPTAIN, [], { crew: [planReview] });
    const card = await slot.findByTestId("captain-needs-you");
    expect(card.textContent).toContain("Implement plan waits for your review");
    expect(card.textContent).toContain("BBP-268");
    expect(card.querySelector("[data-plan-preview]")?.textContent).toContain("Write the code.");
    expect(card.textContent).toContain("Captain never answers it");
    expect(slot.getByRole("button", { name: "Review in thread" })).toBeDefined();
    expect(slot.getByRole("button", { name: "Read plan" })).toBeDefined();
    expect(slot.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(of("resolveAsk")).toEqual([]);
  });
});

describe("a plan's loading reserve", () => {
  test("holds the shown lines, headings marked so they keep bb's heading margins", () => {
    const plan = "\n## Goal\n\nShip it.\n\n## Steps\n\n1. One\n2. Two\n3. Three\n4. Four\n";
    expect(planReserve(plan, 5).map(({ text, heading }) => ({ text, heading }))).toEqual([
      { text: "Goal", heading: true },
      { text: "Ship it.", heading: false },
      { text: "Steps", heading: true },
      { text: "1. One", heading: false },
      { text: "2. Two", heading: false },
    ]);
    // A long paragraph stays one line here; the browser wraps it at the box's width.
    const long = "word ".repeat(200);
    expect(planReserve(long, 5)).toEqual([{ at: 0, text: long.trim(), heading: false }]);
  });

  test("reads only the shown prefix, so a huge detail costs what a short one does", () => {
    const head = "## Plan\n\n1. Add the kind.\n2. Render the banner.\n3. Write the docs.\n";
    const huge = head + "- item\n".repeat(600_000); // about 4 MiB, the detail limit
    expect(planReserve(huge, 6)).toEqual([
      ...planReserve(head, 6),
      { at: head.length, text: "- item", heading: false },
      { at: head.length + 7, text: "- item", heading: false },
    ]);
    // One huge line is cut at the read budget instead of being copied whole.
    expect(planReserve("x".repeat(4 * 1024 * 1024), 6)[0]?.text.length).toBeLessThanOrEqual(4000);
    const started = performance.now();
    for (let run = 0; run < 100; run += 1) planReserve(huge, 12);
    expect((performance.now() - started) / 100).toBeLessThan(1);
  });
});
