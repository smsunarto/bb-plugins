import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, spyOn } from "bun:test";
import type { ExperimentalSidebarNavigationItem } from "@get-bb/plugin-sdk/app";
import { installReactDom, makeNavItem as item, setWindowMatchMedia } from "./helpers.ts";

installReactDom();
const { act, cleanup, fireEvent, waitFor } = await import("@testing-library/react");
const { installTestPluginRuntime, loadPluginApp, mountPluginContentScripts, renderSlot } =
  await import("@get-bb/plugin-sdk/testing/app");
installTestPluginRuntime();
const { CapyNavigation, NEW_CAPTAIN_NAV_ITEM_ID } =
  await import("../components/nav/capy-navigation.tsx");
const { forgetSidebarActions, publishSidebarActions } =
  await import("../lib/sidebar-actions-bridge.ts");
const { disposeCaptainAvailability } = await import("../hooks/use-captain.ts");

const SEARCH = "__bb__/search-threads";
const originalMatchMedia = window.matchMedia;

/** bb's order: Search sits between New thread and Plugins. */
function items(
  search: Partial<ExperimentalSidebarNavigationItem> = {},
  plugins: Partial<ExperimentalSidebarNavigationItem> = {},
) {
  return [
    item("__bb__/new-thread", "New thread", { kind: "new-thread" }, "new-thread"),
    item(SEARCH, "Search threads", { kind: "search-threads" }, "search", search),
    item("__bb__/extensions", "Plugins", { kind: "open-extensions" }, "extensions", plugins),
  ];
}

const setMedia = setWindowMatchMedia;

function mount(
  list = items(),
  options: {
    isShortcutModifierHeld?: boolean;
    activeItemId?: string | null;
    plugins?: readonly { id: string; enabled: boolean; status: string }[];
    listPlugins?: () => Promise<{
      plugins: readonly { id: string; enabled: boolean; status: string }[];
    }>;
    subscribe?: (args: { event: string; callback: (event: unknown) => void }) => () => void;
  } = {},
  isCompactViewport = false,
  coarsePointer = isCompactViewport,
): ReturnType<typeof renderSlot> {
  const { plugins, listPlugins, subscribe, ...sidebarNavigation } = options;
  setMedia((query) => coarsePointer && query === "(pointer: coarse)");
  return renderSlot(
    { component: CapyNavigation },
    { isCompactViewport, placement: "list", experimental_Original: () => null },
    {
      sidebarNavigation: { items: list, activeItemId: null, ...sidebarNavigation },
      sdk: {
        subscribe: (subscribe ?? (() => () => {})) as never,
        plugins: {
          list: (listPlugins ?? (async () => ({ plugins: plugins ?? [] }))) as never,
        },
      },
    },
  );
}

const rowIds = (slot: ReturnType<typeof mount>) =>
  [...slot.container.querySelectorAll("[data-sidebar-navigation-item]")].map((row) =>
    row.getAttribute("data-sidebar-navigation-item"),
  );

afterEach(() => {
  disposeCaptainAvailability();
  cleanup();
  window.matchMedia = originalMatchMedia;
});

describe("compact More sheets", () => {
  for (const placement of ["rail", "list"] as const) {
    it(placement + " exposes hidden destination status on the compact button", async () => {
      const { LinearRail } = await import("../components/nav/linear-rail.tsx");
      const { COMPACT_VIEWPORT_QUERY } = await import("@bb-plugins/ui/hooks/use-compact-viewport");
      setMedia((query) => query === COMPACT_VIEWPORT_QUERY);
      const slot = renderSlot(
        { component: placement === "rail" ? LinearRail : CapyNavigation },
        { isCompactViewport: true, placement, experimental_Original: () => null },
        {
          sdk: {
            subscribe: () => () => {},
            plugins: { list: (async () => ({ plugins: [] })) as never },
          },
          sidebarNavigation: {
            activeItemId: "__bb__/extensions",
            items: items(
              {},
              {
                isVisible: false,
                isLoading: true,
                badge: { label: "Update", tone: "warning" },
                shortcut: { label: "Ctrl P", ariaKeyShortcuts: "Control+P" },
              },
            ),
          },
        },
      );
      fireEvent.click(slot.getByRole("button", { name: "More, Plugins: Update" }));
      const entry = await slot.findByRole("menuitem", {
        name: "Plugins · Update · Ctrl P",
        busy: true,
      });
      assert.equal(entry.tagName, "BUTTON");
      if (placement === "rail") {
        assert.equal(entry.getAttribute("aria-current"), "page");
        assert.equal(entry.getAttribute("aria-keyshortcuts"), "Control+P");
      }
      fireEvent.click(entry);
      assert.deepEqual(slot.inspection.sidebarNavigationCalls, [
        { method: "activate", itemId: "__bb__/extensions", target: "current" },
      ]);
    });
  }
});

describe("CapyNavigation", () => {
  it("draws Search as a row, in the order bb gives it", () => {
    assert.deepEqual(rowIds(mount()), ["__bb__/new-thread", SEARCH, "__bb__/extensions"]);
  });

  it("opens search when its row is clicked", () => {
    const slot = mount();
    fireEvent.click(slot.getByRole("button", { name: "Search threads" }));
    assert.deepEqual(slot.inspection.sidebarNavigationCalls, [
      { method: "activate", itemId: SEARCH, target: "current" },
    ]);
  });

  it("announces all hidden badges and keeps the most urgent dot on More", () => {
    const slot = mount(
      items(
        { isVisible: false, badge: { label: "Failed", tone: "critical" } },
        { isVisible: false, badge: { label: "Update", tone: "warning" } },
      ),
    );
    const more = slot.getByRole("button", {
      name: "More, Search threads: Failed, Plugins: Update",
    });
    assert.ok(more.querySelector('[data-tone="critical"]'));
    fireEvent.keyDown(more, { key: "Enter" });
    assert.ok(slot.getByRole("menuitem", { name: "Search threads · Failed" }));
  });
  it("moves Search under More when navigation settings hide it, like any item", () => {
    const slot = mount(items({ isVisible: false }, { isVisible: false }));
    assert.deepEqual(rowIds(slot), ["__bb__/new-thread"]);
    fireEvent.keyDown(slot.getByRole("button", { name: "More" }), { key: "Enter" });
    const menu = slot.getAllByRole("menuitem").map((entry) => entry.textContent);
    assert.deepEqual(menu, ["Search threads", "Plugins", "Customize navigation…"]);
    fireEvent.click(slot.getByRole("menuitem", { name: "Search threads" }));
    assert.deepEqual(slot.inspection.sidebarNavigationCalls, [
      { method: "activate", itemId: SEARCH, target: "current" },
    ]);
  });

  it("draws no More row while every item is visible", () => {
    assert.equal(mount().queryByRole("button", { name: "More" }), null);
  });

  it("keeps More outside the phone rows' scroll region", () => {
    const slot = mount(items({}, { isVisible: false }), {}, true);
    const nav = slot.getByRole("navigation");
    const scroller = nav.querySelector("[data-gtd-nav-scroll]");
    assert.ok(scroller);
    assert.ok(scroller.querySelector(`[data-sidebar-navigation-item="${SEARCH}"]`));
    assert.equal(scroller.nextElementSibling, slot.getByRole("button", { name: "More" }));
  });

  it("leaves phone styling out of compact mouse navigation", () => {
    const slot = mount(items(), {}, true, false);
    const nav = slot.getByRole("navigation");
    assert.equal(nav.hasAttribute("data-gtd-phone-nav"), false);
  });

  it("starts phone navigation directly with the scrolling rows", () => {
    const slot = mount(items(), {}, true);
    const nav = slot.getByRole("navigation");
    assert.equal(nav.hasAttribute("data-gtd-phone-nav"), true);
    assert.equal(nav.firstElementChild?.hasAttribute("data-gtd-nav-scroll"), true);
    assert.equal(nav.children.length, 1);
  });

  it("shows Search's shortcut while the modifier is held", () => {
    const search = { shortcut: { label: "Ctrl K", ariaKeyShortcuts: "Control+K" } };
    const row = (held: boolean) => {
      const slot = mount(items(search), { isShortcutModifierHeld: held });
      const button = slot.getByRole("button", { name: /^Search threads/ });
      const result = {
        text: button.textContent,
        keys: button.getAttribute("aria-keyshortcuts"),
      };
      cleanup();
      return result;
    };
    assert.deepEqual(row(true), { text: "Search threadsCtrl K", keys: "Control+K" });
    assert.deepEqual(row(false), { text: "Search threads", keys: "Control+K" });
  });

  describe("New Captain entry", () => {
    const CAPTAIN_RUNNING = [{ id: "captain", enabled: true, status: "running" }];

    it("does not render when Captain is absent or disabled", async () => {
      const absent = mount();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      assert.equal(absent.queryByRole("button", { name: "New Captain" }), null);
      cleanup();

      const disabled = mount(items(), {
        plugins: [{ id: "captain", enabled: false, status: "disabled" }],
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      assert.equal(disabled.queryByRole("button", { name: "New Captain" }), null);
    });

    it("does not render when Captain runs without a mounted inbox handler", async () => {
      const slot = mount(items(), { plugins: CAPTAIN_RUNNING });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      assert.equal(slot.queryByRole("button", { name: "New Captain" }), null);
    });

    it.each([false, true])(
      "renders at the end of visible rows on compact=%s when Captain runs and opens New Captain",
      async (compact) => {
        let opened = 0;
        const published = {
          settle() {},
          canSettle: () => false,
          openNewCaptain: () => {
            opened += 1;
          },
        };
        publishSidebarActions(published);
        try {
          const slot = mount(items(), { plugins: CAPTAIN_RUNNING }, compact, compact);
          const button = await slot.findByRole("button", { name: "New Captain" });
          await waitFor(() =>
            assert.deepEqual(rowIds(slot), [
              "__bb__/new-thread",
              SEARCH,
              "__bb__/extensions",
              NEW_CAPTAIN_NAV_ITEM_ID,
            ]),
          );
          fireEvent.click(button);
          assert.equal(opened, 1);
        } finally {
          forgetSidebarActions(published);
        }
      },
    );

    it("renders New Captain even when New thread is hidden", async () => {
      const published = { settle() {}, canSettle: () => false, openNewCaptain() {} };
      publishSidebarActions(published);
      try {
        const list = [
          item("__bb__/new-thread", "New thread", { kind: "new-thread" }, "new-thread", {
            isVisible: false,
          }),
          item(SEARCH, "Search threads", { kind: "search-threads" }, "search"),
          item("__bb__/extensions", "Plugins", { kind: "open-extensions" }, "extensions"),
        ];
        const slot = mount(list, { plugins: CAPTAIN_RUNNING });
        await slot.findByRole("button", { name: "New Captain" });
        assert.deepEqual(rowIds(slot), [SEARCH, "__bb__/extensions", NEW_CAPTAIN_NAV_ITEM_ID]);
      } finally {
        forgetSidebarActions(published);
      }
    });

    it("hides the row when a refresh times out and recovers on plugins-changed and real reconnect", async () => {
      const published = { settle() {}, canSettle: () => false, openNewCaptain() {} };
      publishSidebarActions(published);
      const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
      const timeoutSpy = spyOn(AbortSignal, "timeout").mockImplementation(() =>
        originalTimeout(20),
      );
      const handlers = new Map<string, Set<(event: unknown) => void>>();
      const emit = (eventName: string, payload: unknown) => {
        for (const cb of handlers.get(eventName) ?? []) cb(payload);
      };
      const subscribe = ({
        event,
        callback,
      }: {
        event: string;
        callback: (e: unknown) => void;
      }) => {
        const set = handlers.get(event) ?? new Set();
        set.add(callback);
        handlers.set(event, set);
        return () => set.delete(callback);
      };
      let calls = 0;
      let mode: "hang" | "running" | "disabled" = "running";
      const listPlugins = () => {
        calls += 1;
        if (mode === "hang") return new Promise<never>(() => {});
        if (mode === "disabled") {
          return Promise.resolve({
            plugins: [{ id: "captain", enabled: false, status: "disabled" }],
          });
        }
        return Promise.resolve({ plugins: CAPTAIN_RUNNING });
      };
      try {
        const slot = mount(items(), { listPlugins, subscribe });
        await slot.findByRole("button", { name: "New Captain" });
        assert.equal(calls, 1);

        // First connect is not a reconnect and must not trigger a re-read.
        act(() => {
          emit("realtime:connection", {
            state: "connecting",
            reconnected: false,
            reconnectDelayMs: null,
          });
          emit("realtime:connection", {
            state: "connected",
            reconnected: false,
            reconnectDelayMs: null,
          });
        });
        assert.equal(calls, 1);

        // Make plugins.list hang on refresh: the 20ms timeout must clear the visible row.
        mode = "hang";
        act(() =>
          emit("system:changed", {
            entity: "system",
            type: "changed",
            changes: ["plugins-changed"],
          }),
        );
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 60));
        });
        assert.equal(slot.queryByRole("button", { name: "New Captain" }), null);

        // plugins-changed recovers it.
        mode = "running";
        act(() =>
          emit("system:changed", {
            entity: "system",
            type: "changed",
            changes: ["plugins-changed"],
          }),
        );
        await slot.findByRole("button", { name: "New Captain" });

        // plugins-changed hides it, then a real reconnect restores it.
        mode = "disabled";
        act(() =>
          emit("system:changed", {
            entity: "system",
            type: "changed",
            changes: ["plugins-changed"],
          }),
        );
        await waitFor(() =>
          assert.ok(slot.queryByRole("button", { name: "New Captain" }) === null),
        );

        mode = "running";
        act(() =>
          emit("realtime:connection", {
            state: "disconnected",
            reconnected: false,
            reconnectDelayMs: 500,
          }),
        );
        act(() =>
          emit("realtime:connection", {
            state: "connected",
            reconnected: false,
            reconnectDelayMs: null,
          }),
        );
        await slot.findByRole("button", { name: "New Captain" });
      } finally {
        timeoutSpy.mockRestore();
        forgetSidebarActions(published);
      }
    });

    it("unsubscribes listeners on bundle dispose so reload triggers one read per event and disable triggers none", async () => {
      const published = { settle() {}, canSettle: () => false, openNewCaptain() {} };
      publishSidebarActions(published);
      const handlers = new Map<string, Set<(event: unknown) => void>>();
      const emit = (eventName: string, payload: unknown) => {
        for (const cb of handlers.get(eventName) ?? []) cb(payload);
      };
      const subscribe = ({
        event,
        callback,
      }: {
        event: string;
        callback: (e: unknown) => void;
      }) => {
        const set = handlers.get(event) ?? new Set();
        set.add(callback);
        handlers.set(event, set);
        return () => set.delete(callback);
      };
      let calls = 0;
      const listPlugins = async () => {
        calls += 1;
        return { plugins: CAPTAIN_RUNNING };
      };
      try {
        // Generation 1 mounts, then disposes on simulated bundle swap.
        const first = mount(items(), { listPlugins, subscribe });
        await first.findByRole("button", { name: "New Captain" });
        assert.equal(calls, 1);
        disposeCaptainAvailability();
        cleanup();

        // Generation 2 mounts on the same event bus: one plugins-changed event triggers one read.
        const second = mount(items(), { listPlugins, subscribe });
        await second.findByRole("button", { name: "New Captain" });
        assert.equal(calls, 2);
        act(() =>
          emit("system:changed", {
            entity: "system",
            type: "changed",
            changes: ["plugins-changed"],
          }),
        );
        await act(async () => {});
        assert.equal(calls, 3);

        // After plugin disable / dispose, events trigger zero reads.
        disposeCaptainAvailability();
        cleanup();
        act(() => {
          emit("system:changed", {
            entity: "system",
            type: "changed",
            changes: ["plugins-changed"],
          });
          emit("realtime:connection", {
            state: "disconnected",
            reconnected: false,
            reconnectDelayMs: 500,
          });
          emit("realtime:connection", {
            state: "connected",
            reconnected: true,
            reconnectDelayMs: null,
          });
        });
        await act(async () => {});
        assert.equal(calls, 3);
      } finally {
        forgetSidebarActions(published);
      }
    });

    it("wires captain-availability disposal through app.tsx contentScripts", async () => {
      const published = { settle() {}, canSettle: () => false, openNewCaptain() {} };
      publishSidebarActions(published);
      const handlers = new Map<string, Set<(event: unknown) => void>>();
      const emit = (eventName: string, payload: unknown) => {
        for (const cb of handlers.get(eventName) ?? []) cb(payload);
      };
      const subscribe = ({
        event,
        callback,
      }: {
        event: string;
        callback: (e: unknown) => void;
      }) => {
        const set = handlers.get(event) ?? new Set();
        set.add(callback);
        handlers.set(event, set);
        return () => set.delete(callback);
      };
      let calls = 0;
      const listPlugins = async () => {
        calls += 1;
        return { plugins: CAPTAIN_RUNNING };
      };
      const app = await loadPluginApp(() => import("../app.tsx"));
      const scripts = await mountPluginContentScripts(app, { pluginId: "gtd-sidebar" });
      try {
        const slot = mount(items(), { listPlugins, subscribe });
        await slot.findByRole("button", { name: "New Captain" });
        assert.equal(calls, 1);

        await scripts.lifecycle.dispose();
        cleanup();
        act(() =>
          emit("system:changed", {
            entity: "system",
            type: "changed",
            changes: ["plugins-changed"],
          }),
        );
        await act(async () => {});
        assert.equal(calls, 1);
      } finally {
        await scripts.lifecycle.dispose();
        forgetSidebarActions(published);
      }
    });
  });

  describe("phone scrolling", () => {
    /** bb's page that the drawer slides aside, with the drawer's state. */
    function inset(shelf: "open" | "closed") {
      const element = document.createElement("main");
      element.setAttribute("data-sidebar", "inset");
      element.setAttribute("data-sidebar-shelf", shelf);
      document.body.append(element);
      return element;
    }

    /** jsdom lays nothing out: give the region a scroll position and rows a place. */
    let height = 50;

    function layout(slot: ReturnType<typeof mount>) {
      height = 50;
      const region = slot.container.querySelector<HTMLElement>("[data-gtd-nav-scroll]")!;
      let top = 0;
      Object.defineProperty(region, "scrollTop", {
        get: () => top,
        set: (v) => {
          top = v;
        },
      });
      Object.defineProperty(region, "clientHeight", { get: () => height });
      Object.defineProperty(region, "scrollHeight", { get: () => region.children.length * 44 });
      for (const [index, row] of [...region.children].entries()) {
        Object.defineProperty(row, "offsetTop", { value: index * 44 });
        Object.defineProperty(row, "offsetHeight", { value: 44 });
      }
      return region;
    }

    // Other suites run with fake timers. Give these scroll assertions their
    // own frame clock so a stopped jsdom animation interval cannot strand them.
    const frames = new Map<number, FrameRequestCallback>();
    beforeEach(() => {
      let id = 0;
      const request = spyOn(globalThis, "requestAnimationFrame").mockImplementation((callback) => {
        frames.set(++id, callback);
        return id;
      });
      const cancel = spyOn(globalThis, "cancelAnimationFrame").mockImplementation((handle) => {
        frames.delete(handle);
      });
      return () => {
        request.mockRestore();
        cancel.mockRestore();
        frames.clear();
      };
    });
    async function frame() {
      await Promise.resolve(); // Deliver the drawer's MutationObserver records first.
      const pending = [...frames.values()];
      frames.clear();
      for (const callback of pending) callback(performance.now());
    }

    afterEach(() => {
      document.querySelector('[data-sidebar="inset"]')?.remove();
    });

    it("resets the rows when the drawer closes, showing the active row", async () => {
      const page = inset("open");
      const slot = mount(items(), { activeItemId: SEARCH }, true);
      const region = layout(slot);
      region.scrollTop = 40;
      await frame();
      assert.equal(region.scrollTop, 40, "an open drawer keeps a scroll that shows the active row");
      page.setAttribute("data-sidebar-shelf", "closed");
      await frame();
      await frame();
      // Search is the second row: its bottom (88px) less the 50px region.
      assert.equal(region.scrollTop, 38);
    });

    it("brings the active row back into view when the drawer opens after a resize", async () => {
      const page = inset("closed");
      const slot = mount(items(), { activeItemId: "__bb__/extensions" }, true);
      const region = layout(slot);
      height = 200;
      page.setAttribute("data-sidebar-shelf", "closed");
      await frame();
      await frame();
      assert.equal(region.scrollTop, 0, "all three rows fit the tall drawer");
      // The screen shrinks while the drawer is closed; nothing re-places it.
      height = 50;
      page.setAttribute("data-sidebar-shelf", "open");
      await frame();
      await frame();
      // Plugins is the third row: its bottom (132px) less the 50px region.
      assert.equal(region.scrollTop, 82);
    });

    it("leaves an open drawer's scroll alone while the active row is in view", async () => {
      const page = inset("closed");
      const slot = mount(items(), { activeItemId: "__bb__/new-thread" }, true);
      const region = layout(slot);
      await frame();
      page.setAttribute("data-sidebar-shelf", "open");
      await frame();
      await frame();
      assert.equal(region.scrollTop, 0);
    });

    it("returns to the top when the active item has no row", async () => {
      const page = inset("open");
      const region = layout(mount(items(), {}, true));
      region.scrollTop = 30;
      page.setAttribute("data-sidebar-shelf", "closed");
      await frame();
      await frame();
      assert.equal(region.scrollTop, 0);
    });

    it("leaves desktop alone", async () => {
      inset("closed");
      const region = layout(mount(items(), { activeItemId: "__bb__/extensions" }, false));
      region.scrollTop = 30;
      await frame();
      assert.equal(region.scrollTop, 30);
    });

    it("marks rows below initially and clears the fade flag at the end", async () => {
      const region = layout(mount(items(), {}, true));
      await frame();
      assert.equal(region.hasAttribute("data-gtd-nav-more-below"), true);
      region.scrollTop = region.scrollHeight - region.clientHeight;
      fireEvent.scroll(region);
      assert.equal(region.hasAttribute("data-gtd-nav-more-below"), false);
    });

    it("scrolls a focused row into view and marks a scrolled region", () => {
      const slot = mount(items(), {}, true);
      const region = layout(slot);
      const plugins = slot.getByRole("button", { name: "Plugins" });
      const calls: unknown[] = [];
      plugins.scrollIntoView = (options) => calls.push(options);
      fireEvent.focus(plugins);
      assert.deepEqual(calls, [{ block: "nearest" }]);
      region.scrollTop = 20;
      fireEvent.scroll(region);
      assert.equal(region.hasAttribute("data-gtd-nav-scrolled"), true);
      region.scrollTop = 0;
      fireEvent.scroll(region);
      assert.equal(region.hasAttribute("data-gtd-nav-scrolled"), false);
    });
  });
});

describe("Linear rail", () => {
  it("keeps Search in place while the default Source Control destination registers", async () => {
    const { LinearRail } = await import("../components/nav/linear-rail.tsx");
    let resolve!: () => void;
    const ready = new Promise<void>((done) => {
      resolve = done;
    });
    const slot = renderSlot(
      { component: LinearRail },
      { isCompactViewport: true, placement: "rail", experimental_Original: () => null },
      {
        sdk: {
          subscribe: () => () => {},
          plugins: {
            list: (async () => {
              await ready;
              return { plugins: [] };
            }) as never,
          },
        },
        sidebarNavigation: { items: items(), activeItemId: null },
      },
    );
    const search = slot.getByRole("button", { name: "Search threads" });
    const placeholder = () => slot.container.querySelector(".gtd-tile[aria-hidden=true]");
    assert.ok(placeholder());
    assert.ok(placeholder()!.compareDocumentPosition(search) & Node.DOCUMENT_POSITION_FOLLOWING);
    assert.equal(slot.queryByRole("button", { name: "Source Control" }), null);
    // A server without the plugin must not retain a permanently empty tile.
    resolve();
    await waitFor(() => assert.equal(placeholder(), null));
    assert.equal(slot.getByRole("button", { name: "Search threads" }), search);
  });

  it("does not reserve a hidden or already registered destination", async () => {
    const { LinearRail } = await import("../components/nav/linear-rail.tsx");
    const panel = item(
      "source-control/source-control",
      "Source Control",
      { kind: "open-plugin-panel", pluginId: "source-control", panelId: "source-control" },
      "extensions",
    );
    for (const visible of [true, false]) {
      const slot = renderSlot(
        { component: LinearRail },
        { isCompactViewport: false, placement: "rail", experimental_Original: () => null },
        {
          settings: { railVisibility: visible ? "" : panel.id + "=More" },
          sdk: {
            subscribe: () => () => {},
            plugins: { list: (async () => ({ plugins: [] })) as never },
          },
          sidebarNavigation: { items: visible ? [...items(), panel] : items(), activeItemId: null },
        },
      );
      assert.equal(slot.container.querySelector(".gtd-tile[aria-hidden=true]"), null);
      assert.equal(Boolean(slot.queryByRole("button", { name: "Source Control" })), visible);
      slot.unmount();
    }
  });

  it("keeps rail choices in More through a failed save and retry", async () => {
    const { LinearRail } = await import("../components/nav/linear-rail.tsx");
    const { COMPACT_VIEWPORT_QUERY } = await import("@bb-plugins/ui/hooks/use-compact-viewport");
    setMedia((query) => query === COMPACT_VIEWPORT_QUERY);
    const writes: unknown[] = [];
    const slot = renderSlot(
      { component: LinearRail },
      { isCompactViewport: true, placement: "rail", experimental_Original: () => null },
      {
        settings: { railVisibility: "other=More" },
        sidebarNavigation: { items: items(), activeItemId: null },
        sdk: {
          subscribe: () => () => {},
          plugins: {
            list: (async () => ({ plugins: [] })) as never,
            updateSettings: (async (patch: unknown) => {
              writes.push(patch);
              if (writes.length === 1) throw new Error("offline");
            }) as never,
          },
        },
      },
    );
    assert.equal(slot.queryByRole("button", { name: /^Server/ }), null);
    for (let attempt = 0; attempt < 2; attempt++) {
      fireEvent.click(slot.getByRole("button", { name: /^More/ }));
      const customize = await slot.findByRole("menuitem", { name: "Customize rail" });
      if (attempt) assert.ok(slot.getByText(/Could not save/));
      assert.ok(slot.getByRole("menuitem", { name: "Server" }));
      assert.ok(slot.getByRole("menuitem", { name: "Display" }));
      if (customize.ariaExpanded === "false") fireEvent.click(customize);
      const search = slot.getByRole("menuitem", { name: "Search threads" });
      if (search.ariaExpanded === "false") fireEvent.click(search);
      fireEvent.click(slot.getByRole("menuitemradio", { name: "When badged" }));
      await waitFor(() => assert.equal(writes.length, attempt + 1));
      await waitFor(() =>
        assert.equal(slot.queryByRole("menuitem", { name: "Customize rail" }), null),
      );
      const trigger = slot.getByRole("button", { name: /^More/ });
      assert.equal(trigger.textContent, attempt ? "" : "!");
      assert.equal(trigger.ariaLabel?.includes("Could not save"), !attempt);
    }
    const patch = {
      pluginId: "gtd-sidebar",
      values: { railVisibility: "other=More," + SEARCH + "=When badged" },
    };
    assert.deepEqual(writes, [patch, patch]);
  });

  it("keeps compose without the options button even when New thread is hidden in lists", async () => {
    const { RailHeader } = await import("../components/nav/rail-header.tsx");
    const slot = renderSlot(
      { component: RailHeader },
      { width: 70, controlSize: 32, isCompactViewport: false },
      {
        sidebarNavigation: {
          items: [
            {
              ...items()[0]!,
              isVisible: false,
              shortcut: { label: "Ctrl N", ariaKeyShortcuts: "Control+N" },
            },
          ],
        },
      },
    );
    assert.equal(slot.queryByText("Threads"), null);
    assert.equal(slot.queryByRole("button", { name: "Threads options" }), null);
    const button = slot.getByRole("button", { name: "New thread · Ctrl N" });
    // Vimium finds the icon-only control by its stable ID even with shortcut text.
    assert.ok(button.matches('button[data-sidebar-navigation-item="__bb__/new-thread"]'));
    let opened = false;
    window.addEventListener(
      "t3-composer:new-thread",
      (event) => {
        opened = true;
        event.preventDefault();
      },
      { once: true },
    );
    fireEvent.click(button);
    assert.equal(opened, true);
    assert.deepEqual(slot.inspection.sidebarNavigationCalls, []);
    // An unloaded composer leaves the normal navigation intact.
    fireEvent.click(button);
    fireEvent.click(button, { ctrlKey: true });
    assert.deepEqual(slot.inspection.sidebarNavigationCalls, [
      { method: "activate", itemId: "__bb__/new-thread", target: "current" },
      { method: "activate", itemId: "__bb__/new-thread", target: "tab" },
    ]);
  });

  it("names the popup's shortcut while t3-composer answers and bb's otherwise", async () => {
    const { RailHeader } = await import("../components/nav/rail-header.tsx");
    const page = { label: "⇧ ⌘ O", ariaKeyShortcuts: "Shift+Meta+O" };
    const slot = renderSlot(
      { component: RailHeader },
      { width: 70, controlSize: 32, isCompactViewport: false },
      { sidebarNavigation: { items: [{ ...items()[0]!, shortcut: page }] } },
    );
    const button = slot.getByRole("button", { name: /^New thread/ });
    const hint = () => [button.title, button.ariaLabel, button.getAttribute("aria-keyshortcuts")];
    const pageHint = ["New thread · ⇧ ⌘ O", "New thread · ⇧ ⌘ O", "Shift+Meta+O"];
    assert.deepEqual(hint(), pageHint);

    // The popup's overlay, as t3-composer's src/new-thread/shortcut.ts answers for it.
    let popup: typeof page | null = null;
    const answer = (event: Event) => {
      (event as CustomEvent).detail.shortcut = popup;
    };
    const announce = (shortcut: typeof page | null) =>
      act(() => {
        popup = shortcut;
        window.dispatchEvent(new Event("t3-composer:new-thread-shortcut-changed"));
      });
    window.addEventListener("t3-composer:new-thread-shortcut", answer);
    try {
      announce({ label: "⌘ N", ariaKeyShortcuts: "Meta+N" });
      assert.deepEqual(hint(), ["New thread · ⌘ N", "New thread · ⌘ N", "Meta+N"]);
      announce({ label: "⌥ ⌘ J", ariaKeyShortcuts: "Alt+Meta+J" });
      assert.deepEqual(hint(), ["New thread · ⌥ ⌘ J", "New thread · ⌥ ⌘ J", "Alt+Meta+J"]);
      // Unbound: the click still opens the popup, so bb's shortcut stays out.
      announce(null);
      assert.deepEqual(hint(), ["New thread", "New thread", null]);
    } finally {
      window.removeEventListener("t3-composer:new-thread-shortcut", answer);
    }
    // t3-composer disabled: the click opens bb's page again.
    announce(null);
    assert.deepEqual(hint(), pageHint);
  });

  it("asks a popup that is already mounted when the header mounts", async () => {
    const { RailHeader } = await import("../components/nav/rail-header.tsx");
    const page = { label: "⇧ ⌘ O", ariaKeyShortcuts: "Shift+Meta+O" };
    for (const [popup, hint] of [
      [
        { label: "⌘ N", ariaKeyShortcuts: "Meta+N" },
        ["New thread · ⌘ N", "New thread · ⌘ N", "Meta+N"],
      ],
      [null, ["New thread", "New thread", null]],
    ] as const) {
      const answer = (event: Event) => {
        (event as CustomEvent).detail.shortcut = popup;
      };
      window.addEventListener("t3-composer:new-thread-shortcut", answer);
      try {
        const slot = renderSlot(
          { component: RailHeader },
          { width: 70, controlSize: 32, isCompactViewport: false },
          { sidebarNavigation: { items: [{ ...items()[0]!, shortcut: page }] } },
        );
        const button = slot.getByRole("button", { name: /^New thread/ });
        assert.deepEqual(
          [button.title, button.ariaLabel, button.getAttribute("aria-keyshortcuts")],
          hint,
        );
        slot.unmount();
      } finally {
        window.removeEventListener("t3-composer:new-thread-shortcut", answer);
      }
    }
  });

  it("exposes loading independently of disabled and announces hidden status", async () => {
    const { LinearRail } = await import("../components/nav/linear-rail.tsx");
    const slot = renderSlot(
      { component: LinearRail },
      { isCompactViewport: false, placement: "rail", experimental_Original: () => null },
      {
        sdk: {
          subscribe: () => () => {},
          plugins: { list: (async () => ({ plugins: [] })) as never },
        },
        sidebarNavigation: {
          items: items(
            { isLoading: true, badge: { label: "3 results", count: 3 } },
            { isDisabled: true, badge: { label: "Update", tone: "warning" } },
          ),
          activeItemId: "__bb__/extensions",
        },
      },
    );
    const search = slot.getByRole("button", { name: "Search threads · 3 results", busy: true });
    fireEvent.click(search);
    assert.equal(slot.inspection.sidebarNavigationCalls.length, 1);
    const more = slot.getByRole("button", { name: "More, Plugins: Update", current: "page" });
    assert.equal(slot.getByRole("navigation").querySelector(".gtd-dot"), null);
    fireEvent.keyDown(more, { key: "Enter" });
    assert.equal(
      slot.getByRole("menuitem", { name: "Plugins · Update" }).getAttribute("aria-disabled"),
      "true",
    );
  });
  it("moves conditional destinations between More and the rail as badges change", async () => {
    const { onRail } = await import("../components/nav/rail-header.tsx");
    const panel = item(
      "source-control/source-control",
      "Source Control",
      { kind: "open-plugin-panel", pluginId: "source-control", panelId: "source-control" },
      "extensions",
    );
    const setting = panel.id + "=When badged";
    assert.equal(onRail(panel, ""), true);
    assert.equal(onRail(panel, setting), false);
    assert.equal(onRail({ ...panel, badge: { count: 1, label: "1 change" } }, setting), true);
    assert.equal(onRail(panel, panel.id + "=More"), false);
  });
  it("offers New Captain in More only after discovery confirms the cached availability", async () => {
    const { LinearRail } = await import("../components/nav/linear-rail.tsx");
    let opened = false;
    const actions = {
      settle() {},
      canSettle: () => false,
      openNewCaptain: () => {
        opened = true;
      },
    };
    const key = "gtd-sidebar:captain-row";
    const previous = localStorage.getItem(key);
    localStorage.setItem(key, "1");
    publishSidebarActions(actions);
    try {
      let confirm!: () => void;
      const ready = new Promise<void>((resolve) => {
        confirm = resolve;
      });
      const slot = renderSlot(
        { component: LinearRail },
        { isCompactViewport: false, placement: "rail", experimental_Original: () => null },
        {
          sdk: {
            subscribe: () => () => {},
            plugins: {
              list: (async () => {
                await ready;
                return { plugins: [{ id: "captain", enabled: true, status: "running" }] };
              }) as never,
            },
          },
          sidebarNavigation: { items: items(), activeItemId: null },
        },
      );
      fireEvent.keyDown(slot.getByRole("button", { name: "More" }), { key: "Enter" });
      assert.ok(slot.getByRole("menuitem", { name: "Plugins" }));
      assert.equal(slot.queryByRole("menuitem", { name: "New Captain" }), null);
      confirm();
      fireEvent.click(await slot.findByRole("menuitem", { name: "New Captain" }));
      assert.equal(opened, true);
    } finally {
      forgetSidebarActions(actions);
      if (previous === null) localStorage.removeItem(key);
      else localStorage.setItem(key, previous);
    }
  });
  it("retains Search and puts other destinations under More", async () => {
    const { LinearRail } = await import("../components/nav/linear-rail.tsx");
    const slot = renderSlot(
      { component: LinearRail },
      { isCompactViewport: false, placement: "rail", experimental_Original: () => null },
      {
        sdk: {
          subscribe: () => () => {},
          plugins: { list: (async () => ({ plugins: [] })) as never },
        },
        sidebarNavigation: { items: items(), activeItemId: null },
      },
    );
    assert.deepEqual(rowIds(slot), [SEARCH]);
    fireEvent.click(slot.getByRole("button", { name: "Search threads" }));
    fireEvent.keyDown(slot.getByRole("button", { name: "More" }), { key: "Enter" });
    fireEvent.click(slot.getByRole("menuitem", { name: "Plugins" }));
    assert.deepEqual(slot.inspection.sidebarNavigationCalls, [
      { method: "activate", itemId: SEARCH, target: "current" },
      { method: "activate", itemId: "__bb__/extensions", target: "current" },
    ]);
  });
  it("keeps Home and provider settings after a rail child crashes", async () => {
    const { LinearRail } = await import("../components/nav/linear-rail.tsx");
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const slot = renderSlot(
        { component: LinearRail },
        { isCompactViewport: false, placement: "rail", experimental_Original: () => null },
        {
          sdk: {
            subscribe: () => {
              throw new Error("test subscription crash");
            },
          },
          sidebarNavigation: { items: items(), activeItemId: null },
        },
      );
      assert.ok(slot.getByRole("button", { name: "Threads" }));
      assert.ok(slot.getByRole("button", { name: "Change navigation provider" }));
    } finally {
      log.mockRestore();
    }
  });
});
