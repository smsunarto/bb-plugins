// @vitest-environment jsdom
import { afterEach, describe, expect, test } from "vitest";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type {
  PluginSidebarThread,
  PluginThreadActionEntry,
  PluginThreadActionTarget,
} from "@get-bb/plugin-sdk/app";
import { sourceControlContract } from "../contract/rpc.ts";
import { isLongLivedThread, LandedDirective } from "./landed-card.tsx";

afterEach(cleanup);

function makeSidebarThread(
  id: string,
  overrides: Partial<PluginSidebarThread> = {},
): PluginSidebarThread {
  return {
    id,
    projectId: "proj-1",
    title: id,
    titleFallback: null,
    displayTitle: id,
    parentThreadId: null,
    parentNotifications: "auto",
    lifecycleOwnerThreadId: null,
    sourceThreadId: null,
    sectionId: null,
    originKind: null,
    originPluginId: null,
    providerId: "codex",
    hasPendingInteraction: false,
    activity: { workflows: 0, backgroundAgents: 0, backgroundCommands: 0, planMode: 0 },
    indicator: "none",
    indicatorLabel: null,
    isUnread: false,
    isPinned: false,
    isArchived: false,
    isHidden: false,
    environment: null,
    host: null,
    status: "idle",
    runtimeStatus: "idle",
    queuedWork: "none",
    pinnedAt: null,
    pinSortKey: null,
    archivedAt: null,
    href: "",
    createdAt: 100,
    updatedAt: 100,
    lastReadAt: 100,
    latestAttentionAt: 100,
    ...overrides,
  };
}

function renderLanded(options: {
  threadId: string;
  sidebarThreads?: PluginSidebarThread[];
  storedThread?: Record<string, unknown>;
  archived?: string[];
}) {
  const archived = options.archived ?? [];
  return renderSlot(
    { component: LandedDirective },
    {
      attributes: { prs: "acme/api#42", account: "scott" },
      source: "",
      message: { id: "m1", threadId: options.threadId, turnId: null, projectId: null },
      openWorkspaceFile: null,
    },
    {
      experimental_rpcContract: sourceControlContract,
      pluginId: "source-control",
      sidebarThreads: {
        status: "ready",
        threads: options.sidebarThreads ?? [],
      },
      sdk: {
        threads: {
          get: async () =>
            options.storedThread ?? {
              id: options.threadId,
              projectId: "proj-1",
              parentThreadId: null,
              parentNotifications: "auto",
              archivedAt: null,
              pinnedAt: null,
              sectionId: null,
              status: "idle",
              environmentId: null,
              originPluginId: null,
            },
        },
      } as never,
      threadActions: (target: PluginThreadActionTarget): PluginThreadActionEntry[] => [
        {
          key: "bb--core/archive",
          group: "4_lifecycle",
          action: {
            label: "Archive",
            icon: "Archive",
            run: async () => {
              archived.push(target.id);
            },
          },
        } as PluginThreadActionEntry,
      ],
      rpc: {
        landedCard: () => ({
          ok: true,
          landed: {
            prs: [
              {
                ref: { owner: "acme", repo: "api", number: 42 },
                title: "Ship change",
                url: "https://github.com/acme/api/pull/42",
                state: "merged",
              },
            ],
            commits: [],
          },
        }),
      } as never,
    },
  );
}

describe("isLongLivedThread", () => {
  test("treats only root Captain-origin threads as long-lived", () => {
    expect(isLongLivedThread({ originPluginId: "captain" })).toBe(true);
    expect(isLongLivedThread({ originPluginId: "captain", parentThreadId: null })).toBe(true);
    expect(isLongLivedThread({ originPluginId: "captain", parentThreadId: "thr_captain" })).toBe(
      false,
    );
    expect(
      isLongLivedThread({ originPluginId: "scott-tasks", parentThreadId: "thr_captain" }),
    ).toBe(false);
    expect(isLongLivedThread({ originPluginId: null, parentThreadId: null })).toBe(false);
    expect(isLongLivedThread({})).toBe(false);
  });
});

describe("LandedCard Settle button", () => {
  test("disables Settle with the stays-open reason for a root Captain thread in the sidebar", async () => {
    const slot = renderLanded({
      threadId: "thr_captain",
      sidebarThreads: [
        makeSidebarThread("thr_captain", { originPluginId: "captain", parentThreadId: null }),
      ],
    });
    await slot.findByText("Landed");
    const button = slot.getByTestId("sc-landed-settle") as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(slot.getByText("Captain threads stay open")).toBeTruthy();
  });

  test("disables Settle with the stays-open reason for a root Captain thread read from bb", async () => {
    const slot = renderLanded({
      threadId: "thr_captain",
      sidebarThreads: [],
      storedThread: {
        id: "thr_captain",
        projectId: "proj-1",
        parentThreadId: null,
        parentNotifications: "auto",
        archivedAt: null,
        pinnedAt: null,
        sectionId: null,
        status: "idle",
        environmentId: null,
        originPluginId: "captain",
      },
    });
    await slot.findByText("Captain threads stay open");
    const button = slot.getByTestId("sc-landed-settle") as HTMLButtonElement;
    expect(button.disabled).toBe(true);
  });

  test.each(["captain", "scott-tasks"] as const)(
    "offers the normal Settle button for a %s-origin crew child thread in the sidebar",
    async (originPluginId) => {
      const archived: string[] = [];
      const slot = renderLanded({
        threadId: "thr_crew",
        sidebarThreads: [
          makeSidebarThread("thr_captain", { originPluginId: "captain", parentThreadId: null }),
          makeSidebarThread("thr_crew", { originPluginId, parentThreadId: "thr_captain" }),
        ],
        archived,
      });
      await slot.findByText("Landed");
      const button = slot.getByTestId("sc-landed-settle") as HTMLButtonElement;
      expect(button.disabled).toBe(false);
      expect(slot.queryByText("Captain threads stay open")).toBeNull();
      fireEvent.click(button);
      await waitFor(() => expect(archived).toEqual(["thr_crew"]));
    },
  );

  test.each(["captain", "scott-tasks"] as const)(
    "offers the normal Settle button for a %s-origin crew child thread read from bb",
    async (originPluginId) => {
      const archived: string[] = [];
      const slot = renderLanded({
        threadId: "thr_crew",
        sidebarThreads: [],
        storedThread: {
          id: "thr_crew",
          projectId: "proj-1",
          parentThreadId: "thr_captain",
          parentNotifications: "auto",
          archivedAt: null,
          pinnedAt: null,
          sectionId: null,
          status: "idle",
          environmentId: null,
          originPluginId,
        },
        archived,
      });
      const button = (await slot.findByTestId("sc-landed-settle")) as HTMLButtonElement;
      expect(button.disabled).toBe(false);
      expect(slot.queryByText("Captain threads stay open")).toBeNull();
      fireEvent.click(button);
      await waitFor(() => expect(archived).toEqual(["thr_crew"]));
    },
  );
});
