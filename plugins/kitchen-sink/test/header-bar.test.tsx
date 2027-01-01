import { afterEach, describe, expect, test } from "vite-plus/test";
import { installDom } from "@bb-plugins/testing";

installDom();

const { resetHeaderBarRegistry, setHeaderBarSegments } = await import("@bb-plugins/header-bar");
const { cleanup, fireEvent } = await import("@testing-library/react");
const { loadPluginApp, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const { buildKitchenSinkHeaderSegments } = await import("../src/app/header-bar/lineage.ts");
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";

const app = await loadPluginApp(() => import("../src/app/app.tsx"));
const statusBarSlot = app.threadHeaderRows.find((entry) => entry.id === "header-status-bar")!;

const originalMatchMedia = window.matchMedia;

afterEach(() => {
  cleanup();
  resetHeaderBarRegistry();
  window.matchMedia = originalMatchMedia;
});

function makeThread(
  overrides: Partial<PluginSidebarThread> & Pick<PluginSidebarThread, "id" | "displayTitle">,
): PluginSidebarThread {
  return {
    projectId: "proj_1",
    title: overrides.displayTitle,
    titleFallback: null,
    parentThreadId: null,
    lifecycleOwnerThreadId: null,
    parentNotifications: "auto",
    sourceThreadId: null,
    sectionId: null,
    originKind: null,
    originPluginId: null,
    providerId: "codex",
    status: "idle",
    runtimeStatus: "idle",
    queuedWork: "none",
    hasPendingInteraction: false,
    activity: { workflows: 0, backgroundAgents: 0, backgroundCommands: 0, planMode: 0 },
    indicator: "none",
    indicatorLabel: null,
    isUnread: false,
    isPinned: false,
    pinnedAt: null,
    pinSortKey: null,
    isArchived: false,
    archivedAt: null,
    href: `/projects/proj_1/threads/${overrides.id}`,
    isHidden: false,
    environment: null,
    host: null,
    createdAt: 1000,
    updatedAt: 1000,
    lastReadAt: null,
    latestAttentionAt: 1000,
    experimental_statusChangedAt: 1000,
    experimental_workEnvironmentIds: [],
    ...overrides,
  };
}

describe("buildKitchenSinkHeaderSegments", () => {
  test("returns Forked lineage on forks and nothing on the source thread", () => {
    const threads = [
      makeThread({ id: "thr_root", displayTitle: "Root plan", createdAt: 1 }),
      makeThread({
        id: "thr_fork",
        displayTitle: "Experiment B",
        sourceThreadId: "thr_root",
        originKind: "fork",
        createdAt: 2,
      }),
    ];

    expect(
      buildKitchenSinkHeaderSegments({
        threadId: "thr_root",
        threads,
        onOpenThread: () => {},
      }),
    ).toEqual([]);

    const forkSegments = buildKitchenSinkHeaderSegments({
      threadId: "thr_fork",
      threads,
      onOpenThread: () => {},
    });
    expect(forkSegments.map((s) => s.slot)).toEqual(["lineage"]);
    expect(forkSegments[0]?.label).toBe("Forked from: Root plan");
    expect(forkSegments[0]?.prefixIcon).toBe("GitBranch");
  });
});

describe("HeaderStatusBar unified host", () => {
  test("renders ONE unified bar combining captain, scott-tasks, and kitchen-sink by slot precedence", () => {
    const threads = [
      makeThread({ id: "thr_cap", displayTitle: "Plugins", createdAt: 1 }),
      makeThread({
        id: "thr_crew",
        displayTitle: "Fix header",
        parentThreadId: "thr_cap",
        createdAt: 2,
      }),
      makeThread({
        id: "thr_crew_2",
        displayTitle: "Review header",
        parentThreadId: "thr_cap",
        createdAt: 3,
      }),
    ];

    const clicks: string[] = [];
    setHeaderBarSegments("thr_crew", "captain:test", "captain", [
      {
        owner: "captain",
        slot: "lineage",
        priority: 10,
        prefixIcon: "ArrowLeft",
        label: "Plugins",
        tag: "Implement",
        onClick: () => clicks.push("captain"),
      },
      {
        owner: "captain",
        slot: "threads",
        priority: 10,
        menu: {
          triggerLabel: "2 crew",
          ariaLabel: "2 crew",
          items: [
            { id: "thr_crew", label: "Fix header", active: true, onSelect: () => {} },
            { id: "thr_crew_2", label: "Review header", onSelect: () => clicks.push("crew2") },
          ],
        },
      },
    ]);
    setHeaderBarSegments("thr_crew", "tasks:test", "scott-tasks", [
      {
        owner: "scott-tasks",
        slot: "task",
        priority: 10,
        glyph: { kind: "task-status", status: "in_progress" },
        keyText: "BBP-42",
        label: "Unified statusbar",
        shrink: true,
        onClick: () => clicks.push("task"),
      },
      {
        owner: "scott-tasks",
        slot: "meta",
        priority: 10,
        glyph: { kind: "task-priority", priority: "high" },
        label: "Dec 1",
        tone: "muted",
      },
      {
        owner: "scott-tasks",
        slot: "threads",
        priority: 20,
        menu: {
          triggerLabel: "2 threads",
          ariaLabel: "2 threads",
          items: [],
        },
      },
    ]);

    const rendered = renderSlot(
      statusBarSlot,
      { threadId: "thr_crew", projectId: "proj_1", environment: null },
      { sidebarThreads: { threads } },
    );

    expect(
      rendered.container.querySelectorAll('[data-testid="thread-header-status-bar"]').length,
    ).toBe(1);
    expect(
      rendered.container
        .querySelector('[data-header-bar-slot="lineage"]')
        ?.getAttribute("data-header-bar-owner"),
    ).toBe("captain");
    expect(
      rendered.container
        .querySelector('[data-header-bar-slot="task"]')
        ?.getAttribute("data-header-bar-owner"),
    ).toBe("scott-tasks");
    expect(
      rendered.container
        .querySelector('[data-header-bar-slot="meta"]')
        ?.getAttribute("data-header-bar-owner"),
    ).toBe("scott-tasks");
    expect(
      rendered.container
        .querySelector('[data-header-bar-slot="threads"]')
        ?.getAttribute("data-header-bar-owner"),
    ).toBe("captain");

    fireEvent.click(rendered.getByRole("button", { name: "Plugins" }));
    fireEvent.click(rendered.getByRole("button", { name: "Unified statusbar" }));
    expect(clicks).toEqual(["captain", "task"]);
  });

  test.each(["backlog", "todo", "in_progress", "in_review", "done", "canceled"] as const)(
    "draws a task that is %s in no colour",
    (status) => {
      setHeaderBarSegments("thr_status", "tasks:test", "scott-tasks", [
        {
          owner: "scott-tasks",
          slot: "task",
          priority: 10,
          glyph: { kind: "task-status", status },
          label: "Task",
        },
      ]);
      const { container } = renderSlot(
        statusBarSlot,
        { threadId: "thr_status", projectId: "proj_1", environment: null },
        { sidebarThreads: { threads: [makeThread({ id: "thr_status", displayTitle: "Task" })] } },
      );
      const icon = container.querySelector(`[data-status-icon="${status}"]`)!;
      expect(icon.getAttribute("class")!.match(/text-\S+/g)).toEqual(["text-muted-foreground"]);
    },
  );
});
