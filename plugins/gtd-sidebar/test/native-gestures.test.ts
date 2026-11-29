import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { afterEach, describe, it, mock } from "bun:test";
import type {
  PluginSidebarThread,
  PluginSidebarThreadsState,
  PluginThreadActionEntry,
  PluginThreadActionTarget,
  PluginThreadListProps,
} from "@get-bb/plugin-sdk/app";
import type { LifecycleApi } from "../hooks/use-lifecycle.ts";

if (process.env.GTD_NATIVE_GESTURES_TEST_CHILD !== "1") {
  it("gtd-sidebar native gestures pass the isolated React suite", () => {
    const child = spawnSync(
      process.execPath,
      ["test", "--timeout=30000", fileURLToPath(import.meta.url)],
      {
        cwd: fileURLToPath(new URL("..", import.meta.url)),
        env: { ...process.env, GTD_NATIVE_GESTURES_TEST_CHILD: "1" },
        encoding: "utf8",
      },
    );
    assert.equal(child.status, 0, `${child.stdout}\n${child.stderr}`);
  }, 60_000);
} else {
  const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
    JSDOM: new (html: string, options: { url: string }) => { window: Window & typeof globalThis };
  };
  const dom = new JSDOM("<!doctype html><html><body></body></html>", {
    url: "http://localhost/",
  });
  for (const name of Object.getOwnPropertyNames(dom.window)) {
    if (name in globalThis && name !== "Event" && name !== "CustomEvent") continue;
    Object.defineProperty(globalThis, name, {
      configurable: true,
      value: Reflect.get(dom.window, name),
      writable: true,
    });
  }
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  dom.window.Element.prototype.getAnimations = () => [];
  Object.defineProperty(dom.window.Element.prototype, "animate", {
    configurable: true,
    value: () => ({ finished: Promise.resolve(), cancel() {} }),
  });
  globalThis.requestAnimationFrame = (callback) =>
    setTimeout(() => callback(performance.now()), 0) as unknown as number;
  globalThis.cancelAnimationFrame = (handle) => clearTimeout(handle);
  dom.window.requestAnimationFrame = globalThis.requestAnimationFrame;
  dom.window.cancelAnimationFrame = globalThis.cancelAnimationFrame;
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  dom.window.matchMedia = (query) => ({
    matches: query === "(prefers-reduced-motion: reduce)" || query === "(pointer: coarse)",
    media: query,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return true;
    },
  });
  globalThis.IntersectionObserver = class implements IntersectionObserver {
    readonly root = null;
    readonly rootMargin = "0px";
    readonly scrollMargin = "0px";
    readonly thresholds = [0];
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords(): IntersectionObserverEntry[] {
      return [];
    }
  };
  Object.defineProperty(dom.window.HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return this.hasAttribute("data-gtd-thread-scroll") ? 844 : 0;
    },
  });
  Object.defineProperty(dom.window.HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get(this: HTMLElement) {
      return this.hasAttribute("data-gtd-swipe-row") ? 374 : 390;
    },
  });

  const { act, cleanup, fireEvent, screen, waitFor, within } =
    await import("@testing-library/react");
  const { installTestPluginRuntime, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
  installTestPluginRuntime();
  const { createContext, createElement, useContext } = await import("react");
  const sdk = { ...(await import("@get-bb/plugin-sdk/app")) };

  interface HostCalls {
    archive: string[];
    pin: Array<[string, boolean]>;
    read: Array<[string, boolean]>;
    compose: Array<string | undefined>;
    reorder: Array<{ projectId: string; beforeProjectId?: string; afterProjectId?: string }>;
    lifecycleRefetch: number;
    rpcRefresh: number;
  }

  interface HostState {
    sidebar: PluginSidebarThreadsState;
    calls: HostCalls;
    lifecycle: LifecycleApi;
    plugins?: readonly { id: string; enabled: boolean; status: string }[];
  }

  const HostContext = createContext<HostState | null>(null);
  function useHost() {
    const host = useContext(HostContext);
    assert.ok(host);
    return host;
  }

  const fakeSdkByCalls = new WeakMap<HostCalls, Record<string, unknown>>();
  mock.module("@get-bb/plugin-sdk/app", () => ({
    ...sdk,
    experimental_useSidebarThreads: () => useHost().sidebar,
    experimental_useRpcRefresh: () => {
      const host = useHost();
      return {
        isRefreshing: false,
        refresh: () => {
          host.calls.rpcRefresh += 1;
        },
      };
    },
    useSdk: () => {
      const host = useHost();
      let client = fakeSdkByCalls.get(host.calls);
      if (client === undefined) {
        client = {
          threads: {
            unarchive: async () => ({ ok: true }),
            update: async () => ({ ok: true }),
            list: async () => [],
          },
          projects: {
            reorder: async (args: {
              projectId: string;
              beforeProjectId?: string;
              afterProjectId?: string;
            }) => {
              host.calls.reorder.push(args);
              return host.sidebar.projects;
            },
          },
          hosts: { list: async () => [] },
          subscribe: () => () => {},
          plugins: { list: async () => ({ plugins: host.plugins ?? [] }) },
          system: { config: async () => ({ primaryHostId: "host-local" }) },
        };
        fakeSdkByCalls.set(host.calls, client);
      }
      return client;
    },
    useBbNavigate: () => {
      const host = useHost();
      return {
        ...sdk.useBbNavigate(),
        toThread: () => {},
        toCompose: (args?: { projectId?: string }) => {
          host.calls.compose.push(args?.projectId);
        },
      };
    },
    experimental_useSidebarThreadSplit: () => ({
      isAvailable: false,
      layout: null,
      splitProps: {},
    }),
  }));
  mock.module("../hooks/use-lifecycle.ts", () => ({ useLifecycle: () => useHost().lifecycle }));
  mock.module("../hooks/use-naming-threads.ts", () => ({ useNamingThreads: () => new Set() }));

  const { ThreadInbox } = await import("../components/inbox/thread-inbox.tsx");
  const { openNewCaptain } = await import("../lib/sidebar-actions-bridge.ts");
  const { IOS_LONG_PRESS_MS } = await import("../hooks/use-ios-long-press.ts");

  function makeThread(
    id: string,
    overrides: Partial<PluginSidebarThread> = {},
  ): PluginSidebarThread {
    return {
      id,
      projectId: "proj-1",
      title: `Thread ${id}`,
      displayTitle: `Thread ${id}`,
      status: "idle",
      runtimeStatus: "idle",
      isUnread: false,
      hasPendingInteraction: false,
      queuedWork: false,
      isArchived: false,
      archivedAt: null,
      pinnedAt: null,
      sectionId: null,
      parentThreadId: null,
      parentNotifications: "auto",
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      latestAttentionAt: 1_700_000_000_000,
      activity: { workflows: 0, backgroundAgents: 0 },
      host: null,
      environment: null,
      originPluginId: null,
      ...overrides,
    } as PluginSidebarThread;
  }

  function makeHost(
    threads: readonly PluginSidebarThread[],
    plugins: readonly { id: string; enabled: boolean; status: string }[] = [],
  ): HostState {
    const calls: HostCalls = {
      archive: [],
      pin: [],
      read: [],
      compose: [],
      reorder: [],
      lifecycleRefetch: 0,
      rpcRefresh: 0,
    };
    const lifecycle: LifecycleApi = {
      shelfFor: () => "active",
      shelvesReady: true,
      canPark: () => true,
      wakeAtFor: () => null,
      snoozedAtFor: () => null,
      snooze: () => {},
      unsnooze: () => {},
      refetch: async () => {
        calls.lifecycleRefetch += 1;
      },
    };
    return {
      calls,
      lifecycle,
      plugins,
      sidebar: {
        status: "ready",
        experimental_archived: null,
        threads,
        projects: [
          {
            id: "proj-1",
            name: "Alpha",
            isPersonal: false,
            href: "/projects/proj-1",
            settingsHref: "/projects/proj-1/settings",
          },
          {
            id: "proj-2",
            name: "Beta",
            isPersonal: false,
            href: "/projects/proj-2",
            settingsHref: "/projects/proj-2/settings",
          },
        ],
        sections: [],
      },
    };
  }

  function makeThreadActions(calls: HostCalls) {
    return (target: PluginThreadActionTarget): PluginThreadActionEntry[] => {
      const pinned = target.pinnedAt !== null;
      return [
        {
          key: "bb--core/pin",
          group: "1_state",
          action: {
            label: pinned ? "Unpin" : "Pin",
            icon: pinned ? "PinOff" : "Pin",
            run: async () => {
              calls.pin.push([target.id, !pinned]);
            },
          },
        },
        {
          key: "bb--core/read",
          group: "1_state",
          action: {
            label: target.isUnread ? "Mark read" : "Mark unread",
            icon: "MailOpen",
            run: async () => {
              calls.read.push([target.id, target.isUnread]);
            },
          },
        },
        {
          key: "bb--core/archive",
          group: "4_lifecycle",
          action: {
            label: "Archive",
            icon: "Archive",
            run: async () => {
              calls.archive.push(target.id);
            },
          },
        },
      ] as PluginThreadActionEntry[];
    };
  }

  function mountInbox(host: HostState, isCompactViewport = true) {
    const props: PluginThreadListProps = {
      activeThreadId: null,
      activeProjectId: null,
      isCompactViewport,
      onNavigate: () => {},
      searchQuery: "",
    };
    return renderSlot(
      {
        component: (slotProps: PluginThreadListProps) =>
          createElement(
            HostContext.Provider,
            { value: host },
            createElement(ThreadInbox, slotProps),
          ),
      },
      props,
      {
        threadActions: makeThreadActions(host.calls),
        settings: { groupThreadsByProject: true },
      },
    );
  }

  function dispatchTouch(target: Element, type: string, clientX: number, clientY: number) {
    const event = new window.Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "touches", {
      value: type === "touchend" || type === "touchcancel" ? [] : [{ clientX, clientY }],
    });
    target.dispatchEvent(event);
    return event;
  }

  function installFakeBridge() {
    const posted: unknown[] = [];
    const listeners = new Set<(event: unknown) => void>();
    (window as { bb?: unknown }).bb = {
      native: {
        bridgeVersion: 5,
        capabilities: ["haptic"],
        post: (message: unknown) => posted.push(message),
        subscribe: (cb: (event: unknown) => void) => {
          listeners.add(cb);
          return () => listeners.delete(cb);
        },
      },
    };
    return {
      posted,
      emit: (event: unknown) => {
        for (const cb of listeners) cb(event);
      },
      listenerCount: () => listeners.size,
    };
  }

  afterEach(() => {
    cleanup();
    delete (window as { bb?: unknown }).bb;
  });

  describe("ThreadInbox swipe actions", () => {
    it("runs bb--core/read, bb--core/pin, and bb--core/archive from touch swipes with haptic feedback", async () => {
      const bridge = installFakeBridge();
      const host = makeHost([
        makeThread("t1", { isUnread: true }),
        makeThread("t2", { pinnedAt: null }),
        makeThread("cap-1", { originPluginId: "captain" }),
      ]);
      const view = mountInbox(host, true);

      // Leading full swipe on t1 -> Mark read + selection haptic once
      const row1 = view.container.querySelector("[data-gtd-swipe-row='t1']") as HTMLElement;
      assert.ok(row1);
      assert.equal(row1.hasAttribute("data-no-sidebar-swipe"), true);

      act(() => {
        dispatchTouch(row1, "touchstart", 20, 20);
        dispatchTouch(row1, "touchmove", 80, 20);
        dispatchTouch(row1, "touchmove", 220, 20);
        dispatchTouch(row1, "touchmove", 250, 20);
        dispatchTouch(row1, "touchend", 250, 20);
      });
      assert.deepEqual(bridge.posted, [{ type: "haptic", kind: "selection" }]);
      await waitFor(() => assert.deepEqual(host.calls.read, [["t1", true]]));

      // Trailing half swipe on t2 -> reveals Pin + Archive, tap Pin -> bb--core/pin
      bridge.posted.length = 0;
      const row2 = view.container.querySelector("[data-gtd-swipe-row='t2']") as HTMLElement;
      act(() => {
        dispatchTouch(row2, "touchstart", 320, 20);
        dispatchTouch(row2, "touchmove", 200, 20);
        dispatchTouch(row2, "touchend", 200, 20);
      });
      assert.equal(row2.getAttribute("data-gtd-swipe-state"), "open-trailing");
      assert.deepEqual(bridge.posted, []);
      fireEvent.click(within(row2).getByRole("button", { name: "Pin" }));
      await waitFor(() => assert.deepEqual(host.calls.pin, [["t2", true]]));

      // Trailing full swipe on t2 -> selection haptic once + bb--core/archive
      act(() => {
        dispatchTouch(row2, "touchstart", 340, 20);
        dispatchTouch(row2, "touchmove", 260, 20);
        dispatchTouch(row2, "touchmove", 100, 20);
        dispatchTouch(row2, "touchend", 100, 20);
      });
      assert.deepEqual(bridge.posted, [{ type: "haptic", kind: "selection" }]);
      await waitFor(() => assert.deepEqual(host.calls.archive, ["t2"]));

      // Captain row trailing swipe only offers Pin, never Archive
      const capRow = view.container.querySelector("[data-gtd-swipe-row='cap-1']") as HTMLElement;
      act(() => {
        dispatchTouch(capRow, "touchstart", 320, 20);
        dispatchTouch(capRow, "touchmove", 240, 20);
        dispatchTouch(capRow, "touchend", 240, 20);
      });
      assert.ok(within(capRow).getByRole("button", { name: "Pin" }));
      assert.equal(within(capRow).queryByRole("button", { name: "Archive" }), null);
    });

    it("leaves desktop fine-pointer rows free of swipe wrappers and data-no-sidebar-swipe", () => {
      const host = makeHost([makeThread("t1")]);
      const view = mountInbox(host, false);
      assert.equal(view.container.querySelector("[data-gtd-swipe-row]"), null);
      assert.equal(view.container.querySelector("[data-no-sidebar-swipe]"), null);
    });
  });

  describe("ThreadInbox pull-to-refresh and onResume", () => {
    it("refetches sidebar data and fires selection haptic on pull-to-refresh at scrollTop 0", async () => {
      const bridge = installFakeBridge();
      const host = makeHost([makeThread("t1")]);
      const view = mountInbox(host, true);
      const scroller = view.container.querySelector(
        "[data-gtd-thread-scroll='compact']",
      ) as HTMLElement;
      assert.ok(scroller);
      scroller.scrollTop = 0;

      act(() => {
        dispatchTouch(scroller, "touchstart", 120, 40);
        dispatchTouch(scroller, "touchmove", 120, 220);
      });
      assert.equal(scroller.getAttribute("data-gtd-pull-state"), "pulling");
      assert.equal(scroller.getAttribute("data-gtd-pull-armed"), "true");
      assert.ok(view.container.querySelector("[data-gtd-pull-indicator]"));
      assert.deepEqual(bridge.posted, [{ type: "haptic", kind: "selection" }]);

      act(() => {
        dispatchTouch(scroller, "touchend", 120, 220);
      });
      await waitFor(() => {
        assert.equal(host.calls.lifecycleRefetch, 1);
        assert.equal(host.calls.rpcRefresh, 1);
      });
    });

    it("refetches sidebar data when the native shell bridge emits resume and cleans up on unmount", async () => {
      const bridge = installFakeBridge();
      const host = makeHost([makeThread("t1")]);
      const view = mountInbox(host, true);
      assert.equal(bridge.listenerCount(), 1);

      act(() => {
        bridge.emit({ type: "pause" });
      });
      assert.equal(host.calls.lifecycleRefetch, 0);
      assert.equal(host.calls.rpcRefresh, 0);

      act(() => {
        bridge.emit({ type: "resume" });
      });
      await waitFor(() => {
        assert.equal(host.calls.lifecycleRefetch, 1);
        assert.equal(host.calls.rpcRefresh, 1);
      });

      view.unmount();
      assert.equal(bridge.listenerCount(), 0);
    });
  });

  describe("Hover-only tooltips to touch & ResponsiveOverlay dialogs", () => {
    it("opens a ResponsiveDrawerShell sheet on long-press of a compact project group header or + button", async () => {
      const bridge = installFakeBridge();
      const host = makeHost([
        makeThread("t1", { projectId: "proj-1" }),
        makeThread("t2", { projectId: "proj-2" }),
      ]);
      const view = mountInbox(host, true);

      const newThreadBtn = view.getByRole("button", { name: "New thread in Alpha" });
      act(() => {
        dispatchTouch(newThreadBtn, "touchstart", 350, 40);
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, IOS_LONG_PRESS_MS + 60));
      });
      act(() => {
        dispatchTouch(newThreadBtn, "touchend", 350, 40);
      });

      const sheet = await screen.findByRole("dialog", { name: "Alpha project actions" });
      assert.equal(sheet.hasAttribute("data-persistent-drawer-content"), true);
      assert.ok(sheet.querySelector("[data-persistent-drawer-handle]"));

      // A synthetic click on the backdrop from lifting the opening long-press
      // finger (without a fresh pointerdown) must keep the sheet open.
      const backdrop = document.querySelector("[data-persistent-drawer-backdrop]");
      assert.ok(backdrop);
      fireEvent.click(backdrop);
      assert.equal(sheet.getAttribute("data-state"), "open");

      // Sheet realizes content after two animation frames and offers touch actions
      const moveDownBtn = await within(sheet).findByRole("button", { name: "Move down" });
      assert.ok(within(sheet).getByRole("button", { name: "New thread in Alpha" }));

      bridge.posted.length = 0;
      fireEvent.click(moveDownBtn);
      assert.deepEqual(bridge.posted, [{ type: "haptic", kind: "selection" }]);
      assert.equal(host.calls.reorder.length, 1);
      assert.equal(host.calls.reorder[0]!.projectId, "proj-1");
    });

    it("renders NewCaptainDialog as a ResponsiveDrawerShell bottom sheet on compact viewports", async () => {
      const host = makeHost(
        [makeThread("t1", { projectId: "proj-1" })],
        [{ id: "captain", enabled: true, status: "running" }],
      );
      mountInbox(host, true);

      // Wait for Captain availability read to settle
      await waitFor(() => {
        act(() => openNewCaptain());
        const dialog = screen.getByRole("dialog", { name: "New Captain" });
        assert.equal(dialog.hasAttribute("data-persistent-drawer-content"), true);
        assert.ok(dialog.querySelector("[data-persistent-drawer-handle]"));
      });
    });
  });
}
