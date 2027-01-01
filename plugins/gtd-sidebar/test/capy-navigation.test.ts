import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, vi } from "vite-plus/test";
import type { ExperimentalSidebarNavigationItem } from "@get-bb/plugin-sdk/app";
import { installReactDom, makeNavItem as item, setWindowMatchMedia } from "./helpers.ts";

installReactDom();
const { act, cleanup, fireEvent, waitFor } = await import("@testing-library/react");
const { installTestPluginRuntime, loadPluginApp, mountPluginContentScripts, renderSlot } =
  await import("@get-bb/plugin-sdk/testing/app");
installTestPluginRuntime();
const { CapyNavigation } = await import("../components/nav/capy-navigation.tsx");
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
          settings: {},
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
  describe("New Captain entry", () => {
    const CAPTAIN_RUNNING = [{ id: "captain", enabled: true, status: "running" }];

    it("keeps the row when a refresh times out, and reads again on plugins-changed and real reconnect", async () => {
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

        // Make plugins.list hang on refresh: its deadline says nothing about Captain.
        vi.useFakeTimers();
        mode = "hang";
        act(() =>
          emit("system:changed", {
            entity: "system",
            type: "changed",
            changes: ["plugins-changed"],
          }),
        );
        assert.equal(calls, 2);
        // It ends there and the next try follows, though nothing ever answered.
        for (const ms of [5_000, 1_000]) await act(async () => vi.advanceTimersByTime(ms));
        assert.equal(calls, 3);
        assert.ok(slot.getByRole("button", { name: "New Captain" }));
        vi.useRealTimers();

        // plugins-changed reads it again.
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
        vi.useRealTimers();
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
      const request = vi
        .spyOn(globalThis, "requestAnimationFrame")
        .mockImplementation((callback) => {
          frames.set(++id, callback);
          return id;
        });
      const cancel = vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation((handle) => {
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
  });
});

describe("Linear rail", () => {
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
  it("keeps Home and provider settings after a rail child crashes", async () => {
    const { LinearRail } = await import("../components/nav/linear-rail.tsx");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const slot = renderSlot(
        { component: LinearRail },
        { isCompactViewport: false, placement: "rail", experimental_Original: () => null },
        {
          settings: {},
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
