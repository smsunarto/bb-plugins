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
import { toast } from "sonner";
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
  withElementAnimate,
  withOpenGate,
} from "./helpers.ts";

{
  const { window: domWindow, layout, setCoarsePointer, setReducedMotion } = installInboxDomShims();
  const { act, cleanup, configure, fireEvent, screen, waitFor, within } =
    await import("@testing-library/react");
  const { installTestPluginRuntime, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
  const { experimental_makeActionContext: makeActionContext } =
    await import("@get-bb/plugin-sdk/testing");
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
  const { newThreadHeaderAction, settleHeaderAction } = await import("../lib/header-actions.ts");
  const { CompactViewportOverrideProvider } =
    await import("@bb-plugins/ui/hooks/use-compact-viewport");
  const { IOS_LONG_PRESS_MS } = await import("../hooks/use-ios-long-press.ts");
  const { canSettleThread, openNewCaptain: triggerNewCaptain } =
    await import("../lib/sidebar-actions-bridge.ts");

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

    it("reads a parent the list lacks once per level, and stops at one bb does not know", async () => {
      const unlisted = new Map(
        [
          thread("hidden-crew", { parentThreadId: "hidden-lead" }),
          thread("hidden-lead", { parentThreadId: "captain" }),
          thread("hidden-mine", { parentThreadId: "mine" }),
        ].map((entry) => [entry.id, entry]),
      );
      const readThreads = vi.fn(async ({ threadIds = [] }: { threadIds?: readonly string[] }) =>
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

    it("asks for older archive pages past ones it leaves out, until the window ends", () => {
      for (const [minutes, pages] of [
        [1, 1],
        [3 * 24 * 60, 0],
      ] as const) {
        const fetchNextPage = vi.fn(async () => {});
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
        const measure = vi.fn((_element: HTMLButtonElement | null) => {});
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
  });

  describe("project groups", () => {
    it.each([false, true])(
      "opens a project's composer from its group header, mobile=%s",
      (mobile) => {
        const currentActions = actions();
        const onNavigate = vi.fn(() => {});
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
    const toCompose = vi.fn(() => {});
    const itemInput = <Data>(id: string, data: Data, archivedAt: number | null = null) => {
      const context = makeActionContext();
      return {
        ...context,
        navigate: { ...context.navigate, toCompose },
        thread: target(id, archivedAt),
        data,
      };
    };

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

  describe("committed row commands", () => {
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
      const oldRestore = vi.fn<HostState["unarchive"]>(async () => ({ ok: true }));
      const host = {
        ...hostState([thread("active"), thread("snoozed"), settledThread("settled")]),
        lifecycle: oldLifecycle,
        unarchive: oldRestore,
      };
      const oldNavigate = vi.fn(() => {});
      const view = mount(host, { isCompactViewport: true, onNavigate: oldNavigate });
      expandParked(view.slot);
      const currentLifecycle = lifecycle(["snoozed"]);
      const currentRestore = vi.fn<HostState["unarchive"]>(async () => ({ ok: true }));
      const currentActions = actions();
      const toThread = vi.fn<BbNavigate["toThread"]>(() => {});
      const onNavigate = vi.fn(() => {});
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
  });

  describe("row menus and rename", () => {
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

    it("puts the row back with a message when bb's archive fails", async () => {
      const error = vi.spyOn(toast, "error");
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

      it("restores every thread bb archived from the toast's Undo", async () => {
        const message = vi.spyOn(toast, "message");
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
      // Captains start at the folders' names. Only crew take a depth step.
      assert.ok(captainsRegion.querySelector('[data-gtd-columns="shelf"] button.gtd-disclosure'));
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
      assert.ok(flat.querySelector('[data-gtd-columns="shelf"] button.gtd-disclosure'));
    });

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
