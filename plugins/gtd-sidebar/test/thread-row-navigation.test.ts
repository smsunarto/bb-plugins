import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterAll, afterEach, beforeEach, describe, it, jest, mock, spyOn } from "bun:test";
import type {
  BbNavigate,
  PluginBoundThreadAction,
  PluginSidebarThread,
  PluginSidebarThreadsState,
  PluginThreadActionEntry,
  PluginThreadListProps,
} from "@get-bb/plugin-sdk/app";
import type { RenderedSlot } from "@get-bb/plugin-sdk/testing/app";
import { chromium } from "playwright-core";
import type { PointerEvent, ReactNode } from "react";
import { toast } from "sonner";
import { compile } from "tailwindcss";
import type { LifecycleApi } from "../hooks/use-lifecycle.ts";
import { archiveCascade } from "../lib/optimistic-settles.ts";
import { estimateInboxItemSize } from "../lib/inbox-window.ts";
import { ROW_HOVER_FILL } from "../components/inbox/row-motion.ts";
import {
  CAPTAIN_RUNNING_PLUGINS,
  deferred,
  installFakeNativeBridge,
  installInboxDomShims,
  makeLifecycleApi,
  makeNavItem,
  makeSettledThread,
  makeSidebarProjects,
  makeSidebarThread,
  runIsolatedBunSuite,
  withElementAnimate,
  withOpenGate,
} from "./helpers.ts";

if (process.env.GTD_ROW_NAVIGATION_TEST_CHILD !== "1") {
  it(
    "thread row navigation passes the isolated React suite",
    () => runIsolatedBunSuite(import.meta.url, "GTD_ROW_NAVIGATION_TEST_CHILD"),
    60_000,
  );
} else {
  const { window: domWindow, layout, setCoarsePointer, setReducedMotion } = installInboxDomShims();
  const { act, cleanup, configure, fireEvent, screen, waitFor, within } =
    await import("@testing-library/react");
  const { installTestPluginRuntime, loadPluginApp, renderSlot } =
    await import("@get-bb/plugin-sdk/testing/app");
  const { experimental_makeActionContext: makeActionContext } =
    await import("@get-bb/plugin-sdk/testing");
  installTestPluginRuntime();
  const { createContext, createElement, startTransition, Suspense, useContext } =
    await import("react");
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
  const inboxRender = mock(() => {});
  mock.module("@get-bb/plugin-sdk/app", () => ({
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
  mock.module("../hooks/use-list-gate.ts", () => openGate);
  mock.module("../hooks/use-lifecycle.ts", () => ({ useLifecycle: () => useHost().lifecycle }));
  // Every row body calls this once per render, and nothing else does.
  const rowBodyRender = spyOn(
    await import("../components/inbox/status-slot.tsx"),
    "useRowDescribedBy",
  );
  const { ThreadInbox } = await import("../components/inbox/thread-inbox.tsx");
  const { CapyNavigation } = await import("../components/nav/capy-navigation.tsx");
  const { newThreadHeaderAction, settleHeaderAction } = await import("../lib/header-actions.ts");
  const { CompactViewportOverrideProvider } =
    await import("@bb-plugins/ui/hooks/use-compact-viewport");
  const { IOS_LONG_PRESS_MS } = await import("../hooks/use-ios-long-press.ts");
  const { useCommittedEvent } = await import("../hooks/use-committed-event.ts");
  const {
    canSettleThread,
    openNewCaptain: triggerNewCaptain,
    settleThread,
  } = await import("../lib/sidebar-actions-bridge.ts");

  interface EventProbeProps {
    callback: () => void;
    observe: (event: () => void) => void;
    suspend?: boolean;
  }
  const suspended = new Promise<never>(() => {});
  function EventProbe({ callback, observe, suspend }: EventProbeProps) {
    const event = useCommittedEvent(callback);
    observe(event);
    if (suspend) throw suspended;
    return createElement("button", { onClick: event }, "Invoke");
  }
  function EventBoundary(props: EventProbeProps) {
    return createElement(Suspense, { fallback: "Suspended" }, createElement(EventProbe, props));
  }

  const thread = (id: string, overrides: Partial<PluginSidebarThread> = {}) =>
    makeSidebarThread(id, { displayTitle: overrides.title ?? id, ...overrides });

  // Settled a minute ago: inside the shelf's window on the inbox's own clock.
  const settledThread = (id: string) => makeSettledThread(id);

  const wakeAt = Date.now() + 3_600_000;
  function lifecycle(snoozedIds: readonly string[] = []) {
    return makeLifecycleApi(
      snoozedIds,
      {
        snooze: mock<LifecycleApi["snooze"]>(() => {}),
        unsnooze: mock<LifecycleApi["unsnooze"]>(() => {}),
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
      open: mock<BbNavigate["toThread"]>(() => {}),
      openNewThread: mock<BbNavigate["toCompose"]>(() => {}),
      rename: mock(async (_threadId: string, _title: string) => {}),
      copyLink: mock((_threadId: string) => {}),
      setPinned: mock((_threadId: string, _pinned: boolean) => {}),
      setRead: mock((_threadId: string, _read: boolean) => {}),
      setNotifications: mock((_threadId: string, _level: string | undefined) => {}),
      archive: mock((_threadId: string) => {}),
      requestDelete: mock((_threadId: string) => {}),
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

  /**
   * Focus as a key press moves it. Tooltips open on keyboard focus only,
   * judged by the last input, so the press comes first.
   */
  function keyboardFocus(element: HTMLElement) {
    fireEvent.keyDown(document.body, { key: "Tab" });
    act(() => element.focus());
  }

  /**
   * A row link's description: each element its aria-describedby names. bb's
   * status glyph labels itself in the app; the test runtime's stand-in names
   * its indicator instead, so a glyph reads as that kind here.
   */
  function description(slot: RenderedSlot, id: string): string {
    return row(slot, id)
      .getAttribute("aria-describedby")!
      .split(" ")
      .map((ref) => {
        const part = document.getElementById(ref)!;
        const glyphs = Array.from(part.querySelectorAll("[data-thread-status-glyph]"), (glyph) =>
          glyph.getAttribute("data-thread-status-glyph"),
        );
        return [...glyphs, part.textContent].filter(Boolean).join(" ");
      })
      .join(" ");
  }

  /** bb's status glyph of `indicator` inside `container`, or null. */
  function statusGlyph(container: HTMLElement, indicator: string): HTMLElement | null {
    return container.querySelector(`[data-thread-status-glyph="${indicator}"]`);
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

  /** Opens a row's inline rename through its context menu's Rename item. */
  async function renameFromMenu(slot: RenderedSlot, id: string) {
    await act(async () => {
      fireEvent.contextMenu(row(slot, id));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
    });
  }

  /**
   * Runs `hold` on a clock only it moves, so a busy machine cannot let a held
   * press reach its menu early.
   */
  function onHeldClock(hold: (advance: (ms: number) => void) => void) {
    jest.useFakeTimers();
    const advance = (ms: number) =>
      act(() => {
        jest.advanceTimersByTime(ms);
      });
    try {
      advance(300); // Start beyond the drag click guard's first 200ms.
      hold(advance);
    } finally {
      cleanup();
      jest.useRealTimers();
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

  function expandParked(slot: RenderedSlot) {
    fireEvent.click(slot.getByRole("button", { name: "Snoozed (1)" }));
    fireEvent.click(slot.getByRole("button", { name: "Settled (1)" }));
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

  it("tracks clipped pixels on compact list layout, scroll jumps, resize and row changes", async () => {
    const OriginalIntersectionObserver = globalThis.IntersectionObserver;
    const OriginalResizeObserver = globalThis.ResizeObserver;
    let refreshIntersection: (() => void) | undefined;
    let refreshSize: (() => void) | undefined;
    let refreshContent: (() => void) | undefined;
    let height = 200;
    let stripHeight = 32;
    let stripBottom = 190;
    const viewport = () => new DOMRect(0, 0, 320, height);
    const strip = () => new DOMRect(0, stripBottom - stripHeight, 1, stripHeight);
    const nextFrame = () =>
      act(async () => {
        await new Promise((resolve) => requestAnimationFrame(resolve));
      });

    globalThis.IntersectionObserver = class extends OriginalIntersectionObserver {
      constructor(
        private readonly notify: IntersectionObserverCallback,
        private readonly options?: IntersectionObserverInit,
      ) {
        super(notify, options);
      }

      override observe(target: Element) {
        if (!target.hasAttribute("data-gtd-thread-scroll-end")) return;
        const scroller = target.closest('[data-gtd-thread-scroll="compact"]');
        assert.ok(scroller);
        assert.equal(this.options?.root, scroller);
        target.getBoundingClientRect = strip;
        scroller.getBoundingClientRect = viewport;
        refreshIntersection = () => {
          const rect = strip();
          const intersectionHeight = Math.max(
            0,
            Math.min(rect.bottom, height) - Math.max(rect.top, 0),
          );
          this.notify(
            [
              {
                target,
                isIntersecting: intersectionHeight > 0,
                intersectionRatio: intersectionHeight / stripHeight,
                boundingClientRect: rect,
                intersectionRect: new DOMRect(0, rect.top, 1, intersectionHeight),
                rootBounds: viewport(),
                time: 0,
              },
            ],
            this,
          );
        };
      }
    };
    globalThis.ResizeObserver = class extends OriginalResizeObserver {
      constructor(private readonly notify: ResizeObserverCallback) {
        super(notify);
      }

      override observe(target: Element) {
        if (target.matches('[data-gtd-thread-scroll="compact"]')) {
          refreshSize = () => this.notify([], this);
        }
        if (target.matches("[data-gtd-thread-content]")) {
          refreshContent = () => this.notify([], this);
        }
      }
    };
    try {
      const view = mount(hostState([thread("a")]), { isCompactViewport: true });
      const list = view.slot.container.querySelector<HTMLElement>("[data-gtd-thread-scroll]");
      assert.ok(list && refreshIntersection);
      const hasFade = () => list.hasAttribute("data-gtd-thread-more-below");
      const depth = () => list.style.getPropertyValue("--gtd-thread-fade-depth");
      const moveEnd = async (bottom: number) => {
        stripBottom = bottom;
        refreshIntersection?.();
        await nextFrame();
      };
      await moveEnd(190);
      assert.equal(hasFade(), false, "the rows fit before the footer clearance");
      await moveEnd(245);
      assert.equal(depth(), "32px", "a long list uses the full fade");
      await moveEnd(216);
      assert.equal(depth(), "16px", "the fade shrinks as the last row comes into view");
      await moveEnd(201);
      assert.equal(hasFade(), true);
      assert.equal(depth(), "1px", "one clipped pixel fades only that pixel");
      await moveEnd(200);
      assert.equal(hasFade(), false, "the fade clears when the last row reaches the edge");

      height = stripHeight = 11;
      list.scrollTop = 104;
      await moveEnd(16);
      assert.equal(depth(), "5px");
      // Before and after the 10px jump, 6px of the strip is visible.
      list.scrollTop = 114;
      stripBottom = 6;
      fireEvent.scroll(list);
      await nextFrame();
      assert.equal(hasFade(), false, "one scroll jump clears the fade at unchanged ratio");

      await moveEnd(50);
      assert.equal(depth(), "11px");
      // The strip is fully below the port both before and after this resize.
      height = stripHeight = 22;
      refreshSize?.();
      await nextFrame();
      assert.equal(depth(), "22px", "the full fade grows even with no intersection");

      // Hiding the last row lifts the strip from below the port to above it
      // at the same scrollTop, with the ratio zero at both ends.
      stripBottom = -4;
      refreshContent?.();
      await nextFrame();
      assert.equal(hasFade(), false, "a shorter list clears the fade without scrolling");
      view.updateInbox({ isCompactViewport: false });
      assert.equal(hasFade(), false, "desktop clears the compact fade");
      assert.equal(depth(), "", "desktop clears the compact depth");
    } finally {
      cleanup();
      globalThis.IntersectionObserver = OriginalIntersectionObserver;
      globalThis.ResizeObserver = OriginalResizeObserver;
    }
  });

  describe("the Settled shelf", () => {
    /** Settled `minutes` ago. */
    const settledAgo = (
      id: string,
      minutes: number,
      overrides: Partial<PluginSidebarThread> = {},
    ) =>
      makeSettledThread(id, {
        projectId: "one",
        archivedAt: Date.now() - minutes * 60_000,
        ...overrides,
      });
    const captain = thread("captain", { projectId: "proj_captains", originPluginId: "captain" });
    const region = (slot: RenderedSlot) => slot.getByRole("region", { name: "Settled" });
    /** The shelf's rows top to bottom, each with its depth. */
    function outline(slot: RenderedSlot): string[] {
      return [
        ...region(slot).querySelectorAll<HTMLElement>("[data-gtd-row] a[data-sidebar-thread-id]"),
      ].map((link) => {
        const depth = link
          .closest("[data-gtd-row]")!
          .querySelector<HTMLElement>('[style*="--gtd-depth:"]')!
          .style.getPropertyValue("--gtd-depth");
        return `${"  ".repeat(Number(depth))}${link.dataset.sidebarThreadId}`;
      });
    }
    /** Opens the shelf and every family on it. */
    function open(slot: RenderedSlot): void {
      fireEvent.click(slot.getByRole("button", { name: /^Settled/ }));
      let expand: HTMLElement | undefined;
      while (
        (expand = within(region(slot)).queryAllByRole("button", {
          name: /^Expand children of /,
        })[0])
      ) {
        fireEvent.click(expand);
      }
    }

    it("draws one flat list with no project headers while other shelves keep theirs", () => {
      const view = mount(
        hostState([
          thread("a", { projectId: "one" }),
          thread("b", { projectId: "two" }),
          settledAgo("mid", 20, { projectId: "one" }),
          settledAgo("new", 10, { projectId: "two" }),
          settledAgo("old", 30, { projectId: "two" }),
        ]),
      );
      open(view.slot);
      for (const grouping of [true, false]) {
        view.setGrouping(grouping);
        assert.deepEqual(outline(view.slot), ["new", "mid", "old"]);
        assert.equal(region(view.slot).querySelector(".gtd-project-group"), null);
        const next = view.slot.getByRole("region", { name: "Next Action" });
        assert.equal(next.querySelectorAll(".gtd-project-group").length, grouping ? 2 : 0);
      }
    });

    it("leaves out Captains, their crew at any depth, and work that started by itself", () => {
      const threads = [
        captain,
        thread("mine"),
        settledAgo("old-captain", 1, { originPluginId: "captain" }),
        settledAgo("crew", 2, { parentThreadId: "captain", originPluginId: "captain" }),
        settledAgo("crew-helper", 3, { parentThreadId: "crew" }),
        settledAgo("captain-helper", 4, { parentThreadId: "captain" }),
        // Between them and the Captain: an open thread, and one settled days ago.
        thread("open-crew", { parentThreadId: "captain" }),
        settledAgo("under-open-crew", 5, { parentThreadId: "open-crew" }),
        settledAgo("aged-crew", 3 * 24 * 60, { parentThreadId: "captain" }),
        settledAgo("under-aged-crew", 6, { parentThreadId: "aged-crew" }),
        settledAgo("review", 7, { originPluginId: "slopcop" }),
        settledAgo("review-helper", 8, { parentThreadId: "review" }),
        settledAgo("scheduled", 9, { originPluginId: "automations" }),
        settledAgo("shelved", 10),
        settledAgo("typed", 11, { originPluginId: "t3-composer" }),
        settledAgo("typed-helper", 12, { parentThreadId: "typed" }),
        settledAgo("create-pr", 13, { originPluginId: "source-control" }),
        settledAgo("orphan", 14, { parentThreadId: "never-listed" }),
      ];
      const view = mount(hostState(threads), {}, "", {
        rpc: { listAutomationThreads: async () => ({ threadIds: ["shelved"] }) } as never,
      });
      return waitFor(() => {
        if (view.slot.queryByRole("button", { name: /^Settled \(/ })) open(view.slot);
        assert.deepEqual(outline(view.slot), ["typed", "  typed-helper", "create-pr", "orphan"]);
      });
    });

    it("nests under the nearest settled ancestor, folds the family, and un-settles its parent alone", async () => {
      const host = hostState([
        settledAgo("root", 30),
        thread("open-middle", { parentThreadId: "root" }),
        settledAgo("deep", 5, { parentThreadId: "open-middle" }),
        settledAgo("aged-middle", 3 * 24 * 60, { parentThreadId: "root" }),
        settledAgo("deep-too", 40, { parentThreadId: "aged-middle" }),
        settledAgo("lone", 10),
        settledAgo("under-open", 20, { parentThreadId: "active" }),
        thread("active"),
      ]);
      const unarchive = mock(host.unarchive);
      const view = mount({ ...host, unarchive });
      open(view.slot);
      // The family comes first: `deep` is its newest settle.
      assert.deepEqual(outline(view.slot), ["root", "  deep", "  deep-too", "lone", "under-open"]);
      fireEvent.click(
        within(region(view.slot)).getByRole("button", { name: /^Collapse children of root/ }),
      );
      assert.deepEqual(outline(view.slot), ["root", "lone", "under-open"]);
      fireEvent.click(rowButton(view.slot, "root", "Un-settle"));
      await waitFor(() => assert.deepEqual(unarchive.mock.calls, [[{ threadId: "root" }]]));
    });

    it("draws no shelf when only left-out threads were archived", () => {
      const view = mount(
        hostState([
          thread("mine"),
          settledAgo("review", 1, { originPluginId: "slopcop" }),
          settledAgo("old-captain", 2, { originPluginId: "captain" }),
        ]),
      );
      assert.equal(view.slot.queryAllByRole("region", { name: "Settled" }).length, 0);
      view.update({ host: hostState([settledAgo("review", 1, { originPluginId: "slopcop" })]) });
      assert.ok(view.slot.getByText("No threads yet"));
    });

    it("reads a parent the list lacks once per level, and stops at one bb does not know", async () => {
      const unlisted = new Map(
        [
          thread("hidden-crew", { parentThreadId: "hidden-lead" }),
          thread("hidden-lead", { parentThreadId: "captain" }),
          thread("hidden-mine", { parentThreadId: "mine" }),
        ].map((entry) => [entry.id, entry]),
      );
      const readThreads = mock(async ({ threadIds = [] }: { threadIds?: readonly string[] }) =>
        threadIds.flatMap((id) => unlisted.get(id) ?? []),
      );
      const host = {
        ...hostState([
          captain,
          settledAgo("mine", 20),
          settledAgo("crew-helper", 1, { parentThreadId: "hidden-crew" }),
          settledAgo("mine-helper", 2, { parentThreadId: "hidden-mine" }),
          settledAgo("orphan", 30, { parentThreadId: "deleted" }),
        ]),
        readThreads,
      };
      const view = mount(host);
      open(view.slot);
      await waitFor(() => {
        assert.deepEqual(
          outline(view.slot)
            .map((line) => line.trim())
            .sort(),
          ["mine", "orphan"],
        );
      });
      // The family formed by the read starts folded, like any other.
      fireEvent.click(
        within(region(view.slot)).getByRole("button", { name: /^Expand children of mine/ }),
      );
      assert.deepEqual(outline(view.slot), ["mine", "  mine-helper", "orphan"]);
      assert.deepEqual(
        readThreads.mock.calls.map(([args]) => args.threadIds),
        [["deleted", "hidden-crew", "hidden-mine"], ["hidden-lead"]],
      );
      // A roster update asks nothing again.
      view.update({
        host: { ...host, sidebar: { ...host.sidebar, threads: [...host.sidebar.threads] } },
      });
      await act(async () => {});
      assert.equal(readThreads.mock.calls.length, 2);
    });

    it("reads parents once connected, stops an outdated read, and skips threads already left out", async () => {
      const signals: AbortSignal[] = [];
      const readThreads = mock(
        ({ signal }: { threadIds?: readonly string[]; signal?: AbortSignal }) => {
          signals.push(signal!);
          return new Promise<never>(() => {});
        },
      );
      const asked = () => readThreads.mock.calls.map(([args]) => args.threadIds);
      const view = mount(
        {
          ...hostState([
            settledAgo("helper", 1, { parentThreadId: "unlisted" }),
            settledAgo("crew", 2, { parentThreadId: "unlisted-lead", originPluginId: "captain" }),
          ]),
          readThreads,
        },
        {},
        "",
        { realtimeConnectionState: "connecting" },
      );
      await act(async () => {});
      assert.deepEqual(asked(), []);
      await view.slot.behavior.setRealtimeConnectionState("connected");
      assert.deepEqual(asked(), [["unlisted"]]);
      await view.slot.behavior.setRealtimeConnectionState("reconnecting");
      assert.equal(signals[0]!.aborted, true);
      await view.slot.behavior.setRealtimeConnectionState("connected");
      assert.equal(signals[1]!.aborted, false);
      view.slot.unmount();
      assert.equal(signals[1]!.aborted, true);
      assert.equal(signals.length, 2);
    });

    it("asks for older archive pages past ones it leaves out, until the window ends", () => {
      for (const [minutes, pages] of [
        [1, 1],
        [3 * 24 * 60, 0],
      ] as const) {
        const fetchNextPage = mock(async () => {});
        const host = hostState([settledAgo("crew", minutes, { originPluginId: "captain" })]);
        const experimental_archived = {
          status: "ready" as const,
          hasNextPage: true,
          isFetchingNextPage: false,
          isFetchNextPageError: false,
          fetchNextPage,
        };
        const view = mount({ ...host, sidebar: { ...host.sidebar, experimental_archived } });
        assert.equal(view.slot.queryByRole("region", { name: "Settled" }), null);
        assert.equal(fetchNextPage.mock.calls.length, pages);
        view.slot.unmount();
      }
    });

    it("leaves a thread out while its parent is still being read, and retries", async () => {
      let failures = 1;
      const readThreads = mock(async () => {
        if (failures-- > 0) throw new Error("offline");
        return [thread("hidden-crew", { parentThreadId: "captain" })];
      });
      const view = mount({
        ...hostState([
          captain,
          settledAgo("helper", 1, { parentThreadId: "hidden-crew" }),
          settledAgo("mine", 2),
        ]),
        readThreads,
      });
      open(view.slot);
      await act(async () => {});
      assert.equal(readThreads.mock.calls.length, 1);
      assert.deepEqual(outline(view.slot), ["mine"]);
      const pending = () => view.slot.container.querySelectorAll(".animate-pulse").length;
      assert.equal(pending(), 1);
      await waitFor(() => assert.equal(pending(), 0), { timeout: 5_000 });
      assert.deepEqual(outline(view.slot), ["mine"]);
      assert.equal(readThreads.mock.calls.length, 2);
    });
  });

  describe("unread activity in the status slot", () => {
    it.each([false, true])(
      "shows unread dots with mobile=%s, keeps a snoozed row's wake time, and clears on read",
      (mobile) => {
        const unread = { isUnread: true, indicator: "unread-success" as const };
        const threads = [
          thread("finished", unread),
          thread("snoozed", unread),
          { ...settledThread("settled"), ...unread },
          thread("working", { isUnread: true, indicator: "runtime", indicatorLabel: "Working" }),
        ];
        const host = { ...hostState(threads), lifecycle: lifecycle(["snoozed"]) };
        const view = mount(host, { isCompactViewport: mobile });
        expandParked(view.slot);
        for (const id of ["finished", "settled"]) {
          const container = row(view.slot, id).parentElement!;
          const dot = statusGlyph(container, "unread-success");
          assert.ok(dot?.closest(".w-7"));
          // Said once: the slot's dot is the whole description.
          assert.equal(description(view.slot, id), "Unread response");
        }
        // A snoozed row keeps saying when it wakes; the title and the note
        // carry the unread state.
        const snoozed = row(view.slot, "snoozed").parentElement!;
        assert.equal(statusGlyph(snoozed, "unread-success"), null);
        assert.match(description(view.slot, "snoozed"), /^\d+[mh] Unread response$/);
        assert.ok(statusGlyph(row(view.slot, "working").parentElement!, "runtime"));
        // The glyph takes the slot, so the note follows it.
        assert.equal(description(view.slot, "working"), "runtime Unread response");
        assert.equal(statusGlyph(row(view.slot, "working").parentElement!, "unread-success"), null);
        view.update({
          host: {
            ...host,
            sidebar: {
              ...host.sidebar,
              threads: threads.map((entry) => Object.assign({}, entry, { isUnread: false })),
            },
          },
        });
        assert.equal(statusGlyph(view.slot.container, "unread-success"), null);
        assert.ok(statusGlyph(row(view.slot, "working").parentElement!, "runtime"));
      },
    );

    it("keeps the collapsed family's unread dot in the status slot", () => {
      const root = thread("root");
      const child = thread("child", {
        parentThreadId: "root",
        isUnread: true,
        indicator: "unread-success",
      });
      const view = mount(hostState([root, child]));
      fireEvent.click(rowButton(view.slot, "root", "Collapse children of root"));
      const container = row(view.slot, "root").parentElement!;
      assert.ok(statusGlyph(container, "unread-success")?.closest(".w-7"));
      // The note stands in for the dot: it also says where the unread work is.
      assert.equal(description(view.slot, "root"), "Unread response in subthreads");
      fireEvent.click(rowButton(view.slot, "root", "Expand children of root"));
      assert.equal(statusGlyph(container, "unread-success"), null);
      assert.ok(statusGlyph(row(view.slot, "child").parentElement!, "unread-success"));
    });

    it("does not show an unread subthread dot on a collapsed Captain whose crew is unread", () => {
      const captain = thread("captain", { originPluginId: "captain", isUnread: false });
      const scottTasksCrew = thread("crew", {
        parentThreadId: "captain",
        originPluginId: "scott-tasks",
        isUnread: true,
      });
      const captainOriginCrew = thread("captain-crew", {
        parentThreadId: "captain",
        originPluginId: "captain",
        isUnread: true,
      });
      const view = mount(hostState([captain, scottTasksCrew, captainOriginCrew]));
      fireEvent.click(rowButton(view.slot, "captain", "Collapse children of captain"));
      const container = row(view.slot, "captain").parentElement!;
      assert.equal(statusGlyph(container, "unread-success"), null);
      assert.equal(description(view.slot, "captain").includes("Unread response"), false);
      // Both crew rows collapsed under the Captain rather than surfacing as separate roots.
      assert.deepEqual(rowIds(view.slot), ["captain"]);
    });
    it("draws another plugin's row status in place of the age, under bb's precedence", () => {
      const threeDaysAgo = Date.now() - 3 * 86_400_000 - 3_600_000;
      const view = mount(
        hostState([
          thread("drafting", { latestAttentionAt: threeDaysAgo }),
          thread("asks", {
            hasPendingInteraction: true,
            indicator: "waiting-for-input",
            indicatorLabel: "Needs input",
          }),
          thread("quiet", { latestAttentionAt: threeDaysAgo }),
        ]),
        {},
        "",
        {
          sidebarRowStatuses: {
            drafting: { icon: "Edit", label: "Draft saved", tone: "default" },
            asks: { icon: "Edit", label: "Draft saved", tone: "default" },
          },
        },
      );
      const drafting = row(view.slot, "drafting").parentElement!;
      assert.equal(
        drafting.querySelector("[data-thread-status-glyph]")?.getAttribute("data-row-status"),
        "Draft saved",
      );
      assert.equal(within(drafting).queryByText("3d"), null);
      // bb's glyph keeps a raised hand over the row status; the slot still draws it.
      assert.ok(statusGlyph(row(view.slot, "asks").parentElement!, "waiting-for-input"));
      assert.ok(within(row(view.slot, "quiet").parentElement!).getByText("3d"));
    });

    it("draws bb's row metadata on each card's title line", () => {
      const view = mount(hostState([thread("a"), thread("b")]));
      for (const id of ["a", "b"]) {
        const line = row(view.slot, id).parentElement!.querySelector(".gtd-row-metadata");
        assert.equal(
          line
            ?.querySelector("[data-thread-row-metadata]")
            ?.getAttribute("data-thread-row-metadata"),
          id,
        );
        // Right after the title, on the same line.
        assert.ok(line?.previousElementSibling?.classList.contains("gtd-thread-title"));
      }
    });
  });

  describe("load states", () => {
    it("holds the list's shape with placeholder rows until the reads land", () => {
      const host = hostState([thread("a")]);
      const view = mount({ ...host, sidebar: { ...host.sidebar, status: "loading" } });
      assert.ok(view.slot.getByRole("status", { name: "Loading threads" }));
      assert.equal(view.slot.queryByRole("link", { name: "a" }), null);
      view.update({ host });
      assert.equal(view.slot.queryByRole("status", { name: "Loading threads" }), null);
      const first = view.slot.getByRole("link", { name: "a" }).closest("[data-gtd-row]");
      assert.ok(first?.classList.contains("mt-(--gtd-row-gap)"));
    });

    it("sizes desktop placeholder rows from the loaded rows' height, at the same pitch", () => {
      const host = hostState([thread("a")]);
      const view = mount({ ...host, sidebar: { ...host.sidebar, status: "loading" } });
      const rows = [
        ...view.slot.getByRole("status", { name: "Loading threads" }).querySelectorAll("div"),
      ].filter((element) => element.className.includes("mt-(--gtd-row-gap)"));
      assert.ok(rows.length > 0);
      // Each row takes its height from the variable, under a class app.css
      // declares it on, as loaded rows do.
      const css = readFileSync(new URL("../app.css", import.meta.url), "utf8").replace(
        /\/\*[\s\S]*?\*\//g,
        "",
      );
      const declaring = (height: string) =>
        [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
          .filter(([, , body]) => body!.includes(`--gtd-thread-row-height: ${height}`))
          .flatMap(([, selectors]) => selectors!.split(",").map((selector) => selector.trim()));
      const fine = declaring("32px");
      const coarse = declaring("44px");
      assert.match(css, /\.gtd-placeholder-row \{\s*height: var\(--gtd-thread-row-height\);/);
      for (const { firstElementChild } of rows) {
        const row = firstElementChild!;
        assert.ok(row.classList.contains("gtd-placeholder-row"), row.className);
        assert.ok(
          [...row.classList].some(
            (name) => fine.includes(`.${name}`) && coarse.includes(`.${name}`),
          ),
          `no class on ${row.className} carries --gtd-thread-row-height`,
        );
      }
      // The ghost portals to the body, outside every row: it names the
      // variable itself, at a coarse pointer's 44px too.
      assert.ok(fine.includes(".gtd-nest-ghost") && coarse.includes(".gtd-nest-ghost"));
      // The 4px gap on top gives the virtualizer's 36px pitch for a loaded row.
      const row = thread("a");
      assert.equal(
        estimateInboxItemSize(
          {
            kind: "row",
            key: "a",
            shelf: "nextAction",
            row: { node: { thread: row, children: [] }, depth: 0 } as never,
          },
          { isCompactViewport: false, isCoarsePointer: false },
        ),
        32 + 4,
      );
    });

    it("draws no divider after a shelf label, plain or folding", () => {
      const host = hostState([thread("root"), thread("parked")]);
      host.lifecycle = lifecycle(["parked"]);
      const view = mount(host);
      const headers = view.slot.container.querySelectorAll(".gtd-shelf-header");
      // Next Action's plain label and Snoozed's fold toggle.
      assert.ok(headers.length >= 2);
      assert.ok([...headers].some((header) => header.querySelector(".gtd-shelf-toggle")));
      assert.ok([...headers].some((header) => !header.querySelector(".gtd-shelf-toggle")));
      for (const header of headers) {
        assert.equal(
          header.querySelector("[class*='bg-sidebar-border'], .h-px, hr"),
          null,
          header.textContent ?? "",
        );
      }
    });

    it("offers Retry on a failed roster read, and shows the rows once it loads", () => {
      const host = hostState([thread("a")]);
      const view = mount({ ...host, sidebar: { ...host.sidebar, status: "error" } });
      assert.ok(view.slot.getByText("Couldn’t load threads."));
      fireEvent.click(view.slot.getByRole("button", { name: "Retry" }));
      // The list remounts and reads again; this host still fails.
      assert.ok(view.slot.getByRole("button", { name: "Retry" }));
      view.update({ host });
      assert.ok(view.slot.getByRole("link", { name: "a" }));
    });
  });

  describe("row descriptions", () => {
    it.each([false, true])(
      "describe each row by its status, age or wake time, mobile=%s",
      (isCompactViewport) => {
        // An hour clear of each label's bucket edge, on a minute-quantized clock.
        const threeDaysAgo = Date.now() - 3 * 86_400_000 - 3_600_000;
        const host = hostState([
          thread("asks", {
            hasPendingInteraction: true,
            indicator: "waiting-for-input",
            indicatorLabel: "Needs input",
          }),
          thread("quiet", { latestAttentionAt: threeDaysAgo }),
          thread("snoozed"),
          { ...settledThread("settled"), latestAttentionAt: threeDaysAgo },
        ]);
        host.lifecycle = {
          ...lifecycle(["snoozed"]),
          wakeAtFor: () => Date.now() + 3 * 86_400_000 + 3_600_000,
        };
        const view = mount(host, { activeThreadId: "snoozed", isCompactViewport });
        expandParked(view.slot);
        // The snoozed row says its wake time, not the "Wake now" button beside it.
        assert.deepEqual(
          ["asks", "quiet", "snoozed", "settled"].map((id) => description(view.slot, id)),
          ["waiting-for-input", "3d", "3d", "3d"],
        );
        assert.deepEqual(
          ["snoozed", "settled", "asks"].map((id) =>
            row(view.slot, id).getAttribute("aria-current"),
          ),
          ["page", null, null],
        );
      },
    );
  });

  it("unmounts live rows before a disclosure exits and ignores an obsolete exit after reopening", async () => {
    const { SlidingDisclosure } = await import("../components/inbox/sliding-disclosure");
    let completeAnimation = () => {};
    // A reduced-motion fold is instant and keeps no exit copy; this test is
    // about the copy, so it runs with motion. The fade's end finishes a fold.
    setReducedMotion(false);
    await withElementAnimate(
      (keyframes: { opacity?: unknown }[]) => ({
        finished:
          keyframes[0]?.opacity === undefined
            ? new Promise<void>(() => {})
            : new Promise<void>((resolve) => {
                completeAnimation = resolve;
              }),
        cancel() {},
      }),
      async () => {
        const measure = mock((_element: HTMLButtonElement | null) => {});
        function Content({ open }: { open: boolean }) {
          return createElement(
            SlidingDisclosure,
            { id: "panel", open },
            createElement(
              "button",
              {
                ref: measure,
                id: "live-row",
                "data-sidebar-thread-shortcut-target": "",
                "data-sidebar-thread-id": "thread",
                "data-index": "3",
                "data-gtd-row": "thread",
              },
              "Thread",
            ),
          );
        }
        const slot = renderSlot({ component: Content }, { open: true });
        try {
          const original = slot.container.querySelector("button");
          const panel = slot.container.querySelector<HTMLDivElement>("[data-gtd-disclosure]");
          assert.ok(original && panel);
          slot.lifecycle.rerender(createElement(Content, { open: false }));
          assert.equal(original.isConnected, false);
          assert.equal(measure.mock.calls.at(-1)?.[0], null);
          assert.ok(panel.hasAttribute("inert"));
          assert.equal(panel.getAttribute("aria-hidden"), "true");
          assert.equal(panel.textContent, "Thread", "the exit still has a visual copy");
          assert.equal(
            panel.querySelector(
              "[data-index], [data-gtd-row], [data-sidebar-thread-shortcut-target], [id]",
            ),
            null,
          );
          const completeExit = completeAnimation;
          slot.lifecycle.rerender(createElement(Content, { open: true }));
          await act(async () => completeExit());
          assert.equal(panel.querySelectorAll("button").length, 1);
          assert.ok(panel.querySelector("#live-row"));
          assert.equal(panel.hasAttribute("inert"), false);
          fireEvent.focus(panel.querySelector("button")!);
          assert.equal(
            panel.style.overflow,
            "visible",
            "keyboard focus cannot land behind the opening clip",
          );
          slot.lifecycle.rerender(createElement(Content, { open: false }));
          await act(async () => completeAnimation());
          assert.equal(panel.childElementCount, 0, "the completed exit releases its copy");
        } finally {
          slot.lifecycle.unmount();
        }
      },
    );
  });

  it("folds at once under reduced motion: no fade, slide, mask or exit copy", async () => {
    const { SlidingDisclosure } = await import("../components/inbox/sliding-disclosure");
    const animate = mock(() => ({ finished: new Promise<void>(() => {}), cancel() {} }));
    await withElementAnimate(animate, () => {
      function Content({ open }: { open: boolean }) {
        return createElement(
          SlidingDisclosure,
          { id: "panel", open },
          createElement("button", null, "Thread"),
        );
      }
      // The suite already reduces motion.
      const slot = renderSlot({ component: Content }, { open: true });
      try {
        const panel = slot.container.querySelector<HTMLDivElement>("[data-gtd-disclosure]")!;
        const cloneNode = spyOn(panel, "cloneNode");
        slot.lifecycle.rerender(createElement(Content, { open: false }));
        assert.equal(cloneNode.mock.calls.length, 0, "no exit snapshot is taken");
        assert.equal(panel.childElementCount, 0, "no exit copy");
        assert.equal(panel.style.maskImage, "none");
        slot.lifecycle.rerender(createElement(Content, { open: true }));
        assert.equal(panel.textContent, "Thread");
        assert.equal(panel.style.maskImage, "none");
        assert.equal(animate.mock.calls.length, 0, "nothing animates");
      } finally {
        slot.lifecycle.unmount();
      }
    });
  });

  it("takes the fold's duration and curve from the theme, with Linear's as the fallback", async () => {
    const { disclosureTiming, DEFAULT_DISCLOSURE_TIMING } =
      await import("../lib/disclosure-motion");
    const host = document.createElement("div");
    document.body.append(host);
    try {
      assert.deepEqual(disclosureTiming(host), DEFAULT_DISCLOSURE_TIMING);
      host.style.setProperty("--monokai-disclosure-duration", "0.25s");
      host.style.setProperty("--monokai-disclosure-ease", "ease-out");
      assert.deepEqual(disclosureTiming(host), { duration: 250, easing: "ease-out" });
      host.style.setProperty("--monokai-disclosure-duration", "soon");
      assert.equal(disclosureTiming(host).duration, 170);
    } finally {
      host.remove();
    }
  });

  it("falls back to the default fold when Web Animations rejects the theme's easing", async () => {
    const { SlidingDisclosure } = await import("../components/inbox/sliding-disclosure");
    const { DEFAULT_DISCLOSURE_TIMING } = await import("../lib/disclosure-motion");
    const runs: { easing: string; duration: number }[] = [];
    setReducedMotion(false);
    // Like Chrome: a list such as `ease, ease-out` is valid CSS but no WAAPI easing.
    await withElementAnimate(
      (_frames: unknown, timing: { easing: string; duration: number }) => {
        if (timing.easing === "ease, ease-out") {
          throw new TypeError(`Invalid easing ${timing.easing}`);
        }
        runs.push(timing);
        return { finished: new Promise<void>(() => {}), cancel() {} };
      },
      () => {
        function Content({ open }: { open: boolean }) {
          return createElement(
            SlidingDisclosure,
            { id: "panel", open },
            createElement("button", null, "Thread"),
          );
        }
        const slot = renderSlot({ component: Content }, { open: true });
        try {
          const panel = slot.container.querySelector<HTMLDivElement>("[data-gtd-disclosure]")!;
          panel.style.setProperty("--monokai-disclosure-ease", "ease, ease-out");
          runs.length = 0;
          slot.lifecycle.rerender(createElement(Content, { open: false }));
          assert.ok(slot.container.querySelector("[data-gtd-disclosure]"), "the list stays up");
          assert.deepEqual(
            runs.map((run) => [run.duration, run.easing]),
            [
              [DEFAULT_DISCLOSURE_TIMING.duration, DEFAULT_DISCLOSURE_TIMING.easing],
              [DEFAULT_DISCLOSURE_TIMING.duration, DEFAULT_DISCLOSURE_TIMING.easing],
            ],
            "the fade and the slide both run on the default fold",
          );
        } finally {
          slot.lifecycle.unmount();
        }
      },
    );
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

    it("spans only the part of the list on screen, past its fade", async () => {
      const list = await slideHarness();
      try {
        // The group's top sits 168px above the list's bottom edge; the window
        // is taller, so the slide must follow the list, not the window.
        list.place(432, 0);
        list.fold(true);
        assert.deepEqual(list.slides.at(-1)?.heights, ["0px", "184px"]);
        list.place(432, 2000);
        list.fold(false);
        assert.deepEqual(list.slides.at(-1)?.heights, ["184px", "0px"]);
      } finally {
        list.dispose();
      }
    });

    it("slides and fades on one 170ms timing both ways, whatever the group's height", async () => {
      const list = await slideHarness();
      try {
        // Only 184px of the 2000px group shows; a tall group keeps the pace.
        list.place(432, 0);
        list.fold(true);
        assert.equal(list.slides.at(-1)?.duration, 170);
        assert.equal(list.fades.at(-1)?.duration, 170, "the fade tracks the slide");
        list.place(432, 2000);
        list.fold(false);
        assert.equal(list.slides.at(-1)?.duration, 170);
        assert.equal(list.fades.at(-1)?.duration, 170);
        Object.defineProperty(list.panel, "scrollHeight", { configurable: true, value: 120 });
        list.place(432, 0);
        list.fold(true);
        assert.deepEqual(list.slides.at(-1)?.heights, ["0px", "120px"]);
        assert.equal(list.slides.at(-1)?.duration, 170);
        list.place(432, 120);
        list.fold(false);
        assert.equal(list.slides.at(-1)?.duration, 170);
      } finally {
        list.dispose();
      }
    });

    it("closes from its pinned header with the rows on screen holding still", async () => {
      const list = await slideHarness();
      try {
        list.place(432, 0);
        list.fold(true);
        // Scrolled 932px into the group: its header pins at the list's top
        // and the rows under it start 932px into the panel.
        list.scrollTop = 1500;
        list.place(-800, 2000, 132);
        list.fold(false);
        assert.deepEqual(list.slides.at(-1)?.heights, ["484px", "0px"]);
        const exit = list.panel.firstElementChild as HTMLElement;
        assert.equal(exit.style.translate, "0px -932px", "the rows on screen keep their place");
        assert.equal(list.scrollTop, 568, "the header returns to its own place, still at the top");
      } finally {
        list.dispose();
      }
    });

    it("lands at once when the list scrolls during an opening slide", async () => {
      const list = await slideHarness();
      try {
        list.place(432, 0);
        list.fold(true);
        assert.equal(list.panel.style.overflow, "clip");
        list.scroller.dispatchEvent(new domWindow.Event("scroll"));
        assert.equal(list.slides.at(-1)?.canceled, true);
        assert.equal(list.panel.style.overflow, "visible", "every row shows as the list scrolls");
        assert.equal(list.fades.at(-1)?.canceled, false, "the rows still fade in");
      } finally {
        list.dispose();
      }
    });

    it("hands an opening group to its own height when the slide lands, then ends with the fade", async () => {
      const list = await slideHarness();
      try {
        list.place(432, 0);
        list.fold(true);
        await act(async () => list.slides.at(-1)?.end());
        assert.equal(
          list.panel.style.overflow,
          "visible",
          "rows past the edge are no longer clipped",
        );
        list.scroller.dispatchEvent(new domWindow.Event("scroll"));
        assert.equal(list.fades.at(-1)?.canceled, false, "a later scroll leaves the fade running");
        await act(async () => list.fades.at(-1)?.end());
        assert.equal(list.panel.style.maskImage, "none");
      } finally {
        list.dispose();
      }
    });

    it("reverses mid-fold from where the panel is", async () => {
      const list = await slideHarness();
      try {
        list.place(432, 0);
        list.fold(true);
        const opening = list.slides.at(-1);
        list.place(432, 90);
        list.fold(false);
        assert.equal(opening?.canceled, true);
        assert.deepEqual(list.slides.at(-1)?.heights, ["90px", "0px"]);
      } finally {
        list.dispose();
      }
    });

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
    it("open from Shift+F10 or the Menu key on rows and project headers", async () => {
      const host = hostState([
        thread("a"),
        thread("b", { projectId: "two" }),
        settledThread("settled"),
      ]);
      const view = mount(host);
      fireEvent.click(view.slot.getByRole("button", { name: "Settled (1)" }));
      const card = row(view.slot, "a");
      act(() => card.focus());
      // A bare F10 is not the shortcut.
      fireEvent.keyDown(card, { key: "F10" });
      assert.ok(screen.queryByRole("menu") === null);
      fireEvent.keyDown(card, { key: "F10", shiftKey: true });
      const menu = screen.getByRole("menu", { name: "Thread actions" });
      assert.ok(within(menu).getByRole("menuitem", { name: "Rename" }));
      fireEvent.keyDown(menu, { key: "Escape" });
      // An identity check: a failing deep-equal on DOM nodes walks their React
      // internals, which stalls waitFor past the test timeout.
      assert.ok(screen.queryByRole("menu") === null, "the menu closes without an exit animation");
      await waitFor(() => assert.ok(document.activeElement === card, "Radix restores focus"));

      fireEvent.keyDown(row(view.slot, "settled"), { key: "ContextMenu" });
      assert.ok(screen.getByRole("menuitem", { name: "Un-settle" }));
      fireEvent.keyDown(screen.getByRole("menu", { name: "Thread actions" }), { key: "Escape" });
      await waitFor(() => assert.ok(screen.queryByRole("menu") === null));

      fireEvent.keyDown(view.slot.getAllByRole("button", { name: "One project" })[0]!, {
        key: "ContextMenu",
      });
      const projectMenu = screen.getByRole("menu", { name: "One project actions" });
      assert.deepEqual(
        within(projectMenu)
          .getAllByRole("menuitem")
          .map((item) => item.textContent),
        ["Move down"],
      );
    });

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

  describe("useCommittedEvent", () => {
    it.each([false, true])(
      "keeps event identity while committing new callbacks with strict mode=%s",
      (reactStrictMode) => {
        configure({ reactStrictMode });
        const first = mock(() => {});
        const second = mock(() => {});
        const observe = mock<EventProbeProps["observe"]>(() => {});
        const slot = renderSlot({ component: EventBoundary }, { callback: first, observe });
        const event = observe.mock.calls.at(-1)![0];
        slot.lifecycle.rerender(createElement(EventBoundary, { callback: second, observe }));
        assert.equal(observe.mock.calls.at(-1)![0], event);
        fireEvent.click(slot.getByRole("button", { name: "Invoke" }));
        assert.equal(first.mock.calls.length, 0);
        assert.equal(second.mock.calls.length, 1);
        cleanup();
        const remounted = renderSlot({ component: EventBoundary }, { callback: first, observe });
        assert.notEqual(observe.mock.calls.at(-1)![0], event);
        fireEvent.click(remounted.getByRole("button", { name: "Invoke" }));
        assert.equal(first.mock.calls.length, 1);
        assert.equal(second.mock.calls.length, 1);
      },
    );

    it("keeps a suspended render's callback out of the committed event", async () => {
      const committed = mock(() => {});
      const speculative = mock(() => {});
      const final = mock(() => {});
      const observe = mock<EventProbeProps["observe"]>(() => {});
      const slot = renderSlot({ component: EventBoundary }, { callback: committed, observe });
      const event = observe.mock.calls.at(-1)![0];
      observe.mockClear();
      await act(async () => {
        startTransition(() => {
          slot.lifecycle.rerender(
            createElement(EventBoundary, { callback: speculative, observe, suspend: true }),
          );
        });
      });
      assert.ok(observe.mock.calls.length > 0);
      assert.equal(observe.mock.calls.at(-1)![0], event);
      fireEvent.click(slot.getByRole("button", { name: "Invoke" }));
      assert.equal(committed.mock.calls.length, 1);
      assert.equal(speculative.mock.calls.length, 0);
      slot.lifecycle.rerender(createElement(EventBoundary, { callback: final, observe }));
      assert.equal(observe.mock.calls.at(-1)![0], event);
      fireEvent.click(slot.getByRole("button", { name: "Invoke" }));
      assert.equal(final.mock.calls.length, 1);
      assert.equal(speculative.mock.calls.length, 0);
    });
  });

  describe("row render isolation", () => {
    it.each([false, true])(
      "only redraws selection changes with compact=%s",
      (isCompactViewport) => {
        const host = hostState([
          thread("pinned", { isPinned: true }),
          thread("a"),
          thread("b"),
          thread("c"),
          thread("waiting", { indicator: "runtime" }),
          thread("snoozed"),
          settledThread("settled"),
        ]);
        host.lifecycle = lifecycle(["snoozed"]);
        const view = mount(host, { activeThreadId: "a", isCompactViewport });
        assert.ok(view.slot.container.querySelector("[data-gtd-sidebar-thread-list]"));
        assert.equal(row(view.slot, "a").parentElement!.dataset.sidebarThreadActive, "true");
        assert.equal(row(view.slot, "b").parentElement!.dataset.sidebarThreadActive, undefined);
        expandParked(view.slot);
        const order = rowIds(view.slot);
        assert.deepEqual(order, ["pinned", "a", "b", "c", "waiting", "snoozed", "settled"]);
        const retained = order.map((id) => row(view.slot, id));
        rowBodyRender.mockClear();
        view.update({ host: { ...host } });
        assert.equal(rowBodyRender.mock.calls.length, 0);
        view.updateInbox({ activeThreadId: "b", onNavigate: () => {} });
        assert.equal(rowBodyRender.mock.calls.length, 2);
        assert.equal(row(view.slot, "a").parentElement!.dataset.sidebarThreadActive, undefined);
        assert.equal(row(view.slot, "b").parentElement!.dataset.sidebarThreadActive, "true");
        assert.deepEqual(rowIds(view.slot), order);
        order.forEach((id, index) => assert.equal(row(view.slot, id), retained[index]));
        rowBodyRender.mockClear();
        view.updateInbox({ activeThreadId: "snoozed" });
        assert.equal(rowBodyRender.mock.calls.length, 2);
        rowBodyRender.mockClear();
        view.updateInbox({ activeThreadId: "settled" });
        assert.equal(rowBodyRender.mock.calls.length, 2);
      },
    );

    for (const id of ["card", "snoozed"]) {
      for (const input of ["touch", "mouse"] as const) {
        it(`paints nothing on a held ${id} row before its menu opens, by ${input}`, () => {
          const host = hostState([thread("card"), thread("snoozed")]);
          host.lifecycle = lifecycle(["snoozed"]);
          onHeldClock((advance) => {
            const view = mount(host, { isCompactViewport: true });
            fireEvent.click(view.slot.getByRole("button", { name: "Snoozed (1)" }));
            const target = row(view.slot, id).parentElement!;
            const fill = () =>
              [ROW_HOVER_FILL, "bg-state-hover", "bg-state-active", "bg-surface-selected"].filter(
                (name) => target.classList.contains(name),
              );
            const press = () => {
              if (input === "mouse") fireEvent.mouseDown(target, { button: 0 });
              else fireEvent.touchStart(target, { touches: [{ clientX: 0, clientY: 0 }] });
            };
            const release = () => {
              if (input === "mouse") fireEvent.mouseUp(target, { button: 0 });
              else fireEvent.touchEnd(target);
            };
            const menus = () => screen.queryAllByRole("menu").length;
            const rest = fill();

            press();
            assert.deepEqual(fill(), rest);
            advance(IOS_LONG_PRESS_MS - 1);
            assert.deepEqual(fill(), rest);
            assert.equal(menus(), 0);
            release();
            assert.deepEqual(fill(), rest);

            // The same hold, one millisecond longer, opens the menu: the
            // press above was a live one that had not landed yet.
            press();
            advance(IOS_LONG_PRESS_MS);
            assert.equal(menus(), 1);
            release();
          });
        });
      }
    }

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

    it("lifts a copy of the pressed row: its line, padding, chevron and restore glyph", async () => {
      const host = hostState([
        thread("root"),
        thread("child", { parentThreadId: "root" }),
        thread("sleeper"),
      ]);
      host.lifecycle = lifecycle(["sleeper"]);
      const view = mount(host, { isCompactViewport: true });
      fireEvent.click(view.slot.getByRole("button", { name: "Snoozed (1)" }));
      const lifted = async (id: string) => {
        await openMenu(row(view.slot, id), true);
        const copy = document.body.querySelector<HTMLElement>(".gtd-sheet-lift > *");
        assert.ok(copy);
        const icons = Array.from(copy.querySelectorAll("[data-icon]"), (icon) =>
          icon.getAttribute("data-icon"),
        );
        // The copy is a picture: nothing in it can be found, focused or run
        // as the thread, and no id repeats the row's.
        const live = [
          copy.querySelectorAll("a, [id], [data-sidebar-thread-id]").length,
          copy.hasAttribute("data-gtd-menu-row"),
          copy.parentElement!.hasAttribute("inert"),
        ];
        fireEvent.keyDown(screen.getByRole("menu", { name: "Thread actions" }), {
          key: "Escape",
        });
        await waitFor(() => assert.ok(screen.queryByRole("menu") === null));
        return [copy.textContent?.includes(id), copy.style.paddingLeft, icons, live];
      };
      const picture = [0, false, true];
      assert.deepEqual(
        [await lifted("root"), await lifted("child"), await lifted("sleeper")],
        [
          [true, "calc(40px + var(--gtd-family-inset, 0px))", ["ChevronDown"], picture],
          [true, "calc(56px + var(--gtd-family-inset, 0px))", [], picture],
          [true, "calc(40px + var(--gtd-family-inset, 0px))", ["AlarmClock"], picture],
        ],
      );
    });

    it("lifts a row into the touch menu with the fill it had at rest or selected", async () => {
      const host = hostState([thread("a"), thread("b"), thread("snoozed")]);
      host.lifecycle = lifecycle(["snoozed"]);
      const view = mount(host, { activeThreadId: "a", isCompactViewport: true });
      fireEvent.click(view.slot.getByRole("button", { name: "Snoozed (1)" }));
      const lifted = async (id: string) => {
        await openMenu(row(view.slot, id), true);
        const copy = document.body.querySelector<HTMLElement>(".gtd-sheet-lift > *");
        assert.ok(copy);
        // The copy keeps the row's fill while the row itself steps out.
        const fill = ["bg-surface-selected", ROW_HOVER_FILL, "opacity-0"].filter((name) =>
          copy.classList.contains(name),
        );
        const hidden = row(view.slot, id).parentElement!.classList.contains("opacity-0");
        fireEvent.keyDown(screen.getByRole("menu", { name: "Thread actions" }), {
          key: "Escape",
        });
        await waitFor(() => assert.ok(screen.queryByRole("menu") === null));
        assert.equal(row(view.slot, id).parentElement!.classList.contains("opacity-0"), false);
        return [fill, hidden];
      };
      const ACTIVE_LIFT = [["bg-surface-selected"], true];
      const RESTING_LIFT = [[], true];
      assert.deepEqual([await lifted("a"), await lifted("snoozed")], [ACTIVE_LIFT, RESTING_LIFT]);
      view.updateInbox({ activeThreadId: "snoozed" });
      assert.deepEqual([await lifted("snoozed"), await lifted("b")], [ACTIVE_LIFT, RESTING_LIFT]);
    });

    it("renders changed title, status, PR and split tint while retaining other rows", () => {
      const a = thread("a");
      const b = thread("b", {
        environment: {
          id: "env-b",
          name: "env-b",
          branchName: null,
          path: null,
          isWorktree: true,
          providerId: null,
          workspaceDisplayKind: null,
        },
      });
      let host = hostState([a, b]);
      const view = mount(host);
      inboxRender.mockClear();
      rowBodyRender.mockClear();
      host = {
        ...host,
        sidebar: {
          ...host.sidebar,
          threads: [a, { ...b, title: "Renamed", displayTitle: "Renamed", isUnread: true }],
        },
      };
      view.update({ host });
      assert.equal(inboxRender.mock.calls.length, 1);
      assert.equal(rowBodyRender.mock.calls.length, 1);
      assert.equal(row(view.slot, "b").getAttribute("aria-label"), "Renamed");
      assert.ok(row(view.slot, "b").parentElement!.querySelector(".font-medium"));

      rowBodyRender.mockClear();
      host = {
        ...host,
        sidebar: {
          ...host.sidebar,
          threads: [
            a,
            {
              ...host.sidebar.threads[1]!,
              indicator: "unread-error",
              indicatorLabel: "Thread failed",
            },
          ],
        },
      };
      view.update({ host });
      assert.equal(rowBodyRender.mock.calls.length, 1);
      assert.ok(statusGlyph(row(view.slot, "b").parentElement!, "unread-error"));

      rowBodyRender.mockClear();
      host = { ...host, splitThreads: ["b"] };
      view.update({ host });
      assert.equal(rowBodyRender.mock.calls.length, 1);
      assert.ok(row(view.slot, "b").parentElement!.classList.contains("bg-sidebar-accent/30"));
      rowBodyRender.mockClear();
      view.update({ host: { ...host, splitThreads: ["b"] } });
      assert.equal(rowBodyRender.mock.calls.length, 0);
    });
  });

  describe("thread hierarchy", () => {
    it("starts families collapsed and reveals each nested level on demand", () => {
      const host = hostState([
        thread("root"),
        thread("child", { parentThreadId: "root" }),
        thread("grandchild", { parentThreadId: "child" }),
      ]);
      const { slot } = mount(host, {}, "", {}, false);
      assert.deepEqual(rowIds(slot), ["root"]);
      fireEvent.click(rowButton(slot, "root", "Expand children of root"));
      assert.deepEqual(rowIds(slot), ["root", "child"]);
      fireEvent.click(rowButton(slot, "child", "Expand children of child"));
      assert.deepEqual(rowIds(slot), ["root", "child", "grandchild"]);
    });

    it("shows snoozed descendants beneath their parent", () => {
      const host = hostState([
        thread("root"),
        thread("child", { parentThreadId: "root" }),
        thread("grandchild", { parentThreadId: "child" }),
      ]);
      host.lifecycle = lifecycle(["root", "child", "grandchild"]);
      const view = mount(host);
      fireEvent.click(view.slot.getByRole("button", { name: "Snoozed (1)" }));
      fireEvent.click(rowButton(view.slot, "root", "Expand children of root"));
      fireEvent.click(rowButton(view.slot, "child", "Expand children of child"));
      assert.deepEqual(rowIds(view.slot), ["root", "child", "grandchild"]);
      assert.ok(rowButton(view.slot, "root", "Collapse children of root"));
      assert.ok(rowButton(view.slot, "child", "Collapse children of child"));
    });

    it("does not offer Snooze on a parent while a descendant is working", async () => {
      const host = hostState([
        thread("root"),
        thread("child", { parentThreadId: "root", indicator: "runtime" }),
      ]);
      host.lifecycle = {
        ...lifecycle(),
        canPark: (item: PluginSidebarThread) => item.indicator !== "runtime",
      };
      const view = mount(host);
      fireEvent.contextMenu(row(view.slot, "root"));
      await act(async () => {});
      assert.equal(screen.queryByRole("menuitem", { name: "Snooze until tomorrow" }), null);
    });

    it("draws no hover Snooze or Settle on a Captain row, and both on others including Captain-origin crew", () => {
      const view = mount(
        hostState([
          thread("captain", { originPluginId: "captain" }),
          thread("captain-crew", { parentThreadId: "captain", originPluginId: "captain" }),
          thread("crew"),
        ]),
      );
      const card = (id: string) => row(view.slot, id).parentElement!;
      const hoverActions = (id: string) =>
        Array.from(card(id).querySelectorAll(".gtd-trailing-actions button"), (button) =>
          button.getAttribute("aria-label"),
        );
      assert.deepEqual(hoverActions("crew"), ["Snooze until tomorrow", "Settle"]);
      assert.equal(card("crew").getAttribute("data-action-count"), "2");
      assert.deepEqual(hoverActions("captain-crew"), ["Snooze until tomorrow", "Settle"]);
      assert.equal(card("captain-crew").getAttribute("data-action-count"), "2");
      assert.deepEqual(hoverActions("captain"), []);
      assert.equal(card("captain").querySelector(".gtd-trailing-actions"), null);
      // No count, so app.css reserves no hover padding for absent buttons.
      assert.equal(card("captain").getAttribute("data-action-count"), "0");
    });

    it("lists a Captain's Settle and Snooze in its menu, disabled with the reason, while Captain-origin crew keeps them enabled", async () => {
      const view = mount(
        hostState([
          thread("captain", { originPluginId: "captain" }),
          thread("captain-crew", { parentThreadId: "captain", originPluginId: "captain" }),
          thread("crew"),
        ]),
      );
      const parkItems = async (id: string) => {
        fireEvent.contextMenu(row(view.slot, id));
        await act(async () => {});
        const items = ["Settle", "Snooze until tomorrow"].map((label) => {
          const item = screen
            .getAllByRole("menuitem")
            .find((entry) => entry.textContent?.startsWith(label));
          assert.ok(item, `${id} menu lists ${label}`);
          return {
            disabled: item.getAttribute("aria-disabled") === "true",
            text: item.textContent,
          };
        });
        fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
        await act(async () => {});
        return items;
      };
      assert.deepEqual(await parkItems("captain"), [
        { disabled: true, text: "SettleCaptain threads stay open" },
        { disabled: true, text: "Snooze until tomorrowCaptain threads stay open" },
      ]);
      assert.deepEqual(await parkItems("captain-crew"), [
        { disabled: false, text: "Settle" },
        { disabled: false, text: "Snooze until tomorrow" },
      ]);
      assert.deepEqual(await parkItems("crew"), [
        { disabled: false, text: "Settle" },
        { disabled: false, text: "Snooze until tomorrow" },
      ]);
    });

    it("publishes focused split state independently of the parent route", () => {
      const host = {
        ...hostState([thread("root"), thread("child", { parentThreadId: "root" })]),
        splitThreads: ["root", "child"],
        focusedSplitThread: "child",
      };
      const view = mount(host, { activeThreadId: "root" });
      const focused = (id: string) =>
        row(view.slot, id).parentElement!.getAttribute("data-sidebar-thread-focused");
      assert.equal(focused("root"), "false");
      assert.equal(focused("child"), "true");
      view.update({ host: { ...host, focusedSplitThread: "root" } });
      assert.equal(focused("root"), "true");
      assert.equal(focused("child"), "false");
      view.update({ host: { ...host, splitThreads: [] } });
      assert.equal(focused("root"), null);
      assert.equal(focused("child"), null);
    });

    it("navigates nested families from the keyboard", () => {
      const host = hostState([
        thread("root"),
        thread("child", { parentThreadId: "root" }),
        thread("grandchild", { parentThreadId: "child" }),
        thread("sibling", { parentThreadId: "root" }),
      ]);
      const view = mount(host);
      assert.deepEqual(rowIds(view.slot), ["root", "child", "grandchild", "sibling"]);
      act(() => row(view.slot, "root").focus());
      fireEvent.keyDown(row(view.slot, "root"), { key: "ArrowRight" });
      assert.equal(document.activeElement, row(view.slot, "child"));
      fireEvent.keyDown(row(view.slot, "child"), { key: "ArrowLeft" });
      assert.deepEqual(rowIds(view.slot), ["root", "child", "sibling"]);
      assert.equal(document.activeElement, row(view.slot, "child"));
      fireEvent.keyDown(row(view.slot, "child"), { key: "ArrowLeft" });
      assert.equal(document.activeElement, row(view.slot, "root"));
      fireEvent.keyDown(row(view.slot, "root"), { key: "ArrowLeft" });
      assert.deepEqual(rowIds(view.slot), ["root"]);
      fireEvent.keyDown(row(view.slot, "root"), { key: "ArrowRight" });
      assert.deepEqual(rowIds(view.slot), ["root", "child", "sibling"]);
      fireEvent.click(rowButton(view.slot, "child", "Expand children of child"));
      assert.deepEqual(rowIds(view.slot), ["root", "child", "grandchild", "sibling"]);
      assert.equal((host.actions.open as ReturnType<typeof actions>["open"]).mock.calls.length, 0);
    });

    it("hands focus inside a closing family back to its parent's disclosure", () => {
      const host = hostState([
        thread("root"),
        thread("child", { parentThreadId: "root" }),
        thread("sibling", { parentThreadId: "root" }),
      ]);
      const view = mount(host);
      act(() => row(view.slot, "child").focus());
      // A click from the pointer leaves focus where it was, inside the panel.
      fireEvent.click(rowButton(view.slot, "root", "Collapse children of root"));
      assert.deepEqual(rowIds(view.slot), ["root"]);
      assert.equal(
        document.activeElement,
        rowButton(view.slot, "root", "Expand children of root"),
        "focus lands on the toggle that controls the panel, not the page",
      );
    });
  });

  describe("project groups", () => {
    it("groups roots by project and keeps a cross-project child under its parent", () => {
      const host = hostState([
        thread("root"),
        thread("child", { parentThreadId: "root" }),
        thread("cross-project", { parentThreadId: "root", projectId: "two" }),
        thread("other", { projectId: "two", latestAttentionAt: 50 }),
      ]);
      const view = mount(host);
      assert.deepEqual(rowIds(view.slot), ["root", "child", "cross-project", "other"]);
      const crossProject = row(view.slot, "cross-project").parentElement!;
      // The project lives in the group header, never on the title line.
      assert.equal(view.slot.container.querySelector(".gtd-project-chip"), null);
      const groups = Array.from(
        view.slot.container.querySelectorAll<HTMLElement>(".gtd-project-group"),
        (group) => group.dataset.projectId,
      );
      assert.deepEqual(groups, ["one", "two"]);
      assert.equal(
        crossProject.closest(".gtd-project-group")?.getAttribute("data-project-id"),
        "one",
      );
      assert.ok(view.slot.getByRole("button", { name: "One project" }));
      assert.ok(view.slot.getByRole("button", { name: "Two project" }));
      fireEvent.click(row(view.slot, "cross-project"), { ctrlKey: true });
      assert.deepEqual((host.actions.open as ReturnType<typeof actions>["open"]).mock.calls, [
        ["cross-project", { split: true }],
      ]);
    });

    it("draws no project headers while every root shares one project", () => {
      const view = mount(
        hostState([
          thread("root"),
          thread("cross-project", { parentThreadId: "root", projectId: "two" }),
        ]),
      );
      assert.equal(view.slot.container.querySelector(".gtd-project-group"), null);
      assert.deepEqual(rowIds(view.slot), ["root", "cross-project"]);
    });

    it("folds a project group per shelf and counts what needs the user", () => {
      const view = mount(
        hostState([
          thread("a", { isUnread: true }),
          thread("b", { latestAttentionAt: 90 }),
          thread("c", { projectId: "two", latestAttentionAt: 80 }),
          thread("d", { projectId: "two", indicator: "runtime" }),
        ]),
      );
      assert.deepEqual(rowIds(view.slot), ["a", "b", "c", "d"]);
      fireEvent.click(view.slot.getByRole("button", { name: "One project" }));
      assert.deepEqual(rowIds(view.slot), ["c", "d"]);
      // The folded count is spoken in words, without a visible counter.
      const one = view.slot.getByRole("button", { name: "One project, 2 threads, 1 needs you" });
      assert.equal(one.textContent, "One");
      // Folding One under Next Action leaves Two open, and the Waiting shelf untouched.
      const waiting = row(view.slot, "d").closest("section");
      assert.equal(waiting?.getAttribute("aria-label"), "Waiting");
      fireEvent.click(one);
      assert.deepEqual(rowIds(view.slot), ["a", "b", "c", "d"]);
      fireEvent.click(within(waiting as HTMLElement).getByRole("button", { name: "Two project" }));
      assert.deepEqual(rowIds(view.slot), ["a", "b", "c"]);
      assert.ok(
        within(waiting as HTMLElement).getByRole("button", { name: "Two project, 1 thread" }),
      );
    });

    it("speaks a folded group's plural need-you count", () => {
      const view = mount(
        hostState([
          thread("a"),
          thread("b", { projectId: "two", isUnread: true }),
          thread("c", { projectId: "two", isUnread: true }),
        ]),
      );
      fireEvent.click(view.slot.getByRole("button", { name: "Two project" }));
      const two = view.slot.getByRole("button", { name: "Two project, 2 threads, 2 need you" });
      assert.equal(two.textContent, "Two");
    });

    it("keeps only the project icon when open and folded", () => {
      const view = mount(hostState([thread("a"), thread("b", { projectId: "two" })]));
      const glyphs = (name: string) =>
        Array.from(view.slot.getByRole("button", { name }).querySelectorAll("svg"), (svg) =>
          svg.getAttribute("data-icon"),
        );
      assert.deepEqual(glyphs("Two project"), ["Folder"]);
      fireEvent.click(view.slot.getByRole("button", { name: "Two project" }));
      assert.deepEqual(glyphs("Two project, 1 thread"), ["Folder"]);
    });

    it("keeps group order put when the open thread changes", () => {
      const view = mount(
        hostState([
          thread("a", { latestAttentionAt: 300 }),
          thread("b", { projectId: "two", latestAttentionAt: 100 }),
        ]),
        { activeThreadId: "b" },
      );
      assert.deepEqual(rowIds(view.slot), ["a", "b"]);
      view.updateInbox({ activeThreadId: "a" });
      assert.deepEqual(rowIds(view.slot), ["a", "b"]);
    });

    it.each([false, true])(
      "opens a project's composer from its group header, mobile=%s",
      (mobile) => {
        const currentActions = actions();
        const onNavigate = mock(() => {});
        const view = mount(
          {
            ...hostState([thread("a"), thread("b", { projectId: "two" })]),
            actions: currentActions,
          },
          { onNavigate, isCompactViewport: mobile },
        );
        const toggle = view.slot.getByRole("button", { name: "Two project" });
        fireEvent.click(toggle);
        fireEvent.click(view.slot.getByRole("button", { name: "New thread in Two" }));
        assert.deepEqual(currentActions.openNewThread.mock.calls, [
          [{ projectId: "two", focusPrompt: true }],
        ]);
        assert.equal(onNavigate.mock.calls.length, 1);
        assert.equal(toggle.getAttribute("aria-expanded"), "false");
      },
    );

    it("leads remote rows with the machine globe and local rows with an empty slot", async () => {
      const localHost = {
        id: "local-host",
        name: "Local computer",
        experimental_icon: "machine:unknown",
      };
      const remoteHost = {
        id: "remote-host",
        name: "Remote computer",
        experimental_icon: "machine:unknown",
      };
      const view = mount(
        hostState([
          thread("root", { host: localHost }),
          thread("local-child", { parentThreadId: "root", host: localHost }),
          thread("remote-child", { parentThreadId: "root", host: remoteHost }),
        ]),
        {},
        localHost.id,
      );
      // Which machines are sandboxes is one read; the slot stays empty until then.
      const remote = () => row(view.slot, "remote-child").parentElement!;
      assert.ok(remote().querySelector(".gtd-host-lead"));
      assert.equal(remote().querySelector(".gtd-host-lead [data-icon]"), null);
      await act(async () => {});
      const root = row(view.slot, "root").parentElement!;
      const localChild = row(view.slot, "local-child").parentElement!;
      const remoteChild = row(view.slot, "remote-child").parentElement!;
      assert.equal(root.querySelector(".gtd-project-chip"), null);
      assert.equal(root.querySelector(".gtd-host-lead"), null);
      assert.equal(localChild.querySelector(".gtd-host-lead"), null);
      assert.ok(
        remoteChild.querySelector(
          '.gtd-host-lead [data-machine-id="remote-host"] [data-icon="Globe"]',
        ),
      );
    });

    it.each([false, true])(
      "omits machines only on Captain roots and leads crew titles (compact %s)",
      (isCompactViewport) => {
        const host = { id: "remote", name: "Remote", experimental_icon: "machine:unknown" };
        const view = mount(
          hostState([
            thread("leaf", { host, originPluginId: "captain" }),
            thread("parent", { host, originPluginId: "captain" }),
            thread("crew", { host, originPluginId: "captain", parentThreadId: "parent" }),
            thread("child", { host, parentThreadId: "crew" }),
          ]),
          { isCompactViewport },
          "local",
        );
        for (const id of ["leaf", "parent"]) {
          assert.equal(row(view.slot, id).parentElement!.querySelector(".gtd-host-lead"), null);
        }
        for (const id of ["crew", "child"]) {
          assert.ok(
            row(view.slot, id).parentElement!.querySelector(".gtd-host-lead + .gtd-thread-title"),
          );
        }
      },
    );

    // The first paint lands before bb's primary host does. It must not draw a
    // globe it then takes away.
    it.each([
      ["", [], ["remote"]],
      ["remote-host", ["primary"], ["primary"]],
    ])(
      "draws a globe only on machines other than bb's primary host or localMachineId=%p",
      async (localMachineId, firstPaint, globed) => {
        const host = hostState([
          thread("primary", {
            host: {
              id: "primary-host",
              name: "Primary computer",
              experimental_icon: "machine:unknown",
            },
          }),
          thread("remote", {
            host: {
              id: "remote-host",
              name: "Remote computer",
              experimental_icon: "machine:unknown",
            },
          }),
        ]);
        host.primaryHostId = "primary-host";
        const view = mount(host, {}, localMachineId);
        const card = (id: string) => row(view.slot, id).parentElement!;
        const globes = () =>
          ["primary", "remote"].filter((id) => card(id).querySelector(".gtd-host-lead"));
        assert.deepEqual(globes(), firstPaint);
        await waitFor(() => assert.deepEqual(globes(), globed));
      },
    );

    it("shows no hover, focus, or native title tooltip on untruncated thread rows while keeping action-button tooltips", async () => {
      const host = {
        ...hostState([
          thread("pinned", { isPinned: true }),
          thread("root"),
          thread("child", { parentThreadId: "root" }),
          thread("grouped", { projectId: "two" }),
          thread("captain", { projectId: "proj_captains", originPluginId: "captain" }),
          thread("crew", { parentThreadId: "captain" }),
          thread("snoozed"),
          settledThread("settled"),
        ]),
        lifecycle: lifecycle(["snoozed"]),
      };
      const view = mount(host);
      // Two projects are in view, so project groups render.
      assert.ok(view.slot.getByRole("button", { name: /^Two project/ }));
      expandParked(view.slot);
      for (const id of [
        "pinned",
        "root",
        "child",
        "grouped",
        "captain",
        "crew",
        "snoozed",
        "settled",
      ]) {
        const anchor = row(view.slot, id);
        assert.equal(anchor.getAttribute("title"), null, `unexpected title attribute on row ${id}`);
        assert.equal(
          anchor.closest("[data-gtd-row]")?.querySelector("[title]") ?? null,
          null,
          `unexpected descendant title attribute on row ${id}`,
        );
        // Wait past Radix TooltipProvider's 700ms default open delay.
        fireEvent.pointerEnter(anchor);
        fireEvent.pointerMove(anchor);
        await act(async () => new Promise((resolve) => setTimeout(resolve, 750)));
        assert.equal(screen.queryByRole("tooltip"), null, `unexpected hover tooltip on row ${id}`);
        fireEvent.pointerLeave(anchor);

        keyboardFocus(anchor);
        await act(async () => {});
        assert.equal(screen.queryByRole("tooltip"), null, `unexpected focus tooltip on row ${id}`);
        act(() => anchor.blur());
      }
      // Action buttons keep their own tooltips.
      keyboardFocus(rowButton(view.slot, "root", "Snooze until tomorrow"));
      assert.equal((await screen.findByRole("tooltip")).textContent, "Snooze until tomorrow");
      act(() => rowButton(view.slot, "root", "Snooze until tomorrow").blur());
      await waitFor(() => assert.equal(screen.queryByRole("tooltip"), null));

      keyboardFocus(rowButton(view.slot, "snoozed", "Wake now"));
      assert.equal((await screen.findByRole("tooltip")).textContent, "Wake now");
      act(() => rowButton(view.slot, "snoozed", "Wake now").blur());
    });

    it("keeps a family with a working child in Waiting and settles through visible rows", () => {
      const currentActions = actions();
      const host = {
        ...hostState([
          thread("root", { latestAttentionAt: 200 }),
          thread("child", { parentThreadId: "root", indicator: "runtime" }),
          thread("grandchild", { parentThreadId: "child" }),
          thread("next"),
        ]),
        actions: currentActions,
      };
      const view = mount(host, { activeThreadId: "child" });
      fireEvent.click(rowButton(view.slot, "child", "Collapse children of child"));
      assert.deepEqual(rowIds(view.slot), ["next", "root", "child"]);
      const section = row(view.slot, "child").closest("section");
      assert.equal(section?.getAttribute("aria-label"), "Waiting");
      assert.equal(row(view.slot, "root").closest("section"), section);
      assert.equal(
        row(view.slot, "next").closest("section")?.getAttribute("aria-label"),
        "Next Action",
      );
      fireEvent.pointerDown(rowButton(view.slot, "child", "Settle"));
      fireEvent.pointerUp(window);
      assert.deepEqual(currentActions.archive.mock.calls, [["child"]]);
      // The grandchild makes bb confirm first; the advance follows the archive.
      assert.equal(currentActions.open.mock.calls.length, 0);
      view.update({
        host: {
          ...host,
          sidebar: {
            ...host.sidebar,
            threads: host.sidebar.threads.map((entry) =>
              entry.id === "child" || entry.id === "grandchild" ? settledThread(entry.id) : entry,
            ),
          },
        },
      });
      view.updateInbox({ activeThreadId: null });
      assert.deepEqual(currentActions.open.mock.calls, [["root"]]);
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

  describe("phone header actions", () => {
    type HeaderItemInput = Parameters<typeof newThreadHeaderAction.item>[0];
    type RunInput = Parameters<
      NonNullable<ReturnType<typeof newThreadHeaderAction.item>>["run"]
    >[0];
    const target = (id: string, archivedAt: number | null = null) =>
      ({ id, projectId: "one", archivedAt }) as HeaderItemInput["thread"];
    const toCompose = mock(() => {});
    const itemInput = <Data>(id: string, data: Data, archivedAt: number | null = null) => {
      const context = makeActionContext();
      return {
        ...context,
        navigate: { ...context.navigate, toCompose },
        thread: target(id, archivedAt),
        data,
      };
    };

    it("registers New thread then Settle as header actions from the app entry", async () => {
      const app = await loadPluginApp(() => import("../app.tsx"));
      const header = app.threadActions.filter((action) => action.placement === "header");
      assert.deepEqual(
        header.map((action) => [action.id, action.order]),
        [
          ["header-new-thread", 0],
          ["header-settle", 1],
        ],
      );
      assert.equal(header[0]!.group, header[1]!.group);
      assert.equal(app.threadHeaderActions.length, 0);
    });

    it("shows nothing at desktop width, so the desktop header is bb's own", () => {
      mount(hostState([thread("a")]));
      const data = settleData(["a"], false);
      assert.equal(data.latest().size, 0);
      assert.equal(settleHeaderAction.item(itemInput("a", data.latest())), null);
      assert.equal(newThreadHeaderAction.item(itemInput("a", false)), null);
    });

    it("opens the composer on the open thread's project", async () => {
      toCompose.mockClear();
      const action = newThreadHeaderAction.item(itemInput("a", true));
      assert.equal(action?.label, "New thread");
      await action!.run({} as RunInput);
      assert.deepEqual(toCompose.mock.calls, [[{ projectId: "one", focusPrompt: true }]]);
    });

    it("settles through the mounted inbox and advances like a row's Settle", async () => {
      const currentActions = actions();
      const host = {
        ...hostState([
          thread("a", { latestAttentionAt: 30 }),
          thread("b", { latestAttentionAt: 20 }),
        ]),
        actions: currentActions,
      };
      mount(host, { activeThreadId: "a" });
      const action = settleHeaderAction.item(itemInput("a", settleData(["a"]).latest()));
      assert.equal(action?.label, "Settle");
      await act(async () => {
        await action!.run({} as RunInput);
      });
      assert.deepEqual(currentActions.open.mock.calls, [["b"]]);
      assert.deepEqual(currentActions.archive.mock.calls, [["a"]]);
    });

    it("offers Settle once a roster that arrives late lists the thread", () => {
      const view = mount(hostState([]), { activeThreadId: "a" });
      const data = settleData(["a"]);
      assert.equal(settleHeaderAction.item(itemInput("a", data.latest())), null);
      view.update({ host: hostState([thread("a")]) });
      assert.equal(settleHeaderAction.item(itemInput("a", data.latest()))?.label, "Settle");
    });

    it("keeps the same data object while nothing it holds changes", () => {
      const view = mount(hostState([thread("a"), thread("b")]));
      const desktop = settleData(["a"], false);
      const empty = desktop.latest();
      desktop.rerender();
      view.update({ host: hostState([thread("a"), thread("b"), thread("c")]) });
      desktop.rerender();
      assert.ok(desktop.seen.length >= 3);
      assert.ok(desktop.seen.every((data) => Object.is(data, empty)));

      const phone = settleData(["a"]);
      const first = phone.latest();
      phone.rerender();
      view.update({ host: hostState([thread("a"), thread("b"), thread("d")]) });
      phone.rerender();
      assert.ok(phone.seen.every((data) => Object.is(data, first)));
      phone.rerender(["b"]);
      assert.ok(!Object.is(phone.latest(), first));
      assert.deepEqual([...phone.latest()], ["b"]);
    });

    it("leaves bb's Archive for a Captain, a settled thread, or no mounted inbox", () => {
      mount(
        hostState([
          thread("captain", { originPluginId: "captain" }),
          thread("captain-crew", { parentThreadId: "captain", originPluginId: "captain" }),
          settledThread("old"),
        ]),
      );
      const data = settleData(["captain", "captain-crew", "old", "unlisted"]).latest();
      assert.equal(settleHeaderAction.item(itemInput("captain", data)), null);
      assert.ok(settleHeaderAction.item(itemInput("captain-crew", data)));
      assert.equal(settleHeaderAction.item(itemInput("old", data, 100)), null);
      assert.equal(settleHeaderAction.item(itemInput("unlisted", data)), null);
      cleanup();
      assert.equal(settleData(["captain-crew"]).latest().size, 0);
    });
  });

  describe("waiting shelf", () => {
    it("folds its rows away and keeps the rest of the list in place", () => {
      const host = hostState([
        thread("a"),
        thread("waiting", { indicator: "runtime" }),
        thread("also-waiting", { indicator: "runtime" }),
      ]);
      const view = mount(host);
      assert.deepEqual(rowIds(view.slot), ["a", "also-waiting", "waiting"]);
      fireEvent.click(view.slot.getByRole("button", { name: "Waiting" }));
      assert.deepEqual(rowIds(view.slot), ["a"]);
      fireEvent.click(view.slot.getByRole("button", { name: "Waiting (2)" }));
      assert.deepEqual(rowIds(view.slot), ["a", "also-waiting", "waiting"]);
    });
  });

  describe("shelf headers", () => {
    it("names every shelf as a heading and exposes fold state without chevrons", () => {
      const host = hostState([
        thread("pinned", { isPinned: true }),
        thread("a"),
        thread("waiting", { indicator: "runtime" }),
        thread("snoozed"),
        settledThread("settled"),
      ]);
      host.lifecycle = lifecycle(["snoozed"]);
      const view = mount(host);
      assert.deepEqual(
        view.slot.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent),
        ["Pinned", "Next Action", "Waiting", "Snoozed", "Settled", "Archived"],
      );
      const toggles = () =>
        ["Waiting", "Snoozed", "Settled"].map((label) => {
          const shelf = within(view.slot.getByRole("region", { name: label }));
          const button = within(shelf.getByRole("heading", { level: 2 })).getByRole("button");
          assert.equal(button.querySelector("svg"), null);
          return button.getAttribute("aria-expanded");
        });
      assert.deepEqual(toggles(), ["true", "false", "false"]);
      fireEvent.click(view.slot.getByRole("button", { name: "Waiting" }));
      fireEvent.click(view.slot.getByRole("button", { name: "Snoozed (1)" }));
      assert.deepEqual(toggles(), ["false", "true", "false"]);
    });
  });

  describe("machine colors", () => {
    it("uses a neutral bot for Boat machines in rows", async () => {
      const host = hostState([
        thread("boat", {
          host: { id: "host-boat", name: "Sandbox", experimental_icon: "machine:unknown" },
        }),
      ]);
      host.primaryHostId = null;
      const view = mount(host, {});
      await waitFor(() => {
        const glyph = view.slot.container.querySelector<HTMLElement>(
          '.gtd-host-lead [data-machine-id="host-boat"]',
        );
        assert.ok(glyph);
        assert.ok(glyph.querySelector('[data-icon="Bot"]'));
        assert.equal(glyph.style.color, "var(--muted-foreground)");
      });
    });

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

    it("applies a machine color token to a remote thread's machine indicator", async () => {
      const host = hostState([
        thread("g", {
          host: { id: "host-g", name: "Server", experimental_icon: "machine:unknown" },
        }),
      ]);
      host.primaryHostId = null;
      const view = mount(host, {});
      await waitFor(() => {
        const glyph = view.slot.container.querySelector<HTMLElement>(
          '.gtd-host-lead [data-machine-id="host-g"]',
        );
        assert.ok(glyph);
        assert.match(glyph.style.color, /^var\(--machine-[1-6],\s+.+\)$/);
      });
    });
  });

  describe("committed row commands", () => {
    it("draws no toolbar filters and lets plugin settings hide groups", async () => {
      const host = hostState([
        thread("studio", {
          host: { id: "host-a", name: "Studio", experimental_icon: "machine:unknown" },
        }),
        thread("server", {
          projectId: "two",
          host: { id: "host-b", name: "Server", experimental_icon: "machine:unknown" },
        }),
      ]);
      const view = mount(host);
      await act(async () => {});

      assert.deepEqual(new Set(rowIds(view.slot)), new Set(["studio", "server"]));
      assert.ok(view.slot.getByRole("button", { name: "One project" }));
      // No project or machine filter: repository groups carry project identity.
      assert.equal(view.slot.queryByRole("combobox"), null);
      assert.equal(view.slot.queryByRole("button", { name: /^Visible machines/ }), null);

      view.setGrouping(false);
      assert.equal(view.slot.container.querySelector(".gtd-project-group"), null);

      view.setGrouping(true);
      assert.ok(view.slot.getByRole("button", { name: "One project" }));
    });

    it("opens and drags with current host callbacks without redrawing an unchanged row", () => {
      const previousActions = actions();
      const previousNavigate = mock(() => {});
      const previousPointer = mock<HostState["onSplitPointerDown"]>(() => {});
      const host = {
        ...hostState([thread("a")]),
        actions: previousActions,
        onSplitPointerDown: previousPointer,
      };
      const view = mount(host, { onNavigate: previousNavigate });
      const currentActions = actions();
      const currentNavigate = mock(() => {});
      const currentPointer = mock<HostState["onSplitPointerDown"]>(() => {});
      rowBodyRender.mockClear();
      view.update({
        host: { ...host, actions: currentActions, onSplitPointerDown: currentPointer },
      });
      view.updateInbox({ onNavigate: currentNavigate });
      assert.equal(rowBodyRender.mock.calls.length, 0);
      fireEvent.pointerDown(row(view.slot, "a"));
      fireEvent.click(row(view.slot, "a"), { metaKey: true });
      assert.deepEqual(currentActions.open.mock.calls, [["a", { split: true }]]);
      assert.equal(currentNavigate.mock.calls.length, 1);
      assert.equal(currentPointer.mock.calls[0]?.[0], "a");
      assert.equal(previousActions.open.mock.calls.length, 0);
      assert.equal(previousNavigate.mock.calls.length, 0);
      assert.equal(previousPointer.mock.calls.length, 0);
      fireEvent.click(row(view.slot, "a"), { button: 2 });
      assert.equal(currentActions.open.mock.calls.length, 1);
      view.update({ host: { ...host, splitEnabled: false, onSplitPointerDown: currentPointer } });
      fireEvent.pointerDown(row(view.slot, "a"));
      assert.equal(currentPointer.mock.calls.length, 1);
    });

    it("settles against the current selection and shelf, then repairs the compose route, leaving the sidebar open", async () => {
      const currentActions = actions();
      const archiveRequest = mock(() => new Promise<never>(() => {}));
      const host = {
        confirmThreadArchive: false,
        archiveRequest,
        ...hostState([
          thread("pinned", { isPinned: true }),
          thread("a", { latestAttentionAt: 30 }),
          thread("c", { latestAttentionAt: 10 }),
          thread("e", { latestAttentionAt: 5 }),
          thread("waiting", { indicator: "runtime" }),
        ]),
        actions: currentActions,
      };
      const oldNavigate = mock(() => {});
      const navigate = mock(() => {});
      const view = mount(host, { activeThreadId: "c", onNavigate: oldNavigate });
      view.updateInbox({ activeThreadId: "a", onNavigate: navigate });
      view.setGrouping(false);
      assert.deepEqual(rowIds(view.slot), ["pinned", "a", "c", "e", "waiting"]);
      fireEvent.pointerDown(rowButton(view.slot, "c", "Settle"));
      fireEvent.pointerUp(window);
      // The settle reads bb's confirmation setting before it draws.
      await act(async () => {});
      assert.equal(currentActions.open.mock.calls.length, 0);
      // c is plain and not open: bb's archive goes out directly.
      assert.equal(archiveRequest.mock.calls.length, 1);
      fireEvent.pointerDown(rowButton(view.slot, "a", "Settle"));
      fireEvent.pointerUp(window);
      // c is already settling, so the advance passes over it.
      assert.deepEqual(currentActions.open.mock.calls, [["e"]]);
      // a is the open thread, so it goes through bb's own Archive.
      assert.deepEqual(currentActions.archive.mock.calls, [["a"]]);
      assert.ok(
        currentActions.open.mock.invocationCallOrder[0]! <
          currentActions.archive.mock.invocationCallOrder[0]!,
      );
      assert.equal(navigate.mock.calls.length, 0);
      assert.equal(oldNavigate.mock.calls.length, 0);
      view.updateInbox({ activeThreadId: null });
      assert.deepEqual(currentActions.open.mock.calls, [["e"], ["e"]]);
      assert.equal(navigate.mock.calls.length, 0);
    });

    it("advances inside the settled row's own shelf, never across into the next one", () => {
      const currentActions = actions();
      const host = {
        ...hostState([
          thread("pinned", { isPinned: true }),
          thread("a", { latestAttentionAt: 30 }),
          thread("c", { latestAttentionAt: 10 }),
          thread("waiting", { indicator: "runtime" }),
        ]),
        actions: currentActions,
      };
      const view = mount(host, { activeThreadId: "c" });
      // c ends Next Action. The flat list's next row is "waiting", but that
      // is another shelf; the advance is the row above c.
      fireEvent.pointerDown(rowButton(view.slot, "c", "Settle"));
      fireEvent.pointerUp(window);
      assert.deepEqual(currentActions.open.mock.calls, [["a"]]);
      assert.deepEqual(currentActions.archive.mock.calls, [["c"]]);
    });

    it("advances inside Pinned without spilling into Next Action", () => {
      const currentActions = actions();
      const host = {
        ...hostState([
          thread("first", { isPinned: true, latestAttentionAt: 30 }),
          thread("last", { isPinned: true, latestAttentionAt: 20 }),
          thread("next", { latestAttentionAt: 10 }),
        ]),
        actions: currentActions,
      };
      const view = mount(host, { activeThreadId: "last" });
      fireEvent.pointerDown(rowButton(view.slot, "last", "Settle"));
      fireEvent.pointerUp(window);
      assert.deepEqual(currentActions.open.mock.calls, [["first"]]);
      assert.deepEqual(currentActions.archive.mock.calls, [["last"]]);
    });

    it("waits for bb's confirmation on a parent, then skips the children it archives", () => {
      const currentActions = actions();
      const host = {
        ...hostState([
          thread("root", { latestAttentionAt: 200 }),
          thread("child", { parentThreadId: "root" }),
          thread("sibling", { latestAttentionAt: 50 }),
        ]),
        actions: currentActions,
      };
      const view = mount(host, { activeThreadId: "root" });
      // bb asks before archiving a parent, so nothing moves until it answers.
      fireEvent.pointerDown(rowButton(view.slot, "root", "Settle"));
      fireEvent.pointerUp(window);
      assert.deepEqual(currentActions.archive.mock.calls, [["root"]]);
      assert.equal(currentActions.open.mock.calls.length, 0);
      // Confirmed: bb leaves the archived thread, and the advance lands on the
      // next root, not on the child the archive took along.
      view.update({
        host: {
          ...host,
          sidebar: {
            ...host.sidebar,
            threads: host.sidebar.threads.map((entry) =>
              entry.id === "root" || entry.id === "child" ? settledThread(entry.id) : entry,
            ),
          },
        },
      });
      view.updateInbox({ activeThreadId: null });
      assert.deepEqual(currentActions.open.mock.calls, [["sibling"]]);
    });

    it("stays on a parent when bb's archive confirmation is cancelled", () => {
      const currentActions = actions();
      const host = {
        ...hostState([
          thread("root", { latestAttentionAt: 200 }),
          thread("child", { parentThreadId: "root" }),
          thread("sibling", { latestAttentionAt: 50 }),
        ]),
        actions: currentActions,
      };
      const view = mount(host, { activeThreadId: "root" });
      fireEvent.pointerDown(rowButton(view.slot, "root", "Settle"));
      fireEvent.pointerUp(window);
      // Cancelled: the route never leaves root. Moving on by hand drops the advance.
      view.updateInbox({ activeThreadId: "sibling" });
      view.updateInbox({ activeThreadId: null });
      assert.equal(currentActions.open.mock.calls.length, 0);
    });

    it("does not advance on a cancelled settle when the composer opens next", () => {
      const currentActions = actions();
      const host = {
        ...hostState([
          thread("root", { latestAttentionAt: 200 }),
          thread("child", { parentThreadId: "root" }),
          thread("sibling", { latestAttentionAt: 50 }),
        ]),
        actions: currentActions,
      };
      const view = mount(host, { activeThreadId: "root" });
      fireEvent.pointerDown(rowButton(view.slot, "root", "Settle"));
      fireEvent.pointerUp(window);
      // Cancelled: root stays live. Opening the composer by hand is not the
      // archive landing, so the neighbour must not open over it.
      view.updateInbox({ activeThreadId: null });
      assert.equal(currentActions.open.mock.calls.length, 0);
    });

    it("advances once the confirmed archive lands, whichever update arrives first", () => {
      for (const listFirst of [true, false]) {
        const currentActions = actions();
        const threads = [
          thread("root", { latestAttentionAt: 200 }),
          thread("child", { parentThreadId: "root" }),
          thread("sibling", { latestAttentionAt: 50 }),
        ];
        const host = { ...hostState(threads), actions: currentActions };
        const view = mount(host, { activeThreadId: "root" });
        fireEvent.pointerDown(rowButton(view.slot, "root", "Settle"));
        fireEvent.pointerUp(window);
        const archived = {
          ...host,
          sidebar: {
            ...host.sidebar,
            threads: threads.map((entry) =>
              entry.id === "root" || entry.id === "child" ? settledThread(entry.id) : entry,
            ),
          },
        };
        if (listFirst) {
          view.update({ host: archived });
          assert.equal(currentActions.open.mock.calls.length, 0, "list first: waits for route");
          view.updateInbox({ activeThreadId: null });
        } else {
          view.updateInbox({ activeThreadId: null });
          assert.equal(currentActions.open.mock.calls.length, 0, "route first: waits for list");
          view.update({ host: archived });
        }
        assert.deepEqual(currentActions.open.mock.calls, [["sibling"]], `listFirst=${listFirst}`);
        cleanup();
      }
    });

    it("settles through the palette the way a row's own Settle button does", () => {
      const currentActions = actions();
      const host = {
        ...hostState([
          thread("a", { latestAttentionAt: 30 }),
          thread("b", { latestAttentionAt: 20 }),
        ]),
        actions: currentActions,
      };
      mount(host, { activeThreadId: "a" });
      act(() => settleThread("a"));
      assert.deepEqual(currentActions.open.mock.calls, [["b"]]);
      assert.deepEqual(currentActions.archive.mock.calls, [["a"]]);
    });

    it("never runs bb's Archive on a thread that is already settled", () => {
      // An archived thread's Archive entry is Unarchive, so a settle from the
      // palette on a Settled row must leave it where it is.
      const currentActions = actions();
      const host = { ...hostState([thread("a"), settledThread("old")]), actions: currentActions };
      mount(host, { activeThreadId: "old" });
      act(() => settleThread("old"));
      assert.equal(currentActions.archive.mock.calls.length, 0);
      assert.equal(currentActions.open.mock.calls.length, 0);
    });

    it("settles against reordered rows while the selected row remains memoized", () => {
      const a = thread("a", { latestAttentionAt: 30 });
      const b = thread("b", { latestAttentionAt: 20 });
      const c = thread("c", { latestAttentionAt: 10 });
      const currentActions = actions();
      const host = { ...hostState([a, b, c]), actions: currentActions };
      const view = mount(host, { activeThreadId: "a" });
      rowBodyRender.mockClear();
      // A turn starting on b moves it to Waiting: the rows under the selected
      // one change without its body re-rendering.
      view.update({
        host: {
          ...host,
          sidebar: { ...host.sidebar, threads: [a, { ...b, indicator: "runtime" }, c] },
        },
      });
      assert.equal(rowBodyRender.mock.calls.length, 1);
      assert.deepEqual(rowIds(view.slot), ["a", "c", "b"]);
      fireEvent.pointerDown(rowButton(view.slot, "a", "Settle"));
      fireEvent.pointerUp(window);
      assert.deepEqual(currentActions.open.mock.calls, [["c"]]);
    });

    it("carries bb's jump key on the row and swaps its status slot for the pill", () => {
      const host = hostState([
        thread("a"),
        thread("b"),
        thread("snoozed"),
        settledThread("settled"),
      ]);
      host.lifecycle = lifecycle(["snoozed"]);
      const view = mount(host, {}, "", {
        sidebarShortcuts: {
          a: { label: "⌃1", ariaKeyshortcuts: "Control+1" },
          snoozed: { label: "⌃3", ariaKeyshortcuts: "Control+3" },
          settled: { label: "⌃4", ariaKeyshortcuts: "Control+4" },
        },
      });
      expandParked(view.slot);
      assert.equal(row(view.slot, "a").getAttribute("aria-keyshortcuts"), "Control+1");
      assert.equal(row(view.slot, "b").getAttribute("aria-keyshortcuts"), null);
      assert.equal(row(view.slot, "snoozed").getAttribute("aria-keyshortcuts"), "Control+3");
      assert.equal(row(view.slot, "settled").getAttribute("aria-keyshortcuts"), "Control+4");
      assert.deepEqual(
        Array.from(view.slot.container.querySelectorAll("kbd"), (pill) => pill.textContent),
        ["⌃1", "⌃3", "⌃4"],
      );
    });

    it("uses current lifecycle actions and general navigation for settled mobile rows", () => {
      const oldLifecycle = lifecycle(["snoozed"]);
      const oldRestore = mock<HostState["unarchive"]>(async () => ({ ok: true }));
      const host = {
        ...hostState([thread("active"), thread("snoozed"), settledThread("settled")]),
        lifecycle: oldLifecycle,
        unarchive: oldRestore,
      };
      const oldNavigate = mock(() => {});
      const view = mount(host, { isCompactViewport: true, onNavigate: oldNavigate });
      expandParked(view.slot);
      const currentLifecycle = lifecycle(["snoozed"]);
      const currentRestore = mock<HostState["unarchive"]>(async () => ({ ok: true }));
      const currentActions = actions();
      const toThread = mock<BbNavigate["toThread"]>(() => {});
      const onNavigate = mock(() => {});
      rowBodyRender.mockClear();
      view.update({
        host: {
          ...host,
          lifecycle: currentLifecycle,
          actions: currentActions,
          navigate: { toThread },
          unarchive: currentRestore,
        },
      });
      view.updateInbox({ onNavigate });
      assert.equal(rowBodyRender.mock.calls.length, 0);
      // Every shelf opens through bb's navigation, which applies its own split
      // rules, archived threads included.
      fireEvent.click(row(view.slot, "settled"), { ctrlKey: true });
      assert.deepEqual(toThread.mock.calls, [["settled", { split: true }]]);
      assert.equal(onNavigate.mock.calls.length, 1);
      fireEvent.click(row(view.slot, "snoozed"));
      assert.deepEqual(toThread.mock.calls[1], ["snoozed"]);
      assert.equal(currentActions.open.mock.calls.length, 0);
      assert.equal(onNavigate.mock.calls.length, 2);
      fireEvent.click(rowButton(view.slot, "snoozed", "Wake now"));
      fireEvent.click(rowButton(view.slot, "settled", "Un-settle"));
      assert.deepEqual(currentLifecycle.unsnooze.mock.calls, [["snoozed"]]);
      assert.deepEqual(currentRestore.mock.calls, [[{ threadId: "settled" }]]);
      assert.equal(oldLifecycle.unsnooze.mock.calls.length, 0);
      assert.equal(oldRestore.mock.calls.length, 0);
      assert.equal(oldNavigate.mock.calls.length, 0);
    });

    it.each([false, true])(
      "plays a native selection haptic on mobile menu tap only when mobileHaptics is enabled, mobileHaptics=%s",
      async (mobileHaptics) => {
        const bridge = installFakeNativeBridge();
        try {
          const view = mount(hostState([thread("a")]), { isCompactViewport: true }, "", {
            settings: { mobileHaptics },
          });
          await openMenu(row(view.slot, "a"), true);
          const menu = screen.getByRole("menu", { name: "Thread actions" });
          const items = within(menu).getAllByRole("menuitem");
          assert.equal(items.length, 7);
          bridge.posted.length = 0;
          fireEvent.click(items[0]!);
          assert.deepEqual(
            bridge.posted,
            mobileHaptics ? [{ type: "haptic", kind: "selection" }] : [],
          );
        } finally {
          cleanup();
          bridge.uninstall();
        }
      },
    );

    it.each([false, true])(
      "keeps all actions in order for the clicked row with mobile=%s",
      async (isCompactViewport) => {
        const currentActions = actions();
        const host = {
          ...hostState([thread("a"), thread("b")]),
          actions: currentActions,
          notifications: { a: "all" },
        };
        const view = mount(host, { activeThreadId: "b", isCompactViewport });
        await openMenu(row(view.slot, "a"), isCompactViewport);
        await act(async () => {});
        // The touch sheet leaves out copy link, read state and notifications;
        // the desktop menu keeps every action.
        const desktopOnly = (...names: string[]) => (isCompactViewport ? [] : names);
        assert.deepEqual(
          screen.getAllByRole("menuitem").map((item) => item.textContent),
          [
            "Settle",
            "Snooze until tomorrow",
            "Auto-settle",
            "Group",
            ...desktopOnly("Open in split", "Copy link"),
            "Pin",
            ...desktopOnly("Mark unread", "Notifications"),
            "Rename",
            "Delete",
          ],
        );
        assert.equal(screen.queryByRole("menuitem", { name: /archive/i }), null);
        if (isCompactViewport) {
          // One undivided list.
          assert.equal(document.querySelector(".gtd-sheet hr"), null);
          fireEvent.click(screen.getByRole("menuitem", { name: "Pin" }));
          assert.deepEqual(currentActions.setPinned.mock.calls, [["a", true]]);
          return;
        }
        fireEvent.click(screen.getByRole("menuitem", { name: "Open in split" }));
        assert.deepEqual(currentActions.open.mock.calls, [["a", { split: true }]]);
        await openMenu(row(view.slot, "a"), isCompactViewport);
        fireEvent.click(screen.getByRole("menuitem", { name: "Mark unread" }));
        assert.deepEqual(currentActions.setRead.mock.calls, [["a", false]]);

        await openMenu(row(view.slot, "a"), isCompactViewport);
        fireEvent.click(screen.getByRole("menuitem", { name: "Copy link" }));
        await act(async () => {});
        assert.deepEqual(currentActions.copyLink.mock.calls, [["a"]]);

        await openMenu(row(view.slot, "a"), isCompactViewport);
        fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
        const title = await screen.findByRole("textbox", { name: "Thread name" });
        await waitFor(() => assert.ok(document.activeElement === title));
        fireEvent.change(title, { target: { value: "  New title  " } });
        fireEvent.keyDown(title, { key: "Enter" });
        await waitFor(() =>
          assert.equal(screen.queryByRole("textbox", { name: "Thread name" }) === null, true),
        );
        assert.deepEqual(currentActions.rename.mock.calls, [["a", "New title"]]);
      },
    );

    it.each([false, true])(
      "shares one menu between the rows, so a row adds no document listener, mobile=%s",
      async (isCompactViewport) => {
        // A menu per row gave each row its own Radix root, and each root a
        // capturing keydown listener on the document: every key typed
        // anywhere in bb ran one handler per mounted row.
        const added = spyOn(document, "addEventListener");
        const keyListeners = (ids: string[]) => {
          added.mockClear();
          mount(hostState(ids.map((id) => thread(id))), { isCompactViewport });
          const count = added.mock.calls.filter(([type]) => type === "keydown").length;
          cleanup();
          return count;
        };
        try {
          const one = keyListeners(["a"]);
          assert.ok(one > 0, "the spy sees the shared menu's own listener");
          assert.equal(keyListeners(["a", "b", "c", "d", "e", "f", "g", "h"]), one);
        } finally {
          added.mockRestore();
        }
      },
    );
  });

  describe("row menus and rename", () => {
    it("opens the one menu for whichever row asked last, and marks that row", async () => {
      const currentActions = actions();
      const view = mount(
        { ...hostState([thread("a"), thread("b"), thread("c")]), actions: currentActions },
        { activeThreadId: "c" },
      );
      const marked = () =>
        ["a", "b", "c"].filter((id) =>
          row(view.slot, id).parentElement!.classList.contains(ROW_HOVER_FILL),
        );
      for (const id of ["a", "b"]) {
        fireEvent.contextMenu(row(view.slot, id));
        assert.equal(screen.getAllByRole("menu", { name: "Thread actions" }).length, 1);
        // The pointer is on the menu now; the fill says which row it is for.
        assert.deepEqual(marked(), [id]);
        fireEvent.click(screen.getByRole("menuitem", { name: "Mark unread" }));
        await waitFor(() => assert.ok(screen.queryByRole("menu") === null));
        assert.deepEqual(marked(), []);
      }
      assert.deepEqual(currentActions.setRead.mock.calls, [
        ["a", false],
        ["b", false],
      ]);
    });

    it("closes the touch sheet behind an action or a choice, not behind Back", async () => {
      const currentActions = actions();
      const host = {
        ...hostState([thread("a"), thread("b")]),
        actions: currentActions,
        notifications: { a: "all" },
        notificationsKey: "fixture/notify",
      };
      const view = mount(host, { activeThreadId: "b", isCompactViewport: true });
      const closed = () => waitFor(() => assert.ok(screen.queryByRole("menu") === null));

      await openMenu(row(view.slot, "a"), true);
      fireEvent.click(screen.getByRole("menuitem", { name: "Pin" }));
      assert.deepEqual(currentActions.setPinned.mock.calls, [["a", true]]);
      await closed();
      // The row steps back in once its lifted copy is gone.
      assert.equal(row(view.slot, "a").parentElement!.classList.contains("opacity-0"), false);

      await openMenu(row(view.slot, "a"), true);
      fireEvent.click(screen.getByRole("menuitem", { name: "Notifications, All activity" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Back" }));
      assert.ok(screen.getByRole("menuitem", { name: "Notifications, All activity" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Notifications, All activity" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Muted" }));
      await closed();
    });

    it("opens the desktop menu from a touch hold on a wide screen", async () => {
      // A tablet is not compact and has no right-click.
      const view = mount(hostState([thread("a"), thread("b")]));
      const target = row(view.slot, "b").parentElement!;
      fireEvent.touchStart(target, { touches: [{ clientX: 40, clientY: 60 }] });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 600));
      });
      fireEvent.touchEnd(target);
      const menu = screen.getByRole("menu", { name: "Thread actions" });
      assert.ok(within(menu).getByRole("menuitem", { name: "Open in split" }));
      assert.equal(document.querySelector(".gtd-sheet"), null);
      // A held mouse button is a drag or a click there, never the menu.
      fireEvent.keyDown(menu, { key: "Escape" });
      fireEvent.mouseDown(row(view.slot, "a"), { button: 0 });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 600));
      });
      assert.equal(screen.queryByRole("menu"), null);
    });

    it("closes the menu when its thread leaves the list", async () => {
      for (const isCompactViewport of [false, true]) {
        const host = hostState([thread("a"), thread("b")]);
        const view = mount(host, { isCompactViewport });
        await openMenu(row(view.slot, "a"), isCompactViewport);
        assert.ok(screen.getByRole("menu", { name: "Thread actions" }));
        view.update({
          host: { ...host, sidebar: { ...host.sidebar, threads: [host.sidebar.threads[1]!] } },
        });
        await waitFor(() => assert.ok(screen.queryByRole("menu") === null));
        cleanup();
      }
    });

    it("marks the target row read from the desktop menu", async () => {
      const currentActions = actions();
      const view = mount(
        { ...hostState([thread("a", { isUnread: true }), thread("b")]), actions: currentActions },
        { activeThreadId: "b" },
      );
      await openMenu(row(view.slot, "a"), false);
      fireEvent.click(screen.getByRole("menuitem", { name: "Mark read" }));
      assert.deepEqual(currentActions.setRead.mock.calls, [["a", true]]);
      await act(async () => {});
    });

    it.each([false, true])(
      "lists another plugin's choice action and runs the pick with mobile=%s",
      async (isCompactViewport) => {
        const currentActions = actions();
        const host = {
          ...hostState([thread("a"), thread("b")]),
          actions: currentActions,
          notifications: { a: "all" },
          ...(isCompactViewport ? { notificationsKey: "fixture/notify" } : {}),
        };
        const view = mount(host, { activeThreadId: "b", isCompactViewport });
        await openMenu(row(view.slot, "a"), isCompactViewport);
        // It joins bb's state group, after Pin and Mark unread (which the
        // sheet leaves out), and its current value is read out with its name.
        const names = screen
          .getAllByRole("menuitem")
          .map((item) => item.getAttribute("aria-label") ?? item.textContent);
        assert.equal(
          names.indexOf("Notifications, All activity"),
          names.indexOf(isCompactViewport ? "Pin" : "Mark unread") + 1,
        );
        const trigger = screen.getByRole("menuitem", { name: "Notifications, All activity" });
        if (isCompactViewport) {
          // The phone sheet swaps to the choice list in place, with Back.
          fireEvent.click(trigger);
          await act(async () => {});
          assert.deepEqual(
            screen.getAllByRole("menuitem").map((item) => item.textContent),
            ["Back", "All activity", "Muted"],
          );
          fireEvent.click(screen.getByRole("menuitem", { name: "Back" }));
          await act(async () => {});
          fireEvent.click(screen.getByRole("menuitem", { name: "Notifications, All activity" }));
          await act(async () => {});
        } else {
          // A submenu off its row, on the same material as the menu.
          fireEvent.click(trigger);
          const submenu = await screen.findByRole("menu", { name: "Notifications" });
          assert.equal(submenu.style.backgroundColor, "transparent");
          assert.equal(submenu.style.backgroundImage, "none");
          assert.match(submenu.firstElementChild?.className ?? "", /backdrop-blur-xl/);
        }
        assert.ok(screen.getByText("Children follow their parent."));
        assert.equal(
          screen.getByRole("menuitem", { name: "All activity" }).getAttribute("aria-current"),
          "true",
        );
        fireEvent.click(screen.getByRole("menuitem", { name: "Muted" }));
        await act(async () => {});
        assert.deepEqual(currentActions.setNotifications.mock.calls, [["a", "muted"]]);
      },
    );

    it.each([false, true])(
      "splits and renames settled threads with mobile=%s",
      async (isCompactViewport) => {
        const currentActions = actions();
        const host = hostState([thread("selected"), settledThread("settled")]);
        host.actions = currentActions;
        const view = mount(host, { activeThreadId: "selected", isCompactViewport });
        fireEvent.click(view.slot.getByRole("button", { name: "Settled (1)" }));
        await openMenu(row(view.slot, "settled"), isCompactViewport);
        assert.equal(screen.getAllByRole("menuitem")[0]?.textContent, "Un-settle");
        assert.equal(screen.queryByRole("menuitem", { name: /archive/i }), null);
        if (isCompactViewport) {
          assert.equal(screen.queryByRole("menuitem", { name: "Open in split" }), null);
        } else {
          fireEvent.click(screen.getByRole("menuitem", { name: "Open in split" }));
          assert.deepEqual(currentActions.open.mock.calls, [["settled", { split: true }]]);
          await openMenu(row(view.slot, "settled"), isCompactViewport);
        }
        fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
        const title = await screen.findByRole("textbox", { name: "Thread name" });
        await waitFor(() => assert.ok(document.activeElement === title));
        fireEvent.change(title, { target: { value: "Unsaved title" } });
        if (isCompactViewport) {
          await pastHeldPress();
          fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        } else fireEvent.keyDown(title, { key: "Escape" });
        assert.equal(screen.queryByRole("textbox", { name: "Thread name" }) === null, true);
        assert.equal(currentActions.rename.mock.calls.length, 0);
      },
    );

    // BBP-272: a click, a repeated click or a double-click on a row only
    // opens it, including the row already open. Rename is in the menus.
    for (const isCompactViewport of [false, true]) {
      it(`opens without renaming on repeated clicks (compact: ${isCompactViewport})`, () => {
        const currentActions = actions();
        const view = mount(
          { ...hostState([thread("a"), thread("b")]), actions: currentActions },
          { activeThreadId: "a", isCompactViewport },
        );
        const link = view.slot.getByRole("link", { name: "a" });
        fireEvent.click(link, { detail: 1 });
        fireEvent.click(link, { detail: 2 });
        fireEvent.doubleClick(link, { detail: 2 });
        fireEvent.click(link, { detail: 1 });
        assert.equal(screen.queryByRole("textbox", { name: "Thread name" }) === null, true);
        assert.equal(currentActions.rename.mock.calls.length, 0);
        assert.equal(currentActions.open.mock.calls.length, 3);
        assert.ok(currentActions.open.mock.calls.every(([id]) => id === "a"));
      });
    }

    it("renames in place from the menu, keeping a failed draft for the retry", async () => {
      const currentActions = actions();
      currentActions.rename.mockImplementationOnce(async () => {
        throw new Error("offline");
      });
      const view = mount({ ...hostState([thread("a")]), actions: currentActions });
      await renameFromMenu(view.slot, "a");
      const title = await screen.findByRole("textbox", { name: "Thread name" });
      assert.equal((title as HTMLInputElement).value, "a");

      fireEvent.change(title, { target: { value: "   " } });
      fireEvent.keyDown(title, { key: "Enter" });
      assert.equal(screen.getByRole("alert").textContent, "Name cannot be empty.");
      assert.equal(currentActions.rename.mock.calls.length, 0);

      fireEvent.change(title, { target: { value: "Renamed" } });
      await act(async () => {
        fireEvent.keyDown(title, { key: "Enter" });
      });
      assert.equal(screen.getByRole("alert").textContent, "Could not save the name. Try again.");
      assert.equal(
        (screen.getByRole("textbox", { name: "Thread name" }) as HTMLInputElement).value,
        "Renamed",
      );

      fireEvent.keyDown(screen.getByRole("textbox", { name: "Thread name" }), { key: "Enter" });
      await waitFor(() =>
        assert.equal(screen.queryByRole("textbox", { name: "Thread name" }) === null, true),
      );
      assert.deepEqual(currentActions.rename.mock.calls, [
        ["a", "Renamed"],
        ["a", "Renamed"],
      ]);
    });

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

    it("moves a low row up for its touch rename, and not for a desktop one", async () => {
      const seen: unknown[] = [];
      const proto = window.HTMLElement.prototype;
      const { scrollIntoView } = proto;
      proto.scrollIntoView = function (this: HTMLElement, options) {
        if (this.matches("[data-sidebar-rename-editor]")) seen.push([options, this.className]);
      };
      try {
        const desktop = mount({ ...hostState([thread("a")]), actions: actions() });
        await renameFromMenu(desktop.slot, "a");
        await screen.findByRole("textbox", { name: "Thread name" });
        assert.equal(seen.length, 0);
        desktop.slot.unmount();
        const phone = mount(
          { ...hostState([thread("a")]), actions: actions() },
          { isCompactViewport: true },
        );
        await renameFromSheet(phone.slot, "a");
        assert.equal(seen.length, 1);
        assert.match(JSON.stringify(seen[0]), /"block":"nearest".*scroll-mb-\[50dvh\]/);
      } finally {
        proto.scrollIntoView = scrollIntoView;
      }
    });

    // jsdom draws the real list; Chromium lays it out and scrolls it.
    it("keeps the last row's whole rename error clear of the New button", async () => {
      const currentActions = actions();
      currentActions.rename.mockImplementationOnce(async () => {
        throw Object.assign(new Error("forbidden"), { status: 403 });
      });
      const ids = Array.from({ length: 24 }, (_, index) => `t${index}`);
      const view = mount(
        { ...hostState(ids.map((id) => thread(id))), actions: currentActions },
        { isCompactViewport: true },
      );
      const last = rowIds(view.slot).at(-1)!;
      const title = await renameFromSheet(view.slot, last);
      fireEvent.change(title, { target: { value: "Renamed" } });
      await act(async () => void fireEvent.keyDown(title, { key: "Enter" }));
      const html = view.slot.container.innerHTML;
      assert.match(html, /You do not have permission to rename this thread/);

      const { resolve } = createRequire(import.meta.url);
      const tailwind = await compile('@import "tailwindcss";', {
        loadStylesheet: async (_id, base) => {
          const path = resolve("tailwindcss/index.css");
          return { path, base, content: readFileSync(path, "utf8") };
        },
      });
      const classes = [...html.matchAll(/class="([^"]*)"/g)].flatMap(([, names]) =>
        names!.replaceAll("&amp;", "&").split(/\s+/),
      );
      const css = `${tailwind.build(classes)}\n${readFileSync(new URL("../app.css", import.meta.url), "utf8")}`;
      const browser = await chromium.launch();
      try {
        const page = await browser.newPage({ viewport: { width: 393, height: 852 } });
        for (const inset of [0, 34]) {
          await page.setContent(
            `<style>${css}</style><div style="position:relative;display:flex;width:300px;height:852px;--sidebar-list-bottom-inset:${inset}px">${html}</div>`,
          );
          const gap = await page.evaluate(() => {
            const editor = document.querySelector("[data-sidebar-rename-editor]")!;
            editor.scrollIntoView({ block: "nearest", inline: "nearest" });
            const alert = editor.querySelector('[role="alert"]')!.getBoundingClientRect();
            const pill = document.querySelector("[data-gtd-new-thread-fab]")!;
            return pill.getBoundingClientRect().top - alert.bottom;
          });
          assert.ok(gap > 0, `the error ends ${-gap}px below the top of New, inset ${inset}`);
        }
        // Cancel shows the keyboard's focus.
        await page.keyboard.press("Tab");
        const cancel = page.getByRole("button", { name: "Cancel" });
        await cancel.focus();
        assert.notEqual(await cancel.evaluate((e) => getComputedStyle(e).boxShadow), "none");
      } finally {
        await browser.close();
      }
    });

    it("never saves an empty name when a tap elsewhere leaves the field", async () => {
      const currentActions = actions();
      const view = mount(
        { ...hostState([thread("a")]), actions: currentActions },
        { isCompactViewport: true },
      );
      const title = await renameFromSheet(view.slot, "a");
      for (const blank of ["", "   "]) {
        fireEvent.change(title, { target: { value: blank } });
        await act(async () => {
          title.focus();
          title.blur();
        });
        assert.equal(screen.getByRole("alert").textContent, "Name cannot be empty.");
        assert.equal(currentActions.rename.mock.calls.length, 0);
      }
      // The same tap does save a real name.
      fireEvent.change(title, { target: { value: "Renamed" } });
      await act(async () => {
        title.focus();
        title.blur();
      });
      assert.deepEqual(currentActions.rename.mock.calls, [["a", "Renamed"]]);
    });

    it("cancels a touch rename without saving it", async () => {
      const currentActions = actions();
      const view = mount(
        { ...hostState([thread("a")]), actions: currentActions },
        { isCompactViewport: true },
      );
      const title = await renameFromSheet(view.slot, "a");
      fireEvent.change(title, { target: { value: "Half typed" } });
      await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Cancel" })));
      assert.equal(screen.queryByRole("textbox", { name: "Thread name" }) === null, true);
      assert.equal(currentActions.rename.mock.calls.length, 0);
    });

    // Safari sends the key that commits an IME candidate after
    // `compositionend`, with `isComposing` false and keyCode 229.
    it("ignores Enter and Escape that confirm an IME candidate", async () => {
      const currentActions = actions();
      const view = mount({ ...hostState([thread("a")]), actions: currentActions });
      await renameFromMenu(view.slot, "a");
      const title = await screen.findByRole("textbox", { name: "Thread name" });
      fireEvent.change(title, { target: { value: "日本" } });

      // fireEvent returns false when a handler called preventDefault, which
      // would swallow the key the input method needs.
      let notPrevented: boolean[] = [];
      await act(async () => {
        notPrevented = [
          fireEvent.keyDown(title, { key: "Enter", keyCode: 229 }),
          fireEvent.keyDown(title, { key: "Escape", keyCode: 229 }),
        ];
      });
      assert.deepEqual(notPrevented, [true, true]);
      assert.equal(
        (screen.getByRole("textbox", { name: "Thread name" }) as HTMLInputElement).value,
        "日本",
      );
      assert.equal(currentActions.rename.mock.calls.length, 0);

      await act(async () => {
        fireEvent.keyDown(title, { key: "Enter", keyCode: 13 });
      });
      await waitFor(() =>
        assert.equal(screen.queryByRole("textbox", { name: "Thread name" }) === null, true),
      );
      assert.deepEqual(currentActions.rename.mock.calls, [["a", "日本"]]);
    });

    it("edits the whole title of a row that shows its [Scope] as a chip", async () => {
      const currentActions = actions();
      const title = "[Billing] Retry the webhook";
      const named = { ...thread("a"), title, displayTitle: title };
      const view = mount({ ...hostState([named]), actions: currentActions });
      assert.ok(row(view.slot, "a").parentElement!.querySelector('[data-slot="scope-chip"]'));
      await renameFromMenu(view.slot, "a");
      const editor = await screen.findByRole("textbox", { name: "Thread name" });
      assert.equal((editor as HTMLInputElement).value, title);
      fireEvent.change(editor, { target: { value: "[Billing] Retry it twice" } });
      await act(async () => {
        fireEvent.keyDown(editor, { key: "Enter" });
      });
      assert.deepEqual(currentActions.rename.mock.calls, [["a", "[Billing] Retry it twice"]]);
    });

    // One rename session for the list: each row subscribes only to whether it
    // is the row being renamed.
    it("redraws no row while typing, and only the two rows a new editor moves between", async () => {
      const currentActions = actions();
      const view = mount({
        ...hostState([thread("a"), thread("b"), thread("c")]),
        actions: currentActions,
      });
      await renameFromMenu(view.slot, "a");
      const title = await screen.findByRole("textbox", { name: "Thread name" });
      rowBodyRender.mockClear();
      fireEvent.change(title, { target: { value: "Renamed" } });
      assert.equal(rowBodyRender.mock.calls.length, 0);
      await renameFromMenu(view.slot, "b");
      // The open editor saves before another row's opens.
      assert.deepEqual(currentActions.rename.mock.calls, [["a", "Renamed"]]);
      const editor = await screen.findByRole("textbox", { name: "Thread name" });
      assert.equal((editor as HTMLInputElement).value, "b");
      // b also redraws for its menu opening and closing; c never does.
      assert.deepEqual(
        new Set(rowBodyRender.mock.calls.map(([, , { thread }]) => thread.id)),
        new Set(["a", "b"]),
      );
    });

    it("keeps the editor and its draft when the thread moves to another shelf", async () => {
      const currentActions = actions();
      const host = {
        ...hostState([thread("a", { indicator: "runtime" }), thread("b")]),
        actions: currentActions,
      };
      const view = mount(host);
      assert.equal(row(view.slot, "a").closest("section")?.getAttribute("aria-label"), "Waiting");
      await renameFromMenu(view.slot, "a");
      const title = await screen.findByRole("textbox", { name: "Thread name" });
      fireEvent.change(title, { target: { value: "Half typed" } });

      // The agent finishes mid-edit: the row leaves Waiting for Next Action.
      view.update({
        host: { ...host, sidebar: { ...host.sidebar, threads: [thread("a"), thread("b")] } },
      });
      assert.equal(
        row(view.slot, "a").closest("section")?.getAttribute("aria-label"),
        "Next Action",
      );
      const moved = screen.getByRole("textbox", { name: "Thread name" }) as HTMLInputElement;
      assert.equal(moved.value, "Half typed");
      fireEvent.change(moved, { target: { value: "Half typed, then done" } });
      fireEvent.keyDown(moved, { key: "Enter" });
      await waitFor(() =>
        assert.equal(screen.queryByRole("textbox", { name: "Thread name" }) === null, true),
      );
      assert.deepEqual(currentActions.rename.mock.calls, [["a", "Half typed, then done"]]);
    });

    it("routes snooze, pin and delete through the current dispatcher", async () => {
      const oldLifecycle = lifecycle();
      const oldActions = actions();
      const host = { ...hostState([thread("a")]), lifecycle: oldLifecycle, actions: oldActions };
      const view = mount(host);
      const currentLifecycle = lifecycle();
      const currentActions = actions();
      view.update({ host: { ...host, lifecycle: currentLifecycle, actions: currentActions } });
      fireEvent.pointerDown(rowButton(view.slot, "a", "Snooze until tomorrow"));
      assert.equal(currentLifecycle.snooze.mock.calls[0]?.[0], "a");
      assert.ok(currentLifecycle.snooze.mock.calls[0]![1] > Date.now());
      fireEvent.contextMenu(row(view.slot, "a"));
      fireEvent.click(screen.getByRole("menuitem", { name: "Pin" }));
      await act(async () => {});
      assert.deepEqual(currentActions.setPinned.mock.calls, [["a", true]]);
      fireEvent.contextMenu(row(view.slot, "a"));
      fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
      assert.deepEqual(currentActions.requestDelete.mock.calls, [["a"]]);
      assert.equal(oldLifecycle.snooze.mock.calls.length, 0);
      assert.equal(oldActions.setPinned.mock.calls.length, 0);
      assert.equal(oldActions.requestDelete.mock.calls.length, 0);
    });
  });

  describe("list window", () => {
    // The row targets bb's next/previous-thread keys walk, in DOM order:
    // mounted anchors, and the threads each placeholder stands in for.
    function navigationOrder(slot: RenderedSlot): string[] {
      return Array.from(
        slot.container.querySelectorAll(
          "[data-sidebar-thread-shortcut-target], [data-sidebar-windowed-nav]",
        ),
      ).flatMap((element) =>
        element instanceof HTMLAnchorElement
          ? [element.dataset.sidebarThreadId!]
          : element
              .getAttribute("data-sidebar-windowed-nav")!
              .split(" ")
              .map((pair) => pair.split(":")[0]!),
      );
    }

    function scrollList(slot: RenderedSlot, top: number) {
      const scroller = slot.container.querySelector<HTMLElement>("[data-gtd-thread-scroll]")!;
      Object.defineProperty(scroller, "scrollTop", { configurable: true, value: top });
      fireEvent.scroll(scroller);
    }

    const threads = Array.from({ length: 40 }, (_, index) =>
      thread(`t${String(index).padStart(2, "0")}`, { projectId: "one" }),
    );

    function everyRow() {
      const all = rowIds(mount(hostState(threads)).slot);
      cleanup();
      assert.equal(all.length, 40);
      return all;
    }

    it("mounts the rows in view and hands the rest to bb's next/previous keys", () => {
      const all = everyRow();
      layout.viewport = 200;
      layout.rowHeight = 36;
      const view = mount(hostState(threads));
      const mounted = rowIds(view.slot);
      assert.ok(mounted.length < 20, `mounted ${mounted.length} rows`);
      assert.deepEqual(mounted, all.slice(0, mounted.length));
      assert.deepEqual(navigationOrder(view.slot), all);
      const placeholder = view.slot.container.querySelector<HTMLElement>(
        "[data-sidebar-windowed-nav]",
      )!;
      // Unmounted rows stand in at their estimated 32px plus the 4px gap.
      assert.equal(placeholder.style.height, `${(40 - mounted.length) * 36}px`);
      assert.equal(placeholder.getAttribute("aria-hidden"), "true");
      assert.ok(
        placeholder
          .getAttribute("data-sidebar-windowed-nav")!
          .startsWith(`${all[mounted.length]}:one `),
      );
    });

    it("reserves 44px for compact rows with either a finger or a paired mouse", () => {
      layout.viewport = 200;
      layout.rowHeight = 44;
      for (const coarse of [true, false]) {
        setCoarsePointer(coarse);
        const view = mount(hostState(threads), { isCompactViewport: true });
        const mounted = rowIds(view.slot);
        assert.ok(mounted.length < 20, `mounted ${mounted.length} rows`);
        const placeholder = view.slot.container.querySelector<HTMLElement>(
          "[data-sidebar-windowed-nav]",
        )!;
        // Each unmounted row stands in at its estimate plus the 4px gap.
        assert.equal(
          placeholder.style.height,
          `${(40 - mounted.length) * 48}px`,
          `coarse ${coarse}`,
        );
        cleanup();
      }
    });

    it("scrolls and changes the active pin in one render each without re-estimating the list", async () => {
      const estimates = spyOn(await import("../lib/inbox-window.ts"), "estimateInboxItemSize");
      try {
        layout.viewport = 200;
        layout.rowHeight = 36;
        const view = mount(hostState(Array.from({ length: 80 }, (_, i) => thread(`item-${i}`))));
        await act(async () => {});
        const all = navigationOrder(view.slot);
        assert.equal(all.length, 80);
        assert.ok(estimates.mock.calls.length > 0);
        const focused = row(view.slot, all[12]!);
        keyboardFocus(focused);
        estimates.mockClear();
        inboxRender.mockClear();
        scrollList(view.slot, 40 * 36);
        assert.ok(row(view.slot, all[40]!));
        assert.equal(document.activeElement, focused);
        assert.equal(inboxRender.mock.calls.length, 1);
        assert.ok(!rowIds(view.slot).includes(all[79]!));

        inboxRender.mockClear();
        view.updateInbox({ activeThreadId: all[79] });
        assert.ok(row(view.slot, all[79]!));
        assert.equal(document.activeElement, focused);
        assert.equal(inboxRender.mock.calls.length, 1);
        assert.equal(estimates.mock.calls.length, 0);
        assert.deepEqual(navigationOrder(view.slot), all);

        // A sizing change still invalidates the estimates, even with identical keys.
        view.updateInbox({ isCompactViewport: true });
        const gap = view.slot.container.querySelector<HTMLElement>("[data-sidebar-windowed-nav]")!;
        const count = gap.getAttribute("data-sidebar-windowed-nav")!.split(" ").length;
        assert.equal(gap.style.height, `${count * 48}px`);
      } finally {
        cleanup();
        estimates.mockRestore();
      }
    });

    it("keeps following rows mounted through a rapid close and reopen of a large group", () => {
      layout.viewport = 200;
      layout.rowHeight = 32;
      const host = hostState([...threads, thread("following", { projectId: "two" })]);
      // Enable the real disclosure start events. Reverse 100ms into a
      // 170ms slide, regardless of how long jsdom takes to render the rows.
      setReducedMotion(false);
      jest.useFakeTimers();
      const advance = (ms: number) =>
        act(() => {
          jest.advanceTimersByTime(ms);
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
        jest.useRealTimers();
      }
    });

    it("moves with the scroll, keeping the jump-key rows and the open thread mounted", () => {
      const all = everyRow();
      layout.viewport = 200;
      layout.rowHeight = 32;
      const view = mount(hostState(threads), { activeThreadId: all[39] });
      assert.ok(row(view.slot, all[39]!));
      // The first 20 rows mounted and measured 32px; the rest still stand
      // in at 54px, so 1,500px down is row 35.
      scrollList(view.slot, 1500);
      const mounted = rowIds(view.slot);
      for (const id of [...all.slice(0, 9), all[35]!, all[39]!]) {
        assert.ok(mounted.includes(id), id);
      }
      assert.ok(!mounted.includes(all[12]!));
      assert.deepEqual(navigationOrder(view.slot), all);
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
      const archiveRequest = mock(
        ({ threadId }: { threadId: string }) =>
          new Promise<{ ok: true; archivedThreadIds: string[] }>((resolve, reject) => {
            requests.set(threadId, { resolve, reject });
          }),
      );
      const unarchive = mock(async ({ threadId }: { threadId: string }) => {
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
    /** The folded Settled shelf's count, or 0 when it has no rows. */
    function settledCount(slot: RenderedSlot): number {
      const header = slot.queryByRole("button", { name: /^Settled/ });
      if (header === null) return 0;
      // The visible label is the bare name; the folded count lives in the
      // toggle's accessible name.
      return Number(/\((\d+)\)/.exec(header.getAttribute("aria-label") ?? "")?.[1] ?? 0);
    }
    /** Row ids on a shelf, in order. */
    function shelfIds(slot: RenderedSlot, shelf: string): string[] {
      const section = slot.container.querySelector(`section[aria-label="${shelf}"]`);
      if (section === null) return [];
      return Array.from(section.querySelectorAll("[data-sidebar-thread-shortcut-target]"), (link) =>
        link.getAttribute("data-sidebar-thread-id")!,
      );
    }

    /** Presses a row's Settle and lets bb's fresh settings read answer. */
    async function settleRow(slot: RenderedSlot, id: string) {
      fireEvent.pointerDown(rowButton(slot, id, "Settle"));
      fireEvent.pointerUp(window);
      await act(async () => {});
    }
    /** Un-settles a row from the expanded Settled shelf. */
    async function unsettleRow(slot: RenderedSlot, id: string) {
      const folded = slot.queryByRole("button", { name: /^Settled \(\d+\)$/ });
      if (folded !== null) fireEvent.click(folded);
      fireEvent.click(rowButton(slot, id, "Un-settle"));
      await act(async () => {});
    }

    it("moves each plain row to Settled on its click and sends every archive at once", async () => {
      const bb = fakeArchive([
        thread("a", { latestAttentionAt: 40 }),
        thread("b", { latestAttentionAt: 30 }),
        thread("c", { latestAttentionAt: 20 }),
        thread("d", { latestAttentionAt: 10 }),
      ]);
      const { slot } = bb.view;
      for (const id of ["a", "b", "c"]) await settleRow(slot, id);
      assert.deepEqual(bb.requested(), ["a", "b", "c"]);
      assert.equal(bb.currentActions.archive.mock.calls.length, 0);
      assert.deepEqual(rowIds(slot), ["d"]);
      assert.equal(settledCount(slot), 3);
      // Answers in any order; bb's list then takes over without a flicker.
      await bb.answer("b");
      await bb.answer("a");
      await bb.answer("c");
      for (const id of ["a", "b", "c"]) {
        bb.archived(id);
        assert.deepEqual(rowIds(slot), ["d"]);
        assert.equal(settledCount(slot), 3);
      }
    });

    it("puts the row back with a message when bb's archive fails", async () => {
      const error = spyOn(toast, "error");
      try {
        const bb = fakeArchive([thread("a"), thread("b")]);
        const { slot } = bb.view;
        await settleRow(slot, "a");
        assert.equal(settledCount(slot), 1);
        await bb.fail("a");
        assert.deepEqual(rowIds(slot).sort(), ["a", "b"]);
        assert.equal(settledCount(slot), 0);
        assert.equal(error.mock.calls.length, 1);
        assert.match(String(error.mock.calls[0]?.[0]), /Couldn’t settle “a”/);
      } finally {
        error.mockRestore();
      }
    });

    it("loses no settle to a reload mid-request: it was sent once, and bb's list shows it", async () => {
      const bb = fakeArchive([thread("a"), thread("b")]);
      await settleRow(bb.view.slot, "a");
      // The page reloads before bb answers.
      bb.view.slot.lifecycle.unmount();
      await bb.answer("a");
      const view = mount({ ...bb.host, ...hostState([settledThread("a"), thread("b")]) });
      assert.deepEqual(bb.requested(), ["a"]);
      assert.deepEqual(rowIds(view.slot), ["b"]);
      assert.equal(settledCount(view.slot), 1);
    });

    describe("goes to bb's own Archive, with nothing drawn ahead of it", () => {
      async function assertNative(
        bb: ReturnType<typeof fakeArchive>,
        id: string,
        drawnActive: readonly string[],
      ) {
        await settleRow(bb.view.slot, id);
        assert.deepEqual(bb.currentActions.archive.mock.calls, [[id]]);
        assert.deepEqual(bb.requested(), []);
        assert.deepEqual(rowIds(bb.view.slot).sort(), [...drawnActive].sort());
        assert.equal(settledCount(bb.view.slot), 0);
      }

      it("for a parent, even with confirmation off", async () => {
        const bb = fakeArchive([thread("a"), thread("a-child", { parentThreadId: "a" })]);
        await assertNative(bb, "a", ["a", "a-child"]);
      });

      it("for a child", async () => {
        const bb = fakeArchive([thread("a"), thread("a-child", { parentThreadId: "a" })]);
        await assertNative(bb, "a-child", ["a", "a-child"]);
      });

      it("for a thread with lifecycle-owned dependents", async () => {
        const bb = fakeArchive([thread("a"), thread("b", { lifecycleOwnerThreadId: "a" })]);
        await assertNative(bb, "a", ["a", "b"]);
      });

      it("for a plain thread when confirmation is on", async () => {
        const bb = fakeArchive([thread("a"), thread("b")], { confirmThreadArchive: true });
        await assertNative(bb, "a", ["a", "b"]);
      });

      it("for a plain thread when the setting cannot be read", async () => {
        const bb = fakeArchive([thread("a"), thread("b")], {
          confirmThreadArchive: undefined,
          primaryHostId: "host-1",
        });
        await assertNative(bb, "a", ["a", "b"]);
      });

      it("when another window turned confirmation on after this list read it", async () => {
        const bb = fakeArchive([thread("a"), thread("b")]);
        await settleRow(bb.view.slot, "b");
        assert.deepEqual(bb.requested(), ["b"]);
        bb.host.confirmThreadArchive = true;
        await settleRow(bb.view.slot, "a");
        assert.deepEqual(bb.requested(), ["b"]);
        assert.deepEqual(bb.currentActions.archive.mock.calls, [["a"]]);
      });

      it("for the open thread, which bb's Archive closes and leaves", async () => {
        const bb = fakeArchive([thread("a", { latestAttentionAt: 20 }), thread("b")]);
        bb.view.updateInbox({ activeThreadId: "a" });
        await settleRow(bb.view.slot, "a");
        assert.deepEqual(bb.currentActions.archive.mock.calls, [["a"]]);
        assert.deepEqual(bb.requested(), []);
      });
    });

    it("keeps independent leaves instant beside an unrelated orphan", async () => {
      const bb = fakeArchive([
        thread("a"),
        thread("b"),
        thread("remote", { projectId: "elsewhere", parentThreadId: "missing" }),
      ]);
      for (const id of ["a", "b"]) await settleRow(bb.view.slot, id);
      assert.deepEqual(bb.requested(), ["a", "b"]);
    });

    it("advances past every thread the same archive removes", async () => {
      const bb = fakeArchive([
        thread("a", { latestAttentionAt: 40 }),
        thread("owned", { lifecycleOwnerThreadId: "a", latestAttentionAt: 30 }),
        thread("other", { latestAttentionAt: 20 }),
      ]);
      bb.view.updateInbox({ activeThreadId: "a" });
      await settleRow(bb.view.slot, "a");
      assert.deepEqual(bb.currentActions.archive.mock.calls, [["a"]]);
      // bb may ask first, so the advance waits for the archive to land.
      assert.equal(bb.currentActions.open.mock.calls.length, 0);
      bb.archived("a");
      bb.archived("owned");
      bb.view.updateInbox({ activeThreadId: null });
      assert.deepEqual(bb.currentActions.open.mock.calls, [["other"]]);
    });

    /** The row's control, which waits while a request for the thread is under way. */
    function waits(slot: RenderedSlot, id: string, name: string): boolean {
      return rowButton(slot, id, name).getAttribute("aria-disabled") === "true";
    }

    describe("waits for bb, and draws what bb reports", () => {
      it("goes to bb's own Archive for a thread with a hidden child the list never shows", async () => {
        const bb = fakeArchive([thread("a"), thread("b")], { hiddenChildren: { a: ["helper"] } });
        await settleRow(bb.view.slot, "a");
        assert.deepEqual(bb.currentActions.archive.mock.calls, [["a"]]);
        assert.deepEqual(bb.requested(), []);
        assert.equal(settledCount(bb.view.slot), 0);
      });

      it("draws nothing and waits on Settle until the setting and bb's data are read", async () => {
        let reply: (value: unknown) => void = () => {};
        const bb = fakeArchive([thread("a"), thread("b")]);
        const sdk = fakeSdk(bb.currentActions);
        sdk.system.config = () =>
          new Promise((resolve) => {
            reply = resolve;
          });
        fireEvent.pointerDown(rowButton(bb.view.slot, "a", "Settle"));
        fireEvent.pointerUp(window);
        await act(async () => {});
        assert.equal(settledCount(bb.view.slot), 0);
        assert.equal(waits(bb.view.slot, "a", "Settle"), true);
        assert.deepEqual(bb.requested(), []);
        await act(async () => reply({ generalSettings: { confirmThreadArchive: false } }));
        assert.deepEqual(bb.requested(), ["a"]);
        assert.equal(settledCount(bb.view.slot), 1);
      });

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

      it("waits on Un-settle while the archive is on its way, even once bb's list shows it", async () => {
        const bb = fakeArchive([thread("a"), thread("b")]);
        const { slot } = bb.view;
        await settleRow(slot, "a");
        bb.archived("a");
        await unsettleRow(slot, "a");
        assert.equal(waits(slot, "a", "Un-settle"), true);
        assert.equal(bb.unarchive.mock.calls.length, 0);
        await bb.answer("a");
        assert.equal(waits(slot, "a", "Un-settle"), false);
        assert.deepEqual(shelfIds(slot, "Settled"), ["a"]);
        assert.equal(bb.unarchive.mock.calls.length, 0);
      });

      it("waits on Settle while an un-settle is on its way, then reads the setting afresh", async () => {
        let finish: () => void = () => {};
        const bb = fakeArchive([thread("a"), thread("b")], {
          unarchive: mock(
            () =>
              new Promise<{ ok: true }>((resolve) => {
                finish = () => resolve({ ok: true });
              }),
          ),
        });
        const { slot } = bb.view;
        await settleRow(slot, "a");
        await bb.answer("a");
        await unsettleRow(slot, "a");
        assert.deepEqual(shelfIds(slot, "Next Action").sort(), ["a", "b"]);
        assert.equal(waits(slot, "a", "Settle"), true);
        bb.host.confirmThreadArchive = true;
        await settleRow(slot, "a");
        assert.deepEqual(bb.requested(), ["a"]);
        await act(async () => finish());
        assert.equal(waits(slot, "a", "Settle"), false);
        // Confirmation is on now, so this settle is bb's own Archive.
        await settleRow(slot, "a");
        assert.deepEqual(bb.requested(), ["a"]);
        assert.deepEqual(bb.currentActions.archive.mock.calls, [["a"]]);
      });

      it("shares one settle between two mounts of the sidebar", async () => {
        const bb = fakeArchive([thread("a"), thread("b")]);
        await settleRow(bb.view.slot, "a");
        bb.view.slot.lifecycle.unmount();
        const next = mount(bb.host);
        next.setGrouping(false);
        await act(async () => {});
        assert.deepEqual(rowIds(next.slot), ["b"]);
        await unsettleRow(next.slot, "a");
        assert.equal(waits(next.slot, "a", "Un-settle"), true);
        await bb.answer("a");
        assert.deepEqual(bb.requested(), ["a"]);
        assert.equal(bb.unarchive.mock.calls.length, 0);
      });

      it("says a settle never started when the list closed before bb's Archive could run", async () => {
        const error = spyOn(toast, "error");
        try {
          let reply: (value: unknown) => void = () => {};
          const bb = fakeArchive([thread("a"), thread("b")]);
          fakeSdk(bb.currentActions).system.config = () =>
            new Promise((resolve) => {
              reply = resolve;
            });
          fireEvent.pointerDown(rowButton(bb.view.slot, "a", "Settle"));
          fireEvent.pointerUp(window);
          bb.view.slot.lifecycle.unmount();
          await act(async () => reply({ generalSettings: { confirmThreadArchive: true } }));
          assert.deepEqual(bb.requested(), []);
          assert.deepEqual(bb.currentActions.archive.mock.calls, []);
          assert.match(String(error.mock.calls[0]?.[0]), /Couldn’t settle “a”/);
        } finally {
          error.mockRestore();
        }
      });

      it("sends a plain settle even when the list closes before the setting is read", async () => {
        let reply: (value: unknown) => void = () => {};
        const bb = fakeArchive([thread("a"), thread("b")]);
        fakeSdk(bb.currentActions).system.config = () =>
          new Promise((resolve) => {
            reply = resolve;
          });
        fireEvent.pointerDown(rowButton(bb.view.slot, "a", "Settle"));
        fireEvent.pointerUp(window);
        bb.view.slot.lifecycle.unmount();
        await act(async () => reply({ generalSettings: { confirmThreadArchive: false } }));
        assert.deepEqual(bb.requested(), ["a"]);
      });

      it("draws what bb reports when the archive's answer is lost", async () => {
        const error = spyOn(toast, "error");
        try {
          const bb = fakeArchive([thread("a"), thread("b")]);
          const { slot } = bb.view;
          await settleRow(slot, "a");
          // The archive reached bb; its answer never reached the window.
          bb.archived("a");
          await bb.fail("a");
          assert.deepEqual(shelfIds(slot, "Settled"), []);
          assert.equal(settledCount(slot), 1);
          assert.equal(error.mock.calls.length, 0);
          assert.equal(bb.unarchive.mock.calls.length, 0);
        } finally {
          error.mockRestore();
        }
      });

      it("shows another client's restore once bb answered, before its list showed the archive", async () => {
        const bb = fakeArchive([thread("a"), thread("b")]);
        await settleRow(bb.view.slot, "a");
        await bb.answer("a");
        assert.equal(settledCount(bb.view.slot), 1);
        bb.restore("a");
        // bb's list disagrees with bb's answer, so bb's archived state decides.
        await act(async () => {});
        assert.deepEqual(rowIds(bb.view.slot).sort(), ["a", "b"]);
        assert.equal(settledCount(bb.view.slot), 0);
      });

      it("settles again from a row bb restored before its list caught up", async () => {
        const bb = fakeArchive([thread("a"), thread("b")]);
        const { slot } = bb.view;
        await settleRow(slot, "a");
        bb.archived("a");
        await bb.answer("a");
        await unsettleRow(slot, "a");
        // bb answered the unarchive; its list still has the thread archived.
        assert.deepEqual(bb.unarchive.mock.calls, [[{ threadId: "a" }]]);
        assert.deepEqual(shelfIds(slot, "Next Action").sort(), ["a", "b"]);
        assert.equal(waits(slot, "a", "Settle"), false);
        await settleRow(slot, "a");
        assert.deepEqual(bb.requested(), ["a", "a"]);
      });

      it("keeps a row settled through a rename that lands before the archive answers", async () => {
        const bb = fakeArchive([thread("a"), thread("b")]);
        await settleRow(bb.view.slot, "a");
        bb.view.update({
          host: {
            ...bb.host,
            sidebar: {
              ...bb.host.sidebar,
              threads: [thread("a", { title: "Renamed" }), thread("b")],
            },
          },
        });
        assert.equal(settledCount(bb.view.slot), 1);
        await bb.answer("a");
        await act(async () => {});
        assert.equal(settledCount(bb.view.slot), 1);
      });

      it("goes to bb's own Archive for a thread bb has moved under a parent since the list loaded", async () => {
        const bb = fakeArchive([thread("a"), thread("p")], {
          bbThreads: () => [thread("a", { parentThreadId: "p" }), thread("p")],
        });
        await settleRow(bb.view.slot, "a");
        assert.deepEqual(bb.currentActions.archive.mock.calls, [["a"]]);
        assert.deepEqual(bb.requested(), []);
      });

      it("restores every thread bb archived from the toast's Undo", async () => {
        const message = spyOn(toast, "message");
        try {
          const bb = fakeArchive([thread("a"), thread("b")]);
          await settleRow(bb.view.slot, "a");
          await bb.answer("a", ["helper", "a"]);
          const options = message.mock.calls[0]?.[1] as
            | { action?: { onClick: () => void } }
            | undefined;
          assert.ok(options?.action);
          await act(async () => options.action!.onClick());
          assert.deepEqual(bb.unarchive.mock.calls, [
            [{ threadId: "a" }],
            [{ threadId: "helper" }],
          ]);
        } finally {
          message.mockRestore();
        }
      });
    });

    it("restores the row at once from the toast's Undo", async () => {
      const message = spyOn(toast, "message");
      try {
        const bb = fakeArchive([thread("a"), thread("b")]);
        const { slot } = bb.view;
        await settleRow(slot, "a");
        await bb.answer("a");
        bb.archived("a");
        const [title, options] = message.mock.calls[0] ?? [];
        assert.equal(title, "Thread archived");
        const action = (options as { action?: { onClick: () => void } } | undefined)?.action;
        assert.ok(action);
        await act(async () => action.onClick());
        assert.deepEqual(shelfIds(slot, "Next Action").sort(), ["a", "b"]);
        assert.deepEqual(bb.unarchive.mock.calls, [[{ threadId: "a" }]]);
        bb.restore("a");
        assert.deepEqual(shelfIds(slot, "Next Action").sort(), ["a", "b"]);
      } finally {
        message.mockRestore();
      }
    });

    it("keeps the toast's Undo working after the sidebar is reopened", async () => {
      const message = spyOn(toast, "message");
      try {
        const bb = fakeArchive([thread("a"), thread("b")]);
        await settleRow(bb.view.slot, "a");
        await bb.answer("a");
        bb.archived("a");
        const options = message.mock.calls[0]?.[1] as
          | { action?: { onClick: () => void } }
          | undefined;
        const action = options?.action;
        assert.ok(action);
        bb.view.slot.lifecycle.unmount();
        mount({ ...bb.host, ...hostState([settledThread("a"), thread("b")]) });
        await act(async () => action.onClick());
        assert.deepEqual(bb.unarchive.mock.calls, [[{ threadId: "a" }]]);
      } finally {
        message.mockRestore();
      }
    });

    it("offers no Undo when bb reports another client had already archived it", async () => {
      const message = spyOn(toast, "message");
      try {
        const bb = fakeArchive([thread("a"), thread("b")]);
        await settleRow(bb.view.slot, "a");
        await bb.answer("a", []);
        bb.archived("a");
        assert.equal(message.mock.calls.length, 0);
        assert.equal(settledCount(bb.view.slot), 1);
      } finally {
        message.mockRestore();
      }
    });

    it("draws nothing for a settle once its archive showed, even if the thread is then deleted", async () => {
      const bb = fakeArchive([thread("a"), thread("b")]);
      const { slot } = bb.view;
      await settleRow(slot, "a");
      await bb.answer("a");
      bb.archived("a");
      assert.equal(settledCount(slot), 1);
      bb.remove("a");
      assert.equal(settledCount(slot), 0);
      assert.deepEqual(rowIds(slot), ["b"]);
    });
  });

  describe("Captain entry points", () => {
    const CAPTAIN_RUNNING = CAPTAIN_RUNNING_PLUGINS;

    function captainThreads() {
      return [
        thread("thr_c1", {
          title: "Plugins Captain",
          projectId: "proj_captains",
          originPluginId: "captain",
          isPinned: true,
          pinnedAt: 1,
        }),
        thread("thr_c2", {
          title: "Rampage Captain",
          projectId: "proj_captains",
          originPluginId: "captain",
          isPinned: true,
          pinnedAt: 2,
        }),
        thread("thr_plain_one", { title: "Plain one", projectId: "one" }),
        thread("thr_plain_two", { title: "Plain two", projectId: "two" }),
      ];
    }

    function captainHostState(threads = captainThreads()): HostState {
      const base = hostState(threads);
      return {
        ...base,
        sidebar: {
          ...base.sidebar,
          projects: [
            ...base.sidebar.projects,
            {
              id: "proj_captains",
              name: "Captains",
              isPersonal: false,
              href: "",
              settingsHref: "",
            },
          ],
        },
      };
    }

    function countOf(slot: RenderedSlot, id: string): string | null {
      const container = row(slot, id).parentElement!;
      return container.querySelector("[data-gtd-needs-you]")?.textContent ?? null;
    }

    const captainCalls = (slot: RenderedSlot) =>
      slot.inspection.rpcCalls.filter((call) =>
        ["captains", "needsYou", "newCaptain"].includes(call.method),
      );

    it("with Captain absent and no Captain-origin threads, renders no Captains shelf and asks Captain nothing", async () => {
      const threads = [
        thread("thr_pinned", { title: "Pinned", projectId: "one", isPinned: true }),
        thread("thr_plain_one", { title: "Plain one", projectId: "one" }),
        thread("thr_plain_two", { title: "Plain two", projectId: "two" }),
      ];
      const view = mount(hostState(threads));
      await act(async () => {});
      assert.equal(view.slot.queryByRole("region", { name: "Captains" }), null);
      assert.ok(view.slot.getByRole("region", { name: "Pinned" }));
      assert.equal(view.slot.queryByRole("button", { name: /^New Captain directing/ }), null);
      assert.equal(view.slot.queryAllByRole("button", { name: /^New Captain/ }).length, 0);
      assert.ok(view.slot.getAllByRole("button", { name: /^New thread in / }).length > 0);
      assert.equal(view.slot.container.querySelectorAll("[data-gtd-needs-you]").length, 0);
      assert.deepEqual(captainCalls(view.slot), []);
    });

    it("with Captain disabled at load, still shows Captain-origin threads on the Captains shelf with no jump and asks Captain nothing", async () => {
      const host = {
        ...captainHostState(),
        plugins: [{ ...CAPTAIN_RUNNING[0]!, enabled: false, status: "disabled" }],
      };
      const view = mount(host);
      const readCaptains = () =>
        [
          ...view.slot
            .getByRole("region", { name: "Captains" })
            .querySelectorAll("[data-sidebar-thread-id]"),
        ].map((el) => el.getAttribute("data-sidebar-thread-id"));
      assert.deepEqual(readCaptains(), ["thr_c1", "thr_c2"]);
      assert.ok(view.slot.getByRole("button", { name: /^Two project/ }));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      assert.deepEqual(readCaptains(), ["thr_c1", "thr_c2"]);
      assert.ok(view.slot.getByRole("button", { name: /^Two project/ }));
      assert.equal(view.slot.queryByRole("button", { name: /^Captains project/ }), null);
      assert.equal(view.slot.queryByRole("button", { name: /^New Captain directing/ }), null);
      assert.equal(view.slot.queryAllByRole("button", { name: /^New Captain/ }).length, 0);
      assert.deepEqual(captainCalls(view.slot), []);
    });

    it("omits Captain icons on leaf and expandable rows without requesting them", async () => {
      const threads = [...captainThreads(), thread("crew", { parentThreadId: "thr_c2" })];
      const view = mount({ ...captainHostState(threads), plugins: CAPTAIN_RUNNING });
      await act(async () => {});
      for (const id of ["thr_c1", "thr_c2"]) {
        assert.equal(row(view.slot, id).parentElement!.querySelector("[data-captain-icon]"), null);
      }
      assert.equal(
        view.slot.inspection.rpcCalls.some((call) => call.method === "icons"),
        false,
      );
    });

    it("shelves Captain-origin threads synchronously and unions RPC-only ids without removing origin threads", async () => {
      const threads = [
        thread("thr_origin", {
          title: "Origin Captain",
          projectId: "proj_captains",
          originPluginId: "captain",
        }),
        thread("thr_rpc_only", {
          title: "RPC-only Captain",
          projectId: "proj_captains",
        }),
        thread("thr_plain_one", { title: "Plain one", projectId: "one" }),
        thread("thr_plain_two", { title: "Plain two", projectId: "two" }),
      ];
      const host = { ...captainHostState(threads), plugins: CAPTAIN_RUNNING };
      const view = mount(host, {}, "", {
        rpc: {
          // RPC lists only thr_rpc_only — must add thr_rpc_only and NEVER remove thr_origin.
          captains: async () => ({ ids: ["thr_rpc_only"] }),
          needsYou: async () => ({ thr_rpc_only: 0 }),
        } as never,
      });
      const readCaptains = () =>
        [
          ...view.slot
            .getByRole("region", { name: "Captains" })
            .querySelectorAll("[data-sidebar-thread-id]"),
        ].map((el) => el.getAttribute("data-sidebar-thread-id"));
      // First paint: Captain-origin thread already sits on Captains with no Captains folder.
      assert.deepEqual(readCaptains(), ["thr_origin"]);
      assert.equal(view.slot.queryByRole("button", { name: /^Captains project/ }), null);
      // After RPC answers: both origin and RPC-only threads sit on Captains.
      await waitFor(() => assert.deepEqual(readCaptains().sort(), ["thr_origin", "thr_rpc_only"]));
      assert.equal(view.slot.queryByRole("button", { name: /^Captains project/ }), null);
    });

    it("reserves both lead slots through a remote shelf parent's entire family", () => {
      const projectId = "proj_captains";
      const host = { id: "remote", name: "Remote", experimental_icon: "machine:unknown" };
      const state = captainHostState([
        thread("captain", { projectId, originPluginId: "captain" }),
        // Off the live shelves, a loose row starts in the folders' column.
        thread("parent", { projectId, host, isPinned: true }),
        thread("child", { projectId, parentThreadId: "parent" }),
        thread("grandchild", { projectId, parentThreadId: "child" }),
        thread("one", { projectId: "one" }),
        thread("two", { projectId: "two" }),
      ]);
      const view = mount(state, {}, "local");
      const columns = () =>
        ["parent", "child", "grandchild"].map((id) =>
          row(view.slot, id).parentElement!.getAttribute("data-gtd-columns"),
        );
      assert.deepEqual(columns(), ["shared", "shared", "shared"]);
      view.setGrouping(false);
      assert.deepEqual(columns(), ["flat", "flat", "flat"]);
    });

    it("places Captains on a flat shelf with no Captains folder on any shelf, and shows summed Needs-you cue when folded", async () => {
      const threads = [
        thread("thr_c1", {
          title: "Plugins Captain",
          projectId: "proj_captains",
          originPluginId: "captain",
          isPinned: true,
          pinnedAt: 1,
        }),
        thread("thr_c2", {
          title: "Rampage Captain",
          projectId: "proj_captains",
          originPluginId: "captain",
          isPinned: true,
          pinnedAt: 2,
        }),
        thread("thr_crew_child", {
          title: "Nested crew task",
          projectId: "one",
          parentThreadId: "thr_c1",
          originPluginId: "captain",
          indicator: "runtime",
        }),
        thread("thr_plain_one", { title: "Plain one", projectId: "one" }),
        thread("thr_plain_two", { title: "Plain two", projectId: "two" }),
        thread("thr_pinned_mine", { title: "Urgent pin", projectId: "one", isPinned: true }),
        thread("thr_crew_other", {
          title: "Crew in repo",
          projectId: "one",
          indicator: "runtime",
        }),
        {
          ...settledThread("thr_settled_in_captains"),
          title: "Archived note in Captains",
          projectId: "proj_captains",
        },
        {
          ...settledThread("thr_settled_in_one"),
          title: "Archived in One",
          projectId: "one",
        },
      ];
      const host = { ...captainHostState(threads), plugins: CAPTAIN_RUNNING };
      const view = mount(host, {}, "", {
        rpc: {
          captains: async () => ({ ids: ["thr_c1", "thr_c2"] }),
          needsYou: async () => ({ thr_c1: 3, thr_c2: 1 }),
        } as never,
      });
      await waitFor(() => assert.equal(countOf(view.slot, "thr_c1"), "3"));
      const captainsRegion = view.slot.getByRole("region", { name: "Captains" });
      // Captains take the column of a thread under a project. Only crew take a depth step.
      assert.ok(captainsRegion.querySelector('[data-gtd-columns="project"] button.gtd-disclosure'));
      assert.deepEqual(
        [...captainsRegion.querySelectorAll("[data-sidebar-thread-id]")].map((el) =>
          el.getAttribute("data-sidebar-thread-id"),
        ),
        ["thr_c1", "thr_crew_child", "thr_c2"],
      );
      // Captain-origin crew child nests under thr_c1 and can be settled; root Captain cannot.
      assert.equal(canSettleThread("thr_c1"), false);
      assert.equal(canSettleThread("thr_crew_child"), true);
      assert.equal(captainsRegion.querySelectorAll(".gtd-project-group").length, 0);
      assert.equal(captainsRegion.querySelector(".gtd-project-group-rows"), null);
      assert.deepEqual(
        [...captainsRegion.querySelectorAll<HTMLElement>(".gtd-thread-title")].map((title) =>
          title
            .closest<HTMLElement>('[style*="--gtd-depth:"]')
            ?.style.getPropertyValue("--gtd-depth"),
        ),
        ["0", "1", "0"],
      );
      // Code projects without Captains stay grouped, while the Captains project draws flat
      // on every shelf. Settled draws every project flat.
      const nextRegion = view.slot.getByRole("region", { name: "Next Action" });
      assert.ok(within(nextRegion).getByRole("button", { name: /^One project/ }));
      assert.ok(within(nextRegion).getByRole("button", { name: /^Two project/ }));
      fireEvent.click(view.slot.getByRole("button", { name: "Settled (2)" }));
      const settledRegion = view.slot.getByRole("region", { name: "Settled" });
      assert.deepEqual(
        [...settledRegion.querySelectorAll("[data-sidebar-thread-id]")].map((el) =>
          el.getAttribute("data-sidebar-thread-id"),
        ),
        ["thr_settled_in_captains", "thr_settled_in_one"],
      );
      assert.equal(settledRegion.querySelector(".gtd-project-group"), null);
      assert.equal(view.slot.queryByRole("button", { name: /^Captains project/ }), null);
      assert.equal(view.slot.queryByRole("button", { name: /^New Captain directing/ }), null);
      // Non-Captain threads keep their shelves and project groups.
      const pinnedRegion = view.slot.getByRole("region", { name: "Pinned" });
      assert.deepEqual(
        [...pinnedRegion.querySelectorAll("[data-sidebar-thread-id]")].map((el) =>
          el.getAttribute("data-sidebar-thread-id"),
        ),
        ["thr_pinned_mine"],
      );
      const waitingRegion = view.slot.getByRole("region", { name: "Waiting" });
      assert.deepEqual(
        [...waitingRegion.querySelectorAll("[data-sidebar-thread-id]")].map((el) =>
          el.getAttribute("data-sidebar-thread-id"),
        ),
        ["thr_crew_other"],
      );
      // Shelf order: Pinned -> Captains -> Next Action -> Waiting -> Settled -> Archived.
      assert.deepEqual(
        [...view.slot.container.querySelectorAll("section[aria-label]")].map((el) =>
          el.getAttribute("aria-label"),
        ),
        ["Pinned", "Captains", "Next Action", "Waiting", "Settled", "Archived"],
      );
      // Folding the Captains shelf keeps its label bare, names its count to
      // screen readers, and keeps attention markers on individual rows.
      const toggle = within(captainsRegion).getByRole("button", { name: "Captains" });
      assert.equal(toggle.getAttribute("aria-expanded"), "true");
      assert.equal(toggle.querySelector("[data-gtd-needs-you]"), null);
      fireEvent.click(toggle);
      assert.equal(toggle.getAttribute("aria-expanded"), "false");
      assert.equal(toggle.getAttribute("aria-label"), "Captains (3), 4 need you");
      assert.equal(toggle.querySelector(".gtd-shelf-label")?.textContent, "Captains");
      assert.equal(toggle.textContent, "Captains");
      assert.equal(toggle.querySelector("[data-gtd-needs-you]"), null);
      fireEvent.click(toggle);
      assert.equal(toggle.getAttribute("aria-expanded"), "true");
      assert.equal(toggle.textContent, "Captains");
      assert.equal(toggle.querySelector("[data-gtd-needs-you]"), null);
      assert.equal(countOf(view.slot, "thr_c1"), "3");
      assert.equal(countOf(view.slot, "thr_c2"), "1");
      view.setGrouping(false);
      const flat = view.slot.getByRole("region", { name: "Captains" });
      assert.ok(flat.querySelector('[data-sidebar-thread-id="thr_c1"]'));
      assert.equal(flat.querySelector(".gtd-project-group-rows"), null);
      assert.ok(flat.querySelector('[data-gtd-columns="flat"] button.gtd-disclosure'));
    });

    it.each([false, true])(
      "hides a shelved Captain's machine but leads its remote crew title (compact %s)",
      async (isCompactViewport) => {
        const host = { id: "remote", name: "Remote", experimental_icon: "machine:unknown" };
        const state = captainHostState([
          thread("hidden-root", { originPluginId: "captain", host }),
          thread("ordinary", { parentThreadId: "hidden-root", host }),
          thread("local-crew", { parentThreadId: "hidden-root", host: { ...host, id: "local" } }),
        ]);
        const view = mount({ ...state, plugins: CAPTAIN_RUNNING }, { isCompactViewport }, "local", {
          rpc: {
            captains: async () => ({ ids: ["hidden-root"] }),
            hiddenCaptains: async () => ({ ids: ["hidden-root"] }),
            needsYou: async () => ({ "hidden-root": 0 }),
          } as never,
        });
        const group = await waitFor(() => {
          const group = view.slot.container.querySelector("[data-gtd-shelved-group]");
          assert.ok(group);
          return group;
        });
        assert.ok(!group.querySelector("button .gtd-host-lead, button .gtd-project-group-icon"));
        fireEvent.click(group.querySelector("button")!);
        const captain = row(view.slot, "hidden-root").parentElement!;
        const crew = row(view.slot, "ordinary").parentElement!;
        assert.ok(group.contains(captain) && group.contains(crew));
        assert.ok(captain.matches("[data-gtd-shelved]"));
        assert.ok(captain.querySelector("button.gtd-disclosure"));
        const local = row(view.slot, "local-crew").parentElement!;
        assert.ok(group.contains(local));
        assert.equal(local.querySelector(".gtd-host-lead"), null);
        assert.equal(captain.querySelector(".gtd-host-lead"), null);
        assert.ok(crew.querySelector(".gtd-host-lead + .gtd-thread-title"));
      },
    );

    it.each([false, true])(
      "counts the Shelved group folded and open, and draws its read Captains as hidden (compact %s)",
      async (isCompactViewport) => {
        const captain = (id: string, isUnread = false) =>
          thread(id, { projectId: "proj_captains", originPluginId: "captain", isUnread });
        const threads = [
          captain("shown"),
          captain("read"),
          captain("unread", true),
          captain("open"),
          captain("grouped"),
          thread("task", { projectId: "one" }),
          thread("other", { projectId: "two" }),
        ];
        const hidden = ["read", "unread", "open"];
        const view = mount(
          { ...captainHostState(threads), plugins: CAPTAIN_RUNNING },
          { isCompactViewport, activeThreadId: "open" },
          "",
          {
            rpc: {
              captains: async () => ({ ids: ["shown", "grouped", ...hidden] }),
              hiddenCaptains: async () => ({ ids: hidden }),
              needsYou: async () => ({ shown: 0, grouped: 0, read: 0, unread: 0, open: 0 }),
              // A custom group's Captain draws under a header too, but nobody hid it.
              listGroups: async () => ({
                groups: [
                  {
                    id: "g",
                    name: "Mine",
                    icon: "Folder",
                    threadIds: ["grouped"],
                    collapsed: false,
                    createdAt: 0,
                    updatedAt: 0,
                  },
                ],
              }),
            } as never,
          },
        );
        const toggle = await view.slot.findByRole("button", { name: "Shelved, 3 Captains" });
        assert.equal(toggle.textContent, "Shelved3");
        assert.equal(toggle.getAttribute("aria-expanded"), "false");
        assert.equal(view.slot.container.querySelector('[data-sidebar-thread-id="read"]'), null);
        fireEvent.click(toggle);
        assert.equal(toggle.getAttribute("aria-expanded"), "true");
        assert.equal(toggle.textContent, "Shelved3");
        const dimmed = (id: string) =>
          row(view.slot, id)
            .parentElement!.querySelector(".gtd-thread-title")!
            .classList.contains("text-subtle-foreground");
        assert.equal(dimmed("read"), true);
        for (const id of ["shown", "unread", "open", "grouped"])
          assert.equal(dimmed(id), false, id);
        view.setGrouping(false);
        assert.equal(dimmed("read"), true);
        assert.equal(dimmed("shown"), false);
      },
    );

    it("keeps a snoozed Captain on Snoozed with Wake now, leaves an archived one off Settled, and lifts raised-hand Captains to Next Action ungrouped", async () => {
      const threads = [
        thread("thr_c_asking", {
          title: "Asking Captain",
          projectId: "proj_captains",
          originPluginId: "captain",
          hasPendingInteraction: true,
        }),
        thread("thr_c_snoozed", {
          title: "Snoozed Captain",
          projectId: "proj_captains",
          originPluginId: "captain",
        }),
        {
          ...settledThread("thr_c_archived"),
          title: "Archived Captain",
          projectId: "proj_captains",
          originPluginId: "captain",
        },
        thread("thr_one", { title: "One task", projectId: "one" }),
        thread("thr_two", { title: "Two task", projectId: "two" }),
      ];
      const host: HostState = {
        ...captainHostState(threads),
        lifecycle: lifecycle(["thr_c_snoozed"]),
        plugins: CAPTAIN_RUNNING,
      };
      const view = mount(host, {}, "", {
        rpc: {
          captains: async () => ({ ids: ["thr_c_asking", "thr_c_snoozed", "thr_c_archived"] }),
          needsYou: async () => ({ thr_c_asking: 0, thr_c_snoozed: 0 }),
        } as never,
      });
      await waitFor(() =>
        assert.ok(view.slot.inspection.rpcCalls.some((call) => call.method === "captains")),
      );
      // No live quiet Captains left -> Captains shelf does not render.
      assert.equal(view.slot.queryByRole("region", { name: "Captains" }), null);
      // Raised-hand Captain sits ungrouped in Next Action with no Captains folder.
      const nextRegion = view.slot.getByRole("region", { name: "Next Action" });
      assert.ok(nextRegion.querySelector('[data-sidebar-thread-id="thr_c_asking"]'));
      // A snoozed Captain sits ungrouped on Snoozed with Wake now.
      fireEvent.click(view.slot.getByRole("button", { name: "Snoozed (1)" }));
      const snoozedRegion = view.slot.getByRole("region", { name: "Snoozed" });
      assert.ok(snoozedRegion.querySelector('[data-sidebar-thread-id="thr_c_snoozed"]'));
      assert.ok(within(snoozedRegion).getByRole("button", { name: "Wake now" }));
      assert.equal(view.slot.queryAllByRole("region", { name: "Settled" }).length, 0);
      assert.equal(view.slot.queryByRole("button", { name: /^Captains project/ }), null);
    });

    it("reads every Captain row's count in one batch, shows it, and hides it at 0", async () => {
      const counts: Record<string, number> = { thr_c1: 2, thr_c2: 0 };
      const host = { ...captainHostState(), plugins: CAPTAIN_RUNNING };
      const view = mount(host, {}, "", {
        rpc: {
          captains: async () => ({ ids: ["thr_c1", "thr_c2", "thr_elsewhere"] }),
          needsYou: async ({ keys }: { keys: string[] }) =>
            Object.fromEntries(keys.map((key) => [key, counts[key] ?? 0])),
        } as never,
      });
      await waitFor(() => assert.equal(countOf(view.slot, "thr_c1"), "2"));
      assert.equal(countOf(view.slot, "thr_c2"), null);
      assert.equal(countOf(view.slot, "thr_plain_two"), null);
      const reads = view.slot.inspection.rpcCalls.filter((call) => call.method === "needsYou");
      // Only the listed Captain rows, together in one call.
      assert.equal(reads.length, 1);
      assert.deepEqual([...(reads[0]!.input as { keys: string[] }).keys].sort(), [
        "thr_c1",
        "thr_c2",
      ]);
      // Answering in the banner refreshes that Captain's asks: its row re-reads alone.
      counts.thr_c1 = 1;
      await view.slot.behavior.experimental_invalidateRpc(["asks:thr_c1"], "captain");
      await waitFor(() => assert.equal(countOf(view.slot, "thr_c1"), "1"));
      const after = view.slot.inspection.rpcCalls.filter((call) => call.method === "needsYou");
      assert.deepEqual((after.at(-1)!.input as { keys: string[] }).keys, ["thr_c1"]);
    });

    async function openNewCaptain(
      newCaptain: (input: unknown) => unknown,
      activeProjectId: string | null = "two",
    ) {
      const host = {
        ...hostState([thread("t1"), thread("t2", { projectId: "two" })]),
        plugins: CAPTAIN_RUNNING,
      };
      const view = mount(host, { activeProjectId }, "", {
        rpc: {
          captains: async () => ({ ids: [] }),
          needsYou: async () => ({}),
          newCaptain: async (input: unknown) => newCaptain(input),
        } as never,
      });
      // Wait for useCaptainAvailability to resolve before opening through the bridge.
      await waitFor(() =>
        assert.ok(view.slot.inspection.rpcCalls.some((call) => call.method === "captains")),
      );
      assert.equal(view.slot.queryByRole("button", { name: /^New Captain directing/ }), null);
      act(() => triggerNewCaptain());
      const dialog = await screen.findByRole("dialog", { name: "New Captain" });
      return { view, host, dialog: within(dialog) };
    }

    it("New Captain opens with the active project picked and checks the form before sending", async () => {
      const sent: unknown[] = [];
      const { view, dialog } = await openNewCaptain((input) => {
        sent.push(input);
        return { ok: true, threadId: "thr_new", state: "started", warnings: [] };
      });
      assert.equal(
        dialog.getByRole("checkbox", { name: "Two" }).getAttribute("aria-checked"),
        "true",
      );
      assert.equal(
        dialog.getByRole("checkbox", { name: "One" }).getAttribute("aria-checked"),
        "false",
      );
      fireEvent.click(dialog.getByRole("checkbox", { name: "Two" }));
      fireEvent.click(dialog.getByRole("button", { name: "Start Captain" }));
      await dialog.findByText("Name the Captain.");
      dialog.getByText("Pick at least one repo.");
      fireEvent.change(dialog.getByRole("textbox", { name: "Name" }), {
        target: { value: "x".repeat(81) },
      });
      dialog.getByText("Keep the name to 80 characters.");
      assert.deepEqual(sent, []);
      assert.ok(!captainCalls(view.slot).some((call) => call.method === "newCaptain"));
    });

    it("New Captain sends the name and repos, then opens the started Captain", async () => {
      const sent: unknown[] = [];
      const { host, dialog } = await openNewCaptain((input) => {
        sent.push(input);
        return { ok: true, threadId: "thr_new", state: "started", warnings: [] };
      });
      fireEvent.change(dialog.getByRole("textbox", { name: "Name" }), {
        target: { value: "  Plugins  " },
      });
      fireEvent.click(dialog.getByRole("checkbox", { name: "One" }));
      fireEvent.click(dialog.getByRole("button", { name: "Start Captain" }));
      await waitFor(() => assert.equal(host.actions.open.mock.calls.length, 1));
      assert.deepEqual(sent, [{ name: "Plugins", repos: ["two", "one"] }]);
      assert.deepEqual(host.actions.open.mock.calls[0]![0], "thr_new");
      await waitFor(() =>
        assert.equal(screen.queryByRole("dialog", { name: "New Captain" }), null),
      );
    });

    it("New Captain shows Captain's refusal and stays open", async () => {
      const { host, dialog } = await openNewCaptain(() => ({
        ok: false,
        blockers: [
          { reason: "the bb server's machine has no thread storage yet", fix: "bb host list" },
        ],
      }));
      fireEvent.change(dialog.getByRole("textbox", { name: "Name" }), {
        target: { value: "Plugins" },
      });
      fireEvent.click(dialog.getByRole("button", { name: "Start Captain" }));
      const alert = await dialog.findByRole("alert");
      assert.match(alert.textContent ?? "", /no thread storage yet; bb host list/);
      assert.equal(host.actions.open.mock.calls.length, 0);
      assert.ok(screen.getByRole("dialog", { name: "New Captain" }));
    });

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

    it("reserves a discovered Captain only for the active inbox while a fresh SDK confirms it", async () => {
      const first = mountCaptainNavigation(
        { ...hostState([thread("t1")]), plugins: CAPTAIN_RUNNING },
        true,
      );
      await first.findByRole("button", { name: "New Captain" });
      first.lifecycle.unmount();

      const deferDiscovery = () => {
        const d = deferred<{ plugins: typeof CAPTAIN_RUNNING }>();
        return { promise: d.promise, confirm: () => d.resolve({ plugins: CAPTAIN_RUNNING }) };
      };
      const pending = deferDiscovery();
      const slot = mountCaptainNavigation(
        { ...hostState([thread("t1")]), listPlugins: () => pending.promise },
        true,
      );
      const rows = slot.getByRole("navigation").querySelector("[data-gtd-nav-scroll]")!;
      assert.equal(rows.childElementCount, 2);
      assert.equal(rows.lastElementChild?.getAttribute("aria-hidden"), "true");
      assert.equal(slot.queryByRole("button", { name: "New Captain" }), null);
      assert.deepEqual(captainCalls(slot), []);
      pending.confirm();
      await slot.findByRole("button", { name: "New Captain" });
      assert.equal(rows.childElementCount, 2);
      await waitFor(() => assert.ok(captainCalls(slot).some((call) => call.method === "captains")));
      slot.lifecycle.unmount();

      // The bundled thread list mounts Capy navigation without ThreadInbox.
      const other = deferDiscovery();
      const alternate = mountCaptainNavigation(
        { ...hostState([]), listPlugins: () => other.promise },
        false,
      );
      const otherRows = alternate.getByRole("navigation").querySelector("[data-gtd-nav-scroll]")!;
      assert.equal(otherRows.childElementCount, 1);
      await act(async () => {
        other.confirm();
        await other.promise;
      });
      assert.equal(otherRows.childElementCount, 1);
      assert.deepEqual(captainCalls(alternate), []);
    });

    it("clicking New Captain in sidebar navigation shares one plugins.list read, opens the dialog, and starts a Captain", async () => {
      const sent: unknown[] = [];
      const listPlugins = mock(async () => ({ plugins: CAPTAIN_RUNNING }));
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
