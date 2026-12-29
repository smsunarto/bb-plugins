import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "bun:test";
import type {
  PluginSidebarThread,
  PluginSidebarThreadsState,
  PluginThreadListProps,
} from "@get-bb/plugin-sdk/app";
import type { ThreadGroupRecord } from "../lib/rpc-contract.ts";
import {
  installInboxDomShims,
  makeLifecycleApi,
  makeSettledThread,
  makeSidebarProjects,
  makeSidebarThread,
  runIsolatedBunSuite,
  withOpenGate,
} from "./helpers.ts";

if (process.env.GTD_T3_WORKFLOWS_UI_CHILD !== "1") {
  it(
    "T3 workflows UI passes the isolated React suite",
    () => runIsolatedBunSuite(import.meta.url, "GTD_T3_WORKFLOWS_UI_CHILD"),
    60_000,
  );
} else {
  installInboxDomShims();
  const { act, cleanup, fireEvent, screen, waitFor, within } =
    await import("@testing-library/react");
  const { installTestPluginRuntime, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
  installTestPluginRuntime();
  const sdk = { ...(await import("@get-bb/plugin-sdk/app")) };

  interface RpcLog {
    method: string;
    input: unknown;
  }

  let sidebarState: PluginSidebarThreadsState;
  let lifecycle = makeLifecycleApi();
  let autoSettleOverrides: Record<string, "default" | "never"> = {};
  let groupsState: ThreadGroupRecord[] = [];
  let rpcCalls: RpcLog[] = [];
  let archivedIds: string[] = [];
  let unarchivedIds: string[] = [];
  let unsnoozedIds: string[] = [];
  let snoozedIds: string[] = [];
  let pinnedCalls: [string, boolean][] = [];
  let navigatedTo: string[] = [];
  let settingsValues: Record<string, string | number | boolean> = {
    enableThreadGroups: true,
    groupThreadsByProject: true,
  };

  const EMPTY_THREAD_IDS_DATA = { threadIds: [] as string[] };
  const NOOP_REFETCH = async () => {};
  const EMPTY_KEYED_DATA = {};
  let autoSettleData = { overrides: autoSettleOverrides };
  let groupsData = { groups: groupsState };

  let fakeSdk: ReturnType<typeof createFakeSdk>;
  function createFakeSdk() {
    return {
      subscribe: () => () => {},
      plugins: { list: async () => ({ plugins: [] }) },
      hosts: { list: async () => [] },
      system: {
        config: async () => ({ generalSettings: { confirmThreadArchive: false } }),
      },
      threads: {
        get: async ({ threadId }: { threadId: string }) => {
          const found = sidebarState.threads.find((t) => t.id === threadId);
          return {
            id: threadId,
            parentThreadId: found?.parentThreadId ?? null,
            sourceThreadId: null,
            lifecycleOwnerThreadId: null,
            archivedAt: found?.archivedAt ?? null,
          };
        },
        list: async () => [],
        experimental_listCascade: async ({ threadIds }: { threadIds: string[] }) => ({
          threads: threadIds.map((threadId) => ({ threadId, cascadeThreadIds: [] })),
        }),
        experimental_listDescendants: async ({ threadIds }: { threadIds: string[] }) => ({
          threads: threadIds.map((threadId) => ({ threadId, descendantIds: [] })),
        }),
        archive: async ({ threadId }: { threadId: string }) => {
          archivedIds.push(threadId);
          return { ok: true, archivedThreadIds: [threadId] };
        },
        unarchive: async ({ threadId }: { threadId: string }) => {
          unarchivedIds.push(threadId);
          return { ok: true };
        },
        update: async () => ({ ok: true }),
      },
    };
  }
  fakeSdk = createFakeSdk();

  mock.module("@get-bb/plugin-sdk/app", () => ({
    ...sdk,
    experimental_useSidebarThreads: () => sidebarState,
    experimental_useThreadActions: (thread: { id: string }) => [
      {
        key: "core/pin",
        group: "pin",
        action: {
          label: "Pin",
          icon: "pin",
          run: () => {
            pinnedCalls.push([thread.id, true]);
          },
        },
      },
    ],
    experimental_useSidebarThreadSplit: () => ({ splitProps: {}, layout: null }),
    useSidebarThreadShortcut: () => null,
    experimental_ThreadRowMetadata: () => null,
    useSettings: () => ({ values: settingsValues, isLoading: false }),
    useBbNavigate: () => ({
      toThread: (id: string) => {
        navigatedTo.push(id);
      },
      toCompose: () => {},
      toPluginPage: () => {},
    }),
    useSdk: () => fakeSdk,
    experimental_useRpcQuery: ({ method }: { method: string }) => {
      if (method === "listAutoSettle") {
        return { data: autoSettleData, isLoading: false, refetch: NOOP_REFETCH };
      }
      if (method === "listGroups") {
        return { data: groupsData, isLoading: false, refetch: NOOP_REFETCH };
      }
      if (method === "listExpandedThreads" || method === "listAutomationThreads") {
        return { data: EMPTY_THREAD_IDS_DATA, isLoading: false, refetch: NOOP_REFETCH };
      }
      return { data: undefined, isLoading: false, refetch: NOOP_REFETCH };
    },
    experimental_useRpcMutation: ({ method }: { method: string }) => ({
      isPending: false,
      mutate: async (input: unknown) => {
        rpcCalls.push({ method, input });
        if (method === "setAutoSettle") {
          const { threadId, behavior } = input as {
            threadId: string;
            behavior: "default" | "never";
          };
          if (behavior === "never")
            autoSettleOverrides = { ...autoSettleOverrides, [threadId]: "never" };
          else {
            const next = { ...autoSettleOverrides };
            delete next[threadId];
            autoSettleOverrides = next;
          }
          autoSettleData = { overrides: autoSettleOverrides };
          return { ok: true, threadId, behavior };
        }
        return { ok: true, groups: groupsState };
      },
    }),
    experimental_useRpcKeyedQuery: () => ({
      data: EMPTY_KEYED_DATA,
      isLoading: false,
      refetch: NOOP_REFETCH,
    }),
  }));

  const openGate = await withOpenGate();
  mock.module("../hooks/use-list-gate.ts", () => openGate);
  mock.module("../hooks/use-lifecycle", () => ({
    useLifecycle: () => lifecycle,
  }));

  const { ThreadInbox } = await import("../components/inbox/thread-inbox.tsx");

  function mountInbox(
    threads: PluginSidebarThread[],
    options: Partial<PluginThreadListProps> & { snoozedIds?: string[] } = {},
  ) {
    archivedIds = [];
    unarchivedIds = [];
    unsnoozedIds = [];
    snoozedIds = [];
    pinnedCalls = [];
    navigatedTo = [];
    rpcCalls = [];
    fakeSdk = createFakeSdk();
    autoSettleData = { overrides: autoSettleOverrides };
    groupsData = { groups: groupsState };
    sidebarState = {
      status: "ready",
      threads,
      sections: [],
      projects: makeSidebarProjects([
        { id: "proj_api", name: "API" },
        { id: "proj_web", name: "Web" },
      ]),
      experimental_hosts: [
        { id: "host_linux", name: "Dev PC" },
        { id: "host_mac", name: "Mac" },
      ],
      experimental_archived: {
        status: "ready",
        hasNextPage: false,
        isFetchingNextPage: false,
        isFetchNextPageError: false,
        fetchNextPage: async () => {},
      },
    };
    lifecycle = makeLifecycleApi(options.snoozedIds ?? [], {
      unsnooze: (id: string) => {
        unsnoozedIds.push(id);
      },
      snooze: (id: string) => {
        snoozedIds.push(id);
      },
    });
    return renderSlot(
      { component: ThreadInbox },
      {
        activeThreadId: options.activeThreadId ?? null,
        activeProjectId: options.activeProjectId ?? null,
        isCompactViewport: options.isCompactViewport ?? false,
        onNavigate: options.onNavigate ?? (() => {}),
        experimental_scrollElement: document.createElement("div"),
      },
    );
  }

  function rowEl(container: HTMLElement, id: string): HTMLElement {
    const el = container.querySelector<HTMLElement>(`[data-gtd-row="${id}"]`);
    assert.ok(el, `missing row ${id}`);
    return el;
  }

  function rowButton(container: HTMLElement, id: string, label: string): HTMLElement {
    return within(rowEl(container, id)).getByRole("button", { name: label });
  }

  afterEach(() => {
    cleanup();
    autoSettleOverrides = {};
    groupsState = [];
    settingsValues = { enableThreadGroups: true, groupThreadsByProject: true };
  });

  describe("drag-to-settle, drag-to-wake, drag-to-unsettle", () => {
    it("selects a contiguous range on pointer drag from Settle and commits on pointerup", async () => {
      const slot = mountInbox([
        makeSidebarThread("a", { projectId: "proj_api", latestAttentionAt: 300 }),
        makeSidebarThread("b", { projectId: "proj_api", latestAttentionAt: 200 }),
        makeSidebarThread("c", { projectId: "proj_api", latestAttentionAt: 100 }),
      ]);

      const settleA = rowButton(slot.container, "a", "Settle");
      fireEvent.pointerDown(settleA, { button: 0 });

      // Anchor row is highlighted immediately; nothing archived yet.
      assert.equal(
        rowEl(slot.container, "a")
          .querySelector("[data-gtd-batch-selected]")
          ?.getAttribute("data-gtd-batch-selected"),
        "settle",
      );
      assert.deepEqual(archivedIds, []);

      // Drag across row c -> a, b, c are all selected and indicator shows count.
      fireEvent.pointerMove(rowEl(slot.container, "c"));
      for (const id of ["a", "b", "c"]) {
        assert.equal(
          rowEl(slot.container, id)
            .querySelector("[data-gtd-batch-selected]")
            ?.getAttribute("data-gtd-batch-selected"),
          "settle",
        );
      }
      assert.ok(screen.getByText("Settle 3 threads"));

      // Release commits all three.
      fireEvent.pointerUp(window);
      await waitFor(() => {
        assert.deepEqual(archivedIds.sort(), ["a", "b", "c"]);
      });
    });

    it("cancels drag-to-settle on Escape before release without settling any thread", async () => {
      const slot = mountInbox([
        makeSidebarThread("a", { projectId: "proj_api", latestAttentionAt: 300 }),
        makeSidebarThread("b", { projectId: "proj_api", latestAttentionAt: 200 }),
      ]);

      fireEvent.pointerDown(rowButton(slot.container, "a", "Settle"), { button: 0 });
      fireEvent.pointerMove(rowEl(slot.container, "b"));
      assert.ok(screen.getByText("Settle 2 threads"));

      fireEvent.keyDown(window, { key: "Escape" });
      assert.equal(slot.container.querySelector("[data-gtd-batch-selected]"), null);

      fireEvent.pointerUp(window);
      await act(async () => {});
      assert.deepEqual(archivedIds, []);
    });

    it("drag-wakes contiguous snoozed rows", async () => {
      const slot = mountInbox(
        [
          makeSidebarThread("s1", { projectId: "proj_api", latestAttentionAt: 300 }),
          makeSidebarThread("s2", { projectId: "proj_api", latestAttentionAt: 200 }),
        ],
        { snoozedIds: ["s1", "s2"] },
      );

      fireEvent.click(slot.getByRole("button", { name: /^Snoozed/ }));
      fireEvent.pointerDown(rowButton(slot.container, "s1", "Wake now"), { button: 0 });
      fireEvent.pointerMove(rowEl(slot.container, "s2"));
      assert.ok(screen.getByText("Wake 2 threads"));
      fireEvent.pointerUp(window);
      assert.deepEqual(unsnoozedIds, ["s1", "s2"]);
    });

    it("drag-unsettles contiguous settled rows", async () => {
      const slot = mountInbox([
        makeSettledThread("x1", { projectId: "proj_api", archivedAt: Date.now() - 10_000 }),
        makeSettledThread("x2", { projectId: "proj_api", archivedAt: Date.now() - 20_000 }),
      ]);

      fireEvent.click(slot.getByRole("button", { name: /^Settled/ }));
      await act(async () => {});
      fireEvent.pointerDown(rowButton(slot.container, "x1", "Un-settle"), { button: 0 });
      fireEvent.pointerMove(rowEl(slot.container, "x2"));
      assert.ok(screen.getByText("Un-settle 2 threads"));
      fireEvent.pointerUp(window);
      await waitFor(() => {
        assert.deepEqual(unarchivedIds.sort(), ["x1", "x2"]);
      });
    });

    it("exposes Auto-settle and Group actions in the thread row menu", async () => {
      const slot = mountInbox([
        makeSidebarThread("t_menu", { projectId: "proj_api", latestAttentionAt: 300 }),
      ]);
      const row = rowEl(slot.container, "t_menu").querySelector<HTMLElement>(
        "[data-gtd-menu-row]",
      )!;
      fireEvent.contextMenu(row);
      await act(async () => {});

      assert.ok(await screen.findByRole("menuitem", { name: /Auto-settle/ }));
      assert.ok(await screen.findByRole("menuitem", { name: /^Group/ }));
    });
  });

  describe("cross-project thread groups and collapsed urgency", () => {
    it("renders threads spanning projects/machines under one collapsible group with urgent badges when collapsed", async () => {
      groupsState = [
        {
          id: "grp_release",
          name: "Release Prep",
          icon: "Layers",
          collapsed: true,
          createdAt: 1,
          updatedAt: 1,
          threadIds: ["t_api", "t_web"],
        },
      ];
      const slot = mountInbox([
        makeSidebarThread("t_api", {
          projectId: "proj_api",
          host: { id: "host_linux", name: "Dev PC", experimental_icon: "laptop" },
          hasPendingInteraction: true,
          latestAttentionAt: 300,
        }),
        makeSidebarThread("t_web", {
          projectId: "proj_web",
          host: { id: "host_mac", name: "Mac", experimental_icon: "laptop" },
          indicator: "runtime",
          latestAttentionAt: 200,
        }),
      ]);

      const header = slot.container.querySelector<HTMLElement>(
        '[data-gtd-custom-group-header="grp_release"]',
      );
      assert.ok(header);
      // Collapsed header shows urgent count (1) and total count (2).
      assert.equal(header.querySelector("[data-gtd-group-urgent]")?.textContent, "1");
      assert.equal(header.querySelector("[data-gtd-group-count]")?.textContent, "2");

      // Clicking header toggle calls updateGroup with collapsed: false.
      const toggle = within(header).getByRole("button", { name: /Release Prep group,/ });
      fireEvent.click(toggle);
      await act(async () => {});
      assert.deepEqual(rpcCalls.at(-1), {
        method: "updateGroup",
        input: { groupId: "grp_release", collapsed: false },
      });
    });

    it("exposes group actions (pin, snooze, settle, ungroup) from group header menu", async () => {
      groupsState = [
        {
          id: "grp_ship",
          name: "Ship It",
          icon: "Folder",
          collapsed: false,
          createdAt: 1,
          updatedAt: 1,
          threadIds: ["t1", "t2"],
        },
      ];
      const slot = mountInbox([
        makeSidebarThread("t1", { projectId: "proj_api", latestAttentionAt: 300 }),
        makeSidebarThread("t2", { projectId: "proj_web", latestAttentionAt: 200 }),
      ]);

      const header = slot.container.querySelector<HTMLElement>(
        '[data-gtd-custom-group-header="grp_ship"]',
      )!;
      fireEvent.contextMenu(header);
      await act(async () => {});

      const pinItem = await screen.findByRole("menuitem", { name: "Pin group" });
      fireEvent.click(pinItem);
      await act(async () => {});
      assert.deepEqual(pinnedCalls, [
        ["t1", true],
        ["t2", true],
      ]);

      // Re-open menu and snooze group.
      fireEvent.contextMenu(header);
      await act(async () => {});
      fireEvent.click(await screen.findByRole("menuitem", { name: "Snooze group" }));
      assert.deepEqual(snoozedIds, ["t1", "t2"]);

      // Re-open menu and ungroup.
      fireEvent.contextMenu(header);
      await act(async () => {});
      fireEvent.click(await screen.findByRole("menuitem", { name: "Ungroup" }));
      await act(async () => {});
      assert.deepEqual(rpcCalls.at(-1), {
        method: "deleteGroup",
        input: { groupId: "grp_ship" },
      });
    });
  });

  describe("shared window.__bbGtdSidebarNextAction contract", () => {
    it("publishes next visible Next Action thread on mount and cleans up on unmount", () => {
      const slot = mountInbox([
        makeSidebarThread("na1", { projectId: "proj_api", latestAttentionAt: 300 }),
        makeSidebarThread("na2", { projectId: "proj_api", latestAttentionAt: 200 }),
        makeSidebarThread("wait1", {
          projectId: "proj_api",
          indicator: "runtime",
          latestAttentionAt: 400,
        }),
      ]);

      assert.equal(typeof window.__bbGtdSidebarNextAction, "function");
      assert.equal(window.__bbGtdSidebarNextAction?.(), "na1");
      assert.equal(window.__bbGtdSidebarNextAction?.("na1"), "na2");
      assert.equal(window.__bbGtdSidebarNextAction?.("na2"), "na1");
      assert.equal(window.__bbGtdSidebarNextAction?.("wait1"), "na1");

      slot.unmount();
      assert.equal(window.__bbGtdSidebarNextAction, undefined);
    });
  });
}
