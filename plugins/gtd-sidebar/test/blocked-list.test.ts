// Where the list draws a thread that marked itself blocked, and how it says why.
// What makes and ends a mark is in blocked.test.ts; the shelf rules are in inbox.test.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, it } from "bun:test";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { chromium } from "playwright-core";
import { compile } from "tailwindcss";
import { BLOCKED_REASON_MAX, type BlockedMark } from "../lib/blocked-line.ts";
import {
  CAPTAIN_RUNNING_PLUGINS,
  installInboxDomShims,
  makeSidebarProjects,
  deferred,
  makeSidebarThread as thread,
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
const { act, cleanup, fireEvent, screen, waitFor, within } = await import("@testing-library/react");
const { installTestPluginRuntime, loadPluginApp, renderSlot } =
  await import("@get-bb/plugin-sdk/testing/app");
installTestPluginRuntime();
const { disposeCaptainAvailability } = await import("../hooks/use-captain.ts");
const { toast } = await import("sonner");
const app = await loadPluginApp(() => import("../app.tsx"));
const inbox = app.threadLists[0]!;

const REASON = "The security review of #412, which Ops picks up on Monday";
/** What the plugin's database holds. */
let stored: BlockedMark[] = [];
/** What the next `clearBlocked` waits for; a rejection is a write that failed. */
let clearing: Promise<void> = Promise.resolve();
/** The user's groups. */
let groups: ReturnType<typeof groupOf>[] = [];
const groupOf = (...threadIds: string[]) => ({
  id: "group",
  name: "Group",
  icon: "Layers",
  threadIds,
  createdAt: 1,
  updatedAt: 1,
});
const toastError = toast.error;
let errors: unknown[] = [];
const blockedOn = (threadId: string, reason = REASON, markedAt = 1_000): BlockedMark => ({
  threadId,
  reason,
  markedAt,
});
const rpc = {
  listLifecycle: () => ({ rows: [] }),
  listExpandedThreads: () => ({ threadIds: ["parent", "root"] }),
  listAutomationThreads: () => ({ threadIds: [] }),
  listAutoSettle: () => ({ overrides: {} }),
  listBlocked: () => ({ marks: stored }),
  clearBlocked: async ({ threadId }: { threadId: string }) => {
    await clearing;
    stored = stored.filter((mark) => mark.threadId !== threadId);
    return { marks: stored };
  },
  listGroups: () => ({ groups }),
  captains: () => ({ ids: ["cap"] }),
  hiddenCaptains: () => ({ ids: [] }),
  needsYou: () => ({}),
};

beforeEach(() => {
  stored = [];
  clearing = Promise.resolve();
  groups = [];
  errors = [];
  toast.error = (message) => errors.push(message);
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  disposeCaptainAvailability();
  toast.error = toastError;
});

async function draw(threads: readonly PluginSidebarThread[], phone = false) {
  const slot = renderSlot(
    inbox,
    {
      activeThreadId: null,
      activeProjectId: null,
      isCompactViewport: phone,
      onNavigate() {},
      experimental_scrollElement: document.body,
    },
    {
      pluginId: "gtd-sidebar",
      settings: {},
      realtimeConnectionState: "connected",
      sidebarThreads: {
        status: "ready",
        threads,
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
      rpc,
      sdk: {
        subscribe: () => () => {},
        threads: { list: async () => [] },
        hosts: { list: async () => [] },
        plugins: { list: async () => ({ plugins: CAPTAIN_RUNNING_PLUGINS }) },
        system: { config: async () => ({ primaryHostId: "local" }) },
      },
    } as never,
  );
  await waitFor(() => assert.ok(row(threads[0]!.id) !== null, "no thread row was drawn"));
  return slot;
}

const row = (id: string) => document.querySelector(`[data-gtd-row="${id}"]`);
const link = (id: string) => row(id)!.querySelector("a")!;
/** Each section above Archived, which is always there, and its rows. */
const sections = () =>
  screen
    .getAllByRole("region")
    .map((region) => [
      region.getAttribute("aria-label") ??
        document.getElementById(region.getAttribute("aria-labelledby") ?? "")?.textContent,
      [...region.querySelectorAll("[data-gtd-row]")].map((r) => r.getAttribute("data-gtd-row")),
    ])
    .slice(0, -1);
const hasMark = (id: string) => row(id)!.querySelector('[data-icon="Blocked"]') !== null;
/** What a screen reader says after the row's name. */
const described = (id: string) =>
  link(id)
    .getAttribute("aria-describedby")!
    .split(" ")
    .map((part) => document.getElementById(part)?.textContent)
    .filter(Boolean)
    .join(" ");
const openMenu = async (id: string) => {
  fireEvent.contextMenu(link(id), { clientX: 5, clientY: 5 });
  return screen.findByRole("menu");
};

describe("the Blocked section", () => {
  it("is not there with nobody in it", async () => {
    await draw([thread("a")]);
    assert.deepEqual(sections(), [["Next Action", ["a"]]]);
    assert.ok(!document.body.textContent!.includes("Blocked"));
  });

  it("stands above Next Action, newest first, and folds", async () => {
    stored = [blockedOn("b", REASON, 3_000), blockedOn("c", "The deploy", 2_000)];
    await draw([
      thread("a"),
      thread("b"),
      thread("c"),
      thread("w", { indicator: "runtime", runtimeStatus: "active" }),
    ]);
    assert.deepEqual(sections(), [
      ["Blocked", ["b", "c"]],
      ["Next Action", ["a"]],
      ["Waiting", ["w"]],
    ]);
    fireEvent.click(screen.getByRole("button", { name: /^Blocked/ }));
    await waitFor(() => assert.ok(row("b") === null));
    assert.ok(row("a") !== null);
    assert.equal(
      screen.getByRole("button", { name: /^Blocked/ }).getAttribute("aria-expanded"),
      "false",
    );
  });

  it("leaves blocked threads out of what comes next", async () => {
    stored = [blockedOn("a"), blockedOn("child")];
    await draw([thread("a"), thread("parent"), thread("child", { parentThreadId: "parent" })]);
    assert.deepEqual(sections(), [
      ["Blocked", ["a"]],
      ["Next Action", ["parent", "child"]],
    ]);
    assert.equal(window.__bbGtdSidebarNextAction?.(), "parent");
    assert.equal(window.__bbGtdSidebarNextAction?.("parent"), null);
  });

  it("takes and returns a thread as its mark changes, with no reload", async () => {
    const slot = await draw([thread("a"), thread("b")]);
    stored = [blockedOn("a")];
    await act(() => slot.behavior.experimental_invalidateRpc(["blocked"]));
    await waitFor(() =>
      assert.deepEqual(sections(), [
        ["Blocked", ["a"]],
        ["Next Action", ["b"]],
      ]),
    );
    stored = [];
    await act(() => slot.behavior.experimental_invalidateRpc(["blocked"]));
    await waitFor(() => assert.ok(screen.queryByRole("region", { name: "Blocked" }) === null));
    assert.ok(row("a") !== null);
  });
});

describe("a blocked row", () => {
  for (const phone of [false, true]) {
    it(`has the mark, and says why to a screen reader${phone ? ", on a phone" : ""}`, async () => {
      stored = [blockedOn("a", "**A** <b>review</b>")];
      await draw([thread("a"), thread("b")], phone);
      assert.deepEqual([hasMark("a"), hasMark("b")], [true, false]);
      assert.match(described("a"), /Blocked: \*\*A\*\* <b>review<\/b>$/);
      assert.doesNotMatch(described("b"), /Blocked/);
      assert.ok(row("a")!.querySelector("strong, b") === null);
    });
  }

  it("says why in its tooltip, under a title that is cut", async () => {
    stored = [blockedOn("a")];
    await draw([thread("a", { title: "Ship the login page" }), thread("b")]);
    const text = (id: string) => row(id)!.querySelector(".gtd-fading-text")!;
    act(() => resize([text("a"), text("b")]));
    assert.equal(link("a").title, `Blocked: ${REASON}`);
    assert.ok(!link("b").hasAttribute("title"));
    Object.defineProperty(text("a"), "scrollWidth", { value: 900 });
    act(() => resize([text("a")]));
    assert.equal(link("a").title, `Ship the login page\nBlocked: ${REASON}`);
  });

  it("keeps a pinned thread and a Captain where they are, marked", async () => {
    stored = ["pin", "cap", "child"].map((id) => blockedOn(id));
    await draw([
      thread("pin", { isPinned: true }),
      thread("cap", { projectId: "two", originPluginId: "captain" }),
      thread("parent"),
      thread("child", { parentThreadId: "parent" }),
    ]);
    await waitFor(() =>
      assert.deepEqual(sections(), [
        ["Pinned", ["pin"]],
        ["Captains", ["cap"]],
        ["Next Action", ["parent", "child"]],
      ]),
    );
    assert.deepEqual(["pin", "cap", "child", "parent"].map(hasMark), [true, true, true, false]);
  });

  it("shows live work, a question or a failed turn over the mark", async () => {
    stored = ["works", "asks", "failed", "a"].map((id) => blockedOn(id));
    await draw([
      thread("a"),
      thread("works", { indicator: "runtime", runtimeStatus: "active" }),
      thread("asks", { hasPendingInteraction: true, indicator: "waiting-for-input" }),
      thread("failed", { indicator: "unread-error", isUnread: true }),
    ]);
    assert.deepEqual(["a", "works", "asks", "failed"].map(hasMark), [true, false, false, false]);
  });
});

describe("Not blocked", () => {
  const notBlocked = async (id: string) =>
    fireEvent.click(within(await openMenu(id)).getByRole("menuitem", { name: /Not blocked/ }));

  it("is in a blocked thread's menu only, with the reason, and moves it at once", async () => {
    stored = [blockedOn("a")];
    await draw([thread("a"), thread("b")]);
    const other = await openMenu("b");
    assert.ok(within(other).queryByRole("menuitem", { name: /Not blocked/ }) === null);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => assert.ok(screen.queryByRole("menu") === null));
    const item = within(await openMenu("a")).getByRole("menuitem", { name: /Not blocked/ });
    assert.ok(within(item).getByTitle(REASON));
    fireEvent.click(item);
    await waitFor(() => assert.deepEqual(sections().length, 1));
    assert.equal(sections()[0]![0], "Next Action");
    assert.deepEqual(stored, []);
    assert.ok(!hasMark("a"));
  });

  it("cuts the longest reason to the menu's width, with all of it in the tooltip", async () => {
    const reason = "A long wait ".repeat(20).slice(0, BLOCKED_REASON_MAX);
    stored = [blockedOn("a", reason)];
    await draw([thread("a")]);
    const menu = (await openMenu("a")).outerHTML;
    const { resolve } = createRequire(import.meta.url);
    const tailwind = await compile(
      '@import "tailwindcss/theme"; @import "tailwindcss/preflight"; @import "tailwindcss/utilities";',
      {
        loadStylesheet: async (id, base) => {
          const path = resolve(`${id}.css`);
          return { path, base, content: readFileSync(path, "utf8") };
        },
      },
    );
    const classes = [...menu.matchAll(/class="([^"]*)"/g)].flatMap(([, names]) =>
      names!.replaceAll("&amp;", "&").split(/\s+/),
    );
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await page.setContent(
        `<style>${tailwind.build(classes)}</style><div style="width:max-content">${menu}</div>`,
      );
      const drawn = await page.evaluate(() => {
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
    } finally {
      await browser.close();
    }
  });

  it("puts the thread back when the write fails", async () => {
    stored = [blockedOn("a")];
    const write = deferred();
    clearing = write.promise;
    await draw([thread("a"), thread("b")]);
    await notBlocked("a");
    await waitFor(() =>
      assert.deepEqual(
        sections().map(([name]) => name),
        ["Next Action"],
      ),
    );
    assert.ok(!hasMark("a"));
    assert.deepEqual(errors, []);
    await act(async () => write.reject(new Error("The write failed.")));
    await waitFor(() =>
      assert.deepEqual(sections(), [
        ["Blocked", ["a"]],
        ["Next Action", ["b"]],
      ]),
    );
    assert.ok(hasMark("a"));
    assert.deepEqual(errors, ["The write failed."]);
  });

  /** The row that has the focus once the menu has closed and the mark is gone. */
  const focusedAfter = async (id: string) => {
    // As after a right-click in Safari, which focuses no link: Radix then has nothing to return to.
    act(() => (document.activeElement as HTMLElement).blur());
    await notBlocked(id);
    await waitFor(() => assert.ok(!hasMark(id)));
    await waitFor(() => assert.notEqual(document.activeElement?.tagName, "BODY"));
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    return document.activeElement!.getAttribute("data-sidebar-thread-id");
  };

  it("hands the focus to the next row when the thread leaves Blocked", async () => {
    stored = [blockedOn("a", REASON, 3_000), blockedOn("b", REASON, 2_000)];
    await draw([thread("a"), thread("b"), thread("c")]);
    assert.equal(await focusedAfter("a"), "b");
  });

  it("gives the focus back to a row that stays where it is", async () => {
    groups = [groupOf("member", "mate")];
    const ids = ["pin", "cap", "child", "under", "member"];
    stored = [...ids, "root"].map((id) => blockedOn(id));
    await draw([
      thread("pin", { isPinned: true }),
      thread("cap", { projectId: "two", originPluginId: "captain" }),
      thread("parent"),
      thread("child", { parentThreadId: "parent" }),
      thread("root"),
      thread("under", { parentThreadId: "root" }),
      thread("member"),
      thread("mate"),
      thread("other"),
    ]);
    await waitFor(() => assert.ok(ids.every((id) => row(id) !== null && hasMark(id))));
    for (const id of ids) assert.equal(await focusedAfter(id), id);
  });

  it("keeps the focus on a row whose whole group leaves Blocked with it", async () => {
    groups = [groupOf("a", "b")];
    stored = [blockedOn("a", REASON, 3_000), blockedOn("b", REASON, 2_000)];
    await draw([thread("a"), thread("b"), thread("c")]);
    await waitFor(() => assert.deepEqual(sections()[0], ["Blocked", ["a", "b"]]));
    assert.equal(await focusedAfter("a"), "a");
  });
});

describe("a thread's details", () => {
  const cardRow = app.threadContextCardRows.find(({ id }) => id === "blocked")!;
  const infoRow = app.threadInfoRows.find(({ id }) => id === "blocked")!;
  for (const [name, slot] of [
    ["context card", cardRow],
    ["Info tab", infoRow],
  ] as const) {
    it(`say why in the ${name}, and nothing for a thread that is not blocked`, async () => {
      stored = [blockedOn("a", "<b>A review</b>")];
      const at = (threadId: string) =>
        renderSlot(slot as never, { threadId } as never, { rpc, pluginId: "gtd-sidebar" } as never);
      const blocked = at("a");
      await waitFor(() => assert.ok(blocked.container.textContent!.includes("<b>A review</b>")));
      const free = at("b");
      await act(async () => {});
      assert.equal(free.container.textContent, "");
    });
  }

  it("start each row with the mark, drawn by bb as the rows beside it", async () => {
    stored = [blockedOn("a")];
    for (const row of [infoRow, cardRow]) {
      const slot = renderSlot(
        row as never,
        { threadId: "a" } as never,
        { rpc, pluginId: "gtd-sidebar" } as never,
      );
      await waitFor(() => assert.ok(slot.container.textContent!.includes(REASON)));
      const icon = slot.container.querySelector("[data-icon]")!.getAttribute("data-icon");
      assert.ok(app.icons.some(({ name }) => name === icon));
    }
  });

  it("claim nothing until the marks are known", async () => {
    const slot = renderSlot(
      cardRow as never,
      { threadId: "a" } as never,
      { rpc: { listBlocked: () => new Promise(() => {}) }, pluginId: "gtd-sidebar" } as never,
    );
    await act(async () => {});
    assert.equal(slot.container.textContent, "");
  });
});
