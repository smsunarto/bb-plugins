// A title's leading [Scope] as a chip: which rows draw it, what still says the
// whole title, and, in Chromium, that the chip moves nothing else on the row.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterAll, afterEach, beforeAll, beforeEach, describe, it, vi } from "vite-plus/test";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { pageCss } from "@bb-plugins/testing/page-css";
import { chromium, type Browser, type Page } from "playwright-core";
import { compile } from "tailwindcss";
import { BLOCKED_REASON_MAX } from "../lib/blocked-line.ts";
import { mountPhoneDrawerStyle } from "../lib/phone-drawer-style.ts";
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

const LONG_SCOPE = "Customer Onboarding Platform X"; // 30 characters
const LONG_REST = "Fix the stale review count after a reconnect on every page";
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
const SLIM = ["snoozed", "settled"];
const KINDS = [...Object.keys(CARDS), ...SLIM];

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
  it("draws its [Scope] as a chip on every kind of row, and names the whole title", async () => {
    const title = "[Billing] Retry the webhook";
    const list = await drawList(title);
    for (const kind of KINDS) {
      const row = rowOf(list, kind)!;
      assert.equal(chipOf(row)?.querySelector('[data-slot="single-line"]')?.textContent, "Billing");
      assert.equal(labelOf(row).textContent, "Retry the webhook", kind);
      assert.equal(linkOf(row).getAttribute("aria-label"), title, kind);
    }
    assert.ok(rowOf(list, "next")!.querySelector(`[aria-label="Collapse children of ${title}"]`));
  });

  it("leaves a title with a bracket elsewhere as plain text", async () => {
    const list = await drawList("Fix array[0]");
    for (const kind of KINDS) {
      const row = rowOf(list, kind)!;
      assert.ok(chipOf(row) === null, kind);
      assert.equal(labelOf(row).textContent, "Fix array[0]", kind);
    }
  });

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

  it("shows the scope as a chip and keeps the brackets in its text and tooltip", () => {
    const { title } = drawHeader("[Billing] Retry the webhook");
    assert.ok(chipOf(title) !== null);
    assert.equal(title.textContent, "[Billing] Retry the webhook");
    assert.equal(title.title, "[Billing] Retry the webhook");
    cleanup();
    const plain = drawHeader("Fix array[0]").title;
    assert.ok(chipOf(plain) === null);
    assert.equal(plain.textContent, "Fix array[0]");
  });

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

  it("shimmers until the thread is known", () => {
    const { container } = renderSlot(
      header,
      { threadId: "thr_a", projectId: "one", environment: null } as never,
      {
        pluginId: "gtd-sidebar",
        threads: { thr_a: { status: "loading", thread: null } },
      } as never,
    );
    assert.ok(container.querySelector(".animate-pulse") !== null);
    assert.equal(container.textContent, "");
  });
});

const { resolve } = createRequire(import.meta.url);
const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const css = `${read("../../../packages/ui/src/controls.css")}\n${read("../app.css")}`;
const tailwind = await compile(
  '@import "tailwindcss/theme"; @import "tailwindcss/preflight"; @import "tailwindcss/utilities";',
  {
    loadStylesheet: async (id, base) => {
      const path = resolve(`${id}.css`);
      return { path, base, content: readFileSync(path, "utf8") };
    },
  },
);

describe("the chip on a laid-out row", () => {
  let browser: Browser;
  let desktopPage: Page;
  let phonePage: Page;
  beforeAll(async () => {
    browser = await chromium.launch();
    desktopPage = await browser.newPage({
      viewport: { width: 1440, height: 2400 },
      deviceScaleFactor: 2,
    });
    phonePage = await browser.newPage({
      viewport: { width: 390, height: 2400 },
      hasTouch: true,
      isMobile: true,
      deviceScaleFactor: 2,
    });
  });
  afterAll(() => browser?.close());

  async function measure(title: string, phone: boolean, width: number) {
    const html = (await drawList(title, phone)).innerHTML;
    cleanup();
    const classes = [...html.matchAll(/class="([^"]*)"/g)].flatMap(([, names]) =>
      names!.replaceAll("&amp;", "&").split(/\s+/),
    );
    const page = phone ? phonePage : desktopPage;
    await page.setViewportSize({ width: phone ? 390 : 1440, height: 2400 });
    await page.setContent(
      `<style>${tailwind.build(classes)}\n${css}</style>
       <div style="width:${width}px;height:2400px;display:grid;grid-template:minmax(0,1fr)/minmax(0,1fr)">${html}</div>`,
    );
    return await page.evaluate(() => {
      const round = (value: number) => Math.round(value * 10) / 10;
      const box = (element: Element | null) => {
        if (element === null) return null;
        const { left, top, width, height } = element.getBoundingClientRect();
        return { left, top, width, height, right: left + width };
      };
      return Object.fromEntries(
        Array.from(document.querySelectorAll("[data-gtd-row]"), (row) => {
          const label = row.querySelector<HTMLElement>(".gtd-fading-text")!;
          const chip = row.querySelector('[data-slot="scope-chip"]');
          const scope = chip?.querySelector('[data-slot="single-line"]');
          // A zero-size inline box stands on the text's baseline.
          const baselineOf = (element: Element) => {
            const mark = document.createElement("span");
            mark.style.display = "inline-block";
            element.prepend(mark);
            const { bottom } = mark.getBoundingClientRect();
            mark.remove();
            return bottom;
          };
          const baseline = baselineOf(label);
          const middle = (element: Element) => box(element)!.top + box(element)!.height / 2;
          const at = (selector: string) => box(row.querySelector(selector));
          // How far the chip stands clear of the nearest edge that would cut it.
          const chipClearance = () => {
            let room = Infinity;
            if (!chip) return room;
            for (let el = chip.parentElement; el; el = el.parentElement) {
              if (getComputedStyle(el).overflowY === "visible") continue;
              const [inner, clip] = [chip.getBoundingClientRect(), el.getBoundingClientRect()];
              room = Math.min(room, inner.top - clip.top, clip.bottom - inner.bottom);
            }
            return room;
          };
          return [
            row.getAttribute("data-gtd-row")!.replace("thr_", ""),
            {
              // What the chip must leave where it was.
              fixed: {
                row: [box(row)!.top, box(row)!.height].map(round),
                baseline: round(baseline),
                start: round(box(chip ?? label)!.left),
                end: round(box(label)!.right),
                chevron: at("button.gtd-disclosure svg"),
                globe: at(".gtd-host-lead svg"),
                status: at(".gtd-status-slot"),
              },
              text: box(label)!,
              textCut: label.scrollWidth > label.clientWidth,
              chip: box(chip),
              chipClearance: chipClearance(),
              // The scope's box is trimmed to its capitals.
              scopeOffCentre: scope ? round(middle(scope) - middle(chip!)) : null,
              scopeRise: scope ? round(baseline - baselineOf(scope)) : null,
              scopeCut: scope ? scope.scrollWidth > scope.clientWidth : false,
            },
          ];
        }),
      );
    });
  }

  // Beside the rail, bb's narrowest sidebar (240px) leaves the list 181px.
  it.each([
    ["the narrowest desktop sidebar", false, 181],
    ["a 390px phone", true, 390],
  ] as const)(
    "moves nothing, and leaves a long title room beside a long scope on %s",
    async (_name, phone, width) => {
      const plain = await measure(LONG_REST, phone, width);
      const long = await measure(`[${LONG_SCOPE}] ${LONG_REST}`, phone, width);
      const short = await measure(`[UI] ${LONG_REST}`, phone, width);
      assert.deepEqual(new Set(Object.keys(plain)), new Set(KINDS));
      for (const kind of KINDS) {
        const row = long[kind]!;
        assert.equal(plain[kind]!.textCut, true, `${kind}'s plain title does not fade`);
        assert.deepEqual(row.fixed, plain[kind]!.fixed, kind);
        assert.deepEqual(short[kind]!.fixed, plain[kind]!.fixed, kind);
        assert.equal(row.chip!.height, 16, kind);
        assert.ok(row.chipClearance >= 0, `${kind}'s chip is cut by ${-row.chipClearance}px`);
        assert.ok(Math.abs(row.scopeOffCentre!) <= 0.1, kind);
        // Half of what the title's capitals stand taller than the chip's.
        assert.equal(row.scopeRise, 1, kind);
        assert.equal(row.scopeCut, true, kind);
        assert.equal(short[kind]!.scopeCut, false, kind);
        const room = row.text.right - row.chip!.left;
        assert.ok(room > 55, `${kind} has ${room}px for its title`);
        assert.ok(row.chip!.width <= room * 0.55 + 0.5, `${kind}'s chip takes too much`);
        assert.ok(row.text.width >= room * 0.45 - 7, `${kind}'s title keeps ${row.text.width}px`);
      }
    },
    30_000,
  );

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

  describe("phone drawer top reserve row", () => {
    const controller = new AbortController();
    mountPhoneDrawerStyle(document, controller.signal);
    const drawerCss = document.querySelector("[data-gtd-phone-drawer-style]")!.textContent!;
    controller.abort();
    const OWN = '<div data-sidebar-header-slot><div data-bb-plugin="gtd-sidebar"></div></div>';
    const drawer = ({ rail, own }: { rail: boolean; own: boolean }) => `
      <style>${drawerCss}
        [data-testid$="sidebar-top-reserve-row"] { display: flex; height: 48px; }
        button { height: 32px; }
      </style>
      <div data-sidebar="panel" data-vaul-drawer-direction="left">
        <div data-testid="${own ? "app" : "plugin"}-sidebar-top-reserve-row">${own ? OWN : ""}
          <div><button aria-label="Go back"></button><button aria-label="Go forward"></button></div>
        </div>
        <div data-sidebar-navigation-placement="rail">
          ${rail ? '<div><div data-bb-plugin="gtd-sidebar"><nav data-testid="app-nav-rail"></nav></div></div>' : ""}
        </div>
        <div data-testid="nav-rail-sidebar-body">List</div>
      </div>`;

    async function listTop(html: string, touch: boolean): Promise<number> {
      const page = touch ? phonePage : desktopPage;
      await page.setViewportSize({ width: 390, height: 800 });
      await page.setContent(
        `<!doctype html><meta name="viewport" content="width=device-width"><style>body { margin: 0; }</style>${html}`,
      );
      return (await page.getByTestId("nav-rail-sidebar-body").boundingBox())!.y;
    }

    it("starts another plugin's list where the thread list starts, and keeps bb's top row without rail or touch", async () => {
      const own = await listTop(drawer({ rail: true, own: true }), true);
      assert.equal(own, 0);
      assert.equal(await listTop(drawer({ rail: true, own: false }), true), own);
      assert.equal(await listTop(drawer({ rail: false, own: false }), true), 48);
      assert.equal(await listTop(drawer({ rail: true, own: false }), false), 48);
    });
  });
});
