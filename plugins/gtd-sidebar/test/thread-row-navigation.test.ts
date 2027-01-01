import assert from "node:assert/strict";
import { afterAll, afterEach, beforeEach, describe, it, vi } from "vite-plus/test";
import type {
  BbNavigate,
  PluginBoundThreadAction,
  PluginSidebarThread,
  PluginSidebarThreadsState,
  PluginThreadActionEntry,
  PluginThreadListProps,
} from "@get-bb/plugin-sdk/app";
import type { RenderedSlot } from "@get-bb/plugin-sdk/testing/app";
import type { PointerEvent, ReactNode } from "react";
import type { LifecycleApi } from "../hooks/use-lifecycle.ts";
import { archiveCascade } from "../lib/optimistic-settles.ts";
import {
  EMPTY_QUEUE,
  CAPTAIN_RUNNING_PLUGINS,
  deferred,
  installInboxDomShims,
  makeLifecycleApi,
  makeNavItem,
  makeSettledThread,
  makeSidebarProjects,
  makeSidebarThread,
  withOpenGate,
} from "./helpers.ts";

{
  const { window: domWindow, layout, setCoarsePointer, setReducedMotion } = installInboxDomShims();
  const { act, cleanup, configure, fireEvent, screen, waitFor, within } =
    await import("@testing-library/react");
  const { installTestPluginRuntime, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
  installTestPluginRuntime();
  const { createContext, createElement, useContext } = await import("react");
  const sdk = { ...(await import("@get-bb/plugin-sdk/app")) };

  interface HostState {
    listHosts?: () => Promise<{ id: string; machineProviderId: string }[]>;
    /** bb's primary host. Unset leaves the read unanswered, as at startup. */
    primaryHostId?: string | null;
    sidebar: PluginSidebarThreadsState;
    /** What bb's navigation, title write and thread actions run into. */
    actions: HostActions;
    navigate: Partial<BbNavigate>;
    lifecycle: LifecycleApi;
    unarchive: (args: { threadId: string }) => Promise<{ ok: true }>;
    /** bb's "confirm before archiving" setting; unset, the config omits it. */
    confirmThreadArchive?: boolean;
    /**
     * bb's archive request (`sdk.threads.archive`). Unset, it records the
     * thread in `actions.archive` and archives it alone.
     */
    archiveRequest?: (args: {
      threadId: string;
    }) => Promise<{ ok: true; archivedThreadIds: string[] }>;
    /** bb's threads as its server has them now; unset, the sidebar's first list. */
    bbThreads?: () => readonly PluginSidebarThread[];
    /** bb's `threads.list` for threads asked for by id; unset, bb knows none of them. */
    readThreads?: (args: {
      threadIds?: readonly string[];
      includeHidden?: boolean;
      signal?: AbortSignal;
    }) => Promise<readonly PluginSidebarThread[]>;
    /** Hidden children bb has and the sidebar's list never shows, by parent. */
    hiddenChildren?: Readonly<Record<string, readonly string[]>>;
    /** A plugin's per-thread notification level, offered as a choice list. */
    notifications?: Readonly<Record<string, string>>;
    /**
     * The key that choice list registers under. The touch sheet hides
     * push-notifications' own, so a sheet test registers it as another plugin's.
     */
    notificationsKey?: string;
    splitThreads: readonly string[];
    focusedSplitThread?: string;
    splitEnabled: boolean;
    onSplitPointerDown: (threadId: string, event: PointerEvent<HTMLElement>) => void;
    /** Hold the shelves until the saved machine choice loads, as bb does. */
    /** bb's plugin list; unset lists none, as a bb without Captain does. */
    plugins?: readonly { id: string; enabled: boolean; status: string }[];
    /** Override `sdk.plugins.list` for pending/counting availability tests. */
    listPlugins?: () => Promise<{
      plugins: readonly { id: string; enabled: boolean; status: string }[];
    }>;
  }

  /** bb's own reads of its threads, answered from the host's thread list. */
  function bbThreadReads(host: HostState) {
    const current = () => host.bbThreads?.() ?? host.sidebar.threads;
    return {
      experimental_listCascade: async ({ threadIds }: { threadIds: readonly string[] }) => ({
        threads: threadIds.map((threadId) => ({
          threadId,
          cascadeThreadIds: [...archiveCascade(current(), threadId)],
        })),
      }),
      experimental_listDescendants: async ({ threadIds }: { threadIds: readonly string[] }) => ({
        threads: threadIds.map((threadId) => ({
          threadId,
          descendantIds: [
            ...current()
              .filter((entry) => entry.parentThreadId === threadId)
              .map((entry) => entry.id),
            ...(host.hiddenChildren?.[threadId] ?? []),
          ],
        })),
      }),
      list: async (args?: { sourceThreadId?: string }) =>
        args?.sourceThreadId === undefined
          ? []
          : current().filter((entry) => entry.sourceThreadId === args.sourceThreadId),
      get: async ({ threadId }: { threadId: string }) => {
        const entry = current().find((candidate) => candidate.id === threadId);
        if (entry === undefined) throw new Error("not found");
        return {
          id: threadId,
          archivedAt: entry.isArchived ? (entry.archivedAt ?? 1) : null,
          parentThreadId: entry.parentThreadId,
          lifecycleOwnerThreadId: entry.lifecycleOwnerThreadId,
        };
      },
    };
  }

  const HostContext = createContext<HostState | null>(null);
  function useHost() {
    const host = useContext(HostContext);
    assert.ok(host);
    return host;
  }
  // Share one fake SDK per mounted host (keyed by host.actions, which stays
  // stable across `view.update({ host: { ...host, sidebar } })`), matching bb's
  // single client across CapyNavigation and ThreadInbox.
  const fakeSdkByActions = new WeakMap<HostActions, Record<string, unknown>>();
  // InboxList reads the sidebar once per render, including render-phase retries.
  const inboxRender = vi.fn(() => {});
  vi.doMock("@get-bb/plugin-sdk/app", () => ({
    ...sdk,
    experimental_useSidebarThreads: () => {
      inboxRender();
      return useHost().sidebar;
    },
    // bb's client is stable for the plugin's lifetime; effects keyed on it
    // must not refire on every render here either.
    useSdk: () => {
      const host = useHost();
      let client = fakeSdkByActions.get(host.actions);
      if (client === undefined) {
        const { unarchive, primaryHostId, actions, listHosts, plugins, listPlugins } = host;
        const archive =
          host.archiveRequest ??
          (async ({ threadId }: { threadId: string }) => {
            actions.archive(threadId);
            return { ok: true as const, archivedThreadIds: [threadId] };
          });
        client = {
          threads: {
            archive,
            unarchive,
            ...bbThreadReads(host),
            update: ({ threadId, title }: { threadId: string; title: string }) =>
              actions.rename(threadId, title),
            queue: EMPTY_QUEUE,
            list: async (args: { threadIds?: readonly string[] }) =>
              args.threadIds === undefined ? [] : (host.readThreads?.({ ...args }) ?? []),
          },
          hosts: {
            list:
              listHosts ?? (async () => [{ id: "host-boat", machineProviderId: "boat-sandbox" }]),
          },
          subscribe: () => () => {},
          plugins: {
            list: listPlugins ?? (async () => ({ plugins: plugins ?? [] })),
          },
          system: {
            config: () =>
              primaryHostId === undefined && host.confirmThreadArchive === undefined
                ? new Promise<never>(() => {})
                : Promise.resolve({
                    primaryHostId: primaryHostId ?? null,
                    ...(host.confirmThreadArchive === undefined
                      ? {}
                      : { generalSettings: { confirmThreadArchive: host.confirmThreadArchive } }),
                  }),
          },
        };
        fakeSdkByActions.set(host.actions, client);
      }
      return client;
    },
    useBbNavigate: () => {
      const host = useHost();
      return {
        ...sdk.useBbNavigate(),
        toThread: host.actions.open,
        toCompose: host.actions.openNewThread,
        ...host.navigate,
      };
    },
    experimental_useSidebarThreadSplit: (threadId: string) => {
      const host = useHost();
      return {
        isAvailable: host.splitEnabled,
        layout: host.splitThreads.includes(threadId)
          ? {
              panes: host.splitThreads.map((id) => ({
                paneId: id,
                rect: { x: 0, y: 0, width: 1, height: 1 },
                isMe: id === threadId,
                isFocused: id === host.focusedSplitThread,
              })),
            }
          : null,
        splitProps: host.splitEnabled
          ? {
              onPointerDown: (event: PointerEvent<HTMLElement>) =>
                host.onSplitPointerDown(threadId, event),
            }
          : {},
      };
    },
  }));
  const openGate = await withOpenGate();
  vi.doMock("../hooks/use-list-gate.ts", () => openGate);
  vi.doMock("../hooks/use-lifecycle.ts", () => ({ useLifecycle: () => useHost().lifecycle }));
  // Every row body calls this once per render, and nothing else does.
  const rowBodyRender = vi.spyOn(
    await import("../components/inbox/status-slot.tsx"),
    "useRowDescribedBy",
  );
  const { ThreadInbox } = await import("../components/inbox/thread-inbox.tsx");
  const { CapyNavigation } = await import("../components/nav/capy-navigation.tsx");
  const { settleHeaderAction } = await import("../lib/header-actions.ts");
  const { CompactViewportOverrideProvider } =
    await import("@bb-plugins/ui/hooks/use-compact-viewport");
  const { IOS_LONG_PRESS_MS } = await import("../hooks/use-ios-long-press.ts");

  const thread = (id: string, overrides: Partial<PluginSidebarThread> = {}) =>
    makeSidebarThread(id, { displayTitle: overrides.title ?? id, ...overrides });

  // Settled a minute ago: inside the shelf's window on the inbox's own clock.
  const settledThread = (id: string) => makeSettledThread(id);

  const wakeAt = Date.now() + 3_600_000;
  function lifecycle(snoozedIds: readonly string[] = []) {
    return makeLifecycleApi(
      snoozedIds,
      {
        snooze: vi.fn<LifecycleApi["snooze"]>(() => {}),
        unsnooze: vi.fn<LifecycleApi["unsnooze"]>(() => {}),
      },
      wakeAt,
    );
  }

  /**
   * bb's navigation (`toThread`, `toCompose`), its silent title write, and
   * what each of bb's thread actions does when run.
   */
  function actions() {
    return {
      open: vi.fn<BbNavigate["toThread"]>(() => {}),
      openNewThread: vi.fn<BbNavigate["toCompose"]>(() => {}),
      rename: vi.fn(async (_threadId: string, _title: string) => {}),
      copyLink: vi.fn((_threadId: string) => {}),
      setPinned: vi.fn((_threadId: string, _pinned: boolean) => {}),
      setRead: vi.fn((_threadId: string, _read: boolean) => {}),
      setNotifications: vi.fn((_threadId: string, _level: string | undefined) => {}),
      archive: vi.fn((_threadId: string) => {}),
      requestDelete: vi.fn((_threadId: string) => {}),
    };
  }
  type HostActions = ReturnType<typeof actions>;

  /**
   * bb's thread action registry as it evaluates one thread: its own actions
   * in its menu order and groups, and, where the host sets a level, a
   * plugin's Notifications choice list.
   */
  function registryEntries(
    target: PluginSidebarThread,
    requestRename: (threadId: string) => void,
    host: HostState,
    inbox: PluginThreadListProps,
  ): PluginThreadActionEntry[] {
    const calls = host.actions;
    const entry = (
      key: string,
      group: string,
      action: Omit<PluginBoundThreadAction, "run">,
      run: (value?: string) => void,
    ): PluginThreadActionEntry => ({
      key,
      pluginId: key.slice(0, key.indexOf("/")),
      group,
      action: { ...action, run: async (value) => run(value) },
    });
    const entries: PluginThreadActionEntry[] = [];
    // bb offers no split on a phone, nor for the thread already in focus.
    if (!inbox.isCompactViewport && target.id !== inbox.activeThreadId) {
      entries.push(
        entry("bb--core/split", "1_open", { label: "Open in split", icon: "Columns2" }, () =>
          calls.open(target.id, { split: true }),
        ),
      );
    }
    entries.push(
      entry("bb--core/copyLink", "1_open", { label: "Copy link", icon: "Copy" }, () =>
        calls.copyLink(target.id),
      ),
    );
    const pinned = target.pinnedAt !== null;
    entries.push(
      entry(
        "bb--core/pin",
        "1_state",
        { label: pinned ? "Unpin" : "Pin", icon: pinned ? "PinOff" : "Pin" },
        () => calls.setPinned(target.id, !pinned),
      ),
    );
    entries.push(
      entry(
        "bb--core/read",
        "1_state",
        { label: target.isUnread ? "Mark read" : "Mark unread", icon: "MailOpen" },
        () => calls.setRead(target.id, target.isUnread),
      ),
    );
    const level = host.notifications?.[target.id];
    if (level !== undefined) {
      entries.push(
        entry(
          host.notificationsKey ?? "push-notifications/notifications",
          "1_state",
          {
            label: "Notifications",
            detail: level === "muted" ? "Muted" : "All activity",
            icon: "Notification",
            choices: {
              items: [
                { id: "all", label: "All activity", selected: level === "all" },
                { id: "muted", label: "Muted", selected: level === "muted" },
              ],
              hint: "Children follow their parent.",
            },
          },
          (value) => calls.setNotifications(target.id, value),
        ),
      );
    }
    entries.push(
      entry("bb--core/rename", "2_organize", { label: "Rename", icon: "Edit" }, () =>
        requestRename(target.id),
      ),
    );
    entries.push(
      entry(
        "bb--core/archive",
        "4_lifecycle",
        { label: target.archivedAt === null ? "Archive" : "Unarchive", icon: "Archive" },
        () => calls.archive(target.id),
      ),
    );
    entries.push(
      entry(
        "bb--core/delete",
        "4_lifecycle",
        { label: "Delete", icon: "Trash2", variant: "destructive" },
        () => calls.requestDelete(target.id),
      ),
    );
    return entries;
  }

  function hostState(threads: readonly PluginSidebarThread[]): HostState {
    return {
      sidebar: {
        status: "ready",
        threads,
        experimental_archived: null,
        sections: [],
        projects: makeSidebarProjects(),
      },
      actions: actions(),
      navigate: {},
      lifecycle: lifecycle(),
      unarchive: async () => ({ ok: true }),
      splitThreads: [],
      splitEnabled: true,
      onSplitPointerDown: () => {},
    };
  }

  interface InboxProps {
    host: HostState;
    inbox: PluginThreadListProps;
  }

  function Inbox({ host, inbox }: InboxProps) {
    return createElement(HostContext.Provider, { value: host }, createElement(ThreadInbox, inbox));
  }

  function mount(
    host: HostState,
    inbox: Partial<PluginThreadListProps> = {},
    localMachineId = "",
    options: NonNullable<Parameters<typeof renderSlot>[2]> = {},
    expandFamilies = true,
  ) {
    let current: InboxProps = {
      host,
      inbox: {
        activeProjectId: null,
        activeThreadId: null,
        isCompactViewport: false,
        onNavigate: () => {},
        experimental_scrollElement: document.createElement("div"),
        ...inbox,
      },
    };
    const settings = {
      localMachineId,
      groupThreadsByProject: true,
      ...options.settings,
    };
    const slot = renderSlot({ component: Inbox }, current, {
      // bb hands over only the id and resolves the thread from its own list.
      threadActions: ({ id }, { requestRename }) => {
        const target = current.host.sidebar.threads.find((thread) => thread.id === id);
        return target ? registryEntries(target, requestRename, current.host, current.inbox) : [];
      },
      ...options,
      settings,
    });
    // Layout/navigation fixtures explicitly open families. Default-fold tests
    // leave them closed, as a fresh sidebar does.
    if (expandFamilies) {
      let expand: HTMLElement | undefined;
      while ((expand = slot.queryAllByRole("button", { name: /^Expand children of / })[0])) {
        fireEvent.click(expand);
      }
    }
    return {
      slot,
      setGrouping(enabled: boolean) {
        settings.groupThreadsByProject = enabled;
        slot.lifecycle.rerender(createElement(Inbox, current));
      },
      update(next: Partial<InboxProps>) {
        current = { ...current, ...next };
        slot.lifecycle.rerender(createElement(Inbox, current));
      },
      updateInbox(next: Partial<PluginThreadListProps>) {
        current = { ...current, inbox: { ...current.inbox, ...next } };
        slot.lifecycle.rerender(createElement(Inbox, current));
      },
    };
  }

  function row(slot: RenderedSlot, id: string): HTMLAnchorElement {
    const element = slot.container.querySelector<HTMLAnchorElement>(
      `a[data-sidebar-thread-id="${id}"]`,
    );
    assert.ok(element);
    return element;
  }

  async function openMenu(anchor: HTMLAnchorElement, compact: boolean) {
    if (compact) {
      fireEvent.mouseDown(anchor, { button: 0 });
      await screen.findByRole("menu", { name: "Thread actions" });
      fireEvent.mouseUp(anchor, { button: 0 });
    } else {
      fireEvent.contextMenu(anchor);
    }
  }

  /** The list drops a click within 300 ms of a held press ending; a person's next tap comes later. */
  const pastHeldPress = () => act(() => new Promise((resolve) => setTimeout(resolve, 320)));

  /**
   * Runs `hold` on a clock only it moves, so a busy machine cannot let a held
   * press reach its menu early.
   */
  function onHeldClock(hold: (advance: (ms: number) => void) => void) {
    vi.useFakeTimers();
    const advance = (ms: number) =>
      act(() => {
        vi.advanceTimersByTime(ms);
      });
    try {
      advance(300); // Start beyond the drag click guard's first 200ms.
      hold(advance);
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  }

  function rowIds(slot: RenderedSlot): string[] {
    return Array.from(
      slot.container.querySelectorAll("[data-sidebar-thread-shortcut-target]"),
      (element) => element.getAttribute("data-sidebar-thread-id")!,
    );
  }

  function rowButton(slot: RenderedSlot, id: string, name: string): HTMLElement {
    return within(row(slot, id).parentElement!).getByRole("button", { name });
  }

  beforeEach(() => {
    layout.viewport = 10_000;
    layout.rowHeight = 0;
    setCoarsePointer(false);
    setReducedMotion(true);
    configure({ reactStrictMode: false });
    localStorage.clear();
    // Opened here before, with no Captain hidden. A browser without this copy
    // holds the Captains shelf (list-loading.test.ts).
    localStorage.setItem("gtd-sidebar:hidden-captains", JSON.stringify({ ids: [], counts: {} }));
    inboxRender.mockClear();
    rowBodyRender.mockClear();
  });

  afterEach(() => cleanup());
  afterAll(() => {
    rowBodyRender.mockRestore();
    domWindow.close();
  });

  describe("a tall group's slide", () => {
    type Frame = { height?: string };
    async function slideHarness() {
      const { SlidingDisclosure } = await import("../components/inbox/sliding-disclosure");
      const previousAnimate = Object.getOwnPropertyDescriptor(
        domWindow.Element.prototype,
        "animate",
      );
      // Each fold runs a fade, then a height slide; `slides` keeps the slides.
      type Run = { heights: string[]; duration: number; canceled: boolean; end: () => void };
      const fades: Run[] = [];
      const slides: Run[] = [];
      // The suite reduces motion everywhere; these tests are about the motion.
      setReducedMotion(false);
      Object.defineProperty(domWindow.Element.prototype, "animate", {
        configurable: true,
        value: (keyframes: Frame[], options: { duration: number }) => {
          const heights = keyframes.map((frame) => frame.height ?? "");
          const done = deferred();
          const slide: Run = {
            heights,
            duration: options.duration,
            canceled: false,
            end: () => done.resolve(),
          };
          if (heights[0]) slides.push(slide);
          else fades.push(slide);
          return {
            finished: done.promise,
            cancel() {
              slide.canceled = true;
            },
          };
        },
      });
      // The list scrolls inside a box from y=100 to y=600 under a 32px shelf
      // header that pins to its top.
      function Content({ open }: { open: boolean }) {
        return createElement(
          "div",
          { "data-list": "", style: { overflowY: "auto" } },
          createElement("h2", null, "Settled"),
          createElement(SlidingDisclosure, { id: "panel", open }, createElement("p", null, "Rows")),
        );
      }
      const slot = renderSlot({ component: Content }, { open: false });
      const scroller = slot.container.querySelector<HTMLDivElement>("[data-list]")!;
      const header = scroller.querySelector("h2")!;
      const panel = scroller.querySelector<HTMLDivElement>("[data-gtd-disclosure]")!;
      scroller.getBoundingClientRect = () => ({ top: 100, bottom: 600 }) as DOMRect;
      let scrollTop = 0;
      Object.defineProperty(scroller, "scrollTop", {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = value;
        },
      });
      // A 2000px group.
      Object.defineProperty(panel, "scrollHeight", { configurable: true, value: 2000 });
      const place = (top: number, height: number, headerBottom = top) => {
        panel.getBoundingClientRect = () => ({ top, height }) as DOMRect;
        header.getBoundingClientRect = () => ({ bottom: headerBottom }) as DOMRect;
      };
      return {
        fades,
        slides,
        scroller,
        panel,
        place,
        get scrollTop() {
          return scrollTop;
        },
        set scrollTop(value: number) {
          scrollTop = value;
        },
        fold: (open: boolean) => slot.lifecycle.rerender(createElement(Content, { open })),
        dispose() {
          slot.lifecycle.unmount();
          setReducedMotion(true);
          if (previousAnimate)
            Object.defineProperty(domWindow.Element.prototype, "animate", previousAnimate);
        },
      };
    }

    it("keeps a closing group's copy through its own scroll and removes it with the fade", async () => {
      const list = await slideHarness();
      try {
        list.place(432, 0);
        list.fold(true);
        list.scrollTop = 1500;
        list.place(-800, 2000, 132);
        list.fold(false);
        const exit = list.panel.firstElementChild;
        assert.ok(exit);
        list.scroller.dispatchEvent(new domWindow.Event("scroll"));
        assert.equal(list.panel.firstElementChild, exit, "the close's scroll leaves its copy");
        await act(async () => list.fades.at(-1)?.end());
        assert.equal(list.panel.childElementCount, 0);
      } finally {
        list.dispose();
      }
    });
  });

  describe("desktop right-click menus", () => {
    it("leave Shift+F10 to a live keyboard drag", () => {
      const view = mount(hostState([thread("a"), thread("b")]));
      const card = row(view.slot, "a");
      act(() => card.focus());
      fireEvent.keyDown(card, { key: " ", code: "Space" });
      assert.equal(card.closest("[data-dragging]")?.getAttribute("data-dragging"), "true");
      fireEvent.keyDown(card, { key: "F10", shiftKey: true });
      assert.ok(screen.queryByRole("menu") === null);
      fireEvent.keyDown(card, { key: "Escape", code: "Escape" });
    });
  });

  describe("row render isolation", () => {
    it("paints nothing on a held project header before its sheet opens", () => {
      setCoarsePointer(true);
      onHeldClock((advance) => {
        const view = mount(hostState([thread("card"), thread("other", { projectId: "two" })]), {
          isCompactViewport: true,
        });
        const header = view.slot.container.querySelector<HTMLElement>(".gtd-project-group-header");
        assert.ok(header);
        const sheets = () =>
          screen.queryAllByRole("dialog", { name: "One project actions" }).length;
        const rest = header.className;
        fireEvent.touchStart(header, { touches: [{ clientX: 0, clientY: 0 }] });
        advance(IOS_LONG_PRESS_MS - 1);
        assert.equal(header.className, rest);
        assert.equal(sheets(), 0);
        advance(1);
        assert.equal(sheets(), 1);
        fireEvent.touchEnd(header);
      });
    });
  });

  /** Runs Settle's `useData` as bb's registry does, recording every result. */
  function settleData(threadIds: readonly string[], compact = true) {
    const seen: ReadonlySet<string>[] = [];
    function Collector({ ids }: { ids: readonly string[] }) {
      // Settle reads only the ids.
      seen.push(settleHeaderAction.useData!({ threadIds: ids, experimental_threads: [] }));
      return null;
    }
    function Probe({ ids, isCompact }: { ids: readonly string[]; isCompact: boolean }) {
      return createElement(
        CompactViewportOverrideProvider as (props: {
          isCompactViewport: boolean;
          children?: ReactNode;
        }) => ReactNode,
        { isCompactViewport: isCompact },
        createElement(Collector, { ids }),
      );
    }
    const probe = renderSlot({ component: Probe }, { ids: threadIds, isCompact: compact });
    return {
      seen,
      latest: () => seen.at(-1)!,
      rerender: (ids = threadIds, isCompact = compact) =>
        probe.lifecycle.rerender(createElement(Probe, { ids, isCompact })),
    };
  }

  describe("machine colors", () => {
    it("recovers Boat identity after a failed lookup and reconnect with the same roster", async () => {
      const host = hostState([
        thread("boat", {
          host: { id: "host-boat", name: "Sandbox", experimental_icon: "machine:unknown" },
        }),
      ]);
      host.primaryHostId = null;
      let calls = 0;
      host.listHosts = async () => {
        calls++;
        if (calls === 1) throw new Error("offline");
        return [{ id: "host-boat", machineProviderId: "boat-sandbox" }];
      };
      const view = mount(host, {});
      await waitFor(() => assert.equal(calls, 1));
      await view.slot.behavior.setRealtimeConnectionState("reconnecting");
      await view.slot.behavior.setRealtimeConnectionState("connected");
      await waitFor(() => {
        const glyph = view.slot.container.querySelector<HTMLElement>(
          '.gtd-host-lead [data-machine-id="host-boat"]',
        );
        assert.ok(glyph);
        assert.ok(glyph.querySelector('[data-icon="Bot"]'));
        assert.equal(glyph.style.color, "var(--muted-foreground)");
      });
      assert.equal(calls, 2);
    });
  });

  describe("row menus and rename", () => {
    /** Opens a phone row's rename through its long-press sheet. */
    async function renameFromSheet(slot: RenderedSlot, id: string) {
      await openMenu(row(slot, id), true);
      await act(async () => {
        fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
      });
      assert.equal(document.querySelector(".gtd-sheet") === null, true);
      await pastHeldPress();
      return screen.getByRole("textbox", { name: "Thread name" }) as HTMLInputElement;
    }

    it("renames from the touch sheet: focus, a failed save in view, then the retry", async () => {
      const currentActions = actions();
      currentActions.rename.mockImplementationOnce(async () => {
        throw new Error("offline");
      });
      const view = mount(
        { ...hostState([thread("a")]), actions: currentActions },
        { isCompactViewport: true },
      );
      const title = await renameFromSheet(view.slot, "a");
      assert.equal(document.activeElement === title, true);
      // The keyboard's own key saves. A press on Cancel leaves the focus in the name.
      const done = () => act(async () => void fireEvent.keyDown(title, { key: "Enter" }));
      const cancel = screen.getByRole("button", { name: "Cancel" });
      assert.equal(fireEvent.pointerDown(cancel), false);
      assert.equal(fireEvent.mouseDown(cancel), false);

      fireEvent.change(title, { target: { value: "Renamed" } });
      await done();
      const alert = screen.getByRole("alert");
      assert.equal(alert.textContent, "Could not save the name. Try again.");
      // The error hangs below the row, so the swipe row must not clip it.
      assert.equal(alert.closest("[data-gtd-swipe-row]")?.matches(".overflow-hidden"), false);
      assert.equal(title.value, "Renamed");

      await done();
      await waitFor(() =>
        assert.equal(screen.queryByRole("textbox", { name: "Thread name" }) === null, true),
      );
      assert.deepEqual(currentActions.rename.mock.calls, [
        ["a", "Renamed"],
        ["a", "Renamed"],
      ]);
      assert.equal(
        view.slot.container.querySelector("[data-gtd-swipe-row]")?.matches(".overflow-hidden"),
        true,
      );
    });
  });

  describe("list window", () => {
    // The row targets bb's next/previous-thread keys walk, in DOM order:
    // mounted anchors, and the threads each placeholder stands in for.

    const threads = Array.from({ length: 40 }, (_, index) =>
      thread(`t${String(index).padStart(2, "0")}`, { projectId: "one" }),
    );

    it("keeps following rows mounted through a rapid close and reopen of a large group", () => {
      layout.viewport = 200;
      layout.rowHeight = 32;
      const host = hostState([...threads, thread("following", { projectId: "two" })]);
      // Enable the real disclosure start events. Reverse 100ms into a
      // 170ms slide, regardless of how long jsdom takes to render the rows.
      setReducedMotion(false);
      vi.useFakeTimers();
      const advance = (ms: number) =>
        act(() => {
          vi.advanceTimersByTime(ms);
        });
      try {
        advance(300); // Start beyond the drag click guard's first 200ms.
        const view = mount(host);
        fireEvent.click(view.slot.getByRole("button", { name: "One project" }));
        assert.ok(row(view.slot, "following"));
        advance(100);
        fireEvent.click(view.slot.getByRole("button", { name: "One project, 40 threads" }));
        assert.ok(row(view.slot, "following"), "no empty placeholder below the unfolding group");
        assert.ok(rowIds(view.slot).length < 25, "the whole large group is still windowed");
        advance(100);
        assert.ok(row(view.slot, "following"), "the original deadline cannot end a newer slide");
        advance(100);
        assert.equal(
          rowIds(view.slot).includes("following"),
          false,
          "retention ends with the slide",
        );
      } finally {
        cleanup();
        vi.useRealTimers();
      }
    });
  });

  describe("settles drawn from the click", () => {
    /**
     * bb's archive request as the sidebar sees it: each call is answered by
     * `answer` or `fail`, in any order. `publish` moves bb's list.
     */
    /** The fake bb client a mount with `actions` reads. */
    function fakeSdk(actions: HostActions) {
      return fakeSdkByActions.get(actions) as { system: { config: () => Promise<unknown> } };
    }
    function fakeArchive(
      initial: readonly PluginSidebarThread[],
      overrides: Partial<HostState> = {},
    ) {
      const currentActions = actions();
      let threads = [...initial];
      // What bb's server has archived: its list may not show it yet.
      const serverArchived = new Set<string>();
      const requests = new Map<
        string,
        {
          resolve: (value: { ok: true; archivedThreadIds: string[] }) => void;
          reject: (error: Error) => void;
        }
      >();
      const archiveRequest = vi.fn(
        ({ threadId }: { threadId: string }) =>
          new Promise<{ ok: true; archivedThreadIds: string[] }>((resolve, reject) => {
            requests.set(threadId, { resolve, reject });
          }),
      );
      const unarchive = vi.fn(async ({ threadId }: { threadId: string }) => {
        serverArchived.delete(threadId);
        return { ok: true as const };
      });
      const host: HostState = {
        ...hostState(threads),
        unarchive,
        archiveRequest,
        confirmThreadArchive: false,
        bbThreads: () =>
          threads.map((entry) =>
            serverArchived.has(entry.id) && !entry.isArchived ? settledThread(entry.id) : entry,
          ),
        ...overrides,
        actions: currentActions,
      };
      const view = mount(host);
      view.setGrouping(false);
      const publish = () =>
        view.update({ host: { ...host, sidebar: { ...host.sidebar, threads } } });
      return {
        view,
        host,
        currentActions,
        unarchive,
        /** The threads bb was asked to archive, in order. */
        requested: () => archiveRequest.mock.calls.map(([args]) => args.threadId),
        /** bb answers the request for `id`. */
        async answer(id: string, archivedThreadIds: string[] = [id]) {
          for (const archivedId of archivedThreadIds) serverArchived.add(archivedId);
          await act(async () => requests.get(id)!.resolve({ ok: true, archivedThreadIds }));
        },
        async fail(id: string) {
          await act(async () => requests.get(id)!.reject(new Error("Host offline")));
        },
        /** bb's list shows the thread archived. */
        archived(id: string) {
          threads = [...threads.filter((entry) => entry.id !== id), settledThread(id)];
          publish();
        },
        restore(id: string) {
          serverArchived.delete(id);
          threads = [...threads.filter((entry) => entry.id !== id), thread(id)];
          publish();
        },
        /** The thread is deleted: bb lists it nowhere. */
        remove(id: string) {
          threads = threads.filter((entry) => entry.id !== id);
          publish();
        },
      };
    }

    /** The row's control, which waits while a request for the thread is under way. */
    function waits(slot: RenderedSlot, id: string, name: string): boolean {
      return rowButton(slot, id, name).getAttribute("aria-disabled") === "true";
    }

    describe("waits for bb, and draws what bb reports", () => {
      it("drops the phone header's Settle while the row's Settle waits for bb", async () => {
        let reply: (value: unknown) => void = () => {};
        const bb = fakeArchive([thread("a"), thread("b")]);
        const sdk = fakeSdk(bb.currentActions);
        sdk.system.config = () =>
          new Promise((resolve) => {
            reply = resolve;
          });
        const header = settleData(["a"]);
        assert.deepEqual([...header.latest()], ["a"]);
        fireEvent.pointerDown(rowButton(bb.view.slot, "a", "Settle"));
        fireEvent.pointerUp(window);
        await act(async () => {});
        assert.equal(waits(bb.view.slot, "a", "Settle"), true);
        // The roster has not changed; only the pending request has.
        assert.equal(header.latest().size, 0);
        const pending = header.latest();
        header.rerender();
        assert.ok(Object.is(header.latest(), pending));
        await act(async () => reply({ generalSettings: { confirmThreadArchive: false } }));
        assert.equal(header.latest().has("a"), false);
      });
    });
  });

  describe("Captain entry points", () => {
    const CAPTAIN_RUNNING = CAPTAIN_RUNNING_PLUGINS;

    function mountCaptainNavigation(host: HostState, withInbox: boolean, sent: unknown[] = []) {
      return renderSlot(
        {
          component: ({ host: currentHost }: { host: HostState }) =>
            createElement(
              HostContext.Provider,
              { value: currentHost },
              createElement(CapyNavigation, {
                isCompactViewport: false,
                placement: "list",
                experimental_Original: () => null,
              }),
              withInbox &&
                createElement(ThreadInbox, {
                  activeProjectId: null,
                  activeThreadId: null,
                  isCompactViewport: false,
                  onNavigate: () => {},
                  experimental_scrollElement: document.createElement("div"),
                }),
            ),
        },
        { host },
        {
          sidebarNavigation: {
            items: [
              makeNavItem("__bb__/new-thread", "New thread", { kind: "new-thread" }, "new-thread"),
            ],
            activeItemId: null,
          },
          rpc: {
            captains: async () => ({ ids: [] }),
            needsYou: async () => ({}),
            newCaptain: async (input: unknown) => {
              sent.push(input);
              return { ok: true, threadId: "thr_from_nav", state: "started", warnings: [] };
            },
          } as never,
        },
      );
    }

    it("clicking New Captain in sidebar navigation shares one plugins.list read, opens the dialog, and starts a Captain", async () => {
      const sent: unknown[] = [];
      const listPlugins = vi.fn(async () => ({ plugins: CAPTAIN_RUNNING }));
      const host: HostState = {
        ...hostState([thread("t1"), thread("t2", { projectId: "two" })]),
        listPlugins,
      };
      const slot = mountCaptainNavigation(host, true, sent);
      const navButton = await slot.findByRole("button", { name: "New Captain" });
      assert.equal(listPlugins.mock.calls.length, 1);
      fireEvent.click(navButton);
      const dialog = within(await screen.findByRole("dialog", { name: "New Captain" }));
      assert.equal(
        dialog.getByRole("checkbox", { name: "One" }).getAttribute("aria-checked"),
        "false",
      );
      assert.equal(
        dialog.getByRole("checkbox", { name: "Two" }).getAttribute("aria-checked"),
        "false",
      );
      fireEvent.change(dialog.getByRole("textbox", { name: "Name" }), {
        target: { value: "Nav Captain" },
      });
      fireEvent.click(dialog.getByRole("checkbox", { name: "One" }));
      fireEvent.click(dialog.getByRole("button", { name: "Start Captain" }));
      await waitFor(() => assert.equal(host.actions.open.mock.calls.length, 1));
      assert.deepEqual(sent, [{ name: "Nav Captain", repos: ["one"] }]);
      assert.equal(host.actions.open.mock.calls[0]![0], "thr_from_nav");
      assert.equal(listPlugins.mock.calls.length, 1);
    });
  });
}
