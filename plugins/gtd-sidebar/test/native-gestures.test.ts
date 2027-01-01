import assert from "node:assert/strict";
import { afterEach, describe, it, vi } from "vite-plus/test";
import type {
  PluginSidebarThread,
  PluginSidebarThreadsState,
  PluginThreadActionEntry,
  PluginThreadListProps,
} from "@get-bb/plugin-sdk/app";
import type { LifecycleApi } from "../hooks/use-lifecycle.ts";
import {
  EMPTY_QUEUE,
  deferred,
  dispatchTouch as dispatchTouches,
  installFakeNativeBridge,
  installInboxDomShims,
  makeLifecycleApi,
  makeSidebarProjects,
  makeSidebarThread,
  withOpenGate,
} from "./helpers.ts";

{
  const { setCoarsePointer, setReducedMotion } = installInboxDomShims({
    coarsePointer: true,
    reducedMotion: true,
    viewport: 844,
    clientWidth: { swipeRow: 320, fallback: 390 },
  });

  const { act, cleanup, fireEvent, screen, waitFor, within } =
    await import("@testing-library/react");
  const { installTestPluginRuntime, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
  installTestPluginRuntime();
  const { createContext, createElement, useCallback, useContext, useMemo } = await import("react");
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
    /** bb's answer that says which machine is the main one. */
    config?: () => Promise<{ primaryHostId: string }>;
  }

  const HostContext = createContext<HostState | null>(null);
  function useHost() {
    const host = useContext(HostContext);
    assert.ok(host);
    return host;
  }

  const fakeSdkByCalls = new WeakMap<HostCalls, Record<string, unknown>>();
  vi.doMock("@get-bb/plugin-sdk/app", () => ({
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
            queue: EMPTY_QUEUE,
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
          system: { config: host.config ?? (async () => ({ primaryHostId: "host-local" })) },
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
  const openGate = await withOpenGate();
  vi.doMock("../hooks/use-list-gate.ts", () => openGate);
  vi.doMock("../hooks/use-lifecycle.ts", () => ({ useLifecycle: () => useHost().lifecycle }));
  const { isLongLivedThread } = await import("../lib/long-lived.ts");
  const EMPTY_NEEDS_YOU: Readonly<Record<string, number>> = {};
  const NO_HIDDEN: ReadonlySet<string> = new Set();
  vi.doMock("../hooks/use-captain.ts", () => ({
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
      }, [host]);
      return useMemo(
        () => ({
          available,
          captainIds,
          hiddenIds: NO_HIDDEN,
          shelvedIds: NO_HIDDEN,
          needsYou: EMPTY_NEEDS_YOU,
          uncounted: NO_HIDDEN,
          placed: true,
          read: { name: "Captains", state: "ready", retry() {} },
          refetch,
        }),
        [available, captainIds, refetch],
      );
    },
  }));

  const { ThreadInbox } = await import("../components/inbox/thread-inbox.tsx");
  const { openNewCaptain } = await import("../lib/sidebar-actions-bridge.ts");
  const { IOS_LONG_PRESS_MS } = await import("../hooks/use-ios-long-press.ts");
  const { labelRevealDelayMs, SWIPE_LABEL_FADE_MS, SWIPE_SETTLE_MS } =
    await import("../lib/swipe-settle.ts");

  const makeThread = (id: string, overrides: Partial<PluginSidebarThread> = {}) =>
    makeSidebarThread(id, {
      projectId: "proj-1",
      title: `Thread ${id}`,
      displayTitle: `Thread ${id}`,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      latestAttentionAt: 1_700_000_000_000,
      ...overrides,
    });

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
    return {
      calls,
      lifecycle: makeLifecycleApi([], { wakeAtFor: () => null, snoozedAtFor: () => null }),
      plugins,
      sidebar: {
        status: "ready",
        experimental_archived: null,
        threads,
        projects: makeSidebarProjects([
          {
            id: "proj-1",
            name: "Alpha",
            href: "/projects/proj-1",
            settingsHref: "/projects/proj-1/settings",
          },
          {
            id: "proj-2",
            name: "Beta",
            href: "/projects/proj-2",
            settingsHref: "/projects/proj-2/settings",
          },
        ]),
        sections: [],
      },
    };
  }

  /** bb's registry for one thread: it reads only the id and resolves the thread itself. */
  function makeThreadActions(host: HostState) {
    const calls = host.calls;
    return ({ id }: { id: string }): PluginThreadActionEntry[] => {
      const target = host.sidebar.threads.find((thread) => thread.id === id);
      if (target === undefined) return [];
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
      experimental_scrollElement: document.createElement("div"),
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
        threadActions: makeThreadActions(host),
        settings: { groupThreadsByProject: true },
      },
    );
  }

  const dispatchTouch = (
    target: Element,
    type: "touchstart" | "touchmove" | "touchend" | "touchcancel",
    clientX: number,
    clientY: number,
  ) => dispatchTouches(target, type, [{ clientX, clientY }]);
  const installFakeBridge = () => installFakeNativeBridge();

  afterEach(() => {
    cleanup();
    setCoarsePointer(true);
    setReducedMotion(true);
    delete (window as { bb?: unknown }).bb;
  });

  describe("ThreadInbox one-side rightward swipe actions", () => {
    it("settles nothing from a placeholder, and the thread once its row is drawn", async () => {
      localStorage.clear();
      const config = deferred<{ primaryHostId: string }>();
      const host = makeHost([
        // A family in the Captains' project sits beside the folders, where it waits.
        makeThread("cap-1", { originPluginId: "captain", projectId: "proj-captain" }),
        makeThread("parent", { projectId: "proj-captain", isPinned: true, pinnedAt: 1 }),
        makeThread("child", { projectId: "proj-captain", parentThreadId: "parent" }),
        makeThread("t1", { projectId: "proj-1" }),
        makeThread("t2", { projectId: "proj-2" }),
      ]);
      const machine = { id: "host-local", name: "Local", experimental_icon: "machine:unknown" };
      host.sidebar = {
        ...host.sidebar,
        threads: host.sidebar.threads.map((thread) => ({ ...thread, host: machine })),
      };
      host.config = () => config.promise;
      const view = mountInbox(host, true);
      const row = view.container.querySelector("[data-gtd-swipe-row='parent']") as HTMLElement;
      const link = () => row.querySelector("a[data-sidebar-thread-id]");
      const swipe = (to: number) =>
        act(async () => {
          dispatchTouch(row, "touchstart", 20, 20);
          dispatchTouch(row, "touchmove", 140, 20);
          dispatchTouch(row, "touchmove", to, 20);
          dispatchTouch(row, "touchend", to, 20);
        });
      assert.ok(link() === null, "the family waits for its machine");
      for (const to of [160, 280]) {
        await swipe(to);
        assert.equal(row.getAttribute("data-gtd-swipe-state"), "closed");
      }
      assert.deepEqual(host.calls.archive, []);

      await act(async () => config.resolve({ primaryHostId: "host-local" }));
      assert.ok(link() !== null);
      await swipe(280);
      await waitFor(() => assert.deepEqual(host.calls.archive, ["parent"]));
    });

    it("opens Archive/Pin/Read on rightward swipe, runs full-swipe Archive, and leaves leftward swipe for bb drawer", async () => {
      const bridge = installFakeBridge();
      const host = makeHost([
        makeThread("t1", { isUnread: true, projectId: "proj-1" }),
        makeThread("t2", { pinnedAt: null, projectId: "proj-2" }),
        // Keeps Beta's group on Next Action once t2's settle draws at once.
        makeThread("t3", { projectId: "proj-2" }),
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

    it("keeps the archive colour while a full-swipe release slides a parent home for bb's confirmation", async () => {
      setReducedMotion(false);
      // A childless row leaves for Settled at once; a parent stays while bb may ask.
      const host = makeHost([makeThread("t1"), makeThread("t1-child", { parentThreadId: "t1" })]);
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
      setReducedMotion(false);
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
      vi.useFakeTimers();
      try {
        act(() => {
          dispatchTouch(row, "touchend", 130, 20);
        });
        assert.equal(row.getAttribute("data-gtd-swipe-state"), "open");
        assert.deepEqual(swipeParts(row).labels(), ["1", "0", "0"]);
        act(() => {
          vi.advanceTimersByTime(pin - 1);
        });
        assert.deepEqual(swipeParts(row).labels(), ["1", "0", "0"], "Pin is still covered");
        act(() => {
          vi.advanceTimersByTime(1);
        });
        assert.deepEqual(swipeParts(row).labels(), ["1", "1", "0"]);
        assert.deepEqual(fading(), [false, true, false]);
        act(() => {
          vi.advanceTimersByTime(read - pin - 1);
        });
        assert.deepEqual(swipeParts(row).labels(), ["1", "1", "0"], "Read is still covered");
        act(() => {
          vi.advanceTimersByTime(1);
        });
        assert.deepEqual(swipeParts(row).labels(), ["1", "1", "1"]);
        assert.deepEqual(fading(), [false, true, true]);
        act(() => {
          vi.advanceTimersByTime(SWIPE_SETTLE_MS);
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
        vi.useRealTimers();
      }
    });

    // A flick can end before React mounts the tray: its labels then start
    // hidden and rise on the settle's schedule, not at the target at once.
    it("raises the labels of a tray that mounts mid-settle on the same schedule", () => {
      setReducedMotion(false);
      const host = makeHost([makeThread("t1")]);
      const view = mountInbox(host, true);
      const row = view.container.querySelector("[data-gtd-swipe-row='t1']") as HTMLElement;
      const pin = labelRevealDelayMs(1, 100, 192, 192)!;
      const read = labelRevealDelayMs(2, 100, 192, 192)!;
      vi.useFakeTimers();
      try {
        act(() => {
          dispatchTouch(row, "touchstart", 20, 20);
          dispatchTouch(row, "touchmove", 130, 20);
          dispatchTouch(row, "touchend", 130, 20);
        });
        assert.equal(row.getAttribute("data-gtd-swipe-state"), "open");
        assert.deepEqual(swipeParts(row).labels(), ["0", "0", "0"]);
        act(() => {
          vi.advanceTimersByTime(0);
        });
        assert.deepEqual(swipeParts(row).labels(), ["1", "0", "0"], "Archive is already uncovered");
        act(() => {
          vi.advanceTimersByTime(pin);
        });
        assert.deepEqual(swipeParts(row).labels(), ["1", "1", "0"]);
        act(() => {
          vi.advanceTimersByTime(read - pin);
        });
        assert.deepEqual(swipeParts(row).labels(), ["1", "1", "1"]);
      } finally {
        vi.useRealTimers();
      }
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
      // selection hold lands next, so the whole panel opts out of selection.
      assert.ok(sheet.classList.contains("select-none"));

      // Kit DropdownMenu renders menuitem controls inside the drawer
      const moveDownItem = await within(sheet).findByRole("menuitem", { name: "Move down" });
      assert.ok(within(sheet).getByRole("menuitem", { name: "New thread in Alpha" }));

      bridge.posted.length = 0;
      fireEvent.click(moveDownItem);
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

      await waitFor(() => {
        act(() => openNewCaptain());
        const dialog = screen.getByRole("dialog", { name: "New Captain" });
        assert.equal(dialog.hasAttribute("data-persistent-drawer-content"), true);
        assert.ok(dialog.querySelector("[data-persistent-drawer-handle]"));
      });
    });
  });
}
