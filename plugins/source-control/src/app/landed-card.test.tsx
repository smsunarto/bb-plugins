// @vitest-environment jsdom
import { afterEach, describe, expect, test } from "vitest";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { PluginSidebarThread, PluginThreadActionEntry } from "@get-bb/plugin-sdk/app";
import { sourceControlContract } from "../contract/rpc.ts";
import { LandedDirective } from "./landed-card.tsx";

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
    experimental_statusChangedAt: 100,
    experimental_workEnvironmentIds: [],
    ...overrides,
  };
}

function makeStoredThread(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    projectId: "proj-1",
    parentThreadId: null,
    parentNotifications: "auto",
    archivedAt: null,
    pinnedAt: null,
    sectionId: null,
    status: "idle",
    environmentId: null,
    originPluginId: null,
    ...overrides,
  };
}

function renderLanded(options: {
  threadId: string;
  sidebarThreads?: PluginSidebarThread[];
  storedThread?: Record<string, unknown>;
  archived?: string[];
  /** The server's answer; a merged #42 by default. */
  landed?: unknown;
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
          get: async () => options.storedThread ?? makeStoredThread(options.threadId),
        },
      } as never,
      // bb hands the resolver only the thread id.
      threadActions: ({ id }): PluginThreadActionEntry[] => [
        {
          key: "bb--core/archive",
          group: "4_lifecycle",
          action: {
            label: "Archive",
            icon: "Archive",
            run: async () => {
              archived.push(id);
            },
          },
        } as PluginThreadActionEntry,
      ],
      rpc: {
        landedCard: () =>
          options.landed ?? {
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
          },
      } as never,
    },
  );
}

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
      storedThread: makeStoredThread("thr_captain", {
        originPluginId: "captain",
        parentThreadId: null,
      }),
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
        storedThread: makeStoredThread("thr_crew", {
          originPluginId,
          parentThreadId: "thr_captain",
        }),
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

describe("LandedCard failed read", () => {
  test("warns, says how to recover, and demotes Settle to Settle anyway", async () => {
    const archived: string[] = [];
    const slot = renderLanded({
      threadId: "thr_a",
      sidebarThreads: [makeSidebarThread("thr_a")],
      archived,
      landed: { ok: false, away: false, message: "No signed-in GitHub account can see acme/api." },
    });
    expect(await slot.findByText("Couldn't check")).toBeTruthy();
    expect(slot.getByTestId("sc-landed-card").textContent).toContain("gh auth login");
    const button = (await slot.findByTestId("sc-landed-settle")) as HTMLButtonElement;
    expect(button.textContent).toContain("Settle anyway");
    fireEvent.click(button);
    await waitFor(() => expect(archived).toEqual(["thr_a"]));
  });

  test("preserves ready state when a subsequent poll throws an error", async () => {
    let call = 0;
    const slot = renderSlot(
      { component: LandedDirective },
      {
        attributes: { prs: "acme/api#42", account: "scott" },
        source: "",
        message: { id: "m1", threadId: "thr_a", turnId: null, projectId: null },
        openWorkspaceFile: null,
      },
      {
        experimental_rpcContract: sourceControlContract,
        pluginId: "source-control",
        sidebarThreads: { status: "ready", threads: [makeSidebarThread("thr_a")] },
        rpc: {
          landedCard: () => {
            call += 1;
            if (call === 1) {
              return {
                ok: true,
                landed: {
                  prs: [
                    {
                      ref: { owner: "acme", repo: "api", number: 42 },
                      title: "Still open",
                      url: "https://github.com/acme/api/pull/42",
                      state: "open",
                    },
                  ],
                  commits: [],
                },
              };
            }
            throw new Error("transient disconnect");
          },
        } as never,
      },
    );
    expect(await slot.findByText("0 of 1 landed")).toBeTruthy();
    expect(slot.queryByText("Couldn't check")).toBeNull();
  });
});
