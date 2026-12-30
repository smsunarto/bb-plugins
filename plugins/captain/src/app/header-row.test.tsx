// @vitest-environment jsdom
import {
  getResolvedHeaderBar,
  type HeaderBarGlyph,
  resetHeaderBarRegistry,
  setHeaderBarSegments,
} from "@bb-plugins/header-bar";
import { CompactViewportOverrideProvider } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test } from "vite-plus/test";
import type { ExperimentalThreadHeaderRowProps } from "@get-bb/plugin-sdk/app";
import type { CrewRoster, CrewRosterMember, CrewState } from "../contract/rpc.ts";
import type { AdoptData } from "./adopt.tsx";
import { OVERVIEW_TAB } from "./overview-default.ts";
import { CAPTAIN_SEGMENT_PRIORITY } from "./header-row.tsx";
// The shared strip that draws the published segments, as bb shows it.
import { HeaderStatusBar } from "../../../kitchen-sink/src/app/header-bar/status-bar.tsx";
import * as A from "../../test/app-fixtures.ts";

const U = A.ui;
const { headerRow, adoptAction } = await A.loadCaptainSlots();
afterEach(() => (cleanup(), localStorage.clear(), resetHeaderBarRegistry()));

const [CAPTAIN_A, CAPTAIN_B, CREW_1, CREW_2, UNRELATED, TASKS_INSTANCE] = [
  "thr_captain_a",
  "thr_captain_b",
  "thr_crew_1",
  "thr_crew_2",
  "thr_unrelated",
  "test-scott-tasks",
];
const member = (threadId: string, o?: Partial<CrewRosterMember>): CrewRosterMember => ({
  threadId,
  title: "BBP-44 · Fix header row",
  role: "Implement",
  task: "BBP-44",
  taskTitle: "Fix header row",
  state: "working",
  updatedAt: 1_000,
  ...o,
});
const rosterOf = (threadId: string, name: string, members: CrewRosterMember[]): CrewRoster => ({
  captain: { threadId, name },
  members,
});
const bar = getResolvedHeaderBar;
const pendingCrewOf = () => A.deferred<Record<string, string | null>>().promise;
const navOf = (slot: ReturnType<typeof renderHeader>["slot"]) =>
  slot.inspection.navigateCalls.at(-1);

function renderHeader(
  threadId: string,
  opts: {
    captains?: string[];
    crewOf?: Record<string, string | null> | Promise<Record<string, string | null>>;
    rosters?: Record<string, CrewRoster | Error | Promise<CrewRoster>>;
    panelOpen?: boolean;
    compactViewport?: boolean;
    /** Also mount Kitchen Sink's shared strip, which renders the segments. */
    withStrip?: boolean;
  } = {},
) {
  const { captains = [CAPTAIN_A], crewOf: crewOfMap = {}, rosters = {} } = opts;
  const Base = headerRow.component;
  const component = (props: ExperimentalThreadHeaderRowProps) => {
    const body = opts.withStrip ? (
      <>
        <Base {...props} />
        <HeaderStatusBar {...props} />
      </>
    ) : (
      <Base {...props} />
    );
    return opts.compactViewport === undefined ? (
      body
    ) : (
      <CompactViewportOverrideProvider isCompactViewport={opts.compactViewport}>
        {body}
      </CompactViewportOverrideProvider>
    );
  };
  const slot = A.renderCaptainSlot(
    { ...headerRow, component },
    { threadId, projectId: "proj_plugins", environment: null },
    {
      pluginId: "captain",
      experimental_panel: { openTab: () => true },
      experimental_panelTabs: {
        open: opts.panelOpen ?? false,
        selectedKey: opts.panelOpen ? "overview" : null,
        tabs: [],
      },
      rpc: {
        captains: () => ({ ids: captains }),
        crewOf: (input: unknown) =>
          crewOfMap instanceof Promise
            ? crewOfMap
            : Object.fromEntries(
                (((input ?? {}) as { keys?: string[] }).keys ?? []).map((k) => [
                  k,
                  crewOfMap[k] ?? null,
                ]),
              ),
        crewRoster: ({ captainId }: { captainId: string }) => {
          const r = rosters[captainId];
          if (r instanceof Error) throw r;
          return r ?? rosterOf(captainId, "Plugins", []);
        },
      },
    },
  );
  return {
    slot,
    hasCall: (m: string) => U.inputsOf(slot, m).length > 0,
    callCount: (m: string) => U.inputsOf(slot, m).length,
  };
}

/** A Tasks `threads` menu as scott-tasks publishes it (priority 20). */
const publishTasksThreads = (threadId: string) =>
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

const stripOf = (slot: ReturnType<typeof renderHeader>["slot"]) =>
  slot.container.querySelector<HTMLElement>('[data-testid="thread-header-status-bar"]')!;

test("unrelated threads publish zero segments and never call crewRoster", async () => {
  const { hasCall } = renderHeader(UNRELATED, { crewOf: { [UNRELATED]: null } });
  await waitFor(() => expect(hasCall("crewOf")).toBe(true));
  expect(hasCall("crewRoster")).toBe(false);
  expect(bar(UNRELATED).isEmpty).toBe(true);
});

test("crew thread publishes lineage + crew menu at priority 10 and navigates cleanly", async () => {
  const { slot } = renderHeader(CREW_1, {
    crewOf: { [CREW_1]: CAPTAIN_A },
    rosters: {
      [CAPTAIN_A]: rosterOf(CAPTAIN_A, "Plugins", [
        member(CREW_1, { state: "needs-input" }),
        member(CREW_2, { role: "Review", task: "BBP-45", title: "Review row" }),
      ]),
    },
  });
  await waitFor(() => expect(bar(CREW_1).slots.lineage?.onClick).toBeDefined());
  expect(slot.container.innerHTML).toBe("");
  const resolved = bar(CREW_1);
  expect(resolved.slots.lineage).toMatchObject({
    owner: "captain",
    priority: CAPTAIN_SEGMENT_PRIORITY,
    prefixIcon: "ArrowLeft",
    label: "Plugins",
    tag: "Implement",
  });
  expect(resolved.slots.lineage?.glyph).toBeUndefined();
  expect(resolved.slots.threads?.menu).toMatchObject({
    triggerLabel: "2 crew",
    glyph: { kind: "dot", tone: "warning" },
  });

  act(() => resolved.slots.lineage?.onClick?.());
  expect(navOf(slot)).toMatchObject({ method: "toThread", threadId: CAPTAIN_A });

  const sibling = resolved.slots.threads?.menu?.items.find((i) => i.id === CREW_2);
  // The state in words beside its dot, not colour alone.
  expect(sibling?.detail).toBe("Review · Working");
  // In a crew thread's own pane a plain pick takes that pane, so the Captain beside it stays.
  act(() => sibling?.onSelect());
  expect(navOf(slot)).toMatchObject({ method: "toThread", threadId: CREW_2 });
  expect(navOf(slot)).not.toHaveProperty("options.split");
  act(() => sibling?.onSelect({ split: true }));
  expect(navOf(slot)).toMatchObject({ threadId: CREW_2, options: { split: true } });

  slot.unmount();
  expect(bar(CREW_1).isEmpty).toBe(true);
});

test("the crew menu's dots have the colours of the tasks' own rows", async () => {
  const dots: Record<CrewState, HeaderBarGlyph> = {
    "needs-input": { kind: "dot", tone: "warning" },
    errored: { kind: "dot", tone: "destructive" },
    working: { kind: "dot", tone: "default", pulse: true },
    stopped: { kind: "dot", tone: "muted" },
    idle: { kind: "dot", tone: "muted" },
  };
  const states = Object.keys(dots) as CrewState[];
  renderHeader(CAPTAIN_A, {
    rosters: {
      [CAPTAIN_A]: rosterOf(
        CAPTAIN_A,
        "Plugins",
        states.map((state) => member(`thr_${state}`, { state })),
      ),
    },
  });
  await waitFor(() => expect(bar(CAPTAIN_A).slots.threads).toBeDefined());
  const { items } = bar(CAPTAIN_A).slots.threads!.menu!;
  expect(items.map(({ glyph }) => glyph)).toEqual(Object.values(dots));
});

test.each([
  ["needs-input", { kind: "dot", tone: "warning" }, "warning"],
  ["errored", { kind: "dot", tone: "destructive" }, "destructive"],
  ["working", { kind: "dot", tone: "default", pulse: true }, "muted"],
  ["stopped", { kind: "dot", tone: "muted" }, "muted"],
  ["idle", { kind: "dot", tone: "muted" }, "muted"],
] as const)("the crew menu's own button shows its worst crew: %s", async (state, glyph, tone) => {
  const members = [member(CREW_1, { state: "idle" }), member(CREW_2, { state })];
  renderHeader(CAPTAIN_A, { rosters: { [CAPTAIN_A]: rosterOf(CAPTAIN_A, "Plugins", members) } });
  await waitFor(() => expect(bar(CAPTAIN_A).slots.threads).toBeDefined());
  const { menu } = bar(CAPTAIN_A).slots.threads!;
  expect({ glyph: menu!.glyph, tone: menu!.tone }).toEqual({ glyph, tone });
});

test("the rendered Back link is the arrow and a long name on one line, with no second icon", async () => {
  const name = "Game studio production Captain for every studio repo and the shared runners";
  const { slot } = renderHeader(CREW_1, {
    withStrip: true,
    crewOf: { [CREW_1]: CAPTAIN_A },
    rosters: { [CAPTAIN_A]: rosterOf(CAPTAIN_A, name, [member(CREW_1)]) },
  });
  const link = await screen.findByRole("button", { name: `Back to ${name}` });
  expect(
    [...link.querySelectorAll("[data-icon], img, svg")].map((el) => U.attr(el, "data-icon")),
  ).toEqual(["ArrowLeft"]);
  const [arrow, label, role] = [...link.children];
  expect(arrow?.matches("[data-icon=ArrowLeft]")).toBe(true);
  expect([label?.textContent, role?.textContent, link.children.length]).toEqual([
    name,
    "Implement",
    3,
  ]);
  // The link and its name shrink, so the name ends in an ellipsis instead of a second line.
  expect(label?.className.split(" ")).toEqual(expect.arrayContaining(["min-w-0", "truncate"]));
  expect(link.className.split(" ")).toEqual(expect.arrayContaining(["min-w-0", "shrink"]));
  slot.unmount();
});

test("captain thread publishes crew dropdown and conditional Overview action", async () => {
  const { slot } = renderHeader(CAPTAIN_A, {
    panelOpen: false,
    compactViewport: false,
    rosters: {
      [CAPTAIN_A]: rosterOf(CAPTAIN_A, "Plugins", [member(CREW_1, { title: "Worker A" })]),
    },
  });
  await waitFor(() => expect(bar(CAPTAIN_A).slots.action).toBeDefined());
  const resolved = bar(CAPTAIN_A);
  expect(resolved.slots.lineage).toBeUndefined();
  expect(resolved.slots.threads?.menu).toMatchObject({
    triggerLabel: "1 crew",
    ariaLabel: "1 crew thread — jump to thread",
  });
  expect(resolved.slots.action?.label).toBe("Overview");
  act(() => resolved.slots.action?.onClick?.());
  expect(slot.inspection.experimental_panelCalls.at(-1)).toMatchObject({
    method: "openTab",
    options: { tab: OVERVIEW_TAB },
  });
});

test.each([
  [1, "1 crew"],
  [3, "3 crew"],
] as const)(
  "the rendered Captain strip opens on the crew control with no Captain label (%d crew)",
  async (count, trigger) => {
    const members = Array.from({ length: count }, (_, i) =>
      member(`thr_crew_${i + 1}`, { title: `Worker ${i + 1}` }),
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
    const strip = stripOf(slot);
    U.noText(strip, /captain/i);
    expect(strip.querySelector('[data-header-bar-slot="lineage"]')).toBeNull();
    expect(U.attr(strip.firstElementChild, "data-header-bar-slot")).toBe("threads");

    act(() => U.openTrigger(crewTrigger));
    fireEvent.click(await screen.findByRole("menuitem", { name: new RegExp(`Worker ${count}`) }));
    // A plain pick opens beside the Captain, whose half-typed message stays on screen.
    expect(navOf(slot)).toEqual({
      method: "toThread",
      threadId: `thr_crew_${count}`,
      options: { split: true },
    });
  },
);

test.each([
  ["captain thread with no crew keeps the note in lineage beside the Tasks threads menu", false],
  ["empty crew retains its row without duplicating Overview when the desktop panel is open", true],
] as const)("%s", async (_name, panelOpen) => {
  if (!panelOpen) publishTasksThreads(CAPTAIN_A);
  const { slot, hasCall } = renderHeader(CAPTAIN_A, {
    panelOpen,
    compactViewport: false,
    withStrip: !panelOpen,
    rosters: { [CAPTAIN_A]: rosterOf(CAPTAIN_A, "Plugins", []) },
  });
  await waitFor(() => expect(hasCall("crewRoster")).toBe(true));
  await waitFor(() => expect(bar(CAPTAIN_A).slots.lineage?.label).toBe("No active crew"));
  const resolved = bar(CAPTAIN_A);
  if (panelOpen) {
    expect(resolved.slots.action).toBeUndefined();
    return;
  }
  expect(resolved.slots.action?.label).toBe("Overview");
  expect(resolved.slots.lineage).toMatchObject({ owner: "captain", label: "No active crew" });
  expect(resolved.slots.lineage?.glyph).toBeUndefined();
  expect(resolved.slots.lineage?.onClick).toBeUndefined();
  expect(resolved.slots.threads?.owner).toBe("scott-tasks");
  expect(resolved.slots.threads?.menu?.triggerLabel).toBe("2 threads");
  const strip = stripOf(slot);
  U.noText(strip, /captain/i);
  expect(strip.querySelector('[data-testid="tasks-hb-threads-trigger"]')?.textContent).toBe(
    "2 threads",
  );
  setHeaderBarSegments(CAPTAIN_A, TASKS_INSTANCE, "scott-tasks", []);
});

test("degraded crewRoster error retains back-to-captain lineage and Retry action", async () => {
  const { callCount } = renderHeader(CREW_1, {
    crewOf: { [CREW_1]: CAPTAIN_A },
    rosters: { [CAPTAIN_A]: new Error("Tasks unavailable") },
  });
  await waitFor(() => expect(bar(CREW_1).slots.action?.label).toBe("Retry"));
  const resolved = bar(CREW_1);
  expect(resolved.slots.lineage).toMatchObject({ prefixIcon: "ArrowLeft", label: "Captain" });
  expect(resolved.slots.lineage?.glyph).toBeUndefined();
  const before = callCount("crewRoster");
  act(() => resolved.slots.action?.onClick?.());
  await waitFor(() => expect(callCount("crewRoster")).toBeGreaterThan(before));
});

test("split panes keep Captain A and Captain B segments isolated", async () => {
  const captains = [CAPTAIN_A, CAPTAIN_B];
  renderHeader(CAPTAIN_A, {
    captains,
    rosters: { [CAPTAIN_A]: rosterOf(CAPTAIN_A, "Alpha", [member(CREW_1)]) },
  });
  renderHeader(CAPTAIN_B, {
    captains,
    rosters: { [CAPTAIN_B]: rosterOf(CAPTAIN_B, "Beta", [member(CREW_1), member(CREW_2)]) },
  });
  await waitFor(() => {
    expect(bar(CAPTAIN_A).slots.threads?.menu?.triggerLabel).toBe("1 crew");
    expect(bar(CAPTAIN_B).slots.threads?.menu?.triggerLabel).toBe("2 crew");
  });
});

test.each([CAPTAIN_A, CREW_1])(
  "reserves a muted row for %s until its roster settles",
  async (threadId) => {
    const roster = A.deferred<CrewRoster>();
    renderHeader(threadId, {
      withStrip: true,
      crewOf: { [CREW_1]: CAPTAIN_A },
      rosters: { [CAPTAIN_A]: roster.promise },
    });
    await screen.findByText("Loading crew…");
    expect(bar(threadId).slots.lineage).toMatchObject({ tone: "muted" });
    roster.resolve(rosterOf(CAPTAIN_A, "Plugins", [member(CREW_1)]));
    await waitFor(() => expect(screen.queryByText("Loading crew…")).toBeNull());
    expect(bar(threadId).isEmpty).toBe(false);
  },
);

async function visitCrew() {
  const { slot } = renderHeader(CREW_1, { crewOf: { [CREW_1]: CAPTAIN_A } });
  await waitFor(() => expect(bar(CREW_1).slots.lineage?.label).toBe("Plugins"));
  slot.unmount();
}

test("reopens with a placeholder only until membership loss or Captain archive is known", async () => {
  await visitCrew();
  const membership = A.deferred<Record<string, string | null>>();
  const { slot, hasCall } = renderHeader(CREW_1, { crewOf: membership.promise });
  expect(bar(CREW_1).slots.lineage?.label).toBe("Loading crew…");
  await waitFor(() => expect(hasCall("crewOf")).toBe(true));
  membership.resolve({ [CREW_1]: null });
  await waitFor(() => expect(bar(CREW_1).isEmpty).toBe(true));
  expect(hasCall("crewRoster")).toBe(false);
  slot.unmount();

  renderHeader(CREW_1, { crewOf: pendingCrewOf() });
  expect(bar(CREW_1).isEmpty).toBe(true);
  cleanup();

  // Drops the previous Captain's hint without waiting for crewOf when Captain is gone.
  await visitCrew();
  const dropped = renderHeader(CREW_1, { captains: [CAPTAIN_B], crewOf: pendingCrewOf() });
  await waitFor(() => expect(dropped.hasCall("crewOf")).toBe(true));
  expect(bar(CREW_1).isEmpty).toBe(true);
  dropped.slot.unmount();
  renderHeader(CREW_1);
  expect(bar(CREW_1).isEmpty).toBe(true);
});

test.each(["crew removed", "Captain archived"])(
  "no flash on reopen after the sidebar learns %s",
  async (reason) => {
    await visitCrew();
    const input = { threadIds: [CREW_1], experimental_threads: [] };
    function Sidebar() {
      const d = adoptAction.useData!(input) as AdoptData | null;
      return d && (!d.captains.has(CAPTAIN_A) || d.crewOf[CREW_1] === null) ? (
        <span>Membership checked</span>
      ) : null;
    }
    const sidebar = A.renderCaptainSlot(
      { ...headerRow, component: Sidebar },
      {},
      {
        pluginId: "captain",
        rpc: {
          captains: () => ({ ids: [reason === "crew removed" ? CAPTAIN_A : CAPTAIN_B] }),
          crewOf: () => (reason === "crew removed" ? { [CREW_1]: null } : pendingCrewOf()),
        },
      },
    );
    await screen.findByText("Membership checked");
    sidebar.unmount();
    renderHeader(CREW_1, { crewOf: pendingCrewOf() });
    expect(bar(CREW_1).isEmpty).toBe(true);
  },
);
