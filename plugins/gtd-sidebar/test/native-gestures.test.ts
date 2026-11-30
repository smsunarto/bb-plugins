import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { afterEach, describe, it, jest, mock } from "bun:test";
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

  let coarsePointer = true;
  // Reduced by default: most flows here assert end states, not animation.
  let reducedMotion = true;
  const mediaListeners = new Map<string, Set<() => void>>();
  function setCoarsePointer(next: boolean) {
    coarsePointer = next;
    for (const listener of mediaListeners.get("(pointer: coarse)") ?? []) listener();
  }
  dom.window.matchMedia = (query) => ({
    get matches() {
      if (query === "(prefers-reduced-motion: reduce)") return reducedMotion;
      if (query === "(pointer: coarse)") return coarsePointer;
      return false;
    },
    media: query,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener(_type: string, listener: EventListenerOrEventListenerObject) {
      if (typeof listener !== "function") return;
      let set = mediaListeners.get(query);
      if (set === undefined) {
        set = new Set();
        mediaListeners.set(query, set);
      }
      set.add(listener as () => void);
    },
    removeEventListener(_type: string, listener: EventListenerOrEventListenerObject) {
      if (typeof listener !== "function") return;
      mediaListeners.get(query)?.delete(listener as () => void);
    },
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
      return this.hasAttribute("data-gtd-swipe-row") ? 320 : 390;
    },
  });

  const { act, cleanup, fireEvent, screen, waitFor, within } =
    await import("@testing-library/react");
  const { installTestPluginRuntime, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
  installTestPluginRuntime();
  const { createContext, createElement, useCallback, useContext, useMemo, useSyncExternalStore } =
    await import("react");
  const sdk = { ...(await import("@get-bb/plugin-sdk/app")) };

  interface HostCalls {
    archive: string[];
    pin: Array<[string, boolean]>;
    read: Array<[string, boolean]>;
    compose: Array<string | undefined>;
    reorder: Array<{ projectId: string; beforeProjectId?: string; afterProjectId?: string }>;
    rpcRefresh: number;
    captainRefetch: number;
    workerListCalls: number;
  }

  interface HostState {
    sidebar: PluginSidebarThreadsState;
    calls: HostCalls;
    lifecycle: LifecycleApi;
    plugins?: readonly { id: string; enabled: boolean; status: string }[];
    /** Captain's refetch never settles, as a TanStack refetch paused offline. */
    captainRefetchHangs?: boolean;
    rpcRefreshing?: {
      current: boolean;
      listeners: Set<() => void>;
      set: (value: boolean) => void;
    };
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
      const ctrl = host.rpcRefreshing;
      const isRefreshing = useSyncExternalStore(
        (listener) => {
          if (ctrl === undefined) return () => {};
          ctrl.listeners.add(listener);
          return () => ctrl.listeners.delete(listener);
        },
        () => ctrl?.current ?? false,
        () => false,
      );
      return {
        isRefreshing,
        refresh: () => {
          host.calls.rpcRefresh += 1;
          if (ctrl !== undefined) ctrl.set(true);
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
            list: async () => {
              host.calls.workerListCalls += 1;
              return [];
            },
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
  const { isLongLivedThread } = await import("../lib/long-lived.ts");
  const EMPTY_NEEDS_YOU: Readonly<Record<string, number>> = {};
  mock.module("../hooks/use-captain.ts", () => ({
    useCaptainRoster: () => {
      const host = useHost();
      const available =
        host.plugins?.some((p) => p.id === "captain" && p.enabled && p.status === "running") ??
        false;
      const captainIds = useMemo(
        () => new Set(host.sidebar.threads.filter(isLongLivedThread).map((t) => t.id)),
        [host.sidebar.threads],
      );
      const refetch = useCallback(async () => {
        host.calls.captainRefetch += 1;
        if (host.captainRefetchHangs) await new Promise<never>(() => {});
      }, [host]);
      return useMemo(
        () => ({ available, captainIds, needsYou: EMPTY_NEEDS_YOU, refetch }),
        [available, captainIds, refetch],
      );
    },
  }));

  const { ThreadInbox } = await import("../components/inbox/thread-inbox.tsx");
  const { openNewCaptain } = await import("../lib/sidebar-actions-bridge.ts");
  const { IOS_LONG_PRESS_MS } = await import("../hooks/use-ios-long-press.ts");
  const { labelRevealDelayMs, SWIPE_LABEL_FADE_MS, SWIPE_SETTLE_MS } =
    await import("../lib/swipe-settle.ts");
  const { SIDEBAR_REFRESH_MAX_WAIT_MS } = await import("../hooks/use-sidebar-refresh.ts");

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
      rpcRefresh: 0,
      captainRefetch: 0,
      workerListCalls: 0,
    };
    const lifecycle: LifecycleApi = {
      shelfFor: () => "active",
      shelvesReady: true,
      canPark: () => true,
      wakeAtFor: () => null,
      snoozedAtFor: () => null,
      snooze: () => {},
      unsnooze: () => {},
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
    setCoarsePointer(true);
    reducedMotion = true;
    delete (window as { bb?: unknown }).bb;
  });

  describe("ThreadInbox one-side rightward swipe actions", () => {
    it("opens Archive/Pin/Read on rightward swipe, runs full-swipe Archive, and leaves leftward swipe for bb drawer", async () => {
      const bridge = installFakeBridge();
      const host = makeHost([
        makeThread("t1", { isUnread: true, projectId: "proj-1" }),
        makeThread("t2", { pinnedAt: null, projectId: "proj-2" }),
        makeThread("cap-1", { originPluginId: "captain", projectId: "proj-captain" }),
      ]);
      const view = mountInbox(host, true);

      // Resting row has NO data-no-sidebar-swipe; leftward swipe reaches parent drawer handler untouched
      const row1 = view.container.querySelector("[data-gtd-swipe-row='t1']") as HTMLElement;
      assert.ok(row1);
      assert.equal(row1.hasAttribute("data-no-sidebar-swipe"), false);
      let drawerReceivedLeftMove = false;
      const onDrawerMove = (event: Event) => {
        if (!event.defaultPrevented) drawerReceivedLeftMove = true;
      };
      view.container.addEventListener("touchmove", onDrawerMove);
      act(() => {
        dispatchTouch(row1, "touchstart", 260, 20);
        dispatchTouch(row1, "touchmove", 140, 20);
        dispatchTouch(row1, "touchend", 140, 20);
      });
      view.container.removeEventListener("touchmove", onDrawerMove);
      assert.equal(drawerReceivedLeftMove, true);
      assert.equal(row1.getAttribute("data-gtd-swipe-state"), "closed");

      // Half rightward swipe on t1 reveals Archive, Pin, and Mark read; tap Mark read -> bb--core/read
      act(() => {
        dispatchTouch(row1, "touchstart", 20, 20);
        dispatchTouch(row1, "touchmove", 160, 20);
        dispatchTouch(row1, "touchend", 160, 20);
      });
      assert.equal(row1.getAttribute("data-gtd-swipe-state"), "open");
      assert.deepEqual(bridge.posted, []);
      fireEvent.click(within(row1).getByRole("button", { name: "Mark read" }));
      await waitFor(() => assert.deepEqual(host.calls.read, [["t1", true]]));

      // Half rightward swipe on t2 -> tap Pin -> bb--core/pin
      const row2 = view.container.querySelector("[data-gtd-swipe-row='t2']") as HTMLElement;
      act(() => {
        dispatchTouch(row2, "touchstart", 20, 20);
        dispatchTouch(row2, "touchmove", 160, 20);
        dispatchTouch(row2, "touchend", 160, 20);
      });
      fireEvent.click(within(row2).getByRole("button", { name: "Pin" }));
      await waitFor(() => assert.deepEqual(host.calls.pin, [["t2", true]]));

      // Full rightward swipe on t2 -> selection haptic once + bb--core/archive
      act(() => {
        dispatchTouch(row2, "touchstart", 20, 20);
        dispatchTouch(row2, "touchmove", 140, 20);
        dispatchTouch(row2, "touchmove", 280, 20);
        dispatchTouch(row2, "touchend", 280, 20);
      });
      assert.deepEqual(bridge.posted, [{ type: "haptic", kind: "selection" }]);
      await waitFor(() => assert.deepEqual(host.calls.archive, ["t2"]));

      // Captain row rightward swipe only offers Pin and Read/Unread, never Archive
      const capRow = view.container.querySelector("[data-gtd-swipe-row='cap-1']") as HTMLElement;
      act(() => {
        dispatchTouch(capRow, "touchstart", 20, 20);
        dispatchTouch(capRow, "touchmove", 130, 20);
        dispatchTouch(capRow, "touchend", 130, 20);
      });
      assert.ok(within(capRow).getByRole("button", { name: "Pin" }));
      assert.ok(within(capRow).getByRole("button", { name: "Mark unread" }));
      assert.equal(within(capRow).queryByRole("button", { name: "Archive" }), null);

      // Tapping a project header while a row is open closes the row and does not fold the group
      const betaToggle = view.getByRole("button", { name: /^Beta project/ });
      assert.equal(betaToggle.getAttribute("aria-expanded"), "true");
      act(() => {
        dispatchTouch(betaToggle, "touchstart", 60, 120);
        dispatchTouch(betaToggle, "touchend", 60, 120);
        fireEvent.click(betaToggle);
      });
      assert.equal(capRow.getAttribute("data-gtd-swipe-state"), "closed");
      assert.equal(betaToggle.getAttribute("aria-expanded"), "true");
    });

    it("nests a Captain-origin crew child under its Captain and keeps Archive on rightward swipe", () => {
      const host = makeHost([
        makeThread("cap-1", { originPluginId: "captain", projectId: "proj-captain" }),
        makeThread("cap-crew", {
          originPluginId: "captain",
          parentThreadId: "cap-1",
          projectId: "proj-1",
        }),
      ]);
      const view = mountInbox(host, true);
      const capRow = view.container.querySelector("[data-gtd-swipe-row='cap-1']") as HTMLElement;
      assert.ok(capRow);
      assert.equal(view.container.querySelector("[data-gtd-swipe-row='cap-crew']"), null);

      fireEvent.click(
        within(capRow).getByRole("button", { name: "Expand children of Thread cap-1" }),
      );
      const crewRow = view.container.querySelector(
        "[data-gtd-swipe-row='cap-crew']",
      ) as HTMLElement;
      assert.ok(crewRow);

      act(() => {
        dispatchTouch(crewRow, "touchstart", 20, 20);
        dispatchTouch(crewRow, "touchmove", 130, 20);
        dispatchTouch(crewRow, "touchend", 130, 20);
      });
      assert.ok(within(crewRow).getByRole("button", { name: "Archive" }));
      assert.ok(within(crewRow).getByRole("button", { name: "Pin" }));
      assert.ok(within(crewRow).getByRole("button", { name: "Mark unread" }));
    });

    function swipeParts(row: HTMLElement) {
      return {
        backdrop: row.querySelector(".gtd-swipe-backdrop") as HTMLElement | null,
        labels: () =>
          Array.from(row.querySelectorAll<HTMLElement>("[data-gtd-swipe-tile-inner]")).map(
            (node) => node.style.opacity,
          ),
      };
    }
    async function waitPastSettle() {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 300));
      });
    }

    it("keeps the archive colour while an overscrolled release settles back to open", async () => {
      reducedMotion = false;
      const host = makeHost([makeThread("t1")]);
      const view = mountInbox(host, true);
      const row = view.container.querySelector("[data-gtd-swipe-row='t1']") as HTMLElement;
      // 210px: past the 192px reveal width, short of the 228px full-swipe threshold.
      act(() => {
        dispatchTouch(row, "touchstart", 20, 20);
        dispatchTouch(row, "touchmove", 240, 20);
      });
      assert.equal(swipeParts(row).backdrop?.style.opacity, "1");
      act(() => {
        dispatchTouch(row, "touchend", 240, 20);
      });
      assert.equal(row.getAttribute("data-gtd-swipe-state"), "open");
      assert.equal(swipeParts(row).backdrop?.style.opacity, "1");
      await waitPastSettle();
      assert.equal(swipeParts(row).backdrop?.style.opacity, "0");
      assert.deepEqual(swipeParts(row).labels(), ["1", "1", "1"]);
    });

    it("keeps the archive colour while a full-swipe release slides the row home", async () => {
      reducedMotion = false;
      const host = makeHost([makeThread("t1")]);
      const view = mountInbox(host, true);
      const row = view.container.querySelector("[data-gtd-swipe-row='t1']") as HTMLElement;
      act(() => {
        dispatchTouch(row, "touchstart", 20, 20);
        dispatchTouch(row, "touchmove", 140, 20);
        dispatchTouch(row, "touchmove", 280, 20);
      });
      assert.equal(row.getAttribute("data-gtd-swipe-state"), "armed");
      act(() => {
        dispatchTouch(row, "touchend", 280, 20);
      });
      assert.equal(swipeParts(row).backdrop?.style.opacity, "1");
      assert.deepEqual(swipeParts(row).labels(), ["0", "0", "0"]);
      await waitFor(() => assert.deepEqual(host.calls.archive, ["t1"]));
      await waitPastSettle();
      assert.equal(row.getAttribute("data-gtd-swipe-state"), "closed");
      assert.equal(swipeParts(row).backdrop, null);
    });

    it("fades each covered label in once the settle slide uncovers its tile", () => {
      reducedMotion = false;
      const host = makeHost([makeThread("t1")]);
      const view = mountInbox(host, true);
      const row = view.container.querySelector("[data-gtd-swipe-row='t1']") as HTMLElement;
      // 100px uncovers Archive (64px) and 36px of Pin, below the label fade-in.
      act(() => {
        dispatchTouch(row, "touchstart", 20, 20);
        dispatchTouch(row, "touchmove", 130, 20);
      });
      assert.deepEqual(swipeParts(row).labels(), ["1", "0", "0"]);
      const fading = () =>
        Array.from(row.querySelectorAll("[data-gtd-swipe-tile-inner]")).map((node) =>
          node.hasAttribute("data-gtd-swipe-label-fade"),
        );
      // The row slides from 100px to the 192px it opens to.
      const pin = labelRevealDelayMs(1, 100, 192, 192)!;
      const read = labelRevealDelayMs(2, 100, 192, 192)!;
      assert.ok(pin > 0 && pin < read, `Pin at ${pin}ms, Read at ${read}ms`);
      assert.ok(
        read + SWIPE_LABEL_FADE_MS <= SWIPE_SETTLE_MS,
        "Read's fade ends within the settle",
      );
      jest.useFakeTimers();
      try {
        act(() => {
          dispatchTouch(row, "touchend", 130, 20);
        });
        assert.equal(row.getAttribute("data-gtd-swipe-state"), "open");
        assert.deepEqual(swipeParts(row).labels(), ["1", "0", "0"]);
        act(() => {
          jest.advanceTimersByTime(pin - 1);
        });
        assert.deepEqual(swipeParts(row).labels(), ["1", "0", "0"], "Pin is still covered");
        act(() => {
          jest.advanceTimersByTime(1);
        });
        assert.deepEqual(swipeParts(row).labels(), ["1", "1", "0"]);
        assert.deepEqual(fading(), [false, true, false]);
        act(() => {
          jest.advanceTimersByTime(read - pin - 1);
        });
        assert.deepEqual(swipeParts(row).labels(), ["1", "1", "0"], "Read is still covered");
        act(() => {
          jest.advanceTimersByTime(1);
        });
        assert.deepEqual(swipeParts(row).labels(), ["1", "1", "1"]);
        assert.deepEqual(fading(), [false, true, true]);
        act(() => {
          jest.advanceTimersByTime(SWIPE_SETTLE_MS);
        });
        assert.deepEqual(swipeParts(row).labels(), ["1", "1", "1"]);
        // The settle's end leaves the fades running.
        assert.deepEqual(fading(), [false, true, true]);
        act(() => {
          dispatchTouch(row, "touchstart", 200, 20);
          dispatchTouch(row, "touchmove", 150, 20);
        });
        assert.deepEqual(fading(), [false, false, false], "a drag sets labels at once");
      } finally {
        jest.useRealTimers();
      }
    });

    // A flick can end before React mounts the tray: its labels then start
    // hidden and rise on the settle's schedule, not at the target at once.
    it("raises the labels of a tray that mounts mid-settle on the same schedule", () => {
      reducedMotion = false;
      const host = makeHost([makeThread("t1")]);
      const view = mountInbox(host, true);
      const row = view.container.querySelector("[data-gtd-swipe-row='t1']") as HTMLElement;
      const pin = labelRevealDelayMs(1, 100, 192, 192)!;
      const read = labelRevealDelayMs(2, 100, 192, 192)!;
      jest.useFakeTimers();
      try {
        act(() => {
          dispatchTouch(row, "touchstart", 20, 20);
          dispatchTouch(row, "touchmove", 130, 20);
          dispatchTouch(row, "touchend", 130, 20);
        });
        assert.equal(row.getAttribute("data-gtd-swipe-state"), "open");
        assert.deepEqual(swipeParts(row).labels(), ["0", "0", "0"]);
        act(() => {
          jest.advanceTimersByTime(0);
        });
        assert.deepEqual(swipeParts(row).labels(), ["1", "0", "0"], "Archive is already uncovered");
        act(() => {
          jest.advanceTimersByTime(pin);
        });
        assert.deepEqual(swipeParts(row).labels(), ["1", "1", "0"]);
        act(() => {
          jest.advanceTimersByTime(read - pin);
        });
        assert.deepEqual(swipeParts(row).labels(), ["1", "1", "1"]);
      } finally {
        jest.useRealTimers();
      }
    });

    it("shows every uncovered label as the row settles under reduced motion", () => {
      const host = makeHost([makeThread("t1")]);
      const view = mountInbox(host, true);
      const row = view.container.querySelector("[data-gtd-swipe-row='t1']") as HTMLElement;
      act(() => {
        dispatchTouch(row, "touchstart", 20, 20);
        dispatchTouch(row, "touchmove", 130, 20);
      });
      assert.deepEqual(swipeParts(row).labels(), ["1", "0", "0"]);
      act(() => {
        dispatchTouch(row, "touchend", 130, 20);
      });
      assert.equal(row.getAttribute("data-gtd-swipe-state"), "open");
      assert.deepEqual(swipeParts(row).labels(), ["1", "1", "1"]);
    });

    it("drops the archive colour at once when an overscrolled release settles under reduced motion", () => {
      const host = makeHost([makeThread("t1")]);
      const view = mountInbox(host, true);
      const row = view.container.querySelector("[data-gtd-swipe-row='t1']") as HTMLElement;
      act(() => {
        dispatchTouch(row, "touchstart", 20, 20);
        dispatchTouch(row, "touchmove", 240, 20);
        dispatchTouch(row, "touchend", 240, 20);
      });
      assert.equal(row.getAttribute("data-gtd-swipe-state"), "open");
      assert.equal(swipeParts(row).backdrop?.style.opacity, "0");
      assert.deepEqual(swipeParts(row).labels(), ["1", "1", "1"]);
    });

    it("leaves desktop fine-pointer rows free of swipe wrappers and data-no-sidebar-swipe", () => {
      setCoarsePointer(false);
      const host = makeHost([makeThread("t1")]);
      const view = mountInbox(host, false);
      assert.equal(view.container.querySelector("[data-gtd-swipe-row]"), null);
      assert.equal(view.container.querySelector("[data-no-sidebar-swipe]"), null);
    });
  });

  describe("ThreadInbox pull-to-refresh and onResume (deduplicated)", () => {
    it("refreshes gtd-sidebar RPCs, Captain, and hidden workers once on pull-to-refresh", async () => {
      const bridge = installFakeBridge();
      const host = makeHost(
        [makeThread("t1")],
        [{ id: "captain", enabled: true, status: "running" }],
      );
      const view = mountInbox(host, true);
      const scroller = view.container.querySelector(
        "[data-gtd-thread-scroll='compact']",
      ) as HTMLElement;
      assert.ok(scroller);
      scroller.scrollTop = 0;

      // Wait for initial mount worker lookup to settle so we count only the refresh delta
      await waitFor(() => assert.ok(host.calls.workerListCalls > 0));
      const workersBefore = host.calls.workerListCalls;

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
        assert.equal(host.calls.rpcRefresh, 1);
        assert.equal(host.calls.captainRefetch, 1);
        assert.ok(host.calls.workerListCalls > workersBefore);
      });
    });

    it("refreshes once on native shell resume and cleans up on unmount", async () => {
      const bridge = installFakeBridge();
      const host = makeHost(
        [makeThread("t1")],
        [{ id: "captain", enabled: true, status: "running" }],
      );
      const view = mountInbox(host, true);
      assert.equal(bridge.listenerCount(), 1);
      await waitFor(() => assert.ok(host.calls.workerListCalls > 0));
      const workersBefore = host.calls.workerListCalls;

      act(() => {
        bridge.emit({ type: "pause" });
      });
      assert.equal(host.calls.rpcRefresh, 0);
      assert.equal(host.calls.captainRefetch, 0);

      act(() => {
        bridge.emit({ type: "resume" });
      });
      await waitFor(() => {
        assert.equal(host.calls.rpcRefresh, 1);
        assert.equal(host.calls.captainRefetch, 1);
        assert.ok(host.calls.workerListCalls > workersBefore);
      });

      view.unmount();
      assert.equal(bridge.listenerCount(), 0);
    });

    it("closes the pull spinner after 10s when Captain's refetch never settles (offline)", async () => {
      const host = makeHost(
        [makeThread("t1")],
        [{ id: "captain", enabled: true, status: "running" }],
      );
      host.captainRefetchHangs = true;
      const view = mountInbox(host, true);
      const scroller = view.container.querySelector(
        "[data-gtd-thread-scroll='compact']",
      ) as HTMLElement;
      scroller.scrollTop = 0;
      await waitFor(() => assert.ok(host.calls.workerListCalls > 0));

      jest.useFakeTimers();
      try {
        act(() => {
          dispatchTouch(scroller, "touchstart", 120, 40);
          dispatchTouch(scroller, "touchmove", 120, 220);
          dispatchTouch(scroller, "touchend", 120, 220);
        });
        assert.equal(host.calls.captainRefetch, 1);
        await act(async () => {
          jest.advanceTimersByTime(SIDEBAR_REFRESH_MAX_WAIT_MS - 1);
        });
        assert.equal(scroller.getAttribute("data-gtd-pull-state"), "refreshing");
        await act(async () => {
          jest.advanceTimersByTime(1);
        });
        // The indicator's settle transition, then idle.
        await act(async () => {
          jest.runOnlyPendingTimers();
        });
        assert.equal(scroller.getAttribute("data-gtd-pull-state"), "idle");
      } finally {
        jest.useRealTimers();
      }
    });

    it("closes the pull spinner after 10s when gtd-sidebar's own reads never land", async () => {
      const listeners = new Set<() => void>();
      const host = makeHost([makeThread("t1")]);
      host.rpcRefreshing = {
        current: false,
        listeners,
        set(value: boolean) {
          this.current = value;
          for (const listener of listeners) listener();
        },
      };
      const view = mountInbox(host, true);
      const scroller = view.container.querySelector(
        "[data-gtd-thread-scroll='compact']",
      ) as HTMLElement;
      scroller.scrollTop = 0;

      jest.useFakeTimers();
      try {
        act(() => {
          dispatchTouch(scroller, "touchstart", 120, 40);
          dispatchTouch(scroller, "touchmove", 120, 220);
          dispatchTouch(scroller, "touchend", 120, 220);
        });
        assert.equal(host.rpcRefreshing.current, true);
        await act(async () => {
          jest.advanceTimersByTime(SIDEBAR_REFRESH_MAX_WAIT_MS - 1);
        });
        assert.equal(scroller.getAttribute("data-gtd-pull-state"), "refreshing");
        await act(async () => {
          jest.advanceTimersByTime(1);
        });
        await act(async () => {
          jest.runOnlyPendingTimers();
        });
        assert.equal(scroller.getAttribute("data-gtd-pull-state"), "idle");
        assert.equal(host.rpcRefreshing.current, true, "the read is still pending");
      } finally {
        jest.useRealTimers();
      }
    });

    it("keeps the pull spinner open until rpcRefresh.isRefreshing settles past the 280ms dwell (L3)", async () => {
      const listeners = new Set<() => void>();
      const rpcRefreshing = {
        current: false,
        listeners,
        set(value: boolean) {
          this.current = value;
          for (const listener of listeners) listener();
        },
      };
      const host = makeHost([makeThread("t1")]);
      host.rpcRefreshing = rpcRefreshing;
      const view = mountInbox(host, true);
      const scroller = view.container.querySelector(
        "[data-gtd-thread-scroll='compact']",
      ) as HTMLElement;
      scroller.scrollTop = 0;

      act(() => {
        dispatchTouch(scroller, "touchstart", 120, 40);
        dispatchTouch(scroller, "touchmove", 120, 220);
        dispatchTouch(scroller, "touchend", 120, 220);
      });
      assert.equal(scroller.getAttribute("data-gtd-pull-state"), "refreshing");

      // Past the 280ms minimum dwell, spinner MUST still be refreshing while isRefreshing is true
      await act(async () => {
        await new Promise((r) => setTimeout(r, 360));
      });
      assert.equal(scroller.getAttribute("data-gtd-pull-state"), "refreshing");

      // Once gtd-sidebar's own RPC reads land (isRefreshing -> false), spinner settles to idle
      act(() => {
        rpcRefreshing.set(false);
      });
      await waitFor(() => assert.equal(scroller.getAttribute("data-gtd-pull-state"), "idle"));
    });
  });

  describe("Project group actions on coarse touch vs narrow fine pointer", () => {
    it("opens the kit DropdownMenu bottom sheet on coarse long-press and suppresses the trailing touchend click", async () => {
      setCoarsePointer(true);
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
      let endEvent!: Event;
      act(() => {
        endEvent = dispatchTouch(newThreadBtn, "touchend", 350, 40);
      });
      // Standard touch suppression prevents the browser's synthetic trailing click
      assert.equal(endEvent.defaultPrevented, true);

      const sheet = await screen.findByRole("dialog", { name: "Alpha project actions" });
      assert.equal(sheet.hasAttribute("data-persistent-drawer-content"), true);
      assert.ok(sheet.querySelector("[data-persistent-drawer-handle]"));
      // The drawer opens under the finger still held on the header, where iOS's
      // selection hold lands next: neither the backdrop nor the menu is selectable.
      const backdrop = document.querySelector<HTMLElement>(
        '[data-persistent-drawer-backdrop][data-state="open"]',
      );
      assert.ok(backdrop?.classList.contains("select-none"));

      // Kit DropdownMenu renders menuitem controls inside the drawer
      const moveDownItem = await within(sheet).findByRole("menuitem", { name: "Move down" });
      assert.ok(within(sheet).getByRole("menuitem", { name: "New thread in Alpha" }));
      assert.ok(moveDownItem.closest("div.select-none.overflow-y-auto"));

      bridge.posted.length = 0;
      fireEvent.click(moveDownItem);
      assert.deepEqual(bridge.posted, [{ type: "haptic", kind: "selection" }]);
      assert.equal(host.calls.reorder.length, 1);
      assert.equal(host.calls.reorder[0]!.projectId, "proj-1");
    });

    it("keeps right-click and Shift+F10 desktop context menu on narrow fine-pointer windows", async () => {
      setCoarsePointer(false);
      const host = makeHost([
        makeThread("t1", { projectId: "proj-1" }),
        makeThread("t2", { projectId: "proj-2" }),
      ]);
      const view = mountInbox(host, true);

      const alphaToggle = view.getByRole("button", { name: /^Alpha project/ });

      // Mouse hold on narrow fine pointer must NOT open the touch sheet
      fireEvent.mouseDown(alphaToggle, { button: 0, clientX: 60, clientY: 20 });
      await act(async () => {
        await new Promise((r) => setTimeout(r, IOS_LONG_PRESS_MS + 60));
      });
      fireEvent.mouseUp(alphaToggle);
      assert.equal(screen.queryByRole("dialog", { name: "Alpha project actions" }), null);

      // Right-click opens the desktop context menu
      fireEvent.contextMenu(alphaToggle, { clientX: 60, clientY: 20 });
      const moveDown = await screen.findByRole("menuitem", { name: "Move down" });
      assert.ok(moveDown);
      fireEvent.keyDown(moveDown, { key: "Escape" });

      // Shift+F10 also opens the desktop context menu
      fireEvent.keyDown(alphaToggle, { key: "F10", shiftKey: true });
      const moveDownKbd = await screen.findByRole("menuitem", { name: "Move down" });
      assert.ok(moveDownKbd);
    });

    it("composes header onPointerCancel with Radix ContextMenuTrigger so cancelled touch holds never open the menu (L5)", async () => {
      setCoarsePointer(true);
      const host = makeHost([
        makeThread("t1", { projectId: "proj-1" }),
        makeThread("t2", { projectId: "proj-2" }),
      ]);
      // Wide coarse screen (e.g. tablet): ContextMenuTrigger wraps ProjectGroupHeader
      const view = mountInbox(host, false);
      const header = view.container.querySelector(".gtd-project-group-header") as HTMLElement;
      assert.ok(header);

      const pointerDown = new window.Event("pointerdown", { bubbles: true, cancelable: true });
      Object.defineProperty(pointerDown, "pointerType", { value: "touch" });
      Object.defineProperty(pointerDown, "button", { value: 0 });
      const pointerCancel = new window.Event("pointercancel", { bubbles: true, cancelable: true });
      Object.defineProperty(pointerCancel, "pointerType", { value: "touch" });

      act(() => {
        header.dispatchEvent(pointerDown);
        header.dispatchEvent(pointerCancel);
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 750));
      });
      assert.equal(screen.queryByRole("menuitem", { name: "Move down" }), null);
    });

    it("renders NewCaptainDialog as a ResponsiveDrawerShell bottom sheet on compact viewports", async () => {
      const host = makeHost(
        [makeThread("t1", { projectId: "proj-1" })],
        [{ id: "captain", enabled: true, status: "running" }],
      );
      mountInbox(host, true);

      await waitFor(() => {
        act(() => openNewCaptain());
        const dialog = screen.getByRole("dialog", { name: "New Captain" });
        assert.equal(dialog.hasAttribute("data-persistent-drawer-content"), true);
        assert.ok(dialog.querySelector("[data-persistent-drawer-handle]"));
      });
    });
  });
}
