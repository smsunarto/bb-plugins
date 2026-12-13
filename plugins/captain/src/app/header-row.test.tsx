// @vitest-environment jsdom
import {
  getResolvedHeaderBar,
  resetHeaderBarRegistry,
  setHeaderBarSegments,
} from "@bb-plugins/header-bar";
import { CompactViewportOverrideProvider } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { ExperimentalThreadHeaderRowProps } from "@get-bb/plugin-sdk/app";
import type { CaptainIcon } from "../contract/icon.ts";
import { captainContract, type CrewRoster, type CrewRosterMember } from "../contract/rpc.ts";
import type { AdoptData } from "./adopt.tsx";
import { CAPTAIN_OVERVIEW_TAB } from "./banner.tsx";
import { CAPTAIN_SEGMENT_PRIORITY } from "./header-row.tsx";
// The shared strip that draws the published segments, as bb shows it.
import { HeaderStatusBar } from "../../../kitchen-sink/src/app/header-bar/status-bar.tsx";
import { deferred, loadCaptainSlots } from "../../test/app-fixtures.ts";

const { headerRow, adoptAction } = await loadCaptainSlots();

afterEach(() => {
  cleanup();
  localStorage.clear();
  resetHeaderBarRegistry();
});

const CAPTAIN_A = "thr_captain_a";
const CAPTAIN_B = "thr_captain_b";
const CREW_1 = "thr_crew_1";
const CREW_2 = "thr_crew_2";
const UNRELATED = "thr_unrelated";
const TASKS_INSTANCE = "test-scott-tasks";

const member = (overrides: Partial<CrewRosterMember> & { threadId: string }): CrewRosterMember => ({
  title: "BBP-44 · Fix header row",
  role: "Implement",
  task: "BBP-44",
  taskTitle: "Fix header row",
  state: "working",
  updatedAt: 1_000,
  ...overrides,
});

const rosterOf = (
  captainId: string,
  name: string,
  members: CrewRosterMember[],
  icon: CaptainIcon = { kind: "default" },
): CrewRoster => ({ captain: { threadId: captainId, name, icon }, members });

type RenderOptions = {
  captains?: string[];
  crewOf?: Record<string, string | null> | Promise<Record<string, string | null>>;
  rosters?: Record<string, CrewRoster | Error | Promise<CrewRoster>>;
  panelOpen?: boolean;
  compactViewport?: boolean;
  /** Also mount Kitchen Sink's shared strip, which renders the segments. */
  withStrip?: boolean;
};

function renderHeader(threadId: string, options: RenderOptions = {}) {
  const calls: { method: string; input: unknown }[] = [];
  const openTabs: unknown[] = [];
  const captains = options.captains ?? [CAPTAIN_A];
  const crewOfMap = options.crewOf ?? {};
  const rosters = options.rosters ?? {};
  const Base = headerRow.component;
  const Row = options.withStrip
    ? (props: ExperimentalThreadHeaderRowProps) => (
        <>
          <Base {...props} />
          <HeaderStatusBar {...props} />
        </>
      )
    : Base;
  const Wrapped =
    options.compactViewport === undefined
      ? { ...headerRow, component: Row }
      : {
          ...headerRow,
          component: (props: ExperimentalThreadHeaderRowProps) => (
            <CompactViewportOverrideProvider isCompactViewport={options.compactViewport!}>
              <Row {...props} />
            </CompactViewportOverrideProvider>
          ),
        };

  const slot = renderSlot(
    Wrapped as never,
    { threadId, projectId: "proj_plugins", environment: null } as never,
    {
      experimental_rpcContract: captainContract,
      pluginId: "captain",
      experimental_panel: { openTab: (arg: unknown) => (openTabs.push(arg), true) },
      experimental_panelTabs: {
        open: options.panelOpen ?? false,
        selectedKey: options.panelOpen ? "overview" : null,
        tabs: [],
      },
      rpc: {
        captains: (input: unknown) => (
          calls.push({ method: "captains", input }),
          { ids: captains }
        ),
        crewOf: (input: unknown) => {
          calls.push({ method: "crewOf", input });
          if (crewOfMap instanceof Promise) return crewOfMap;
          const { keys = [] } = (input ?? {}) as { keys?: string[] };
          return Object.fromEntries(keys.map((key) => [key, crewOfMap[key] ?? null]));
        },
        crewRoster: (input: unknown) => {
          calls.push({ method: "crewRoster", input });
          const { captainId } = input as { captainId: string };
          const result = rosters[captainId];
          if (result instanceof Error) throw result;
          return result ?? rosterOf(captainId, "Plugins", []);
        },
      },
    },
  );
  return { slot, calls, openTabs };
}

/** A Tasks `threads` menu as scott-tasks publishes it (priority 20). */
function publishTasksThreads(threadId: string) {
  setHeaderBarSegments(threadId, TASKS_INSTANCE, "scott-tasks", [
    {
      owner: "scott-tasks",
      slot: "threads",
      priority: 20,
      testId: "tasks-hb-threads",
      menu: {
        triggerLabel: "2 threads",
        ariaLabel: "Switch between 2 threads on BBP-1",
        heading: "Threads on BBP-1",
        testId: "tasks-hb-threads-trigger",
        items: [{ id: "thr_sibling", label: "Sibling", onSelect: () => {} }],
      },
    },
  ]);
}

function openMenu(trigger: HTMLElement) {
  act(() => {
    fireEvent.pointerDown(trigger, { button: 0, pointerType: "mouse" });
    fireEvent.keyDown(trigger, { key: "Enter" });
  });
}

test("unrelated threads publish zero segments and never call crewRoster", async () => {
  const { calls } = renderHeader(UNRELATED, { crewOf: { [UNRELATED]: null } });
  await waitFor(() => expect(calls.some((call) => call.method === "crewOf")).toBe(true));
  expect(calls.some((call) => call.method === "crewRoster")).toBe(false);
  expect(getResolvedHeaderBar(UNRELATED).isEmpty).toBe(true);
});

test("crew thread publishes lineage + crew menu at priority 10 and navigates cleanly", async () => {
  const { slot } = renderHeader(CREW_1, {
    crewOf: { [CREW_1]: CAPTAIN_A },
    rosters: {
      [CAPTAIN_A]: rosterOf(CAPTAIN_A, "Plugins", [
        member({ threadId: CREW_1, state: "needs-input" }),
        member({ threadId: CREW_2, role: "Review", task: "BBP-45", title: "Review row" }),
      ]),
    },
  });
  await waitFor(() => expect(getResolvedHeaderBar(CREW_1).slots.lineage?.onClick).toBeDefined());
  expect(slot.container.innerHTML).toBe("");
  const resolved = getResolvedHeaderBar(CREW_1);
  expect(resolved.slots.lineage).toMatchObject({
    owner: "captain",
    priority: CAPTAIN_SEGMENT_PRIORITY,
    label: "Plugins",
    tag: "Implement",
  });
  expect(resolved.slots.threads?.menu).toMatchObject({
    triggerLabel: "2 crew",
    glyph: { kind: "dot", tone: "warning" },
  });

  act(() => resolved.slots.lineage?.onClick?.());
  expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({
    method: "toThread",
    threadId: CAPTAIN_A,
  });

  const sibling = resolved.slots.threads?.menu?.items.find((item) => item.id === CREW_2);
  // The state in words beside its dot, not colour alone.
  expect(sibling?.detail).toBe("Review · Working");
  act(() => sibling?.onSelect());
  expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({
    method: "toThread",
    threadId: CREW_2,
  });

  slot.unmount();
  expect(getResolvedHeaderBar(CREW_1).isEmpty).toBe(true);
});

test("captain thread publishes crew dropdown and conditional Overview action", async () => {
  const { openTabs } = renderHeader(CAPTAIN_A, {
    panelOpen: false,
    compactViewport: false,
    rosters: {
      [CAPTAIN_A]: rosterOf(CAPTAIN_A, "Plugins", [
        member({ threadId: CREW_1, title: "Worker A" }),
      ]),
    },
  });
  await waitFor(() => expect(getResolvedHeaderBar(CAPTAIN_A).slots.action).toBeDefined());
  const resolved = getResolvedHeaderBar(CAPTAIN_A);
  expect(resolved.slots.lineage).toBeUndefined();
  expect(resolved.slots.threads?.menu).toMatchObject({
    triggerLabel: "1 crew",
    ariaLabel: "1 crew thread — jump to thread",
  });
  expect(resolved.slots.action?.label).toBe("Overview");
  act(() => resolved.slots.action?.onClick?.());
  expect(openTabs.at(-1)).toMatchObject({ tab: CAPTAIN_OVERVIEW_TAB });
});

test.each([
  { count: 1, trigger: "1 crew" },
  { count: 3, trigger: "3 crew" },
])(
  "the rendered Captain strip opens on the crew control with no Captain label ($count crew)",
  async ({ count, trigger }) => {
    const members = Array.from({ length: count }, (_, index) =>
      member({ threadId: `thr_crew_${index + 1}`, title: `Worker ${index + 1}` }),
    );
    const { slot } = renderHeader(CAPTAIN_A, {
      panelOpen: true,
      compactViewport: false,
      withStrip: true,
      rosters: { [CAPTAIN_A]: rosterOf(CAPTAIN_A, "Plugins", members) },
    });
    const crewTrigger = await waitFor(() => {
      const found = slot.container.querySelector<HTMLElement>(
        '[data-testid="captain-hb-threads-trigger"]',
      );
      expect(found?.textContent).toBe(trigger);
      return found!;
    });
    const strip = slot.container.querySelector<HTMLElement>(
      '[data-testid="thread-header-status-bar"]',
    )!;
    expect(strip.textContent).not.toMatch(/captain/i);
    expect(strip.querySelector('[data-header-bar-slot="lineage"]')).toBeNull();
    expect(strip.firstElementChild?.getAttribute("data-header-bar-slot")).toBe("threads");

    openMenu(crewTrigger);
    const pick = await screen.findByRole("menuitem", { name: new RegExp(`Worker ${count}`) });
    act(() => fireEvent.click(pick));
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({
      method: "toThread",
      threadId: `thr_crew_${count}`,
    });
  },
);

test("captain thread with no crew keeps the note in lineage beside the Tasks threads menu", async () => {
  publishTasksThreads(CAPTAIN_A);
  const { slot } = renderHeader(CAPTAIN_A, {
    panelOpen: false,
    compactViewport: false,
    withStrip: true,
    rosters: { [CAPTAIN_A]: rosterOf(CAPTAIN_A, "Plugins", []) },
  });
  await waitFor(() => expect(getResolvedHeaderBar(CAPTAIN_A).slots.action?.label).toBe("Overview"));
  const resolved = getResolvedHeaderBar(CAPTAIN_A);
  expect(resolved.slots.lineage).toMatchObject({ owner: "captain", label: "No active crew" });
  expect(resolved.slots.lineage?.glyph).toBeUndefined();
  expect(resolved.slots.lineage?.onClick).toBeUndefined();
  expect(resolved.slots.threads?.owner).toBe("scott-tasks");
  expect(resolved.slots.threads?.menu?.triggerLabel).toBe("2 threads");
  const strip = slot.container.querySelector<HTMLElement>(
    '[data-testid="thread-header-status-bar"]',
  )!;
  expect(strip.textContent).not.toMatch(/captain/i);
  expect(strip.querySelector('[data-testid="tasks-hb-threads-trigger"]')?.textContent).toBe(
    "2 threads",
  );
  setHeaderBarSegments(CAPTAIN_A, TASKS_INSTANCE, "scott-tasks", []);
});

test("empty crew retains its row without duplicating Overview when the desktop panel is open", async () => {
  const { calls } = renderHeader(CAPTAIN_A, {
    panelOpen: true,
    compactViewport: false,
    rosters: { [CAPTAIN_A]: rosterOf(CAPTAIN_A, "Plugins", []) },
  });
  await waitFor(() => expect(calls.some((call) => call.method === "crewRoster")).toBe(true));
  await waitFor(() =>
    expect(getResolvedHeaderBar(CAPTAIN_A).slots.lineage?.label).toBe("No active crew"),
  );
  expect(getResolvedHeaderBar(CAPTAIN_A).slots.action).toBeUndefined();
});

test("degraded crewRoster error retains back-to-captain lineage and Retry action", async () => {
  const { calls } = renderHeader(CREW_1, {
    crewOf: { [CREW_1]: CAPTAIN_A },
    rosters: { [CAPTAIN_A]: new Error("Tasks unavailable") },
  });
  await waitFor(() => expect(getResolvedHeaderBar(CREW_1).slots.action?.label).toBe("Retry"));
  const resolved = getResolvedHeaderBar(CREW_1);
  expect(resolved.slots.lineage?.label).toBe("Captain");
  const before = calls.filter((call) => call.method === "crewRoster").length;
  act(() => resolved.slots.action?.onClick?.());
  await waitFor(() =>
    expect(calls.filter((call) => call.method === "crewRoster").length).toBeGreaterThan(before),
  );
});

test("split panes keep Captain A and Captain B segments isolated", async () => {
  const captains = [CAPTAIN_A, CAPTAIN_B];
  renderHeader(CAPTAIN_A, {
    captains,
    rosters: { [CAPTAIN_A]: rosterOf(CAPTAIN_A, "Alpha", [member({ threadId: CREW_1 })]) },
  });
  renderHeader(CAPTAIN_B, {
    captains,
    rosters: {
      [CAPTAIN_B]: rosterOf(CAPTAIN_B, "Beta", [
        member({ threadId: CREW_1 }),
        member({ threadId: CREW_2 }),
      ]),
    },
  });
  await waitFor(() => {
    expect(getResolvedHeaderBar(CAPTAIN_A).slots.threads?.menu?.triggerLabel).toBe("1 crew");
    expect(getResolvedHeaderBar(CAPTAIN_B).slots.threads?.menu?.triggerLabel).toBe("2 crew");
  });
});

test.each([CAPTAIN_A, CREW_1])(
  "reserves a muted row for %s until its roster settles",
  async (threadId) => {
    const roster = deferred<CrewRoster>();
    renderHeader(threadId, {
      withStrip: true,
      crewOf: { [CREW_1]: CAPTAIN_A },
      rosters: { [CAPTAIN_A]: roster.promise },
    });
    await screen.findByText("Loading crew…");
    expect(getResolvedHeaderBar(threadId).slots.lineage).toMatchObject({ tone: "muted" });
    roster.resolve(rosterOf(CAPTAIN_A, "Plugins", [member({ threadId: CREW_1 })]));
    await waitFor(() => expect(screen.queryByText("Loading crew…")).toBeNull());
    expect(getResolvedHeaderBar(threadId).isEmpty).toBe(false);
  },
);

async function visitCrew() {
  const { slot } = renderHeader(CREW_1, { crewOf: { [CREW_1]: CAPTAIN_A } });
  await waitFor(() => expect(getResolvedHeaderBar(CREW_1).slots.lineage?.label).toBe("Plugins"));
  slot.unmount();
}

test("reopens with a placeholder only until membership loss is known", async () => {
  await visitCrew();
  const membership = deferred<Record<string, string | null>>();
  const { slot, calls } = renderHeader(CREW_1, { crewOf: membership.promise });
  expect(getResolvedHeaderBar(CREW_1).slots.lineage?.label).toBe("Loading crew…");
  await waitFor(() => expect(calls.some((call) => call.method === "crewOf")).toBe(true));
  membership.resolve({ [CREW_1]: null });
  await waitFor(() => expect(getResolvedHeaderBar(CREW_1).isEmpty).toBe(true));
  expect(calls.some((call) => call.method === "crewRoster")).toBe(false);
  slot.unmount();

  renderHeader(CREW_1, { crewOf: deferred<Record<string, string | null>>().promise });
  expect(getResolvedHeaderBar(CREW_1).isEmpty).toBe(true);
});

test.each(["crew removed", "Captain archived"])(
  "no flash on reopen after the sidebar learns %s",
  async (reason) => {
    await visitCrew();
    const input = { threadIds: [CREW_1], experimental_threads: [] };
    function Sidebar() {
      const data = adoptAction.useData!(input) as AdoptData | null;
      return data && (!data.captains.has(CAPTAIN_A) || data.crewOf[CREW_1] === null) ? (
        <span>Membership checked</span>
      ) : null;
    }
    const sidebar = renderSlot({ ...headerRow, component: Sidebar } as never, {} as never, {
      experimental_rpcContract: captainContract,
      pluginId: "captain",
      rpc: {
        captains: () => ({ ids: [reason === "crew removed" ? CAPTAIN_A : CAPTAIN_B] }),
        crewOf: () =>
          reason === "crew removed"
            ? { [CREW_1]: null }
            : deferred<Record<string, string | null>>().promise,
      },
    });
    await screen.findByText("Membership checked");
    sidebar.unmount();
    renderHeader(CREW_1, { crewOf: deferred<Record<string, string | null>>().promise });
    expect(getResolvedHeaderBar(CREW_1).isEmpty).toBe(true);
  },
);

test("drops the previous Captain's hint without waiting for crewOf", async () => {
  await visitCrew();
  const { calls, slot } = renderHeader(CREW_1, {
    captains: [CAPTAIN_B],
    crewOf: deferred<Record<string, string | null>>().promise,
  });
  await waitFor(() => expect(calls.some((call) => call.method === "crewOf")).toBe(true));
  expect(getResolvedHeaderBar(CREW_1).isEmpty).toBe(true);
  slot.unmount();
  renderHeader(CREW_1);
  expect(getResolvedHeaderBar(CREW_1).isEmpty).toBe(true);
});
