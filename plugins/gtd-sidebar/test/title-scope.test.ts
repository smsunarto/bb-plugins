// A title's leading [Scope] as a chip: which rows draw it, what still says the
// whole title, and, in Chromium, that the chip moves nothing else on the row.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterAll, afterEach, beforeAll, beforeEach, describe, it, vi } from "vite-plus/test";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { pageCss } from "@bb-plugins/testing/page-css";
import { chromium, type Browser, type Page } from "playwright-core";
import { BLOCKED_REASON_MAX } from "../lib/blocked-line.ts";
import {
  EMPTY_QUEUE,
  CAPTAIN_RUNNING_PLUGINS,
  installInboxDomShims,
  makeSettledThread,
  makeSidebarProjects,
  makeSidebarThread,
} from "./helpers.ts";

const { document } = installInboxDomShims();
/** Runs what the list's one title observer does after a layout. */
let resize: (elements: readonly Element[]) => void = () => {};
globalThis.ResizeObserver = class {
  constructor(callback: ResizeObserverCallback) {
    const previous = resize;
    resize = (elements) => {
      previous(elements);
      callback(
        elements.map((target) => ({ target }) as ResizeObserverEntry),
        this,
      );
    };
  }
  observe() {}
  unobserve() {}
  disconnect() {}
};
const { act, cleanup, configure, fireEvent, waitFor } = await import("@testing-library/react");
const { installTestPluginRuntime, loadPluginApp, renderSlot } =
  await import("@get-bb/plugin-sdk/testing/app");
installTestPluginRuntime();
const { disposeCaptainAvailability } = await import("../hooks/use-captain.ts");
const app = await loadPluginApp(() => import("../app.tsx"));
const inbox = app.threadLists[0]!;
const header = app.threadHeaderTitles[0]!;

const captain = { projectId: "captains", originPluginId: "captain" } as const;
const far = { id: "other", name: "Other", experimental_icon: "machine:unknown" };

/** One row of each kind, by the row component that draws it. */
const CARDS: Record<string, Partial<PluginSidebarThread>> = {
  captain,
  crew: { parentThreadId: "thr_captain" },
  shelved: captain,
  pinned: { isPinned: true },
  next: {},
  unread: { isUnread: true },
  far: { host: far as PluginSidebarThread["host"] },
  child: { parentThreadId: "thr_next" },
  waiting: { indicator: "runtime" },
};

function threadsTitled(title: string): PluginSidebarThread[] {
  const named = { title, displayTitle: title };
  return [
    ...Object.entries(CARDS).map(([id, more]) =>
      makeSidebarThread(`thr_${id}`, { ...more, ...named }),
    ),
    makeSidebarThread("thr_snoozed", named),
    makeSettledThread("thr_settled", named),
  ];
}

async function drawList(title: string, phone = false): Promise<HTMLElement> {
  const { container } = renderSlot(
    inbox,
    {
      activeThreadId: "thr_next",
      activeProjectId: null,
      isCompactViewport: phone,
      onNavigate() {},
      experimental_scrollElement: document.body,
    },
    {
      pluginId: "gtd-sidebar",
      settings: { groupThreadsByProject: false },
      realtimeConnectionState: "connected",
      sidebarThreads: {
        status: "ready",
        threads: threadsTitled(title),
        projects: makeSidebarProjects([
          { id: "one", name: "One" },
          { id: "captains", name: "Captains" },
        ]),
        sections: [],
        experimental_archived: {
          status: "ready",
          hasNextPage: false,
          isFetchingNextPage: false,
          isFetchNextPageError: false,
          fetchNextPage: async () => {},
        },
      },
      rpc: {
        listLifecycle: () => ({
          rows: [
            {
              threadId: "thr_snoozed",
              snoozedAt: Date.now(),
              snoozedUntil: Date.now() + 3_600_000,
            },
          ],
        }),
        listExpandedThreads: () => ({ threadIds: ["thr_captain", "thr_next"] }),
        listAutomationThreads: () => ({ threadIds: [] }),
        listAutoSettle: () => ({ overrides: {} }),
        listBlocked: () => ({ marks: [] }),
        listGroups: () => ({ groups: [] }),
        captains: () => ({ ids: ["thr_captain", "thr_shelved"] }),
        hiddenCaptains: () => ({ ids: ["thr_shelved"] }),
        needsYou: () => ({ thr_captain: 2, thr_shelved: 0 }),
      },
      sdk: {
        subscribe: () => () => {},
        threads: { list: () => Promise.resolve([]), queue: EMPTY_QUEUE },
        hosts: { list: async () => [] },
        plugins: { list: async () => ({ plugins: CAPTAIN_RUNNING_PLUGINS }) },
        system: { config: () => ({ primaryHostId: "local" }) },
      },
    } as never,
  );
  await waitFor(() => assert.ok(container.querySelector("[data-gtd-shelved-group]") !== null));
  const folded = '[aria-expanded="false"]:is(.gtd-shelf-toggle, .gtd-project-group-toggle)';
  let toggle: HTMLElement | null;
  while ((toggle = container.querySelector<HTMLElement>(folded))) fireEvent.click(toggle);
  await waitFor(() => assert.ok(rowOf(container, "settled") !== null, "Settled did not open"));
  await act(async () => {});
  return container;
}

const rowOf = (container: Element, id: string) =>
  container.querySelector<HTMLElement>(`[data-gtd-row="thr_${id}"]`);
const linkOf = (row: Element) => row.querySelector<HTMLElement>("a[data-sidebar-thread-id]")!;
const labelOf = (row: Element) => row.querySelector<HTMLElement>(".gtd-fading-text")!;
const chipOf = (row: Element) => row.querySelector<HTMLElement>('[data-slot="scope-chip"]');

function setWidths(element: Element, scrollWidth: number, clientWidth: number) {
  Object.defineProperties(element, {
    scrollWidth: { configurable: true, value: scrollWidth },
    clientWidth: { configurable: true, value: clientWidth },
  });
}

beforeEach(() => {
  localStorage.clear();
  configure({ reactStrictMode: false });
});
afterEach(() => {
  cleanup();
  disposeCaptainAvailability();
});

describe("a row's title", () => {
  it("shows the whole title as the tooltip when its scope or its text is cut", async () => {
    const title = "[Billing] Retry the webhook";
    const row = rowOf(await drawList(title), "waiting")!;
    const label = labelOf(row);
    const scope = chipOf(row)!.querySelector('[data-slot="single-line"]')!;
    const tooltipAt = (scopeRoom: number, labelRoom: number) => {
      setWidths(scope, 100, scopeRoom);
      setWidths(label, 100, labelRoom);
      resize([label]);
      return [linkOf(row).getAttribute("title"), label.dataset.overflowing];
    };
    assert.deepEqual(tooltipAt(100, 100), [null, "false"]);
    assert.deepEqual(tooltipAt(100, 50), [title, "true"]);
    assert.deepEqual(tooltipAt(50, 100), [title, "false"]);
    assert.deepEqual(tooltipAt(100, 100), [null, "false"]);
  });
});

describe("the open thread's title", () => {
  const drawHeader = (title: string, run = vi.fn(() => Promise.resolve())) => {
    const thread = { id: "thr_a", title, titleFallback: null };
    const slot = renderSlot(
      header,
      { threadId: "thr_a", projectId: "one", environment: null } as never,
      {
        pluginId: "gtd-sidebar",
        threads: { thr_a: { status: "ready", thread } },
        threadActions: () => [
          { key: "bb--core/rename", pluginId: "bb--core", group: "", action: { run } },
          { key: "bb--core/archive", pluginId: "bb--core", group: "", action: {} },
        ],
      } as never,
    );
    return { title: slot.container.querySelector<HTMLElement>("[title]")!, run };
  };

  it("asks bb to rename on a double-click, with or without a scope", () => {
    for (const text of ["[Billing] Retry the webhook", "Retry the webhook"]) {
      const { title, run } = drawHeader(text);
      fireEvent.click(title);
      assert.equal(run.mock.calls.length, 0);
      fireEvent.doubleClick(title);
      assert.equal(run.mock.calls.length, 1);
      cleanup();
    }
  });
});

createRequire(import.meta.url);

describe("the chip on a laid-out row", () => {
  let browser: Browser;
  let desktopPage: Page;
  beforeAll(async () => {
    browser = await chromium.launch();
    desktopPage = await browser.newPage({
      viewport: { width: 1440, height: 2400 },
      deviceScaleFactor: 2,
    });
    await browser.newPage({
      viewport: { width: 390, height: 2400 },
      hasTouch: true,
      isMobile: true,
      deviceScaleFactor: 2,
    });
  });
  afterAll(() => browser?.close());

  it("cuts the longest blocked reason to the menu's width, with all of it in the tooltip", async () => {
    const reason = "A long wait ".repeat(20).slice(0, BLOCKED_REASON_MAX);
    const slot = renderSlot(
      inbox,
      {
        activeThreadId: null,
        activeProjectId: null,
        isCompactViewport: false,
        onNavigate() {},
        experimental_scrollElement: document.body,
      },
      {
        pluginId: "gtd-sidebar",
        settings: {},
        realtimeConnectionState: "connected",
        sidebarThreads: {
          status: "ready",
          threads: [makeSidebarThread("thr_blocked")],
          projects: makeSidebarProjects(),
          sections: [],
          experimental_archived: {
            status: "ready",
            hasNextPage: false,
            isFetchingNextPage: false,
            isFetchNextPageError: false,
            fetchNextPage: async () => {},
          },
        },
        rpc: {
          listLifecycle: () => ({ rows: [] }),
          listExpandedThreads: () => ({ threadIds: [] }),
          listAutomationThreads: () => ({ threadIds: [] }),
          listAutoSettle: () => ({ overrides: {} }),
          listBlocked: () => ({ marks: [{ threadId: "thr_blocked", reason, markedAt: 1_000 }] }),
          listGroups: () => ({ groups: [] }),
          captains: () => ({ ids: [] }),
          hiddenCaptains: () => ({ ids: [] }),
          needsYou: () => ({}),
        },
        sdk: {
          subscribe: () => () => {},
          threads: { list: async () => [], queue: EMPTY_QUEUE },
          hosts: { list: async () => [] },
          plugins: { list: async () => ({ plugins: CAPTAIN_RUNNING_PLUGINS }) },
          system: { config: async () => ({ primaryHostId: "local" }) },
        },
      } as never,
    );
    await waitFor(() => assert.ok(document.querySelector('[data-gtd-row="thr_blocked"]') !== null));
    fireEvent.contextMenu(document.querySelector('[data-gtd-row="thr_blocked"] a')!, {
      clientX: 5,
      clientY: 5,
    });
    const menuEl = await waitFor(() => {
      const el = document.querySelector('[role="menu"]');
      assert.ok(el !== null);
      return el;
    });
    const menu = menuEl.parentElement!.outerHTML;
    slot.unmount();
    const theme = readFileSync(
      new URL("../../monokai/themes/bb-monokai.css", import.meta.url),
      "utf8",
    );
    const menuCss = await pageCss(menu);
    await desktopPage.setViewportSize({ width: 1440, height: 900 });
    await desktopPage.setContent(
      `<html class="dark"><style>${menuCss}\n${theme}</style><body>${menu}</body></html>`,
    );
    const drawn = await desktopPage.evaluate(() => {
      const line = document.querySelector<HTMLElement>("[title]")!;
      return {
        menu: document.querySelector("[role=menu]")!.getBoundingClientRect().width,
        cut: line.scrollWidth > line.clientWidth,
        ellipsis: getComputedStyle(line).textOverflow,
        tooltip: line.title,
      };
    });
    assert.deepEqual(drawn, {
      menu: 288,
      cut: true,
      ellipsis: "ellipsis",
      tooltip: reason.trim(),
    });
  });
});
