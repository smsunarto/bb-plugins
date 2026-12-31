// @vitest-environment jsdom
/**
 * The one-line rule (BBP-286): on a touch phone, 390px or 320px wide, every title, header,
 * label, row name, status, button label and chip in Captain's UI stays on one
 * line and truncates; only paragraph text, marked `data-captain-prose`, wraps.
 *
 * jsdom has no layout, so this renders each real surface with long fixture
 * text, compiles Tailwind v4 for the classes it uses, loads the markup with
 * the UI kit's `controls.css` into a touch Chromium, and runs `onelineProbe`
 * over it. Each surface also names labels its fixture must actually clip, so
 * the check cannot pass vacuously, and every clipped label must keep its whole
 * text in a tooltip, an accessible name or a marked disclosure.
 *
 * The rest of the file measures the banner's own layout in the same browser: rows whose
 * lanes line up, answers that stay in view, and images that leave them room.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, fireEvent, waitFor } from "@testing-library/react";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vite-plus/test";
import { onelineProbeScript, type OnelineReport } from "../../test/oneline-probe.ts";
import type { AskItem } from "../contract/queue.ts";
import { captainContract, type AdoptOptions, type CaptainTaskItem } from "../contract/rpc.ts";
import { toShipPreview, type ShipReviewResult, type ShipSummary } from "../contract/ship.ts";
import * as A from "../../test/app-fixtures.ts";
import { compileCss, CONTROLS_CSS, ROOT, TOUCH_TYPE } from "../../test/browser-css.ts";
import * as F from "../../test/oneline-fixtures.ts";
import { openAdopt } from "./adopt.tsx";
import { revealSnoozed } from "./snooze.tsx";

/** A task key long enough that it must clip on a phone. */
const LONG_TASK_KEY = "GAMESTUDIOPRODUCTIONMONOREPOFOUNDATIONSAUTHBRIDGE-13700";
const SHIP_NO_KEY = "Approve deployment of the Convex P0 foundations and auth bridge to production";
/** An option from before options were capped at 12 columns. */
const LEGACY_OPTION = "Use the shared Redis cache on every build runner";
/** An older option with no explanation, so its button holds only the name. */
const LEGACY_PLAIN = "Skip the shared cache until the runners move to the new pool";

// The phone branch: bb's phone breakpoints and a coarse pointer.
const PHONE_WIDTH = 390;
let windowWidth = PHONE_WIDTH;
A.mockMatchMedia((query) =>
  query.split(",").some((part) =>
    [...part.matchAll(/\(([^)]+)\)/gu)].every(([, f]) => {
      const [name, val] = f!.split(":").map((s) => s.trim());
      if (name === "pointer" || name === "any-pointer") return val === "coarse";
      if (name === "hover" || name === "any-hover") return val === "none";
      if (name === "max-width") return windowWidth <= Number.parseFloat(val!);
      return name === "min-width" && windowWidth >= Number.parseFloat(val!);
    }),
  ),
);

const U = A.ui;
const {
  app,
  banner,
  overview: tab,
  crewModels,
  adoptOverlay: overlay,
} = await A.loadCaptainSlots();

/** scripts/phone-layout.ts, typed here: it is a Bun script, which this package's types leave out. */
type PhoneLayoutIssue = { kind: string; element: string; detail: string };
const { phoneLayoutScript, uniqueIssues } = await vi.importActual<{
  phoneLayoutScript: (rootSelector: string) => string;
  uniqueIssues: (issues: PhoneLayoutIssue[]) => PhoneLayoutIssue[];
}>("../../../../scripts/phone-layout.ts");

const sdk = {
  pluginId: "captain",
  composer: {
    scope: {
      kind: "thread" as const,
      threadId: F.CAPTAIN,
      projectId: "proj_home",
      environmentId: null,
    },
  },
  context: { projectId: "proj_home", threadId: F.CAPTAIN },
  experimental_panel: { openTab: () => true, selectTab: () => true },
  experimental_panelTabs: { open: true, selectedKey: "overview", tabs: [] },
  openUrl: () => true,
  openFilePreview: () => true,
  openFileExternally: () => true,
  canOpenFileExternally: () => true,
};

type Slot = ReturnType<typeof A.renderCaptainSlot>;
type Queue = Parameters<typeof F.rpcFor>[0];
type Overrides = Parameters<typeof F.rpcFor>[1];
type Surface = {
  name: string;
  /** The surface's width on a 390px phone, in CSS px. */
  width: number;
  html: () => Promise<string>;
  /** Text of labels the fixture must clip: each proves the rule is checked here. */
  clips: string[];
  /** A cut label its tooltip says in other words: how it starts, and what the tooltip must hold. */
  reworded?: [label: string, tooltip: string];
};

/** Settle every pending read, then the markup of the page, portals included. */
async function capture(slot: Slot, ready: (slot: Slot) => Promise<unknown>): Promise<string> {
  await ready(slot);
  await act(() => U.settle(50));
  const html = document.body.innerHTML;
  slot.unmount();
  // The next capture must not open what this one left open.
  A.cleanupBannerTest();
  return html;
}

const renderIn = (
  comp: unknown,
  props: Record<string, unknown>,
  rpc: Record<string, unknown>,
): Slot => A.renderCaptainSlot(comp, props, { ...sdk, rpc: rpc as never });
const renderBanner = (queue: Queue, ov?: Overrides) => renderIn(banner, {}, F.rpcFor(queue, ov));
const renderOverview = (queue: Queue, ov?: Overrides) =>
  renderIn(tab, { threadId: F.CAPTAIN, environment: null }, F.rpcFor(queue, ov));

/** Wait until the page's text shows `text`, however the surface splits it across elements. */
const shows = (text: string | RegExp) =>
  waitFor(
    () =>
      expect(document.body.textContent).toMatch(
        typeof text === "string" ? text.slice(0, 40) : text,
      ),
    { timeout: 5_000 },
  );

// The banner and the composer sit 16px in from each edge; the panel tab and
// a phone dialog take the whole width.
const BANNER = PHONE_WIDTH - 32;
const PANEL = PHONE_WIDTH;
const { ASK, NOTE, TASK_TITLE, ROUTINES, PRESETS, STEPS, decision, ship, health } = F;
const LONG_BRANCH = "release/2026-12-captain-banner-images-inline-in-the-text-and-flat-ship";
const LONG_SHIP: ShipSummary = A.makeShipSummary({
  targetBranch: LONG_BRANCH,
  pr: { ...A.makeShipSummary().pr!, number: 1_234_567 },
  files: Array.from({ length: 128 }, (_, i) => A.fileChange(`src/f${i}.ts`, 1, 1)),
  totalAdditions: 12_953,
  totalDeletions: 10_078,
});
const LONG_DIRECT: ShipSummary = { ...LONG_SHIP, path: "direct", pr: null };
/** Options with what each means, and one older without. */
const EXPLAINED = {
  options: [LEGACY_OPTION, "SQLite local", LEGACY_PLAIN],
  optionDetails: [
    "One cache every runner shares, so a dependency downloads once",
    "Each runner keeps its own cache on disk",
    null,
  ],
};
const UPDATES = [
  F.note("n1", "answer"),
  F.note("n2", "result", { task: LONG_TASK_KEY, messageSeq: null }),
  F.note("n4", "result", { task: null, seenAt: F.NOW }),
];

type Step = (slot: Slot) => unknown;
/** Opens a row. A question on its own is open already. */
const open =
  (key: string): Step =>
  async () => {
    await waitFor(() => U.row(key));
    if (U.openKey() !== key) U.toggleRow(key);
    await waitFor(() => expect(U.openKey()).toBe(key));
  };
/** Opens an answer or a result, which is on its own list. */
const openUpdate =
  (key: string): Step =>
  async (slot) => {
    await slot.findByRole("tab", { name: /^Updates/u });
    U.pickTab(slot, /^Updates/u);
    await open(key)(slot);
  };

/** Leaves a phone's list at the rows it shows by itself. */
const few: Step = () => {};
/**
 * A banner surface with all of its rows. `then` brings it to the state to measure, `text` is
 * something that state shows, and `clips` are the labels too long for a phone.
 */
const bSurf = (
  label: string,
  queue: Queue,
  text: string | RegExp,
  clips: string[],
  then?: Step,
  ov?: Overrides,
): Surface => ({
  name: `banner: ${label}`,
  width: BANNER,
  clips,
  html: () =>
    capture(renderBanner(queue, ov), async (s) => {
      await then?.(s);
      await shows(text);
      if (then !== few) U.showAll();
    }),
});
type Ask = NonNullable<Queue["asks"]>[number];
/** One question, open. */
const askSurf = (label: string, item: Ask, ...extra: string[]) =>
  bSurf(label, { asks: [item] }, ASK, [ASK, ...extra], open(item.key));
const crewSurf = (
  label: string,
  item: NonNullable<Queue["crew"]>[number],
  text: RegExp,
  ...clips: string[]
) => bSurf(label, { crew: [item] }, text, clips, open(item.key));
const stepSurf = (label: string, at: number, ...extra: string[]) =>
  bSurf(
    `guided steps, ${label}`,
    {
      asks: [
        {
          ...F.steps,
          stepProgress: {
            at,
            outcomes: STEPS.map((_, index) => (index < at ? { kind: "done" as const } : null)),
          },
        },
      ],
    },
    STEPS[at]!.title,
    [...STEPS.map((step) => step.title), ...extra],
    open(F.steps.key),
  );
/** A ship question, open, and what its live review says. */
const shipSurf = (
  label: string,
  item: AskItem,
  text: string | RegExp,
  clips: string[],
  review?: Partial<ShipReviewResult>,
) =>
  bSurf(
    `ship ask, ${label}`,
    { asks: [item] },
    text,
    clips,
    open(item.key),
    review && {
      shipReview: () => ({
        summary: null,
        liveHead: "matched",
        unavailableReason: null,
        ...review,
      }),
    },
  );
const ovSurf = (
  label: string,
  queue: Queue,
  clips: string[],
  ready: (s: Slot) => Promise<unknown>,
  ov?: Overrides,
  before?: () => void,
): Surface => ({
  name: `Overview tab: ${label}`,
  width: PANEL,
  clips,
  html: () => (before?.(), capture(renderOverview(queue, ov), ready)),
});

const clickRoutineAction = async (slot: Slot, buttonName: string) => {
  // The row stays open from the surface before: Routines keeps its state per Captain.
  await slot.findByText(ROUTINES[0]!.name);
  if (U.queryBtn(slot, buttonName) === null) fireEvent.click(slot.getByText(ROUTINES[0]!.name));
  await U.clickFound(slot, buttonName);
};

const RUNG_DEFAULTS = [
  { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "xhigh" },
  {
    providerId: "acp-antigravity-enterprise-preview",
    model: "gemini-4-neon-pro-max-preview-2026-11",
    reasoningLevel: "high",
  },
];

const ADOPT_OPTS: AdoptOptions = {
  thread: {
    id: "thr_side",
    title: "Fix the sidebar flicker when a thread moves between projects on phones",
    projectId: "proj_plugins",
  },
  captains: [
    {
      id: F.CAPTAIN,
      name: "Game studio production Captain for every studio repo",
      repos: [
        { key: "GAMESTUDIO", name: "game-studio-production-monorepo", bbProjectId: "proj_a" },
      ],
      tasks: [{ key: F.KEY, title: TASK_TITLE, status: "todo", held: [] }],
      blockers: [],
    },
  ],
  roles: [
    { value: "implement", label: "Implement" },
    { value: "review", label: "Review" },
  ],
  tasksError: null,
  current: null,
};

const grouped = {
  asks: [
    { ...decision, task: LONG_TASK_KEY },
    { ...decision, id: "a789", key: "ask:a789", task: LONG_TASK_KEY, text: "Second decision" },
  ],
  notes: [
    {
      ...F.note("n22", "result"),
      task: LONG_TASK_KEY,
      messageSeq: 42,
      captainProjectId: "proj_plugins",
      detail: "The review passed. See the report for the complete result.",
    },
  ],
};
/** A blocker shares its question's row; an answer or a result is on a list of its own. */
const withBlocker = { ...grouped, notes: [{ ...grouped.notes[0]!, noteKind: "blocker" as const }] };
const expandNotes = async () => {
  await shows(/related note/u);
  const disclosure = document.querySelector("details")!;
  disclosure.open = true;
  await waitFor(() => expect(disclosure.querySelector("[data-captain-answer-row]")).not.toBeNull());
};
test.each([
  { surface: "Overview", state: "pending" },
  { surface: "Overview", state: "failed" },
  // The banner's first paint waits for every read, so it has nothing to show while one is pending.
  { surface: "Banner", state: "failed" },
])("asks and notes render in $surface with crew $state", async ({ surface, state }) => {
  const banner = surface === "Banner";
  const render = banner ? renderBanner : renderOverview;
  await capture(
    render(banner ? withBlocker : grouped, {
      crew: () =>
        state === "pending" ? new Promise(() => {}) : Promise.reject(new Error("offline")),
    }),
    async (slot) => {
      await shows(ASK);
      if (banner) {
        await shows("Couldn’t load crew");
        await open(decision.key)(slot);
      }
      await shows(/related note/u);
    },
  );
});
const sessionBlocker: Queue = { asks: [decision], notes: [F.note("n31", "blocker")] };
const crewSession = {
  crew: () => ({
    items: [],
    sessions: [
      {
        task: F.KEY,
        browser: {
          threadId: "thr_crew",
          sessionId: "0f8e1c2d-3b4a-4c5d-8e6f-7a8b9c0d1e2f",
          hostId: "host_dev",
          backend: "local",
        },
      },
    ],
  }),
};
test.each([
  {
    name: "claimed secret",
    queue: { asks: [F.steps], crew: [{ ...F.secret, claim: { askId: F.steps.id, step: 3 } }] },
    count: 1,
  },
  { name: "related blocker", queue: sessionBlocker, count: 1 },
  { name: "actionable session", queue: sessionBlocker, count: 2 },
])("Banner and Overview agree on $name", async ({ queue, count }) => {
  const override = count === 2 ? crewSession : undefined;
  await capture(renderBanner(queue, override), async (s) => {
    const tab = await s.findByRole("tab", { name: /^Needs you/u });
    await waitFor(() => expect(tab.textContent).toBe(`Needs you${count}`));
    expect(document.querySelectorAll("[data-captain-item]")).toHaveLength(count);
    if (count === 2) {
      await open("note:n31")(s);
      await shows("Open browser");
    }
  });
  await capture(renderOverview(queue, override), async (s) => {
    const region = await s.findByRole("region", { name: "Needs you" });
    await waitFor(() =>
      expect(region.querySelector("[data-overview-toggle]")?.textContent).toContain(String(count)),
    );
    if (count === 2) {
      fireEvent.click(s.getAllByText(NOTE)[0]!);
      await shows("Open browser");
    }
  });
});

const failedShip = {
  ...ship,
  id: "a71",
  key: "ask:a71",
  ship: toShipPreview(F.failedChecksSummary),
};
const reviews: Overrides = {
  shipReview: ({ askId }: { askId: string }) => ({
    summary: askId === failedShip.id ? F.failedChecksSummary : F.shipSummary,
    liveHead: "matched",
    unavailableReason: null,
  }),
};
/** Every kind that needs the user, each on its own task, so none is grouped under another. */
const EVERY_KIND: Queue = {
  asks: [
    F.access,
    ship,
    failedShip,
    F.plan,
    { ...decision, task: LONG_TASK_KEY },
    { ...decision, id: "a72", key: "ask:a72", answer: TASK_TITLE },
    F.steps,
    F.improve,
    health,
  ],
  crew: [F.secret, F.sudo, F.planRequest, F.form],
  notes: [F.note("n3", "blocker", { task: "GAMESTUDIO-140" })],
};
const SNOOZED = { ...decision, id: "a73", key: "ask:a73", snoozedUntil: F.NOW + F.DAY };
const READY_SHIPS = [61, 62, 63].map((n) => A.makeAsk({ ...ship, id: `a${n}`, key: `ask:a${n}` }));
const THREE_LISTS = "two rows, three lists and a snoozed question";
const ALL_READY = "two rows, three lists and changes to ship at once";
const BEING_SENT = "two rows, three lists, changes being sent";
const TITLE_90 =
  "Count kills and damage again so matches pay out their kill rewards and every quest moves on";
const LONG_REVIEW = { liveHead: "matched", unavailableReason: null };
/** A change on hold with a long title and key, and a question that keeps it closed. */
const LONGEST: Queue = {
  asks: [
    { ...failedShip, task: LONG_TASK_KEY, text: `Ship ${LONG_TASK_KEY}: ${TITLE_90}` },
    { ...decision, task: LONG_TASK_KEY },
  ],
};
const closedRows = async () => {
  await waitFor(() => expect(document.querySelectorAll("[data-captain-item]")).toHaveLength(14));
  await shows("2 checks failed");
};

/** Tasks under way, in every state a crew can be in. */
const ip = (
  key: string,
  crew: CaptainTaskItem["crew"],
  o?: Partial<CaptainTaskItem>,
): CaptainTaskItem => A.makeTaskItem({ key, title: TASK_TITLE, updatedAt: F.NOW, crew, ...o });
const idle = (threadId: string, since: number) =>
  A.makeCrew("idle", "Implement", threadId, { since, reportedAt: since });
const work = (threadId: string, role: "Implement" | "Review", since: number) =>
  A.makeCrew("working", role, threadId, { since });
const ready = { status: "in_review" as const, ready: true };
const IP_TASKS = [
  ip("GAMESTUDIO-137", idle("thr_a", F.NOW), {
    ...ready,
    pullRequests: [U.pr(1234), U.pr(1235)],
  }),
  ip("GAMESTUDIO-138", null, { ...ready, pullRequests: [U.pr(1236)] }),
  ip("GAMESTUDIO-139", idle("thr_c", F.NOW - 6 * F.DAY)),
  ip("GAMESTUDIO-140", work("thr_d", "Review", F.NOW - 3_725_000), { status: "in_review" }),
  ip("GAMESTUDIO-141", A.makeCrew("needs-input", "Implement", "thr_e")),
  ip("GAMESTUDIO-142", null),
  ip("GAMESTUDIO-144", A.makeCrew("errored", "Implement", "thr_err")),
  ip("GAMESTUDIO-145", A.makeCrew("idle", "Implement", "thr_idle")),
  ip("GAMESTUDIO-146", A.makeCrew("working", "Implement", "thr_missing", { since: null })),
  ip("GAMESTUDIO-147", work("thr_i", "Implement", F.NOW - 89_000), { review: "findings" }),
  ip("GAMESTUDIO-150", idle("thr_k", F.NOW), {
    ...ready,
    review: "approved",
    pullRequests: [U.pr(1238)],
  }),
  ip("GAMESTUDIO-151", idle("thr_l", F.NOW - 6 * F.DAY), {
    ...ready,
    review: "reopened",
    pullRequests: [U.pr(1239)],
  }),
  ip("GAMESTUDIO-152", work("thr_m", "Implement", F.NOW - 89_000), {
    ...ready,
    review: "reopened",
  }),
  // A key past its limit, and the widest clocks there are.
  ip("WORKSPACEMOBILEAPPLICATION-153", work("thr_n", "Implement", F.NOW - 754_000)),
  ip("GAMESTUDIO-154", work("thr_o", "Implement", F.NOW - 172_740_000)),
  ip("GAMESTUDIO-143", work("thr_h", "Implement", F.NOW - 89_000)),
];
const LONG_KEY_TASKS = [
  ip("WORKSPACEMOBILEAPP-1234", idle("thr_f", F.NOW - 6 * F.DAY)),
  ip("WORKSPACEMOBILEAPP-1235", idle("thr_g", F.NOW), { ...ready, pullRequests: [U.pr(1237)] }),
];
const OVERVIEW_ROWS = [
  ...IP_TASKS,
  ip("GAMESTUDIO-148", A.makeCrew("stopped", "Implement", "thr_j")),
  ip("GAMESTUDIO-149", null, { status: "todo" }),
];
const activeTasks = (tasks: CaptainTaskItem[]): Overrides => ({
  activeTasks: () => ({ ...A.EMPTY_TASKS, tasks, total: tasks.length }),
});

const STOPPED = "Overview tab: a stopped task whose Continue failed, and a parked one";
const refuseContinue = () => Promise.reject(new Error(`the machine is offline · ${ASK}`));
const pressContinue = async (slot: Slot) => {
  await U.clickFound(slot, /^Continue/u);
  await shows(/Couldn’t continue/u);
};
/** A crew thread its Captain, by its long name, leaves alone. */
const strip = (): Slot =>
  A.renderCaptainBanner(banner, {
    threadId: "thr_crew",
    rpc: {
      crewOf: () => ({ thr_crew: F.CAPTAIN }),
      crewRoster: () => ({
        captain: { threadId: F.CAPTAIN, name: TASK_TITLE },
        members: [
          {
            threadId: "thr_crew",
            title: TASK_TITLE,
            role: "Implement",
            task: F.KEY,
            taskTitle: TASK_TITLE,
            state: "stopped",
            updatedAt: F.NOW,
          },
        ],
      }),
      continueCrew: refuseContinue,
    },
  }).slot;

const OVERVIEW_TASKS = "Overview tab: a task in every state";

const SURFACES: Surface[] = [
  {
    ...ovSurf(OVERVIEW_TASKS, {}, [TASK_TITLE], () => shows(/GAMESTUDIO-142/u), {
      tasks: () => ({ ...A.EMPTY_TASKS, tasks: OVERVIEW_ROWS, total: OVERVIEW_ROWS.length }),
      drive: () => A.EMPTY_DRIVE,
    }),
    name: OVERVIEW_TASKS,
  },
  {
    name: "banner: the strip on a stopped thread, after a Continue that failed",
    width: BANNER,
    clips: [TASK_TITLE],
    html: () => capture(strip(), pressContinue),
  },
  {
    ...ovSurf(STOPPED, {}, [TASK_TITLE], pressContinue, {
      tasks: () => ({ ...A.EMPTY_TASKS, tasks: F.STOPPED_TASKS, total: 2 }),
      continueCrew: refuseContinue,
    }),
    name: STOPPED,
  },
  ovSurf("crew unavailable", {}, [], () => shows(/crew unavailable/u), {
    crew: () => Promise.reject(new Error("crew unavailable · " + TASK_TITLE)),
  }),
  ovSurf(
    "session blocker",
    sessionBlocker,
    [],
    async (s) => {
      await s.findByText(NOTE);
      fireEvent.click(s.getAllByText(NOTE)[0]!);
      await shows("Open browser");
    },
    crewSession,
  ),

  bSurf(
    THREE_LISTS,
    {
      asks: [
        ...Array.from({ length: 12 }, (_, n) =>
          A.makeAsk({ ...decision, id: `a${n}`, key: `ask:a${n}` }),
        ),
        SNOOZED,
      ],
      notes: UPDATES,
    },
    ASK,
    [ASK],
    few,
    activeTasks(IP_TASKS),
  ),
  bSurf(
    ALL_READY,
    { asks: [...READY_SHIPS, SNOOZED], notes: UPDATES },
    /Ship 3/u,
    [TASK_TITLE],
    few,
    activeTasks(IP_TASKS),
  ),
  bSurf(
    BEING_SENT,
    { asks: [...READY_SHIPS, SNOOZED], notes: UPDATES },
    /Sending 3/u,
    [TASK_TITLE],
    async (slot) => {
      const button = await U.findBtn(slot, /^Ship 3/u);
      // Its number has to have stood there for a while.
      const now = performance.now() + 550;
      U.mouse(button, 1, { at: now });
    },
    { ...activeTasks(IP_TASKS), shipReady: () => new Promise(() => {}) },
  ),
  bSurf("two rows, only running", {}, TASK_TITLE, [TASK_TITLE], few, activeTasks(IP_TASKS)),
  bSurf("every kind, closed", EVERY_KIND, "Sending", [ASK, LONG_TASK_KEY], closedRows, reviews),
  bSurf(
    "a long title and key beside its fact, closed",
    LONGEST,
    "2 checks failed",
    [TITLE_90, LONG_TASK_KEY],
    undefined,
    { shipReview: () => ({ ...LONG_REVIEW, summary: F.failedChecksSummary }) },
  ),
  bSurf(
    "three lists, changes to ship at once and a snoozed one",
    {
      asks: [
        { ...ship, id: "a61", key: "ask:a61" },
        { ...ship, id: "a62", key: "ask:a62" },
        { ...ship, id: "a63", key: "ask:a63" },
        { ...decision, snoozedUntil: F.NOW + F.DAY },
      ],
      notes: [F.note("n1", "answer"), F.note("n2", "result", { seenAt: F.NOW })],
    },
    /Ship 3/u,
    [TASK_TITLE],
  ),
  bSurf("updates, closed", { notes: UPDATES }, NOTE, [NOTE], async (s) => {
    await s.findByRole("tab", { name: /^Updates/u });
    U.pickTab(s, /^Updates/u);
  }),
  bSurf("every task under way", {}, TASK_TITLE, [TASK_TITLE], undefined, activeTasks(IP_TASKS)),
  bSurf(
    "tasks with long keys",
    {},
    "WORKSPACEMOBILEAPP",
    [TASK_TITLE, "WORKSPACEMOBILEAPP-1234"],
    undefined,
    activeTasks(LONG_KEY_TASKS),
  ),
  bSurf(
    "all clear, with a snoozed question",
    { asks: [{ ...decision, snoozedUntil: F.NOW + F.DAY }] },
    "All clear",
    [],
    undefined,
    activeTasks([]),
  ),
  bSurf(
    "reads that failed",
    { asks: [decision] },
    "Couldn’t load crew",
    ["Couldn’t load crew · Couldn’t load updates"],
    undefined,
    {
      crew: () => Promise.reject(new Error("offline")),
      notes: () => Promise.reject(new Error("offline")),
      activeTasks: () => Promise.reject(new Error("offline")),
    },
  ),
  bSurf(
    "a ship that did not go",
    { asks: [ship, decision] },
    "Couldn’t ship",
    [ASK],
    async (s) => {
      const button = await U.findBtn(s, `Ship ${F.KEY}`);
      await waitFor(() => expect(button.disabled).toBe(false));
      fireEvent.click(button);
      await shows("Couldn’t ship");
    },
    { shipReady: () => Promise.reject(new Error(`the server refused: ${TASK_TITLE}`)) },
  ),
  shipSurf("clean", ship, /Convex P0/u, ["Convex P0"]),
  shipSurf("head unknown", ship, /Head not checked/u, [], {
    summary: F.failedChecksSummary,
    liveHead: "unknown",
  }),
  // Every name a ship question shows, longer than its line.
  shipSurf(
    "long names",
    { ...ship, task: LONG_TASK_KEY, ship: toShipPreview(LONG_SHIP) },
    /#1234567/u,
    [LONG_TASK_KEY],
    { summary: LONG_SHIP },
  ),
  {
    ...shipSurf(
      "direct to a long branch",
      { ...ship, shipPath: "direct", ship: toShipPreview(LONG_DIRECT) },
      "Direct to release",
      [`Direct to ${LONG_BRANCH}`],
      { summary: LONG_DIRECT },
    ),
    reworded: ["Direct to release", `Ships directly into ${LONG_BRANCH}`],
  },
  shipSurf("stale head", ship, /PR moved to/u, [], {
    summary: {
      ...F.failedChecksSummary,
      checksStale: true,
      headMoved: { currentHead: "e".repeat(40), source: "pr" },
    },
    liveHead: "moved",
  }),
  shipSurf("key not in its text", { ...ship, text: SHIP_NO_KEY }, /Approve deployment/u, [
    SHIP_NO_KEY,
  ]),
  shipSurf(
    "two checks failed",
    failedShip,
    /checks failed/u,
    ["2 checks failed (Build and validate"],
    { summary: F.failedChecksSummary },
  ),
  bSurf(
    "ship ask, preview loading",
    { asks: [{ ...ship, ship: null }] },
    /Convex P0/u,
    [],
    open(ship.key),
    { shipReview: () => new Promise(() => {}) },
  ),
  shipSurf(
    "a link leads",
    {
      ...ship,
      link: { url: "https://example.com/preview", label: "Open preview", bbBrowser: false },
    },
    /Open preview/u,
    [],
  ),
  bSurf("ship ask, Request changes open", { asks: [ship] }, /Convex P0/u, [], async (s) => {
    await open(ship.key)(s);
    await U.clickFound(s, "Request changes");
    await s.findByRole("textbox");
    await U.findBtn(s, "View diff");
  }),
  shipSurf("a third option", { ...ship, options: ["Ship", "Hold", LEGACY_OPTION] }, LEGACY_OPTION, [
    LEGACY_OPTION,
  ]),
  bSurf("grouped", withBlocker, ASK, [ASK], async (s) => {
    await open(decision.key)(s);
    await expandNotes();
  }),
  askSurf("decision ask", decision),
  // The key sits beneath the title; a long one truncates too, its whole text in the tooltip.
  askSurf("decision ask, long task key", { ...decision, task: LONG_TASK_KEY }, LONG_TASK_KEY),
  askSurf(
    "an older ask with long options",
    F.ask("a8", { options: [LEGACY_OPTION, "SQLite local"] }),
    LEGACY_OPTION,
  ),
  askSurf("options and what each means", F.ask("a9", EXPLAINED), LEGACY_OPTION, LEGACY_PLAIN),
  askSurf("access ask with a link", F.access),
  askSurf("improve ask", F.improve),
  askSurf("plan ask", F.plan),
  bSurf("plan ask, Request changes open", { asks: [F.plan] }, ASK, [ASK], async (s) => {
    await open(F.plan.key)(s);
    await U.clickFound(s, "Request changes");
    // The plan stays at hand while what to change in it is typed.
    await s.findByRole("textbox");
    await U.findBtn(s, "Read plan");
  }),
  bSurf("decision ask, Other… open", { asks: [decision] }, ASK, [ASK], async (s) => {
    await open(decision.key)(s);
    await U.clickFound(s, "Other…");
  }),
  stepSurf("a link", 0),
  stepSurf("a confirm", 1, F.CONFIRM_LABEL),
  stepSurf("a choice", 2),
  stepSurf("a secret", 3),
  crewSurf("secret request", F.secret, /CONVEX_PRODUCTION/u, "Implement needs secrets"),
  crewSurf("sudo approval", F.sudo, /Implement needs sudo/u, "Implement needs sudo"),
  crewSurf("crew plan", F.planRequest, /waits for your review/u),
  crewSurf("crew form", F.form, /Implement needs you/u, "Implement needs you"),
  bSurf(
    "health",
    {
      asks: [
        {
          ...health,
          action: { kind: "retry-obligation", obligationKind: "report", obligationId: "r1" },
        },
      ],
    },
    health.title,
    [health.title],
    open(health.key),
  ),
  bSurf("answer note", { notes: UPDATES }, NOTE, [NOTE], openUpdate("note:n1")),
  // No message yet, so the link opens the task: a long key must stay on one line and end in an
  // ellipsis, its whole name in the tooltip.
  bSurf(
    "result note, its link falls back to a long task",
    { notes: UPDATES },
    `Open ${LONG_TASK_KEY}`,
    [NOTE, `Open ${LONG_TASK_KEY}`],
    openUpdate("note:n2"),
  ),
  bSurf("blocker note", { notes: [F.note("n3", "blocker")] }, NOTE, [NOTE], open("note:n3")),
  ovSurf(
    "grouped",
    {
      ...grouped,
      routines: ROUTINES.map((r) => ({
        ...r,
        source: "default" as const,
        edited: true,
        lastRun: {
          id: 33,
          routineId: r.id,
          trigger: "test" as const,
          status: "sent" as const,
          at: F.NOW,
          reason: null,
          outcomeState: "acked" as const,
          outcomeDetail: TASK_TITLE,
        },
      })),
    },
    [],
    expandNotes,
  ),
  ovSurf("a ship ask open", { asks: [ship] }, [], async (s) => {
    fireEvent.click((await s.findAllByText(/Convex P0/u))[0]!);
    await U.findBtn(s, "Request changes");
    await U.findId(s, "ship-work-summary");
  }),
  ovSurf(
    "a ship ask with a third option open",
    { asks: [{ ...ship, id: "a61", key: "ask:a61", options: ["Ship", "Hold", LEGACY_OPTION] }] },
    [LEGACY_OPTION],
    async (s) => {
      fireEvent.click((await s.findAllByText(/Convex P0/u))[0]!);
      await U.findBtn(s, "Request changes");
      await U.findId(s, "ship-work-summary");
    },
  ),
  ovSurf(
    "Needs you, Tasks, Routines and Drive",
    { asks: [decision, ship, F.steps], crew: [health, F.secret] },
    [ASK, TASK_TITLE],
    async (s) => {
      for (const t of [ASK, TASK_TITLE, ROUTINES[0]!.name, "CAPTAIN.md"]) await s.findAllByText(t);
    },
  ),
  ovSurf(
    "an ask open with option details, and Later",
    {
      asks: [
        {
          ...decision,
          ...EXPLAINED,
        },
        { ...F.improve, key: "ask:a9", id: "a9", snoozedUntil: F.NOW + F.DAY },
      ],
    },
    // Each option's name truncates, with or without an explanation; an explanation is a sentence and wraps.
    [ASK, LEGACY_OPTION, LEGACY_PLAIN],
    async (s) => {
      fireEvent.click((await s.findAllByText(ASK))[0]!);
      await U.findId(s, "captain-overview-answer");
      await U.findId(s, "captain-snoozed");
    },
    undefined,
    () => revealSnoozed(F.CAPTAIN),
  ),
  ovSurf("no routines, presets", { routines: [] }, [PRESETS[0]!.name], () =>
    shows(PRESETS[0]!.name),
  ),
  ovSurf(
    "a routine open",
    {},
    [ROUTINES[0]!.name, "Every weekday at 9:00 AM · America", "Scheduled · Failed"],
    async (s) => {
      fireEvent.click(await s.findByText(ROUTINES[0]!.name));
      await U.findBtn(s, "Edit");
    },
  ),
  ovSurf(
    "real test outcome",
    {},
    [],
    async (s) => {
      await clickRoutineAction(s, "Test run · starts agent");
      await shows(/Reviewed queue/u);
    },
    {
      routineAction: () => ({ runId: "arun_2", requestedAt: F.NOW }),
      routineRuns: () => ({
        runs: [
          {
            id: 5,
            routineId: ROUTINES[0]!.id,
            trigger: "test",
            automationRunId: "arun_2",
            status: "queued",
            reason: null,
            at: F.NOW,
            outcomeState: "acked",
            outcomeDetail: "Reviewed queue " + TASK_TITLE,
          },
        ],
      }),
    },
  ),
  ovSurf(
    "a routine's Test run failed",
    {},
    ["Test failed: the Captain thread was busy"],
    async (s) => (
      await clickRoutineAction(s, "Test run · starts agent"),
      shows(/Test failed: the Captain thread/u)
    ),
    {
      routineAction: () => ({ runId: "arun_1", requestedAt: F.NOW }),
      routineRuns: () => ({
        runs: [
          {
            id: 3,
            routineId: ROUTINES[0]!.id,
            trigger: "test",
            automationRunId: "arun_1",
            status: "failed",
            reason: "the Captain thread was busy with a turn for over ten minutes and timed out",
            at: F.NOW - F.HOUR / 60,
          },
        ],
      }),
    },
  ),
  ovSurf(
    "an answer sending, open",
    { asks: [{ ...decision, answer: TASK_TITLE }] },
    [`Answered "${TASK_TITLE.slice(0, 20)}`],
    async (s) => {
      await s.findAllByText(ASK);
      // The row may stay open from the surface before: the Overview keeps it per ask.
      if (U.queryId(s, "captain-overview-answer") === null)
        fireEvent.click(s.getAllByText(ASK)[0]!);
      await U.findId(s, "captain-overview-answer");
      await shows(/Sending/u);
    },
  ),
  ovSurf("a routine open and editing", {}, ["When to run · Every weekday"], async (s) => {
    await clickRoutineAction(s, "Edit");
    await U.findId(s, "captain-routine-form");
  }),
  {
    name: "Settings: Crew models",
    width: BANNER,
    clips: [],
    html: () =>
      capture(
        renderIn(
          crewModels,
          {},
          {
            ladders: () => ({
              affectedCaptains: [
                { name: TASK_TITLE, threadId: F.CAPTAIN },
                { name: "Operations", threadId: "thr_ops" },
              ],
              roles: [
                {
                  role: "implement",
                  label: "Implement",
                  rungs: RUNG_DEFAULTS,
                  custom: true,
                  defaults: RUNG_DEFAULTS,
                },
                {
                  role: "review",
                  label: "Review",
                  rungs: RUNG_DEFAULTS,
                  custom: false,
                  defaults: RUNG_DEFAULTS,
                },
              ],
            }),
          },
        ),
        async (s) => {
          await shows("Implement");
          await U.clickFound(s, "Reset to default");
          await shows("Affected Captains");
        },
      ),
  },
  {
    name: "Adopt dialog",
    width: PHONE_WIDTH,
    clips: [],
    html: () =>
      capture(
        renderIn(overlay, {}, { adoptOptions: () => ADOPT_OPTS, adopt: () => ({ ok: true }) }),
        async (s) => {
          act(() => openAdopt("thr_side"));
          await U.findBtn(s, "Adopt");
          // The Task picker open: its options name each task in full.
          U.openTrigger(s.getByLabelText("Task"));
          await s.findAllByRole("option");
        },
      ),
  },
];

let browser: Browser;
let desktopPage: Page;
let touchPage: Page;
let hybridBrowser: Browser | null = null;
let hybridPage: Page | null = null;
let noPointerBrowser: Browser | null = null;
let noPointerPage: Page | null = null;

const poolLocks = new Map<string, Promise<void>>();
async function withPoolLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = poolLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  poolLocks.set(
    key,
    prev.then(() => next),
  );
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

async function withRenderedPage<T>(
  o: {
    viewport: { width: number; height: number };
    touch: boolean;
    noPointer?: boolean;
    /** A laptop with a touch screen: its mouse leads, and a finger can tap. */
    hybrid?: boolean;
    deviceScaleFactor?: number;
    html: string;
  },
  use: (page: Page) => Promise<T>,
): Promise<T> {
  if (o.deviceScaleFactor) {
    const tempContext = await browser.newContext({
      viewport: o.viewport,
      ...(o.touch && { hasTouch: true, isMobile: true, deviceScaleFactor: o.deviceScaleFactor }),
    });
    try {
      const page = await tempContext.newPage();
      await page.setContent(o.html);
      expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(o.touch);
      return await use(page);
    } finally {
      await tempContext.close();
    }
  }
  const poolKey = o.noPointer ? "noPointer" : o.hybrid ? "hybrid" : o.touch ? "touch" : "desktop";
  return withPoolLock(poolKey, async () => {
    let page: Page;
    if (o.noPointer) {
      if (!noPointerPage) {
        noPointerBrowser = await chromium.launch({
          args: ["--blink-settings=primaryPointerType=1,availablePointerTypes=1"],
        });
        noPointerPage = await (
          await noPointerBrowser.newContext({ viewport: o.viewport })
        ).newPage();
      }
      page = noPointerPage;
    } else if (o.hybrid) {
      if (!hybridPage) {
        hybridBrowser = await chromium.launch({
          args: [
            "--blink-settings=primaryPointerType=4,availablePointerTypes=6,primaryHoverType=2,availableHoverTypes=2",
          ],
        });
        hybridPage = await (await hybridBrowser.newContext({ viewport: o.viewport })).newPage();
      }
      page = hybridPage;
    } else {
      page = o.touch ? touchPage : desktopPage;
    }
    await page.setViewportSize(o.viewport);
    if (!o.touch) await page.mouse.move(0, 0);
    await page.setContent(o.html);
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(o.touch);
    if (o.hybrid)
      expect(
        await page.evaluate(() => matchMedia("(any-pointer: coarse) and (hover: hover)").matches),
      ).toBe(true);
    return await use(page);
  });
}

const markup = new Map<string, string>();
let css = "";

/** Each fixture read as the contract's output schema takes it, so a bad fixture fails here, by name. */
function checkFixtures(): void {
  const all = F.rpcFor({
    asks: [decision, F.access, F.improve, F.plan, F.steps, ship, health],
    crew: [F.secret, F.sudo, F.planRequest, F.form],
    notes: [F.note("n1", "answer"), F.note("n2", "result"), F.note("n3", "blocker")],
  });
  type Validator = {
    output: {
      "~standard": {
        validate: (v: unknown) => { issues?: { path?: unknown[]; message: string }[] };
      };
    };
  };
  const contract = captainContract as unknown as Record<string, Validator>;
  for (const [method, read] of Object.entries(all)) {
    const res = contract[method]!.output["~standard"].validate(
      (read as (i: never) => unknown)({} as never),
    );
    expect(
      (res.issues ?? []).map((i) => `${JSON.stringify(i.path)} ${i.message}`),
      `${method} fixture`,
    ).toEqual([]);
  }
}

const pageHtml = (
  style: string,
  body: string,
  width: number,
  bodyStyle = "margin:0;font-family:sans-serif",
  boxStyle = `width:${width}px;margin:0 auto`,
) =>
  `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${style}</style></head><body style="${bodyStyle}"><div style="${boxStyle}" data-bb-plugin="captain">${body}</div></body></html>`;

const THEME = readFileSync(resolve(ROOT, "plugins/monokai/themes/bb-monokai.css"), "utf8");
/** The font the live app draws, where this machine has it (`scripts/ui-font.ts install`). */
const LIVE_FONT = "margin:0;font-family:'SF Pro Text',sans-serif";
/** The page in bb Monokai's own dark colors. */
const dark = (...page: Parameters<typeof pageHtml>) =>
  pageHtml(...page).replace("<html>", '<html class="dark">');

/** Why a surface could not be drawn: its own test says so, and the others still run. */
const undrawn = new Map<string, unknown>();
const drawn = (name: string): string => {
  if (undrawn.has(name)) throw undrawn.get(name);
  return markup.get(name) ?? A.missing(`no surface named ${name}`);
};

beforeAll(async () => {
  checkFixtures();
  // Every clock reads NOW, however long the surfaces take to draw. Only Date is faked.
  vi.useFakeTimers({ toFake: ["Date"], now: F.NOW });
  for (const { name, html } of SURFACES) {
    try {
      markup.set(name, await html());
    } catch (error) {
      undrawn.set(name, error);
      A.cleanupBannerTest();
    }
  }
  vi.useRealTimers();
  css = (await compileCss([...markup.values()].join("\n"))) + CONTROLS_CSS;
  browser = await chromium.launch();
  desktopPage = await (
    await browser.newContext({ viewport: { width: 1280, height: 1600 } })
  ).newPage();
  touchPage = await (
    await browser.newContext({
      viewport: { width: 390, height: 1600 },
      hasTouch: true,
      isMobile: true,
    })
  ).newPage();
}, 120_000);

afterAll(async () => {
  await Promise.all([browser?.close(), hybridBrowser?.close(), noPointerBrowser?.close()]);
});
afterEach(() => void (windowWidth = PHONE_WIDTH));

/** A touch page as wide as a phone, holding `body` in `width`, handed to `use`. */
const onPhone = <T,>(
  body: string,
  width: number,
  use: (page: Page) => Promise<T>,
  phone = PHONE_WIDTH,
): Promise<T> =>
  withRenderedPage(
    {
      viewport: { width: phone, height: 1600 },
      touch: true,
      html: pageHtml(css + TOUCH_TYPE, body, width),
    },
    use,
  );

/** Every control in Captain's UI that a finger reaches in under 44 by 44 px, or whose box spills. */
const layoutIssues = async (page: Page): Promise<string[]> => {
  const issues = await page.evaluate<string>(phoneLayoutScript('[data-bb-plugin="captain"]'));
  return uniqueIssues(JSON.parse(issues) as PhoneLayoutIssue[]).map(
    ({ kind, element, detail }) => `${kind} ${element}: ${detail}`,
  );
};

/** How far what the banner's list holds runs past its edge, if it does. */
const sideways = (page: Page): Promise<number[]> =>
  page
    .locator("[data-captain-body]")
    .evaluateAll((lists) =>
      lists.map((el) => el.scrollWidth - el.clientWidth).filter((past) => past > 0),
    );

const NARROW_BANNER_SURFACES = new Set([
  `banner: ${THREE_LISTS}`,
  `banner: ${ALL_READY}`,
  `banner: ${BEING_SENT}`,
  "banner: every kind, closed",
  "banner: a long title and key beside its fact, closed",
  "banner: every task under way",
  "banner: ship ask, long names",
  "banner: ship ask, two checks failed",
  "banner: decision ask, long task key",
  "banner: guided steps, a secret",
]);

describe.each([390, 320])("on a %ipx touch phone, Captain's labels stay on one line", (phone) => {
  // 390px checks every surface; 320px checks the tightest overflow-prone banners.
  const shown = SURFACES.filter(
    ({ name }) => phone === PHONE_WIDTH || NARROW_BANNER_SURFACES.has(name),
  );
  test.each(shown)(
    "$name",
    async ({ name, width, clips, reworded }) =>
      onPhone(
        drawn(name),
        width - (PHONE_WIDTH - phone),
        async (page) => {
          const r = await page.evaluate<OnelineReport>(onelineProbeScript("document.body"));
          const fmt = (xs: { text: string; where: string }[]) =>
            xs.map((e) => `${e.text} (${e.where})`);
          expect(r.checked).toBeGreaterThan(0);
          expect(
            r.wrapped.map((e) => `${e.lines} lines: ${e.text} (${e.where})`),
            "non-paragraph text wraps",
          ).toEqual([]);
          expect(fmt(r.overflowing), "text runs past the box that clips it").toEqual([]);
          for (const text of clips)
            expect(
              r.clipped.some((e) => e.text.includes(text.slice(0, 30))),
              `the fixture clips "${text.slice(0, 30)}…"`,
            ).toBe(true);
          expect(fmt(r.hardCut), "clipped text cut off with no ellipsis or fade").toEqual([]);
          const unnamed = r.clipped.filter((e) => !e.reachable);
          expect(
            fmt(unnamed.filter((e) => !(reworded && e.text.startsWith(reworded[0])))),
            "clipped text with no tooltip, accessible name or disclosure",
          ).toEqual([]);
          if (reworded)
            expect(await page.getByText(reworded[0]).getAttribute("title")).toContain(reworded[1]);
          if (!name.startsWith("banner")) return;
          expect(await layoutIssues(page)).toEqual([]);
          // The list scrolls, so the probe lets its text run past the edge: nothing may.
          expect(await sideways(page), "wider than the list").toEqual([]);
        },
        phone,
      ),
    60_000,
  );
});

describe.each([390, 320])("on a %ipx phone", (phone) => {
  test("the line of tabs holds its control whole, and Needs you", async () => {
    for (const name of [THREE_LISTS, ALL_READY, BEING_SENT, "two rows, only running"])
      await onPhone(
        drawn(`banner: ${name}`),
        phone - (PHONE_WIDTH - BANNER),
        async (page) => {
          const line = await page.locator("[role=tablist]").evaluate((tabs) => {
            const box = (each: Element) => each.getBoundingClientRect();
            const el = tabs.parentElement!;
            const more = el.querySelector("[data-captain-fold]")!;
            const label = tabs.querySelector("[role=tab] > span > span")!;
            const names = [...tabs.children].map((each) => box(each));
            return {
              past: Math.ceil(box(more).right - box(el).right),
              over: Math.ceil(box(tabs).right - box(tabs.nextElementSibling!).left),
              spills: Math.ceil(names.at(-1)!.right - box(tabs).right),
              cut: label.scrollWidth - label.clientWidth,
              narrowest: Math.min(...names.map(({ width }) => width)),
              control: [box(more).width, box(more).height],
            };
          });
          expect(line.past, `${name}: past the end of the line`).toBeLessThanOrEqual(0);
          expect(line.over, `${name}: tabs under the buttons`).toBeLessThanOrEqual(0);
          expect(line.spills, `${name}: tabs past their place`).toBeLessThanOrEqual(0);
          expect(line.cut, `${name}: cut from the first name`).toBeLessThanOrEqual(0);
          for (const side of [...line.control, line.narrowest])
            expect(side, name).toBeGreaterThanOrEqual(44);
        },
        phone,
      );
  });

  test("two rows are all there is to see, however many the list has", () =>
    onPhone(
      drawn("banner: two rows, only running"),
      phone - (PHONE_WIDTH - BANNER),
      async (page) => {
        const rows = page.locator("[data-captain-rows] > li");
        expect(await rows.count()).toBeGreaterThan(2);
        expect(await rows.filter({ visible: true }).count()).toBe(2);
        const [banner, last] = await Promise.all([
          page.getByTestId("captain-needs-you").boundingBox(),
          rows.nth(1).boundingBox(),
        ]);
        expect(Math.abs(banner!.y + banner!.height - last!.y - last!.height)).toBeLessThan(2);
        expect(banner!.height).toBeLessThan(180);
      },
      phone,
    ));
});

test("a window under a phone's limit whose rows are one line leaves out the rest too", () =>
  onPhone(
    drawn("banner: two rows, only running"),
    708,
    async (page) => {
      const rows = page.locator("[data-captain-rows] > li");
      expect(await rows.filter({ visible: true }).count()).toBe(2);
    },
    740,
  ));

test.each([
  [390, 844],
  [390, 480],
] as const)("at %i × %i all rows keep to the banner's room and scroll in it", (...size) =>
  inThread(drawn("banner: every task under way"), css + TOUCH_TYPE, size, async (page) => {
    const seen = await page.evaluate(() => {
      const banner = document.querySelector("[data-testid=captain-needs-you]")!;
      const list = banner.querySelector("[data-captain-body]")!;
      const less = banner.querySelector("[data-captain-fold]")!.getBoundingClientRect();
      return {
        word: banner.querySelector("[data-captain-fold]")!.textContent,
        height: banner.getBoundingClientRect().height,
        past: list.scrollHeight - list.clientHeight,
        fill: getComputedStyle(banner.querySelector("[data-captain-fold]")!).backgroundColor,
        // The control is on the banner's first line, which does not scroll.
        less: document
          .elementFromPoint(less.x + less.width / 2, less.y + less.height / 2)
          ?.hasAttribute("data-captain-fold"),
      };
    });
    expect(seen).toMatchObject({ word: "Less", less: true, fill: "rgba(0, 0, 0, 0)" });
    // A card of 60px between the banner and the composer does not push Less under the header.
    expect(seen.height).toBeLessThanOrEqual(size[1] - 200 - 48 - 60);
    expect(seen.past).toBeGreaterThan(0);
  }),
);

test("a task group's heading keeps one line where it does not fit", () =>
  onPhone(drawn(STOPPED), 120, async (page) => {
    const heading = page.getByRole("button", { name: /^Parked follow-ups/u });
    const lines = await page.evaluate<OnelineReport>(onelineProbeScript("document.body"));
    expect(await heading.locator("[title='Parked follow-ups']").count()).toBe(1);
    expect(lines.clipped.map((e) => e.text)).toContain("Parked follow-ups");
    expect((await heading.boundingBox())!.height).toBeLessThan(48);
  }));

/** One row's lanes, from the banner's left edge, and its lines. */
type RowLanes = {
  key: string;
  icon: number;
  title: number;
  task: number | null;
  /** Where the fact ends, which is where the last lane starts. */
  fact: number;
  /** The right edge of its button. */
  button: number | null;
  /** The left edge of the X that dismisses it. */
  dismiss: number | null;
  height: number;
  /** How far apart the middles of what one line holds are. */
  spread: number;
  /** The title is above the rest. */
  stacked: boolean;
  /** The title has room for its first ten characters. */
  readable: boolean;
};
const readLanes = (page: Page): Promise<RowLanes[]> =>
  page.evaluate(() => {
    const frame = document
      .querySelector("[data-testid=captain-needs-you]")!
      .getBoundingClientRect();
    const round = (n: number) => Math.round(n * 2) / 2;
    return [...document.querySelectorAll<HTMLElement>("[data-captain-body] li")].map((li) => {
      const title = li.querySelector<HTMLElement>("[data-captain-title]")!;
      const icon = title.previousElementSibling!.getBoundingClientRect();
      const fact = li.querySelector("[data-captain-fact]")!.getBoundingClientRect();
      const name = li.querySelector("[data-captain-row-task]");
      const task = name && name.getBoundingClientRect();
      const at = title.getBoundingClientRect();
      const start = document.createRange();
      start.setStart(title.firstChild!, 0);
      start.setEnd(title.firstChild!, 10);
      const under = [...(task ? [task] : []), fact];
      const stacked = at.bottom <= Math.min(...under.map((box) => box.top)) + 1;
      // The icon is on the title's line, and so is all the rest where there is one line.
      const apart = (boxes: DOMRect[]) => {
        const middles = boxes.map((box) => (box.top + box.bottom) / 2);
        return Math.max(...middles) - Math.min(...middles);
      };
      const lines = stacked ? [[icon, at], under] : [[icon, at, ...under]];
      const ends = [
        ...li.querySelectorAll(
          "button:not([aria-expanded]:not([aria-haspopup])), a:not(:has([data-captain-title])), time",
        ),
      ]
        .filter((el) => el.querySelector('[data-icon="X"]') === null)
        .map((el) => el.getBoundingClientRect())
        .filter((box) => box.width > 0);
      const cross = li.querySelector('[data-icon="X"]')?.closest("button")?.getBoundingClientRect();
      return {
        key: li.getAttribute("data-captain-item") ?? name!.textContent!,
        icon: round(icon.left - frame.left),
        title: round(at.left - frame.left),
        task: task && round(task.left - frame.left),
        fact: round(fact.right - frame.left),
        button:
          ends.length === 0 ? null : round(Math.max(...ends.map((box) => box.right)) - frame.left),
        dismiss: cross && cross.width > 0 ? round(cross.left - frame.left) : null,
        height: li.getBoundingClientRect().height,
        spread: round(Math.max(...lines.map(apart))),
        stacked,
        readable: at.width >= start.getBoundingClientRect().width - 0.5,
      };
    });
  });
/** Every value a lane takes over the rows that have it: one, when the lane lines up. */
const lanesOf = (rows: RowLanes[], lane: keyof RowLanes) => [
  ...new Set(rows.map((row) => row[lane]).filter((at) => at !== null)),
];

describe.each(["every kind, closed", "updates, closed", "every task under way"])(
  "%s: the lanes line up",
  (name) => {
    test.each([
      [728, "mouse"],
      // A row folds by the banner's own width: 42rem holds one line, a pixel less does not.
      [672, "mouse"],
      [671, "mouse"],
      [511, "mouse"],
      [BANNER, "touch"],
    ] as const)(
      "at %ipx with a %s",
      async (width, pointer) => {
        const touch = pointer === "touch";
        const rows = await withRenderedPage(
          {
            viewport: { width: touch ? width + 32 : 1280, height: 1600 },
            touch,
            html: pageHtml(css + TOUCH_TYPE, drawn(`banner: ${name}`), width),
          },
          readLanes,
        );
        const oneLine = width >= 672;
        expect(rows.length).toBeGreaterThan(2);
        for (const row of rows) {
          expect(row, row.key).toMatchObject({ stacked: !oneLine, readable: true });
          expect(row.spread, `${row.key}: its line is level`).toBeLessThanOrEqual(1);
          if (oneLine) expect(row.height, row.key).toBeLessThanOrEqual(41);
          if (touch) expect(row.height, row.key).toBeGreaterThanOrEqual(44);
        }
        for (const lane of [
          "icon",
          "title",
          "task",
          ...(oneLine ? ["fact" as const] : []),
        ] as const)
          expect(lanesOf(rows, lane), lane).toHaveLength(1);
        for (const lane of ["button", "dismiss"] as const)
          expect(lanesOf(rows, lane).length, lane).toBeLessThanOrEqual(1);
      },
      60_000,
    );
  },
);

/** The whole list, so no row waits under the fold. */
const UNFOLDED = `[data-captain-review], [data-captain-body] { max-height: none !important }
  button[aria-label^="Show all"] { display: none !important }`;

/** A closed row's parts, in the order they are read, and what is under each point past its fact. */
const readParts = (page: Page) =>
  page.evaluate(() =>
    [
      ...document.querySelectorAll<HTMLElement>(
        "[data-captain-item]:not([data-open], :has([data-captain-sent]))",
      ),
    ].map((li) => {
      li.scrollIntoView({ block: "center" });
      const row = li.getBoundingClientRect();
      const parts = [
        ...li.querySelectorAll<HTMLElement>(
          "[data-captain-title], [data-captain-row-task], [data-captain-fact], button:not([aria-expanded])",
        ),
      ].filter((el) => el.getBoundingClientRect().width > 0);
      const of = (el: Element | null) =>
        el === null || !li.contains(el)
          ? "nothing"
          : el.hasAttribute("data-captain-toggle")
            ? "opens"
            : el.hasAttribute("data-captain-dismiss")
              ? "dismiss"
              : "button";
      const text = document.createRange();
      const button = li.querySelector("button:not([aria-expanded])")!.getBoundingClientRect();
      /** What each pixel from the middle of its button to the edge does, as runs. */
      const under: [does: string, wide: number][] = [];
      for (let x = Math.round(button.x + button.width / 2); x < row.right - 1; x++) {
        const does = of(document.elementFromPoint(x, row.y + row.height / 2)!.closest("button"));
        if (under.at(-1)?.[0] === does) under.at(-1)![1]++;
        else under.push([does, 1]);
      }
      return {
        key: li.getAttribute("data-captain-item")!,
        width: row.width,
        icon: li.querySelector("[data-icon]")!.getBoundingClientRect().right,
        parts: parts.map((el) => {
          const { x, y, width, height } = el.getBoundingClientRect();
          // Its words, line by line: those that share any height are on one.
          const words = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
          const boxes: DOMRect[] = [];
          while (words.nextNode()) {
            text.selectNodeContents(words.currentNode);
            boxes.push(...text.getClientRects());
          }
          let end = Number.NEGATIVE_INFINITY;
          let lines = 0;
          for (const box of boxes.toSorted((a, b) => a.top - b.top)) {
            if (box.top >= end - 1) lines++;
            end = Math.max(end, box.bottom);
          }
          const name = el.matches("button")
            ? of(el)
            : ["title", "row-task", "fact"].find((each) => el.matches(`[data-captain-${each}]`))!;
          const cut = [el, ...el.querySelectorAll(".truncate")].some(
            (each) => each.scrollWidth > each.clientWidth,
          );
          return { name, x, y, width, height, cut, lines };
        }),
        under,
      };
    }),
  );

/** Each part is after the one before it, or starts the row's second line; none is cut but a name. */
const readsInOrder = (key: string, parts: Awaited<ReturnType<typeof readParts>>[number]["parts"]) =>
  parts.forEach((part, n) => {
    const at = `${key}: ${part.name}`;
    // The X is no text.
    if (part.name !== "dismiss") expect(part.lines, at).toBe(1);
    if (part.name === "fact") expect(part.cut, `${at} is cut`).toBe(false);
    if (n === 0) return;
    const before = parts[n - 1]!;
    const after = part.x >= before.x + before.width - 0.5;
    const below = n === 1 && part.y >= before.y + before.height - 0.5;
    expect(after || below, `${at} after ${before.name}`).toBe(true);
  });

describe.each(["every kind, closed", "a long title and key beside its fact, closed"])(
  "%s: what it is, how it stands, what to do",
  (name) => {
    test.each<[width: number, pointer: "mouse" | "touch", window?: number]>([
      // A small window with a wide banner, as on a phone held sideways.
      [512, "touch", 700],
      [672, "touch", 704],
      [360, "touch"],
      [511, "mouse"],
      [512, "mouse"],
      [728, "mouse"],
    ])(
      "at %ipx with a %s, window %s",
      async (width, pointer, small) => {
        const touch = pointer === "touch";
        const rows = await withRenderedPage(
          {
            // Wide with a finger is a tablet, unless told.
            viewport: { width: small ?? (touch && width < 500 ? width + 32 : 1280), height: 1600 },
            touch,
            html: pageHtml(css + TOUCH_TYPE, drawn(`banner: ${name}`), width),
          },
          async (page) => {
            await page.addStyleTag({ content: UNFOLDED });
            if (touch) expect(await layoutIssues(page)).toEqual([]);
            return readParts(page);
          },
        );
        expect(rows.length).toBeGreaterThan(1);
        for (const { key, icon, parts, under, ...row } of rows) {
          const cross = width >= 512 ? ["dismiss"] : [];
          expect(
            parts.map((part) => part.name).filter((part) => part !== "row-task"),
            key,
          ).toEqual(["title", "fact", "button", ...cross]);
          const [title] = parts;
          expect(icon, key).toBeLessThan(title!.x);
          expect(title!.width / row.width, `${key}: its title`).toBeGreaterThanOrEqual(0.4);
          readsInOrder(key, parts);
          // From the button to the edge: the button, then open ground, then the X.
          expect(
            under.map(([does]) => does),
            key,
          ).toEqual(["button", "opens", ...cross, ...cross.map(() => "opens")]);
          if (width >= 512) expect(under[1]![1], `${key}: the gap`).toBeGreaterThanOrEqual(8);
        }
      },
      60_000,
    );
  },
);

test.each([
  [1280, 1200, "mouse"],
  [704, 672, "touch"],
  [1280, 512, "touch"],
  [390, BANNER, "touch"],
  [320, 288, "touch"],
] as const)(
  "in a %ipx window and a %ipx banner with a %s, a task under way says what it waits for, and all of its row opens its chat",
  async (viewport, width, pointer) => {
    const touch = pointer === "touch";
    await withRenderedPage(
      {
        viewport: { width: viewport, height: 1600 },
        touch,
        html: dark(
          css + THEME + TOUCH_TYPE,
          drawn("banner: every task under way"),
          width,
          LIVE_FONT,
        ),
      },
      async (page) => {
        await page.addStyleTag({ content: UNFOLDED });
        const rows = await page.evaluate(() => {
          const shown = (el: Element | null) => el !== null && el.getBoundingClientRect().width > 0;
          const canvas = document.createElement("canvas").getContext("2d")!;
          /** A color as it is drawn on the banner. */
          const drawnAs = (color: string) => {
            for (const fill of ["#1f1f20", color]) {
              canvas.fillStyle = fill;
              canvas.fillRect(0, 0, 1, 1);
            }
            return [...canvas.getImageData(0, 0, 1, 1).data].slice(0, 3);
          };
          return [...document.querySelectorAll<HTMLElement>("[data-captain-body] li")].map((li) => {
            const link = li.querySelector<HTMLElement>("a:has([data-captain-title])");
            const fact = li.querySelector("[data-captain-fact]")!;
            const word = fact.querySelector(".truncate")!;
            const lit = getComputedStyle(word).color;
            const bars = [...fact.querySelectorAll("[aria-hidden] > *")].map(
              (el) => getComputedStyle(el).backgroundColor,
            );
            const bar = bars.indexOf(lit);
            const apart = bars.flatMap((color, n) =>
              n === bar
                ? []
                : [Math.max(...drawnAs(color).map((c, i) => Math.abs(c - drawnAs(lit)[i]!)))],
            );
            const box = li.getBoundingClientRect();
            // From edge to edge: the row's own link, another control, or nothing to press.
            const under = [...Array(60).keys()].map((n) => {
              const x = box.left + 1 + (n * (box.width - 2)) / 59;
              const hit = document.elementFromPoint(x, box.top + box.height / 2)!;
              const control = hit.closest("a, button");
              return control === null ? "nothing" : control === link ? "row" : "other";
            });
            return {
              key: li.querySelector("[data-captain-row-task]")!.textContent!,
              status: li.querySelector("[data-icon]")?.getAttribute("data-icon") ?? null,
              word: word.textContent,
              cut: word.scrollWidth > word.clientWidth,
              bar,
              /** How far the lit bar's color is from the nearest other one's, of 255. */
              stands: Math.min(...apart),
              clock: li.querySelector("time")?.textContent ?? null,
              opens: link?.title.split("\n").at(-1) ?? null,
              under: [...new Set(under)].toSorted(),
              controls: li.querySelectorAll("a, button").length,
              nested: li.querySelectorAll(":is(a, button) :is(a, button)").length,
              pr: shown(li.querySelector("[data-testid=captain-task-pr-link]")),
              more: shown(li.querySelector("[data-testid=captain-task-pr-overflow]")),
              overflow: li.scrollWidth - li.clientWidth,
              height: box.height,
            };
          });
        });
        const thread = "Opens the Implement thread";
        expect(
          rows.map(
            ({ key, status, word, bar, clock, opens }) =>
              [key.slice(-3), status, word, bar, clock, opens] as const,
          ),
        ).toEqual([
          ["137", "GitMerge", "Ready", 3, null, thread],
          // No crew: text, for it has no chat, and this one has no change to open either.
          ["138", "GitMerge", "Ready", 3, null, null],
          ["139", "Clock", "Needs Captain", 1, "6d", thread],
          ["140", "Eye", "Review", 2, "1h 02m", "Opens the Review thread"],
          ["141", "MessageQuestion", "Needs you", 1, null, thread],
          // No crew yet: Tasks' own glyph, which is no icon.
          ["142", null, "In progress", 1, null, null],
          ["144", "AlertTriangle", "Errored", 1, null, thread],
          ["145", "MessageSquare", "Idle", 1, null, thread],
          ["146", "Play", "Build", 1, null, thread],
          ["147", "Play", "Findings", 2, "1m 29s", thread],
          // Reviewed: merging after Ship; back from crew with a new head; crew still at that.
          ["150", "GitMerge", "Merge", 3, null, thread],
          ["151", "Clock", "Needs Captain", 3, "6d", thread],
          ["152", "Play", "Updating", 3, "1m 29s", thread],
          ["153", "Play", "Build", 1, "12m 34s", thread],
          ["154", "Play", "Build", 1, "47h 59m", thread],
          ["143", "Play", "Build", 1, "1m 29s", thread],
        ]);
        for (const row of rows) {
          expect(row, row.key).toMatchObject({ overflow: 0, nested: 0, cut: false });
          expect(row.stands, `${row.key}: its lit bar stands out`).toBeGreaterThanOrEqual(48);
          if (touch) expect(row.height, row.key).toBeGreaterThanOrEqual(44);
          const [opens, several] = [row.opens !== null, row.key.endsWith("137")];
          expect(row.pr, row.key).toBe(/(13[78]|15[01])$/u.test(row.key));
          // A narrow row leaves the other PRs out.
          expect(row.more, row.key).toBe(several && width >= 512);
          // One control for the whole row. Only its pull requests, in front, keep their own.
          const own = opens ? "row" : "nothing";
          expect(row.under, row.key).toEqual(row.pr ? [own, "other"].toSorted() : [own]);
          expect(row.controls, row.key).toBe(Number(opens) + Number(row.pr) + Number(several));
        }
        if (touch) expect(await layoutIssues(page)).toEqual([]);
      },
    );
  },
  60_000,
);

test.each([
  [1280, 1200, "mouse"],
  [1280, 512, "touch"],
  [1280, 400, "mouse"],
  [1280, 320, "mouse"],
  // What a phone's side panel leaves its rows.
  [390, 319, "touch"],
] as const)(
  "in a %ipx window and a %ipx Overview with a %s, a task's row says what it waits for, and all of it opens its chat",
  async (viewport, width, pointer) => {
    const touch = pointer === "touch";
    await withRenderedPage(
      {
        viewport: { width: viewport, height: 1600 },
        touch,
        html: pageHtml(css + TOUCH_TYPE, drawn(OVERVIEW_TASKS), width, LIVE_FONT),
      },
      async (page) => {
        const rows = await page.evaluate(() =>
          [...document.querySelectorAll<HTMLElement>('li[class*="@container/task"]')].map((li) => {
            const link = li.querySelector<HTMLElement>("a")!;
            const spans = [...link.children] as HTMLElement[];
            const [title, key, word] = spans.slice(1);
            const box = li.getBoundingClientRect();
            const under = [...Array(60).keys()].map((n) => {
              const x = box.left + 1 + (n * (box.width - 2)) / 59;
              const hit = document.elementFromPoint(x, box.top + box.height / 2)!;
              const control = hit.closest("a, button");
              return control === null ? "nothing" : control === link ? "row" : "other";
            });
            return {
              key: key!.textContent!.slice(-3),
              word: word?.textContent ?? null,
              clock: li.querySelector<HTMLElement>("time")?.checkVisibility()
                ? li.querySelector("time")!.textContent
                : null,
              wide: box.width >= 384,
              opens: link.title.split("\n").at(-1)!,
              under: [...new Set(under)].toSorted(),
              controls: li.querySelectorAll("a, button").length,
              nested: li.querySelectorAll(":is(a, button) :is(a, button)").length,
              overflow: li.scrollWidth - li.clientWidth,
              height: box.height,
              title: title!.getBoundingClientRect().width / box.width,
              keyEnds: key!.getBoundingClientRect().right - box.left,
              wordEnds: word && word.getBoundingClientRect().right - box.left,
              wordStarts: word && word.getBoundingClientRect().left - box.left,
            };
          }),
        );
        const thread = "Opens the Implement thread";
        const linear = (key: string) => `Open GAMESTUDIO-${key} in Linear`;
        expect(
          rows.map(({ key, word, clock, opens }) => [key, word, clock, opens] as const),
        ).toEqual(
          (
            [
              ["140", "Review", "1h 02m", "Opens the Review thread"],
              ["141", "Needs you", null, thread],
              ["146", "Build", null, thread],
              ["147", "Findings", "1m 29s", thread],
              ["152", "Updating", "1m 29s", thread],
              ["153", "Build", "12m 34s", thread],
              ["154", "Build", "47h 59m", thread],
              ["143", "Build", "1m 29s", thread],
              ["139", "Needs Captain", "6d", thread],
              ["142", "In progress", null, linear("142")],
              ["144", "Errored", null, thread],
              ["145", "Idle", null, thread],
              ["150", "Merge", null, thread],
              ["151", "Needs Captain", "6d", thread],
              // Their group's heading says it: Ready to ship, Stopped, Not started.
              ["137", null, null, thread],
              ["138", null, null, linear("138")],
              ["148", null, null, thread],
              ["149", null, null, linear("149")],
            ] as const
          ).map(([key, word, clock, opens], n) => [key, word, rows[n]!.wide ? clock : null, opens]),
        );
        // A phone's side panel has room for the title or for the clock.
        expect(new Set(rows.map((row) => row.wide))).toEqual(new Set([width >= 400]));
        for (const row of rows) {
          const stopped = row.key === "148";
          expect(row, row.key).toMatchObject({ overflow: 0, nested: 0 });
          expect(row.under, row.key).toEqual(stopped ? ["other", "row"] : ["row"]);
          expect(row.controls, row.key).toBe(stopped ? 2 : 1);
          expect(row.title, `${row.key}: its title`).toBeGreaterThanOrEqual(
            width < 400 ? 0.4 : 0.3,
          );
          if (touch) expect(row.height, row.key).toBeGreaterThanOrEqual(44);
        }
        // Every row with a word has it in one lane, after its key's and before its clock's.
        const said = rows.filter((row) => row.word !== null);
        for (const edge of ["keyEnds", "wordStarts", "wordEnds"] as const) {
          const at = said.map((row) => Math.round(row[edge]!));
          expect(new Set(at).size, `${edge}: ${at}`).toBe(1);
        }
        if (touch) expect(await layoutIssues(page)).toEqual([]);
      },
    );
  },
  60_000,
);

test("what came of a Continue lies in front of its row's link, whose ring has the row's corners", () =>
  onPhone(drawn(STOPPED), BANNER, async (page) => {
    const seen = await page.evaluate(() => {
      const note = document.querySelector("li output")!;
      const row = note.closest("li")!;
      const box = note.getBoundingClientRect();
      const hit = document.elementFromPoint(box.x + box.width / 2, box.y + 8)!;
      return {
        note: note.contains(hit),
        row: getComputedStyle(row).borderRadius,
        ring: getComputedStyle(row.querySelector("a")!, "::after").borderRadius,
      };
    });
    expect(seen).toMatchObject({ note: true, ring: seen.row });
    expect(Number.parseFloat(seen.ring)).toBeGreaterThan(0);
  }));

/** What bb gives a thread: all of a phone, and under two bars from 768px. */
const paneOf = (width: number, height: number) => (width < 768 ? height : height - 96);
const inPane = (body: string, width: number, height: number) =>
  `<div data-thread-window style="container-type:size;height:${paneOf(width, height)}px">${body}</div>`;
/** What is left of that above bb's composer, and below a phone's header. */
const roomOf = ([width, height]: readonly [number, number]) =>
  width < 768 ? Math.max(132, height - 200 - 48) : Math.max(138, paneOf(width, height) - 178);
/** The banner as wide as its thread, or as its pane: under the sidebar's share on a phone held sideways. */
const inThread = <T,>(
  body: string,
  style: string,
  [width, height, pane]: readonly [number, number, number?],
  use: (page: Page) => Promise<T>,
) =>
  withRenderedPage(
    {
      viewport: { width, height },
      touch: width < 1000,
      html: pageHtml(
        style,
        inPane(body, width, height),
        pane ?? (width >= 640 && width < 1000 ? 476 : Math.min(width - 32, 728)),
      ),
    },
    use,
  );

/** The open item's text, trouble, first image and answers, as they stand in the banner. */
const readOpen = (page: Page) =>
  page.evaluate(() => {
    const box = (selector: string) => document.querySelector(selector)?.getBoundingClientRect();
    const frame = box("[data-testid=captain-needs-you]")!;
    const list = document.querySelector<HTMLElement>("[data-captain-body]")!;
    const view = list.getBoundingClientRect();
    const answers = document.querySelector<HTMLElement>("[data-captain-answers]")!;
    const controls = [...answers.querySelectorAll("button, a, textarea")]
      .map((el) => el.getBoundingClientRect())
      .filter(({ width }) => width > 0);
    const line = answers.getBoundingClientRect().top;
    /** In view: inside the list, and above the answers that stay in front of it. */
    const clear = (rect: DOMRect | undefined) =>
      rect === undefined
        ? undefined
        : rect.top >= view.top - 0.5 && rect.bottom <= Math.min(view.bottom, line) + 0.5;
    return {
      height: frame.height,
      scrolls: list.scrollHeight > list.clientHeight + 1,
      sideways: [list, answers].some((el) => el.scrollWidth > el.clientWidth),
      answers: controls.every((c) => c.top >= view.top && c.bottom <= view.bottom + 0.5),
      answersTop: line,
      trouble: clear(box("[data-testid=ship-trouble]")),
      image: clear(box("[data-captain-image]")),
      textEnd: (box("[data-captain-text]")?.bottom ?? 0) <= line,
    };
  });
/** Brings the open item to one end of the list, as a finger would. */
const scrollItem = (page: Page, block: ScrollLogicalPosition) =>
  page.evaluate(
    (to) => document.querySelector("[data-captain-item][data-open]")!.scrollIntoView({ block: to }),
    block,
  );
/** The answers, and what is wrong, that cannot be scrolled into the list whole with nothing in front. */
const outOfReach = (page: Page) =>
  page.evaluate(() => {
    const list = document.querySelector("[data-captain-body]")!;
    const parts = [
      ...document.querySelectorAll("[data-testid=ship-trouble] > *"),
      ...document.querySelectorAll("[data-captain-answers] :is(button, a, textarea)"),
    ];
    return parts
      .filter((el) => {
        el.scrollIntoView({ block: "nearest" });
        const box = el.getBoundingClientRect();
        const view = list.getBoundingClientRect();
        const front = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
        const whole = box.top >= view.top - 0.5 && box.bottom <= view.bottom + 0.5;
        return !whole || !el.contains(front);
      })
      .map((el) => el.textContent || el.getAttribute("aria-label"));
  });
/** Below 34rem of window height there is no room to keep the answers in front of the text. */
const pins = (height: number) => height > 544;

const SHOT = "The Needs you banner after the fix, with a caption longer than one line of a phone";
const shot = (id: string, width = 1600, height = 900) =>
  A.itemImage(id, `${SHOT} ${id}`, width, height, F.CAPTAIN);
const PAIR = `Before and after, on a phone.\n\n${shot("1")} ${shot("2")}\n\nThe row stays.`;
const LONG_TEXT =
  "One more line of the reason, long enough to take two lines on a phone.\n\n".repeat(20);
/** Shows the whole of a long text. jsdom lays nothing out, so its chevron is there but hidden. */
const readWhole = () =>
  fireEvent.click(document.querySelector<HTMLElement>("[data-captain-more]")!);

/** The keyboard's ring on the first answer: solid, 2px or more, and cut by nothing around it. */
const focusRing = async (page: Page) => {
  await page.keyboard.press("Tab");
  return page.evaluate(() => {
    const answer = document.querySelector<HTMLElement>("[data-captain-answers] button")!;
    answer.focus({ focusVisible: true } as FocusOptions);
    const { outlineStyle, outlineWidth, outlineOffset } = getComputedStyle(answer);
    const reach = Number.parseFloat(outlineWidth) + Number.parseFloat(outlineOffset);
    const box = answer.getBoundingClientRect();
    let whole = true;
    for (let up = answer.parentElement; up !== null; up = up.parentElement) {
      if (getComputedStyle(up).overflowX === "visible") continue;
      const edge = up.getBoundingClientRect();
      whole &&= box.left - reach >= edge.left && box.right + reach <= edge.right;
      whole &&= box.top - reach >= edge.top && box.bottom + reach <= edge.bottom;
    }
    return { solid: outlineStyle === "solid", wide: Number.parseFloat(outlineWidth) >= 2, whole };
  });
};

/** The banner over `queue` with the item `key` open, and the styles it needs. */
async function openMarkup(queue: Queue, key: string, then?: Step, ov?: Overrides) {
  const update = queue.notes?.find((note) => note.key === key && note.noteKind !== "blocker");
  const body = await capture(renderBanner(queue, ov), async (slot) => {
    await (update ? openUpdate(key) : open(key))(slot);
    await then?.(slot);
  });
  return { body, style: (await compileCss(body)) + CONTROLS_CSS + TOUCH_TYPE };
}

describe("an open item's answers stay in view", () => {
  const long = { detail: LONG_TEXT };
  test.each<[string, Queue, string, Step?]>([
    ["a question", { asks: [decision] }, decision.key],
    [
      "a question, its long text open",
      { asks: [{ ...decision, ...long }] },
      decision.key,
      readWhole,
    ],
    [
      "a question with three images",
      { asks: [{ ...decision, detail: [1, 2, 3].map((i) => shot(String(i))).join("\n\n") }] },
      decision.key,
    ],
    [
      "a ship question, its long reason open",
      { asks: [{ ...ship, ...long }] },
      ship.key,
      readWhole,
    ],
    ["a plan", { asks: [{ ...F.plan, ...long }] }, F.plan.key],
    ["a plan read in place", { asks: [{ ...F.plan, ...long }] }, F.plan.key, readWhole],
    ["a Captain problem", { asks: [health] }, health.key],
    ["a crew thread's secret", { crew: [F.secret] }, F.secret.key],
    [
      "one of many",
      { ...EVERY_KIND, asks: [...EVERY_KIND.asks!, { ...F.improve, id: "a90", key: "ask:a90" }] },
      "ask:a90",
    ],
  ])(
    "%s",
    async (_, queue, key, then) => {
      const { body, style } = await openMarkup(queue, key, then, { ...A.imageRpc, ...reviews });
      for (const size of [
        [1280, 900],
        [390, 844],
        [390, 480],
        // A phone held sideways.
        [844, 390],
      ] as const) {
        const at = size.join("×");
        await inThread(body, style, size, async (page) => {
          // As the banner does when a row opens.
          await scrollItem(page, "nearest");
          const first = await readOpen(page);
          expect(first.height, at).toBeLessThanOrEqual(roomOf(size));
          expect(first.sideways, at).toBe(false);
          if (pins(size[1])) {
            expect(first.answers, `${at}, as it opens`).toBe(true);
            await scrollItem(page, "end");
            const last = await readOpen(page);
            // The text ends above them, and reading it moved nothing from under the finger.
            expect([last.answers, last.textEnd], `${at}, read to the end`).toEqual([true, true]);
            if (Object.values(queue).flat().length === 1)
              expect(last.answersTop, at).toBeCloseTo(first.answersTop, 0);
          }
          expect(await outOfReach(page), at).toEqual([]);
          expect(await focusRing(page), at).toEqual({ solid: true, wide: true, whole: true });
        });
      }
    },
    60_000,
  );
});

/** Boxes that share any ground, a rounding pixel aside. */
const meet = (a: Box, b: Box) =>
  a.x < b.x + b.width - 0.5 &&
  b.x < a.x + a.width - 0.5 &&
  a.y < b.y + b.height - 0.5 &&
  b.y < a.y + a.height - 0.5;
type Box = { x: number; y: number; width: number; height: number };

test.each<[width: number, pointer: "mouse" | "touch", window: number]>([
  [512, "mouse", 1280],
  [512, "touch", 700],
  [728, "mouse", 1280],
  [728, "touch", 760],
])(
  "at %ipx with a %s, window %i, an open row's chevron is clear of its closed row's buttons, and the end of its title closes it",
  async (width, pointer, window) => {
    // In a tall window the list's head slides to where the chevron was, with its Ship N ready.
    const lists = SURFACES.find(({ name }) => name.startsWith("banner: three lists"))!;
    windowWidth = window;
    const { body, style } = await openMarkup(EVERY_KIND, ship.key, undefined, reviews);
    const head = await lists.html();
    windowWidth = PHONE_WIDTH;
    const read = <T,>(html: string, sheet: string, use: (page: Page) => Promise<T>) =>
      withRenderedPage(
        {
          viewport: { width: window, height: 1600 },
          touch: pointer === "touch",
          html: pageHtml(sheet, html, width),
        },
        async (page) => {
          await page.addStyleTag({ content: UNFOLDED });
          return use(page);
        },
      );
    /** What is pressed at each of `xs`, from the row's right edge, `y` down from its top. */
    const pressed = (page: Page, at: { xs: number[]; y: number }) =>
      page.evaluate(
        ({ xs, y, key }) => {
          const row = document
            .querySelector(`[data-captain-item="${key}"]`)!
            .getBoundingClientRect();
          return xs.map((x) => {
            const button = document.elementFromPoint(row.right - x, row.y + y)!.closest("button");
            return button?.hasAttribute("data-captain-toggle") ? "toggles" : button?.ariaLabel;
          });
        },
        { ...at, key: ship.key },
      );
    const mark = await read(body, style, async (page) => {
      const seen = await page.evaluate((key) => {
        const li = document.querySelector(`[data-captain-item="${key}"]`)!;
        const row = li.getBoundingClientRect();
        const chevron = li.querySelector('[data-icon="ChevronUp"]')!.getBoundingClientRect();
        return {
          left: row.right - chevron.left,
          right: row.right - chevron.right,
          y: (chevron.top + chevron.bottom) / 2 - row.y,
        };
      }, ship.key);
      // A finger that aims for it lands up to half its width to either side.
      const middle = (seen.left + seen.right) / 2;
      const around = await pressed(page, {
        // The last two are where Dismiss once was.
        xs: [...[22, 14, 0, -14, -22].map((n) => middle + n), 60, 12],
        y: seen.y,
      });
      expect(new Set(around)).toEqual(new Set(["toggles"]));
      return seen;
    });
    const closed = await read(drawn("banner: every kind, closed"), css + TOUCH_TYPE, (page) =>
      pressed(page, { xs: [mark.left, (mark.left + mark.right) / 2, mark.right], y: mark.y }),
    );
    expect(closed).toEqual(["toggles", "toggles", "toggles"]);
    const headStyle = (await compileCss(head)) + CONTROLS_CSS + TOUCH_TYPE;
    const shipAll = await read(head, headStyle, (page) =>
      page.getByRole("button", { name: /^Ship 3/u }).evaluate((button) => {
        const edge = button.closest("[data-testid=captain-needs-you]")!.getBoundingClientRect();
        return edge.right - button.getBoundingClientRect().left;
      }),
    );
    expect(mark.right - shipAll).toBeGreaterThanOrEqual(8);
  },
  60_000,
);

test.each([
  [1280, 728],
  [704, 672],
  [390, BANNER],
])("in a touch window %ipx wide a row keeps a finger's height as it is sent", (window, width) =>
  withRenderedPage(
    {
      viewport: { width: window, height: 1600 },
      touch: true,
      html: pageHtml(css + TOUCH_TYPE, drawn("banner: every kind, closed"), width),
    },
    async (page) => {
      const heights = await page.locator("[data-captain-item]").evaluateAll((all) =>
        all.map((li) => ({
          sent: li.querySelector("[data-captain-sent]") !== null,
          height: li.getBoundingClientRect().height,
        })),
      );
      expect(heights.filter(({ sent }) => sent).length).toBeGreaterThan(0);
      for (const { sent, height } of heights)
        expect(height, sent ? "sent" : "closed").toBeGreaterThanOrEqual(44);
      // On one line the two are as tall as each other, a divider aside.
      if (width >= 672)
        expect(Math.max(...heights.map((each) => each.height))).toBeLessThanOrEqual(45);
    },
  ),
);

test.each([1200, 512, BANNER, 328])(
  "opening a row %ipx wide moves neither its icon, its title nor its task sideways",
  async (width) => {
    const { body, style } = await openMarkup(EVERY_KIND, ship.key, undefined, reviews);
    const starts = (html: string, sheet: string) =>
      withRenderedPage(
        {
          viewport: { width: width < 500 ? width + 32 : 1280, height: 1600 },
          touch: width < 500,
          html: pageHtml(sheet, html, width),
        },
        (page) =>
          page.evaluate((key) => {
            const li = document.querySelector(`[data-captain-item="${key}"]`)!;
            const task = li.querySelector(
              "[data-captain-row-task], [data-testid=captain-task-key]",
            )!;
            return [
              li.querySelector("[data-icon]")!,
              li.querySelector("[data-captain-title]")!,
              task,
            ].map((el) => Math.round(el.getBoundingClientRect().x - li.getBoundingClientRect().x));
          }, ship.key),
      );
    const closed = await starts(drawn("banner: every kind, closed"), css + TOUCH_TYPE);
    const opened = await starts(body, style);
    // On one line, the task has a lane of its own instead.
    const shared = width >= 672 ? 2 : 3;
    expect(opened.slice(0, shared)).toEqual(closed.slice(0, shared));
  },
  60_000,
);

/** How an open item's Dismiss stands among its buttons. Runs in the page. */
const readDismiss = () => {
  const row = document.querySelector("[data-captain-item][data-open]")!;
  const title = row.querySelector("[data-captain-title]")!;
  const button = row.querySelector<HTMLElement>("[data-captain-dismiss]:not(details *)")!;
  const line = [...button.parentElement!.querySelectorAll<HTMLElement>("button, a")];
  const boxes = line.map((each) => each.getBoundingClientRect());
  const box = button.getBoundingClientRect();
  const view = document.querySelector("[data-captain-body]")!.getBoundingClientRect();
  const clock = line.find((each) => each.matches("[data-captain-snooze]"));
  const sees = (each: Element, x: number, y: number) =>
    each.contains(document.elementFromPoint(x, y));
  const word = [...button.querySelectorAll("span"), button].some(
    (each) => each.offsetWidth > 0 && each.innerText.trim() === "Dismiss",
  );
  const cross = button.querySelector("[data-icon=X]")?.getBoundingClientRect().width ?? 0;
  const toggle = title.closest("[data-captain-toggle]")!;
  const { right } = title.getBoundingClientRect();
  const end = toggle.querySelector("[data-icon=ChevronUp]")?.getBoundingClientRect().left;
  const { paddingRight } = getComputedStyle(toggle);
  return {
    inTitle: toggle.parentElement!.querySelectorAll("[data-captain-dismiss]").length,
    last: line.at(-1) === button,
    lines: new Set(boxes.map(({ y }) => Math.round(y))).size,
    heights: new Set(boxes.map(({ height }) => Math.round(height))).size,
    apart: boxes.every((each, n) => n === 0 || each.left >= boxes[n - 1]!.right - 0.5),
    cut: line.flatMap((each) =>
      [...each.querySelectorAll<HTMLElement>(".truncate")]
        .filter((text) => text.scrollWidth > text.clientWidth)
        .map((text) => text.textContent),
    ),
    inside: box.right <= view.right && boxes[0]!.left >= view.left - 4,
    says: word
      ? cross === 0
      : button.title === "Dismiss" &&
        button.ariaLabel!.startsWith("Dismiss ") &&
        cross > 0 &&
        Math.abs(box.width - clock!.getBoundingClientRect().width) < 0.5,
    short: matchMedia("(pointer: coarse)").matches
      ? [clock, button]
          .filter((each) => each !== undefined)
          .filter((each) => {
            const { left, right: to, top, height } = each.getBoundingClientRect();
            const middle = (left + to) / 2;
            return ![-21, 21].every((by) => sees(each, middle + by, top + height / 2));
          })
          .map((each) => each.ariaLabel)
      : [],
    inView: box.top >= view.top - 0.5 && box.bottom <= view.bottom + 0.5,
    titleGap: (end ?? toggle.getBoundingClientRect().right - parseFloat(paddingRight)) - right,
  };
};

describe("Dismiss has a place of its own", () => {
  const third = { ...ship, options: ["Ship", "Hold", LEGACY_OPTION] };
  /** What a Captain words itself may be cut, but no answer of the banner's own. */
  const LONG_WORDS = new Set([LEGACY_OPTION, `Open ${LONG_TASK_KEY}`, F.access.link!.label]);
  test.each<[string, Queue, string]>([
    ["a question", { asks: [decision] }, decision.key],
    ["a question with a long text", { asks: [{ ...decision, detail: LONG_TEXT }] }, decision.key],
    ["access", { asks: [F.access] }, F.access.key],
    ["an improvement", { asks: [F.improve] }, F.improve.key],
    ["a plan", { asks: [{ ...F.plan, detail: LONG_TEXT }] }, F.plan.key],
    ["guided steps", { asks: [F.steps] }, F.steps.key],
    ["a ship question", { asks: [ship] }, ship.key],
    ["a ship question with a third choice", { asks: [third] }, ship.key],
    ["a crew thread's form", { crew: [F.sudo] }, F.sudo.key],
    ["a crew thread's plan", { crew: [F.planRequest] }, F.planRequest.key],
    ["a Captain problem", { asks: [health] }, health.key],
    ["a problem with nothing to press", { asks: [{ ...health, action: null }] }, health.key],
    ["a blocker", { notes: [F.note("n3", "blocker")] }, "note:n3"],
    [
      "a blocker with a page to open",
      { notes: [F.note("n3", "blocker", { link: F.access.link! })] },
      "note:n3",
    ],
    ["an update", { notes: [F.note("n1", "answer")] }, "note:n1"],
    [
      "an update that leads to its task",
      { notes: [F.note("n1", "answer", { messageSeq: null, task: LONG_TASK_KEY })] },
      "note:n1",
    ],
    [
      "an update that leads nowhere",
      { notes: [F.note("n1", "answer", { task: null, messageSeq: null })] },
      "note:n1",
    ],
    ["one of many", EVERY_KIND, ship.key],
  ])(
    "last of an open item's buttons: %s",
    async (_, queue, key) => {
      const { body, style } = await openMarkup(queue, key, undefined, {
        ...A.imageRpc,
        ...reviews,
      });
      for (const size of [
        [1280, 900],
        [390, 844],
        [320, 568],
        // Narrow panes beside others, on a computer and on a tablet.
        [1280, 900, 512],
        [1280, 900, 400],
        [900, 768, 300],
      ] as const) {
        const at = size.join("×");
        await inThread(body, style, size, async (page) => {
          for (const block of ["nearest", "end"] as const) {
            await scrollItem(page, block);
            const seen = await page.evaluate(readDismiss);
            // Three choices, the clock and Dismiss leave a phone too little for all of their words.
            const short = queue.asks?.[0] === third && (size[2] ?? size[0]) < 416;
            const cut = seen.cut.filter(
              (text) => !LONG_WORDS.has(text) && !(short && text === "Request changes"),
            );
            expect({ ...seen, cut }, `${at}, ${block}`).toMatchObject({
              inTitle: 0,
              // It is the last on a line of buttons as tall as it is, none cut or over another.
              last: true,
              lines: 1,
              heights: 1,
              apart: true,
              cut: [],
              inside: true,
              // The word, or an X as wide as the clock beside it that has the word for a tooltip.
              says: true,
              // A finger has 44px of each, whatever it has beside it.
              short: [],
              inView: true,
              // The title has all the room up to its chevron.
              titleGap: expect.any(Number),
            });
            expect(seen.titleGap, at).toBeLessThanOrEqual(6.5);
          }
          expect(await sideways(page), at).toEqual([]);
        });
      }
    },
    60_000,
  );

  test("the X takes the word's place only where a row has no room for it", async () => {
    const word = async (
      item: AskItem | typeof F.sudo | typeof health,
      size: readonly [number, number],
    ) => {
      const queue = item.kind === "ask" ? { asks: [item] } : { crew: [item] };
      const { body, style } = await openMarkup(queue, item.key, undefined, reviews);
      return inThread(body, style, size, (page) =>
        page.getByText("Dismiss", { exact: true }).isVisible(),
      );
    };
    const sizes = [
      [320, 568],
      [390, 844],
      [1280, 900],
    ] as const;
    const across = async (item: Parameters<typeof word>[0]) => {
      const seen: boolean[] = [];
      for (const size of sizes) seen.push(await word(item, size));
      return seen;
    };
    expect(await across(ship)).toEqual([false, false, true]);
    expect(await across({ ...F.plan, detail: PAIR })).toEqual([false, false, true]);
    expect(await across(F.sudo)).toEqual([false, true, true]);
    // Beside the clock alone there is room at any width.
    expect(await across({ ...health, action: null })).toEqual([true, true, true]);
    expect(await across(decision)).toEqual([true, true, true]);
    expect(await across(F.steps)).toEqual([true, true, true]);
  }, 60_000);

  test("guided steps keep it in view over a long step, with word of a refusal under it", async () => {
    const steps = F.STEPS.map((step) => ({ ...step, body: LONG_TEXT }));
    const { body, style } = await openMarkup(
      { asks: [{ ...F.steps, steps }] },
      F.steps.key,
      async (slot) => {
        fireEvent.click(document.querySelector("[data-step=now] [data-captain-answer]")!);
        await slot.findByText(/no such step/u);
      },
      { moveSteps: () => Promise.reject(new Error("no such step")) },
    );
    for (const size of [
      [1280, 900],
      [390, 844],
    ] as const)
      await inThread(body, style, size, async (page) => {
        for (const block of ["start", "end"] as const) {
          await scrollItem(page, block);
          const at = `${size.join("×")}, ${block}`;
          expect((await page.evaluate(readDismiss)).inView, at).toBe(true);
          const said = (await page.getByText("no such step").boundingBox())!;
          const button = (await page.locator("[data-captain-dismiss]").boundingBox())!;
          const view = (await page.locator("[data-captain-body]").boundingBox())!;
          expect(said.y, at).toBeGreaterThanOrEqual(button.y + button.height);
          expect(said.y + said.height, at).toBeLessThanOrEqual(view.y + view.height);
        }
      });
  }, 30_000);

  const closed = <T,>(width: number, by: Pointer, use: (page: Page) => Promise<T>) =>
    withRenderedPage(
      {
        viewport: { width: width < 500 ? width + 32 : 1280, height: 1600 },
        touch: by === "a finger",
        hybrid: by === "a finger beside a mouse",
        html: pageHtml(css + TOUCH_TYPE, drawn("banner: every kind, closed"), width),
      },
      async (page) => {
        page.setDefaultTimeout(5_000);
        await page.addStyleTag({ content: UNFOLDED });
        return use(page);
      },
    );
  type Pointer = "a mouse" | "a finger" | "a finger beside a mouse";
  const openRows = (page: Page) =>
    page.locator("[data-captain-item]:not(:has([data-captain-sent]))").all();

  // Either side of the width where a row folds, and a phone.
  test.each<[number, Pointer]>([
    [1200, "a finger beside a mouse"],
    [720, "a mouse"],
    [512, "a finger"],
    [511, "a mouse"],
    [BANNER, "a finger"],
  ])(
    "anywhere on a closed row %ipx wide, %s opens it or presses a button that was in sight",
    async (width, by) =>
      closed(width, by, async (page) => {
        // Nothing here answers a click, so each says only what it landed on.
        await page.evaluate(() => {
          const pressed: (string | null)[] = [];
          Object.assign(window, { pressed });
          addEventListener("click", ({ target }) => {
            const button = (target as Element).closest("button");
            pressed.push(
              button &&
                (button.ariaExpanded === null ? button.ariaLabel || button.textContent : "opens"),
            );
          });
        });
        const pressedNow = () =>
          page.evaluate(() =>
            (window as never as { pressed: (string | null)[] }).pressed.splice(0),
          );
        // Playwright's own touch would make the finger the page's first pointer.
        const cdp = await page.context().newCDPSession(page);
        const press = async (x: number, y: number) => {
          if (by === "a mouse") return page.mouse.click(x, y);
          await cdp.send("Input.dispatchTouchEvent", {
            type: "touchStart",
            touchPoints: [{ x, y }],
          });
          await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        };
        const rows = await openRows(page);
        expect(rows.length).toBeGreaterThan(8);
        let presses = 0;
        let taps = 0;
        for (const row of rows) {
          await page.mouse.move(0, 1500);
          const inSight = await row.evaluate((li) =>
            [...li.querySelectorAll<HTMLElement>("button:not([aria-expanded])")]
              .filter((el) =>
                el.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
              )
              .map((el) => el.ariaLabel || el.textContent),
          );
          expect(inSight.some((name) => name!.startsWith("Dismiss"))).toBe(width >= 512);
          const box = (await row.boundingBox())!;
          const key = await row.getAttribute("data-captain-item");
          for (let x = box.x + 8; x < box.x + box.width - 8; x += by === "a mouse" ? 29 : 53) {
            const y = box.y + box.height * [0.25, 0.5, 0.75][taps++ % 3]!;
            await press(x, y);
            const landed = await pressedNow();
            presses += landed.length;
            for (const name of landed) {
              expect(["opens", ...inSight], `${key} at ${Math.round(x - box.x)}`).toContain(name);
            }
          }
        }
        expect(taps).toBeGreaterThan(50);
        expect(presses).toBe(taps);
      }),
    60_000,
  );

  test.each([720, 512, 511, 288])(
    "on a closed row %ipx wide it leaves every word its room, and nothing moves for the pointer",
    async (width) =>
      closed(width, "a mouse", async (page) => {
        for (const row of await openRows(page)) {
          const key = (await row.getAttribute("data-captain-item"))!;
          // The words and buttons on show, and where each stands.
          const read = () =>
            row.evaluate((li) => {
              // From the row itself: the list may scroll to bring it under the pointer.
              const { top } = li.getBoundingClientRect();
              return [...li.querySelectorAll("button, [data-captain-title], [title], [data-icon]")]
                .filter((el) => !el.matches("[data-captain-toggle]"))
                .map((el, nth) => {
                  const { x, y, width: w, height } = el.getBoundingClientRect();
                  const { visibility } = getComputedStyle(el);
                  const of = el.textContent || el.getAttribute("title") || "";
                  return { nth, of, visibility, x, y: y - top, width: w, height };
                })
                .filter((each) => each.visibility !== "hidden" && each.width > 0);
            });
          await page.mouse.move(0, 1500);
          const rest = await read();
          const height = (await row.boundingBox())!.height;
          await row.hover({ position: { x: 40, y: 12 } });
          const over = await read();
          expect((await row.boundingBox())!.height, key).toBe(height);
          expect(over, key).toEqual(rest);
          const button = row.locator("[data-captain-dismiss]");
          expect(await button.isVisible(), key).toBe(width >= 512);
          if (width < 512) continue;
          const box = rest.find(({ of }) => of === "Dismiss")!;
          const others = rest.filter((each) => each !== box && each.width > 0);
          const inside = (each: Box) => each.x >= box.x && each.x + each.width <= box.x + box.width;
          expect(
            others.filter((each) => !inside(each) && meet(box, each)),
            `${key}, covered`,
          ).toEqual([]);
          // Its row's button is before it, with a clear gap that opens the row.
          const own = (await row
            .locator("button:not([aria-expanded], [data-captain-dismiss])")
            .boundingBox())!;
          expect(box.x - own.x - own.width, key).toBeGreaterThanOrEqual(10);
          // A mouse presses no more than it sees.
          const beyond = await button.evaluate((el) => {
            const { left, right, top, bottom } = el.getBoundingClientRect();
            const y = (top + bottom) / 2;
            const x = (left + right) / 2;
            return [
              [left - 3, y],
              [right + 3, y],
              [x, top - 3],
              [x, bottom + 3],
            ].some(([atX, atY]) => el.contains(document.elementFromPoint(atX!, atY!)));
          });
          expect(beyond, key).toBe(false);
        }
        const whole = await page.getByText("2 checks failed", { exact: true }).evaluateAll((all) =>
          all.map((el) => {
            const cell = el.closest(".truncate") ?? el;
            return cell.scrollWidth <= cell.clientWidth;
          }),
        );
        expect(whole.length).toBeGreaterThan(0);
        // At the narrowest it gives way to the task's key.
        if (width > 300) expect(whole.every(Boolean), "2 checks failed").toBe(true);
      }),
    60_000,
  );

  test("the keyboard reaches a closed row's, with a ring nothing cuts", () =>
    closed(720, "a mouse", async (page) => {
      // The theme names the ring's color.
      await page.addStyleTag({ content: ":root { --ring: white }" });
      const row = (await openRows(page))[1]!;
      await row.locator("[data-captain-toggle]").focus();
      const button = row.locator("[data-captain-dismiss]");
      for (let i = 0; i < 4 && !(await button.evaluate((el) => el === document.activeElement)); i++)
        await page.keyboard.press("Tab");
      const ring = await button.evaluate((el) => {
        // The kit draws its ring as a 2px shadow around the button.
        const box = el.getBoundingClientRect();
        const li = el.closest("li")!.getBoundingClientRect();
        return {
          focused: el === document.activeElement && el.matches(":focus-visible"),
          ringed: getComputedStyle(el).boxShadow.includes("0px 0px 0px 2px"),
          whole: box.top - 2 >= li.top && box.bottom + 2 <= li.bottom,
        };
      });
      expect(ring).toEqual({ focused: true, ringed: true, whole: true });
    }));

  test("a refusal is read whole on a phone, over a long open item", async () => {
    const { body, style } = await openMarkup(
      { asks: [{ ...decision, detail: LONG_TEXT }, ship] },
      decision.key,
      async () => {
        U.dismiss(ship.key);
        await waitFor(() =>
          expect(document.querySelector("[data-captain-dismiss-failed]")).not.toBeNull(),
        );
        if (U.openKey() !== decision.key) U.toggleRow(decision.key);
      },
      {
        ...reviews,
        dismiss: () => Promise.reject(new Error("another device already answered this question")),
      },
    );
    for (const size of [
      [390, 844],
      [320, 568],
    ] as const)
      await inThread(body, style, size, async (page) => {
        const seen = await page.evaluate(() => {
          const line = document.querySelector("[data-captain-dismiss-failed]")!;
          const text = document.createRange();
          text.selectNodeContents(line);
          const { top, bottom, height } = text.getBoundingClientRect();
          let whole = true;
          for (let up = line.parentElement; up !== null; up = up.parentElement) {
            if (getComputedStyle(up).overflowY === "visible") continue;
            const edge = up.getBoundingClientRect();
            whole &&= top >= edge.top - 0.5 && bottom <= edge.bottom + 0.5;
          }
          return { whole, lines: Math.round(height / 16) };
        });
        expect(seen.whole, size.join("×")).toBe(true);
        expect(seen.lines).toBeGreaterThanOrEqual(2);
      });
  }, 30_000);

  test("a phone's closed row leaves it to the open one, except an update", async () => {
    const shown = (name: string) =>
      onPhone(drawn(`banner: ${name}`), BANNER, async (page) => {
        const buttons = await page.locator("[data-captain-dismiss]").all();
        expect(buttons.length).toBeGreaterThan(1);
        return Promise.all(buttons.map((each) => each.isVisible()));
      });
    expect(new Set(await shown("every kind, closed"))).toEqual(new Set([false]));
    expect(new Set(await shown("updates, closed"))).toEqual(new Set([true]));
  }, 60_000);
});

const troubled = (over: Partial<ShipSummary>): Overrides => ({
  ...A.imageRpc,
  shipReview: () => ({
    summary: { ...F.failedChecksSummary, ...over },
    liveHead: "moved",
    unavailableReason: null,
  }),
});
const SEVERAL: Partial<ShipSummary> = {
  verdict: "skipped",
  headMoved: { currentHead: "e".repeat(40), source: "pr" },
};
test("no window is too low to see what is wrong with a change, and to answer", async () => {
  for (const [over, notes] of [
    [{}, []],
    [SEVERAL, [F.note("n9", "result")]],
  ] as const) {
    const { body, style } = await openMarkup(
      { asks: [{ ...ship, detail: PAIR }], notes: [...notes] },
      ship.key,
      (slot) => waitFor(() => U.hasText(U.byId(slot, "ship-checks-badge"), "failed")),
      troubled(over),
    );
    for (const size of [
      [1280, 900],
      [390, 600],
      [390, 480],
      [844, 390],
      [740, 360],
    ] as const)
      await inThread(body, style, size, async (page) => {
        const at = size.join("×");
        const seen = await readOpen(page);
        expect(seen.height, at).toBeLessThanOrEqual(roomOf(size));
        if (pins(size[1])) expect(seen, at).toMatchObject({ trouble: true, answers: true });
        expect(await outOfReach(page), at).toEqual([]);
      });
  }
}, 60_000);

/** What a finger reaches as the open row's task link when its key is `text`, and what else is there. */
const readTaskLink = (page: Page, text: string) =>
  page.evaluate((key) => {
    const link = document.querySelector<HTMLElement>("[data-testid=captain-meta] a")!;
    link.querySelector("[data-testid=captain-task-key]")!.textContent = key;
    link.scrollIntoView({ block: "center" });
    const at = (x: number, y: number) => {
      const front = document.elementFromPoint(x, y);
      return front !== null && link.contains(front);
    };
    const { left, right, top, bottom } = link.getBoundingClientRect();
    const [x, y] = [(left + right) / 2, (top + bottom) / 2];
    /** How far the link goes on from its middle, by quarter pixels. */
    const reach = (dx: number, dy: number) => {
      let far = 0;
      while (at(x + dx * (far + 0.25), y + dy * (far + 0.25))) far += 0.25;
      return far;
    };
    const area = {
      left: x - reach(-1, 0),
      right: x + reach(1, 0),
      top: y - reach(0, -1),
      bottom: y + reach(0, 1),
    };
    const corners = [area.left + 0.5, area.right - 0.5].flatMap((cx) =>
      [area.top + 0.5, area.bottom - 0.5].map((cy) => at(cx, cy)),
    );
    const others = [
      ...document.querySelectorAll<HTMLElement>(
        "[data-captain-item][data-open] :is(button, a, textarea, [data-captain-toggle])",
      ),
    ].filter((el) => el !== link && el.getBoundingClientRect().width > 0);
    return {
      width: area.right - area.left,
      height: area.bottom - area.top,
      whole: corners.every(Boolean),
      covers: others
        .filter((el) => {
          const box = el.getBoundingClientRect();
          // The browser rounds what is under a point to whole pixels.
          return (
            box.left < area.right - 1 &&
            box.right > area.left + 1 &&
            box.top < area.bottom - 1 &&
            box.bottom > area.top + 1
          );
        })
        .map((el) => el.getAttribute("aria-label") ?? el.textContent),
      others: others.length,
    };
  }, text);

test.each<[string, Queue, string]>([
  ["a ship question", { asks: [ship, decision] }, ship.key],
  ["a question", { asks: [decision, ship] }, decision.key],
  ["a plan", { asks: [F.plan, ship] }, F.plan.key],
  ["a secret", { crew: [F.secret], asks: [ship] }, F.secret.key],
])(
  "%s: a finger has 44px of the task link, and nothing else gives way to it",
  async (_, queue, key) => {
    const { body, style } = await openMarkup(queue, key, undefined, reviews);
    for (const size of [
      [390, 844],
      [320, 568],
    ] as const)
      await inThread(body, style, size, async (page) => {
        for (const text of ["A-1", "BBP-198", LONG_TASK_KEY]) {
          const link = await readTaskLink(page, text);
          const at = `${size.join("×")} ${text}`;
          expect(link, at).toMatchObject({ whole: true, covers: [] });
          expect(link.others, at).toBeGreaterThan(2);
          expect(Math.min(link.width, link.height), at).toBeGreaterThanOrEqual(43.5);
        }
      });
  },
  60_000,
);

test("a ship question's facts are one line, above its reason", async () => {
  const { body, style } = await openMarkup(
    { asks: [{ ...ship, detail: PAIR }] },
    ship.key,
    (slot) => U.findId(slot, "ship-work-summary"),
  );
  for (const size of [
    [1280, 900],
    [390, 844],
    [360, 740],
  ] as const)
    await inThread(body, style, size, async (page) => {
      const seen = await page.evaluate(() => {
        const meta = document.querySelector("[data-testid=captain-meta]")!;
        const parts = [...meta.querySelectorAll("a, [data-testid=ship-work-summary] > *")];
        const middles = parts
          .map((el) => el.getBoundingClientRect())
          .map(({ top, height }) => Math.round((top + height / 2) / 4));
        const text = document.querySelector("[data-captain-text]")!.getBoundingClientRect();
        return {
          parts: parts.length,
          lines: new Set(middles).size,
          above: meta.getBoundingClientRect().bottom <= text.top,
        };
      });
      expect(seen, size.join("×")).toEqual({ parts: 3, lines: 1, above: true });
    });
}, 30_000);

/** Surfaces that hold a ship question's answers, and whether the Captain recommends Ship. */
const SHIP_SURFACES = [
  ["banner: ship ask, clean", true],
  ["banner: ship ask, two checks failed", false],
  ["banner: ship ask, preview loading", false],
  ["banner: ship ask, long names", true],
  ["banner: ship ask, a link leads", true],
  ["Overview tab: a ship ask open", true],
  ["Overview tab: a ship ask with a third option open", true],
] as const;
/** A phone's safe areas: status bar and Dynamic Island above, home indicator below. */
const INSETS = "margin:0;padding:59px 0 34px;font-family:sans-serif";
test.each([
  [1280, 900, 720],
  [393, 852, 393, INSETS],
  [320, 568, 320],
  // Narrower than any supported phone, for the Overview: the banner's row also holds the clock.
  [240, 844, 240],
  // A side panel dragged narrow beside a desktop thread.
  [1280, 900, 291],
] as [number, number, number, string?][])(
  "Ship and Request changes share one row, unclipped, at %i × %i in a %ipx panel",
  async (width, height, panel, bodyStyle) => {
    const touch = width < 640;
    for (const [name] of SHIP_SURFACES) {
      const inBanner = name.startsWith("banner");
      // Three 44px targets with whole labels need more room than this.
      if (width === 240 && (inBanner || name.includes("third option"))) continue;
      const box = inBanner ? Math.min(width - 32, panel) : panel;
      await withRenderedPage(
        {
          viewport: { width, height },
          touch,
          html: pageHtml(css + TOUCH_TYPE, drawn(name), box, bodyStyle),
        },
        async (page) => {
          const row = page.locator("[data-captain-ship-answers]");
          const { buttons, spill, pageSpill } = await row.evaluate((el) => ({
            // Not `scrollWidth`: a small button's touch area reaches into the row's padding.
            spill: Math.max(
              0,
              ...[...el.querySelectorAll("button")].map((each) =>
                Math.round(each.getBoundingClientRect().right - el.getBoundingClientRect().right),
              ),
            ),
            pageSpill: document.documentElement.scrollWidth - innerWidth,
            // After the answers the banner's row has its clock and Dismiss.
            buttons: [
              ...el.querySelectorAll("button:not([data-captain-snooze], [data-captain-dismiss])"),
            ].map((b) => {
              const r = b.getBoundingClientRect();
              const texts = [
                ...b.querySelectorAll<HTMLElement>("span:not(.sr-only, :has(*))"),
              ].filter((span) => span.textContent !== "");
              const label = texts[0]!;
              const style = getComputedStyle(label);
              return {
                texts: texts.map((span) => span.textContent),
                clipped: texts.some((span) => span.scrollWidth > span.clientWidth),
                titled: ((b as HTMLElement).title || label.title) !== "",
                top: r.top,
                left: r.left,
                right: r.right,
                width: r.width,
                height: r.height,
                inside: b.scrollWidth <= b.clientWidth,
                ellipsis: [style.whiteSpace, style.textOverflow],
                lines: label.getBoundingClientRect().height / parseFloat(style.lineHeight),
              };
            }),
          }));
          const third = name.includes("third option") ? [[LEGACY_OPTION]] : [];
          expect(
            buttons.map((b) => b.texts),
            name,
          ).toEqual([["Ship"], ["Request changes"], ...third]);
          const [ship, hold] = buttons;
          expect(ship!.top, name).toBe(hold!.top);
          expect(ship!.height, name).toBe(hold!.height);
          expect(ship!.right, name).toBeLessThan(hold!.left);
          // Equal halves in a narrow panel. A phone has no room for that beside the clock and Dismiss.
          if (inBanner && !touch && box < 512 && box > 320)
            expect(ship!.width, name).toBeCloseTo(hold!.width, 1);
          // Where both words do not fit, the longer ends in an ellipsis, with its title whole.
          const tight = width === 240 || (width === 320 && name.includes("third option"));
          expect([ship!.clipped, hold!.clipped], name).toEqual([false, tight]);
          expect([spill, pageSpill], name).toEqual([0, 0]);
          for (const b of buttons) {
            expect(b, name).toMatchObject({
              titled: true,
              inside: true,
              ellipsis: ["nowrap", "ellipsis"],
            });
            expect(b.lines, name).toBeLessThan(1.5);
            if (touch && !inBanner)
              expect(Math.min(b.width, b.height), name).toBeGreaterThanOrEqual(44);
          }
          if (touch && inBanner) expect(await layoutIssues(page), name).toEqual([]);
        },
      );
    }
  },
  60_000,
);

test("under bb Monokai Dark, Ship is filled with the foreground at rest, focused and pressed, and lightens on hover", async () => {
  // A closed row's Ship says it by its place alone.
  for (const [name, recommended] of [
    // While it loads, Ship is only a place.
    ...SHIP_SURFACES.filter(([name]) => !name.endsWith("loading")),
    ["banner: every kind, closed", false],
  ] as const)
    await withRenderedPage(
      {
        viewport: { width: 1280, height: 900 },
        touch: false,
        html: dark(css + THEME, drawn(name), 720),
      },
      async (page) => {
        const ship = page
          .locator("[data-captain-ship-answers] button, button:enabled[aria-label^='Ship ']")
          .first();
        const fill = () =>
          ship.evaluate((el) => {
            const probe = document.createElement("i");
            probe.style.color = "var(--foreground)";
            el.parentElement!.append(probe);
            const canvas = document.createElement("canvas").getContext("2d")!;
            const luma = (color: string) => {
              canvas.clearRect(0, 0, 1, 1);
              canvas.fillStyle = color;
              canvas.fillRect(0, 0, 1, 1);
              const [r, g, b, a] = canvas.getImageData(0, 0, 1, 1).data;
              return a === 255 ? Math.round((r! + g! + b!) / 3) : -1;
            };
            const style = getComputedStyle(el);
            const seen = {
              fill: luma(style.backgroundColor),
              foreground: luma(getComputedStyle(probe).color),
              ink: luma(style.color),
            };
            probe.remove();
            return seen;
          });
        expect(((await ship.textContent()) ?? "").includes("Recommended"), name).toBe(recommended);
        const rest = await fill();
        expect(rest.fill, name).toBe(rest.foreground);
        expect(rest.fill, name).toBeGreaterThan(220);
        expect(rest.ink, name).toBeLessThan(60);
        await ship.focus();
        expect(await fill(), name).toEqual(rest);
        await ship.hover();
        const hover = await fill();
        expect(hover.fill, name).toBeGreaterThan(rest.fill);
        expect(hover.ink, name).toBe(rest.ink);
        await page.mouse.down();
        expect(await fill(), name).toEqual(hover);
        await page.mouse.up();
      },
    );
}, 60_000);

test("a touch screen as wide as a desktop gives every control a finger's room too", async () => {
  for (const name of [
    `banner: ${THREE_LISTS}`,
    `banner: ${ALL_READY}`,
    "banner: every kind, closed",
    "banner: every task under way",
    "banner: ship ask, clean",
    "banner: ship ask, Request changes open",
    "banner: decision ask",
    "banner: plan ask",
    "banner: guided steps, a secret",
    "banner: crew form",
  ])
    await withRenderedPage(
      {
        viewport: { width: 1024, height: 1366 },
        touch: true,
        html: pageHtml(css + TOUCH_TYPE, drawn(name), 728),
      },
      async (page) => expect(await layoutIssues(page), name).toEqual([]),
    );
}, 60_000);

test("a long task key truncates below the title, with a tooltip that names it whole", () =>
  onPhone(drawn("banner: decision ask, long task key"), BANNER, async (page) => {
    const key = page.locator("[data-testid=captain-task-key]");
    expect(await key.evaluate((el) => el.closest("[title]")!.getAttribute("title"))).toContain(
      LONG_TASK_KEY,
    );
    expect(await key.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  }));

test("the probe reports a hard cut, and a tooltip that holds only the text's start", async () => {
  const start = "A".repeat(40);
  const nowrap = "width:60px;white-space:nowrap;overflow:hidden";
  const report = await onPhone(
    `<p style="${nowrap};text-overflow:clip" title="${start}">${start} missing suffix</p>
     <p style="${nowrap};text-overflow:ellipsis" title="${start} kept suffix">${start} kept suffix</p>
     <p style="${nowrap};text-overflow:ellipsis;display:flex" title="${start} in a row">${start} in a row</p>
     <p style="${nowrap};text-overflow:ellipsis" title="${start}: why\n${start} too: why">${start} · ${start} too</p>
     <div style="width:60px;overflow:hidden;display:flex"><b style="flex:none">${start} past the edge</b></div>
     <p style="width:20px;position:relative">B<i style="position:absolute;inset:-12px"></i></p>`,
    PANEL,
    (p) => p.evaluate<OnelineReport>(onelineProbeScript("document.body")),
  );
  expect(report.clipped.map((e) => [e.text, e.marked, e.reachable])).toEqual([
    [`${start} missing suffix`, false, false],
    [`${start} kept suffix`, true, true],
    // A flex box draws no ellipsis, whatever its `text-overflow` says.
    [`${start} in a row`, false, true],
    [`${start} · ${start} too`.slice(0, 80), true, true],
  ]);
  expect(report.hardCut.map((e) => e.text)).toEqual([
    `${start} missing suffix`,
    `${start} in a row`,
  ]);
  // Text that does not truncate is cut where the box around it ends.
  expect(report.overflowing.map((e) => e.text)).toEqual([`${start} past the edge`]);
  // A touch area drawn past a small button is no overflow of its words.
  expect(report.checked).toBe(6);
});

describe("a ship question holds its height while its review loads", () => {
  const heightOf = (page: Page, selector: string) =>
    page.evaluate((each) => document.querySelector(each)!.getBoundingClientRect().height, selector);
  test.each([
    ["a PR", {}],
    ["a direct ship", { path: "direct", pr: null }],
  ] as [string, Partial<ShipSummary>][])(
    "%s",
    async (_, over) => {
      // An older question, which stored no preview: nothing is known of its change yet. Its links
      // come with the review, so only the lines above its answers hold still.
      const queue = { asks: [{ ...ship, ship: null }, decision] };
      const summary = { ...F.shipSummary, ...over };
      const loading: Overrides = { shipReview: () => new Promise(() => {}) };
      const loaded: Overrides = {
        shipReview: () => ({ summary, liveHead: "matched", unavailableReason: null }),
      };
      const row = `[data-captain-item="${ship.key}"]`;
      for (const [selector, then] of [
        [row, () => shows("Convex P0")],
        ["[data-testid=captain-meta]", open(ship.key)],
      ] as const) {
        const heights: number[][] = [];
        for (const [rpc, ready] of [
          [loading, () => !U.row(ship.key).textContent.includes("12953")],
          [loaded, () => shows("12953")],
        ] as const) {
          const body = await capture(renderBanner(queue, rpc), async (slot) => {
            await waitFor(() => U.row(ship.key));
            await then(slot);
            expect(await ready()).not.toBe(false);
          });
          const style = (await compileCss(body)) + CONTROLS_CSS + TOUCH_TYPE;
          const measured: number[] = [];
          for (const size of [
            [393, 852],
            [1280, 900],
          ] as const)
            await inThread(
              body,
              style,
              size,
              async (page) => void measured.push(await heightOf(page, selector)),
            );
          heights.push(measured);
        }
        const [before, after] = heights as [number[], number[]];
        for (const [index, height] of before.entries())
          expect(Math.abs(height - after[index]!), selector).toBeLessThanOrEqual(1);
      }
    },
    30_000,
  );
});

const SHIP_PLACES = ["row", "lone row", "opened question", "Overview"] as const;
test.each(SHIP_PLACES)(
  "Ship of the %s, and Request changes beside it, have one place and size: before the review, whatever that says, and while it is checked",
  async (where) => {
    const queue = { asks: where === "lone row" ? [ship] : [ship, decision] };
    const never = () => new Promise<never>(() => {});
    const says = (o: Partial<ShipSummary> = {}): Overrides => ({
      shipReview: () => ({
        summary: { ...F.shipSummary, ...o },
        liveHead: "matched",
        unavailableReason: null,
      }),
    });
    const loading: Overrides = { shipReview: never, shipReady: never };
    const shipOf = () =>
      U.btn(
        where === "Overview" ? U.byId(document.body, "captain-overview-answer") : U.row(ship.key),
        /^(?:Ship|Checking…|Review)(?! ask)/u,
      );
    const closed = where === "row" || where === "lone row";
    const states: [string, Overrides, () => unknown][] = [
      ["loading", loading, () => {}],
      ["passed", says(), () => shows(closed ? /\+/u : "checks passed")],
      [
        "failed",
        says({ checks: A.makeShipChecks({ status: "failed", failed: 2, items: [] }) }),
        () => shows("checks failed"),
      ],
      [
        "nothing passed",
        says({
          verdict: "skipped",
          checks: A.makeShipChecks({ status: "none", total: 0, items: [] }),
        }),
        () => shows("Review skipped"),
      ],
      [
        "unread",
        { shipReview: () => Promise.reject(new Error("gh is not signed in. ".repeat(12))) },
        () => shows(closed ? "Couldn’t load" : "gh is not signed in"),
      ],
      [
        "checking",
        loading,
        () => {
          fireEvent.click(shipOf());
          return waitFor(() => U.hasText(shipOf(), "Checking…"));
        },
      ],
      [
        "no longer to be shipped",
        {
          shipReview: never,
          shipReady: ({ askIds }: { askIds: string[] }) => ({
            results: askIds.map((askId) => {
              return { askId, state: "stopped", reason: "New commit", over: true, at: 1 };
            }),
          }),
        },
        () => {
          fireEvent.click(shipOf());
          return waitFor(() => U.hasText(shipOf(), "Review"));
        },
      ],
    ];
    const places: Record<string, unknown> = {};
    for (const [state, rpc, then] of states) {
      const slot = where === "Overview" ? renderOverview(queue, rpc) : renderBanner(queue, rpc);
      const body = await capture(slot, async (s) => {
        await shows("Convex P0");
        if (where === "opened question") await open(ship.key)(s);
        if (where === "Overview") {
          const toggle = await s.findByRole("button", { name: /Convex P0/u });
          // The Overview remembers the row left open.
          if (U.expanded(toggle) === "false") fireEvent.click(toggle);
        }
        await waitFor(() => shipOf());
        await then();
        for (const button of [shipOf(), ...(closed ? [] : [U.btn(s, "Request changes")])])
          button.dataset["measured"] = "";
      });
      const live = "body { font-family: 'SF Pro Text', sans-serif !important }";
      const style = (await compileCss(body)) + CONTROLS_CSS + TOUCH_TYPE + live;
      places[state] = await Promise.all(
        (
          [
            [390, 844],
            [320, 844],
            [1920, 1080],
          ] as const
        ).map((size) =>
          inThread(body, style, size, (page) =>
            page.locator("[data-measured]").evaluateAll((buttons) =>
              buttons.map((button) => {
                const { left, right, top, bottom } = button.getBoundingClientRect();
                // The banner grows upward from the message box, and the Overview down from its top.
                const item = button.closest("[data-captain-item]")?.getBoundingClientRect();
                return {
                  place: [
                    left,
                    right,
                    ...(item ? [item.bottom - top, item.bottom - bottom] : [top, bottom]),
                  ].map(Math.round),
                  cut: [...button.querySelectorAll("span:not(.sr-only)")].some(
                    (el) => el.scrollWidth > el.clientWidth + 1,
                  ),
                };
              }),
            ),
          ),
        ),
      );
    }
    // Request changes keeps its words on the narrowest phone, and Ship says "Check…" there.
    if (where === "opened question") {
      const narrow = (places["checking"] as { cut: boolean }[][])[1]![0]!;
      expect(narrow.cut).toBe(true);
      narrow.cut = false;
    }
    for (const [state, at] of Object.entries(places)) expect(at, state).toEqual(places["loading"]);
    expect(places["loading"]).toMatchObject(Array(3).fill(Array(closed ? 1 : 2).fill({})));
    expect(JSON.stringify(places)).not.toContain('"cut":true');
  },
  60_000,
);

test.each(["Couldn’t ship: no connection", "Commit not checked", "2 checks failed"])(
  "on a phone's closed row %s gives way to the task key, and is whole in a tooltip",
  async (reason) => {
    const slot = renderBanner(
      { asks: [{ ...ship, task: "BBP-106" }, decision] },
      {
        shipReady: ({ askIds: [askId] }: { askIds: string[] }) => {
          if (reason.startsWith("Couldn’t")) throw new Error("no connection");
          return { results: [{ askId, state: "stopped", reason, at: 1 }] };
        },
      },
    );
    const body = await capture(slot, async () => {
      await waitFor(() => U.row(ship.key));
      fireEvent.click(U.row(ship.key).querySelector("[data-captain-answer]")!);
      await shows(reason);
    });
    const live = "body { font-family: 'SF Pro Text', sans-serif !important }";
    const style = (await compileCss(body)) + CONTROLS_CSS + TOUCH_TYPE + live;
    for (const width of [390, 320])
      await inThread(body, style, [width, 844], async (page) => {
        const seen = await page.locator(`[data-captain-item="${ship.key}"]`).evaluate((row) => {
          const [key, fact, button] = ["row-task", "fact", "answer"].map((each) =>
            row.querySelector(`[data-captain-${each}]`)!,
          );
          return {
            key: key!.scrollWidth <= key!.clientWidth && key!.clientWidth > 40,
            fact: fact!.clientWidth > 20 && fact!.firstElementChild!.getAttribute("title"),
            clear: fact!.getBoundingClientRect().right <= button!.getBoundingClientRect().left,
          };
        });
        expect(seen, `${width} px`).toEqual({ key: true, fact: reason, clear: true });
      });
  },
  30_000,
);

test("on a phone's closed row the size of a change ends with its lane, clear of Ship", async () => {
  const summary = { ...F.shipSummary, totalAdditions: 12_953, totalDeletions: 10_078 };
  const slot = renderBanner(
    { asks: [{ ...ship, task: "GAMESTUDIO-137" }, decision] },
    { shipReview: () => ({ summary, liveHead: "matched", unavailableReason: null }) },
  );
  const body = await capture(slot, () => shows("+12953"));
  const live = "body { font-family: 'SF Pro Text', sans-serif !important }";
  const style = (await compileCss(body)) + CONTROLS_CSS + TOUCH_TYPE + live;
  await inThread(body, style, [320, 844], async (page) => {
    const seen = await page.locator(`[data-captain-item="${ship.key}"]`).evaluate((row) => {
      const lines = row.querySelector("[data-captain-fact] [title]")!;
      const button = row.querySelector("[data-captain-answer]")!.getBoundingClientRect();
      return {
        clear: lines.getBoundingClientRect().right <= button.left,
        cut: lines.scrollWidth > lines.clientWidth,
        ends: getComputedStyle(lines).textOverflow,
        title: lines.getAttribute("title"),
      };
    });
    expect(seen).toEqual({ clear: true, cut: true, ends: "ellipsis", title: "+12953 −10078" });
  });
}, 30_000);

test("Checking… has the room of any other button, and nothing about it answers a pointer", async () => {
  const never = () => new Promise<never>(() => {});
  const slot = renderBanner({ asks: [ship, decision] }, { shipReview: never, shipReady: never });
  const body = await capture(slot, async () => {
    await waitFor(() => U.row(ship.key));
    fireEvent.click(U.row(ship.key).querySelector("[data-captain-answer]")!);
    await waitFor(() => U.hasText(U.row(ship.key), "Checking…"));
  });
  const live = "body { font-family: 'SF Pro Text', sans-serif !important }";
  const style = (await compileCss(body)) + CONTROLS_CSS + TOUCH_TYPE + live;
  for (const [size, room] of [
    [[1920, 1080], 10],
    [[390, 844], 12],
  ] as const)
    await inThread(body, style, size, async (page) => {
      const button = page.locator("[aria-disabled=true]");
      const read = () =>
        button.evaluate((el) => {
          const words = document.createRange();
          words.selectNodeContents(el.querySelector("span span")!);
          const [outer, inner] = [el, words].map((each) => each.getBoundingClientRect());
          const { cursor, backgroundColor } = getComputedStyle(el);
          return {
            sides: [inner!.left - outer!.left, outer!.right - inner!.right],
            looks: [cursor, backgroundColor],
          };
        });
      const before = await read();
      for (const side of before.sides) expect(side).toBeGreaterThanOrEqual(room);
      if (size[0] < 1000) return;
      await page.mouse.move(0, 0);
      await button.hover();
      expect((await read()).looks).toEqual(["default", before.looks[1]!]);
    });
}, 30_000);

test("Retry checks has a finger's 44 px to itself in an opened question, whatever stands around it", async () => {
  const failing: Overrides = { shipReview: () => Promise.reject(new Error("gh is not signed in")) };
  for (const where of ["banner", "Overview"] as const) {
    const queue = { asks: [ship, decision] };
    const slot =
      where === "Overview" ? renderOverview(queue, failing) : renderBanner(queue, failing);
    const body = await capture(slot, async (s) => {
      await shows("Convex P0");
      const toggle = await s.findByRole("button", { name: /Convex P0/u });
      if (U.expanded(toggle) === "false") fireEvent.click(toggle);
      await U.findBtn(s, "Retry checks");
    });
    const style = (await compileCss(body)) + CONTROLS_CSS + TOUCH_TYPE;
    const reach = await inThread(body, style, [390, 844], (page) =>
      page.getByRole("button", { name: "Retry checks" }).evaluate((button) => {
        button.scrollIntoView({ block: "center" });
        const { left, width, top, height } = button.getBoundingClientRect();
        const [x, y] = [left + width / 2, top + height / 2];
        const mine = (at: number) => button.contains(document.elementFromPoint(x, at));
        let [up, down] = [y, y];
        while (mine(up - 0.5)) up -= 0.5;
        while (mine(down + 0.5)) down += 0.5;
        return down - up;
      }),
    );
    expect(reach, where).toBeGreaterThanOrEqual(43);
  }
}, 30_000);

test("the banner’s rows hold still when failed checks come in, and an open question when the tasks do", async () => {
  const review = (checks: ShipSummary["checks"]): Overrides => ({
    shipReview: () => ({
      summary: { ...F.shipSummary, checks },
      liveHead: "matched",
      unavailableReason: null,
    }),
  });
  const failed = A.makeShipChecks({ status: "failed", passed: 1, failed: 2, items: [] });
  const held = () => new Promise<never>(() => {});
  const rows: Step = async () => void (await waitFor(() => U.row(ship.key)));
  for (const [queue, step, before, after, comes] of [
    [{ asks: [ship, decision] }, rows, { shipReview: held }, review(failed), "checks failed"],
    [
      { asks: [ship, decision] },
      open(decision.key),
      { ...review(failed), activeTasks: held },
      { ...review(failed), ...activeTasks(IP_TASKS) },
      "Running",
    ],
  ] as [Queue, Step, Overrides, Overrides, string][]) {
    const places: number[][][] = [];
    for (const rpc of [before, after]) {
      const body = await capture(renderBanner(queue, rpc), async (slot) => {
        await step(slot);
        if (rpc === after) await shows(comes);
        else expect(document.body.textContent).not.toContain(comes);
      });
      const style = (await compileCss(body)) + CONTROLS_CSS + TOUCH_TYPE;
      const sizes = [
        [393, 852],
        [1280, 900],
      ] as const;
      for (const size of sizes)
        await inThread(
          body,
          style,
          size,
          async (page) =>
            void places.push(
              await page.locator("[data-captain-item]").evaluateAll((items) =>
                items.map((item) => {
                  const { y, height } = item.getBoundingClientRect();
                  return [y, height].map(Math.round);
                }),
              ),
            ),
        );
    }
    expect(places[0]!.length).toBe(2);
    expect(places.slice(0, 2), comes).toEqual(places.slice(2));
  }
}, 30_000);

test("the Overview’s ship question keeps its lines on a phone as its review loads, fails and is read again", async () => {
  const never = () => new Promise<never>(() => {});
  const measured: { strip: number; shimmer: number | null }[] = [];
  for (const state of ["loading", "failed", "again"] as const) {
    let reads = 0;
    const slot = renderOverview(
      { asks: [ship, decision] },
      {
        shipReview: () => {
          reads += 1;
          return state === "loading" || reads > 1
            ? never()
            : Promise.reject(new Error("gh is not signed in"));
        },
      },
    );
    const body = await capture(slot, async (s) => {
      const toggle = await s.findByRole("button", { name: /Convex P0/u });
      if (U.expanded(toggle) === "false") fireEvent.click(toggle);
      await U.findId(s, "captain-ship-ask");
      if (state === "loading") return;
      await U.findBtn(s, "Retry checks");
      if (state === "failed") return;
      U.clickBtn(s, "Retry checks");
      await U.findBtn(s, "Checking…");
    });
    const style = (await compileCss(body)) + CONTROLS_CSS + TOUCH_TYPE;
    await inThread(body, style, [393, 852], async (page) => {
      measured.push(
        await page.evaluate(() => {
          const height = (el: Element | null | undefined) =>
            el ? Math.round(el.getBoundingClientRect().height) : null;
          const diff = [...document.querySelectorAll("button[aria-hidden=true]")].find((el) =>
            el.textContent.includes("View diff"),
          );
          return {
            strip: height(document.querySelector("[data-testid=ship-verification-strip]"))!,
            shimmer: height(diff?.querySelector(".animate-pulse")),
          };
        }),
      );
    });
  }
  const [loading, failed, again] = measured;
  // A line of text, in a button that is as high as a finger needs.
  expect(loading!.shimmer).toBeGreaterThan(8);
  expect(loading!.shimmer).toBeLessThanOrEqual(20);
  expect([failed!.strip, again!.strip]).toEqual([loading!.strip, loading!.strip]);
}, 30_000);

test("the reason a browser session is not known shows as its question opens, over the live view", async () => {
  const signIn = A.makeAsk({
    askKind: "access",
    text: "Sign in to Expo",
    detail: "Sign in with the team account, then press Done.",
    options: ["Done", "Can’t now"],
    browser: {
      sessionId: "0f8e1c2d-3b4a-4c5d-8e6f-7a8b9c0d1e2f",
      threadId: "thr_crew",
      hostId: "host_dev",
      backend: "local",
    },
  });
  const slot = A.renderCaptainSlot(
    banner,
    {},
    {
      ...sdk,
      realtimeConnectionState: "reconnecting",
      sdk: { plugins: { callRpc: () => new Promise(() => {}) } } as never,
      rpc: F.rpcFor({ asks: [signIn, decision] }) as never,
    },
  );
  const body = await capture(slot, async (s) => {
    await open(signIn.key)(s);
    await shows("bb is reconnecting");
    fireEvent.click(await s.findByRole("button", { name: /^Show live view/u }));
  });
  const style = (await compileCss(body)) + CONTROLS_CSS + TOUCH_TYPE;
  for (const size of [
    [393, 852],
    [1280, 900],
  ] as const)
    await inThread(body, style, size, async (page) => {
      await scrollItem(page, "nearest");
      const [reason, view, answers] = await page.evaluate(() =>
        [
          [...document.querySelectorAll("output")].find((el) =>
            el.textContent.includes("reconnecting"),
          )!,
          document.querySelector("[data-captain-body]")!,
          document.querySelector("[data-captain-answers]")!,
        ].map((el) => {
          const { top, bottom } = el.getBoundingClientRect();
          return { top, bottom, prose: el.closest("[data-captain-prose]") !== null };
        }),
      );
      // Two lines on a phone.
      expect(reason!.prose).toBe(true);
      expect(reason!.top, `${size}`).toBeGreaterThanOrEqual(view!.top);
      expect(reason!.bottom, `${size}`).toBeLessThanOrEqual(answers!.top);
    });
}, 30_000);

test.each([390, 1280])(
  "maintenance decision headings and controls stay on one line at %ipx",
  async (width) => {
    const incident = "INC-" + "x".repeat(76);
    const html = await capture(
      renderBanner(
        {},
        {
          captains: () => ({ ids: [F.CAPTAIN], maintenance: true }),
          maintenanceStatus: () => ({
            enabled: true,
            actor: "operator".repeat(12),
            at: 1,
            reason:
              "Reconcile held reports before restoring the scheduled recovery workflow. ".repeat(3),
            blocked: "Task writes and frozen RPCs",
            stage: "frozen",
            operator: "Operator CLI",
            pending: { reports: 0, answers: 0, recoveries: 0, missedSchedules: 0 },
            decisions: [
              {
                id: crypto.randomUUID(),
                incident,
                head: "a".repeat(40),
                action: "resume-cutover",
                expiresAt: Date.now() + 60000,
                state: "open",
              },
            ],
          }),
        },
      ),
      () => shows(incident),
    );
    const style = (await compileCss(html)) + CONTROLS_CSS + TOUCH_TYPE;
    await withRenderedPage(
      {
        viewport: { width, height: 844 },
        touch: width === 390,
        html: pageHtml(style, html, Math.min(width - 32, 728)),
      },
      async (page) => {
        // The lists have a section of their own, under it.
        const notice = "section[data-bb-plugin=captain]:not([data-testid=captain-needs-you])";
        const section = page.locator(notice);
        expect(await section.getByRole("button").allTextContents()).toEqual(["Approve", "Reject"]);
        expect(await section.locator("strong").innerText()).toBe("Captain maintenance is on");
        expect(await section.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
        const report = await page.evaluate<OnelineReport>(
          onelineProbeScript(`document.querySelector("${notice}")`),
        );
        expect(report.checked).toBeGreaterThanOrEqual(4);
        expect(report.wrapped).toEqual([]);
        expect(report.overflowing).toEqual([]);
        expect(report.hardCut).toEqual([]);
        expect(report.clipped.filter((item) => !item.reachable)).toEqual([]);
      },
    );
  },
  30_000,
);

/** Every image of the page at its size, with the one failed image's Retry among them. */
const imageBoxes = (page: Page) =>
  page.locator("[data-captain-image]").evaluateAll((nodes) =>
    nodes.map((node) => {
      const { left, right, top, bottom, width, height } = node.getBoundingClientRect();
      return { left, right, top, bottom, width, height };
    }),
  );
/** Loads the first image and fails the second for good. */
async function settleImages(slot: Slot) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
  try {
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () => new Response(null, { status: 404, headers: { "Content-Type": "image/png" } }),
    );
    fireEvent.load(await slot.findByAltText(`${SHOT} 1`));
    for (let i = 0; i < 3; i++) {
      const failing = await slot.findByAltText(`${SHOT} 2`);
      fireEvent.error(failing);
      if (i < 2) await act(() => vi.advanceTimersByTimeAsync(4_000));
    }
    await slot.findByText("Retry");
  } finally {
    vi.useRealTimers();
  }
}

describe.each(["banner question", "related note", "overview ship"])("%s images", (surface) => {
  test("fit a phone and the desktop, loading or not", { timeout: 60_000 }, async () => {
    const overview = surface.startsWith("overview");
    const related = surface === "related note";
    const note = { ...grouped.notes[0]!, noteKind: "blocker" as const, detail: PAIR };
    const queue = surface.endsWith("ship")
      ? { asks: [{ ...ship, detail: PAIR }] }
      : surface === "banner question"
        ? { asks: [{ ...decision, detail: PAIR }] }
        : { asks: related ? grouped.asks : [], notes: [note] };
    const render = overview ? renderOverview : renderBanner;
    const body = await capture(render(queue, A.imageRpc), async (slot) => {
      if (!overview) await open(related ? decision.key : (queue.asks[0]?.key ?? note.key))(slot);
      if (related) await expandNotes();
      if (overview) {
        const region = await slot.findByRole("region", { name: "Needs you" });
        await waitFor(() => expect(region.querySelector("li button[aria-expanded]")).toBeTruthy());
        const row = region.querySelector("li button[aria-expanded]")!;
        if (row.getAttribute("aria-expanded") !== "true") fireEvent.click(row);
      }
      await settleImages(slot);
    });
    const style = (await compileCss(body)) + CONTROLS_CSS + TOUCH_TYPE;
    for (const phone of [true, false]) {
      const width = phone ? (overview ? PANEL : BANNER) : 760;
      await withRenderedPage(
        {
          viewport: { width: phone ? 390 : 1280, height: 1600 },
          touch: phone,
          html: pageHtml(style, body, width),
        },
        async (page) => {
          const report = await page.evaluate<OnelineReport>(onelineProbeScript("document.body"));
          expect([
            ...report.wrapped,
            ...report.overflowing,
            ...report.hardCut,
            ...report.clipped.filter((item) => !item.reachable),
          ]).toEqual([]);
          const boxes = await imageBoxes(page);
          expect(boxes).toHaveLength(2);
          const [one, two] = boxes as [(typeof boxes)[0], (typeof boxes)[0]];
          // The failed image keeps the shape and size it had while it loaded.
          expect(two.width).toBeCloseTo(one.width, 0);
          expect(two.height).toBeCloseTo(one.height, 0);
          expect(one.width / one.height).toBeCloseTo(16 / 9, 1);
          expect(one.height).toBeLessThanOrEqual(phone ? 112 : 320);
          for (const box of boxes) expect(box.right).toBeLessThanOrEqual(phone ? 390 : 1280);
          if (phone) {
            expect(two.top).toBeGreaterThanOrEqual(one.bottom);
            expect(one.width).toBeGreaterThan(190);
          } else {
            expect(two.top).toBe(one.top);
            expect(two.left).toBeGreaterThan(one.right);
            expect(one.height).toBeGreaterThan(150);
          }
        },
      );
    }
  });
});

test("tall, wide and tiny images keep a readable, pressable box", async () => {
  const sizes = [
    [780, 1688],
    [4000, 200],
    [16, 16],
    [100, 9000],
  ] as const;
  const detail = sizes.map(([w, h], i) => shot(String(i + 1), w, h)).join("\n\n");
  const { body, style } = await openMarkup(
    { asks: [{ ...decision, detail }] },
    decision.key,
    (slot) => slot.findByAltText(`${SHOT} 4`),
    A.imageRpc,
  );
  await withRenderedPage(
    { viewport: { width: 390, height: 1600 }, touch: true, html: pageHtml(style, body, BANNER) },
    async (page) => {
      const boxes = await imageBoxes(page);
      expect(boxes.map(({ height }) => Math.round(height))).toEqual([112, 44, 44, 112]);
      for (const { width, right } of boxes) {
        expect(width).toBeGreaterThanOrEqual(44);
        expect(right).toBeLessThanOrEqual(390);
      }
    },
  );
}, 30_000);

test("on a phone, a plan's images are as wide as its text in the Plan tab", async () => {
  const planTab = app.tabs.find(({ id }) => id === "plan")!;
  const asks = [{ ...F.plan, detail: `Why.\n\n${shot("1")}\n\nThe steps.` }];
  const props = { threadId: F.CAPTAIN, environment: null, params: { askId: F.plan.id } };
  const body = await capture(renderIn(planTab, props, F.rpcFor({ asks }, A.imageRpc)), (slot) =>
    slot.findByAltText(`${SHOT} 1`),
  );
  const style = (await compileCss(body)) + CONTROLS_CSS + TOUCH_TYPE;
  await withRenderedPage(
    { viewport: { width: 390, height: 844 }, touch: true, html: pageHtml(style, body, PANEL) },
    async (page) => {
      const [image] = await imageBoxes(page);
      // The panel's width, less 16px on each side.
      expect(Math.round(image!.width)).toBe(PANEL - 32);
    },
  );
});

test.each([
  [1280, 900, 320],
  // As wide as the text, which is less than 20rem high.
  [844, 390, 252],
  [390, 844, 112],
] as const)(
  "at %i × %i, an image is %i high however much text comes first",
  { timeout: 60_000 },
  async (width, height, tall) => {
    for (const lines of [0, 1, 40]) {
      const detail = `${"One more line.\n\n".repeat(lines)}${shot("1")}\n\nThe row stays.`;
      const { body, style } = await openMarkup(
        { asks: [{ ...decision, detail }], notes: [F.note("n9", "result")] },
        decision.key,
        (slot) => slot.findByAltText(`${SHOT} 1`),
        A.imageRpc,
      );
      await inThread(body, style, [width, height], async (page) => {
        const [image] = await imageBoxes(page);
        expect(Math.round(image!.height), `${lines}`).toBe(tall);
        const seen = await readOpen(page);
        expect(seen.height).toBeLessThanOrEqual(roomOf([width, height]));
        // The text is not cut at the image, and scrolls under the answers.
        if (height > 544) expect(seen).toMatchObject({ answers: true });
      });
    }
  },
);

test.each([390, 1280])(
  "a short result is as tall as its words at %ipx",
  async (width) => {
    const note = F.note("n52", "result", {
      task: "BBP-321",
      text: "Build complete",
      detail: "All checks passed.",
    });
    const { body, style } = await openMarkup({ asks: [decision], notes: [note] }, note.key, () =>
      shows(note.detail),
    );
    await withRenderedPage(
      {
        viewport: { width, height: width === 390 ? 844 : 900 },
        touch: width === 390,
        noPointer: width === 1280,
        html: pageHtml(style, body, Math.min(width - 32, 720)),
      },
      async (page) => {
        expect(await page.evaluate(() => matchMedia("(pointer:none)").matches)).toBe(
          width === 1280,
        );
        const seen = await readOpen(page);
        expect(seen).toMatchObject({ scrolls: false, sideways: false, answers: true });
        // The tabs, the title, the task, one line of text and the link: 44px each for a finger.
        expect(seen.height).toBeLessThan(width === 390 ? 232 : 200);
      },
    );
  },
  30_000,
);

const playtest = {
  ...F.plan,
  id: "a1399",
  key: "ask:a1399",
  task: "RAM-335",
  text: "Approve persona playtest v2 (Gamecraft completeness + Opus interviewer)",
  detail:
    "- Run a fresh **4-persona validation cohort** (`casual`, `hardcore`, `critique`, `expert-game-designer`) on `origin/main` through Stage 1 (blind Astra 6.3 `high`) → Stage 2 (Opus interviewer).\n- Check the vertical slice and first-time user experience with each persona.\n- Combine interview feedback and playtest transcripts in a single report.\n- Compare onboarding and progression with baseline results for each cohort.\n- Collect examples where the revised flow leaves players stuck.\n- Validate controls and input feedback across screen sizes.\n- Verify localization with a long game name 快速開始遊戲選擇遊戲難度.\n- Record observations for the next pass.\n",
};

// The SDK's TestMarkdown emits plain text. Recreate this fixture's list and
// inline elements before measuring the same markup in Chromium.
function renderPlaytestLists() {
  for (const block of document.querySelectorAll('[data-testid="bb-markdown"]')) {
    if (block.textContent !== playtest.detail) continue;
    const list = document.createElement("ul");
    list.style.paddingInlineStart = "1.25rem";
    for (const line of playtest.detail.trim().split("\n")) {
      const li = document.createElement("li");
      for (const part of line.slice(2).split(/(`[^`]+`|\*\*[^*]+\*\*)/u)) {
        if (part.startsWith("`") || part.startsWith("**")) {
          const inline = document.createElement(part.startsWith("`") ? "code" : "strong");
          inline.textContent = part.replaceAll(/[`*]/gu, "");
          li.append(inline);
        } else li.append(part);
      }
      list.append(li);
    }
    block.replaceChildren(list);
  }
}

/** The playtest plan open, with a blocker on the same task folded into it or not. */
const playtestMarkup = (related: boolean) =>
  openMarkup(
    {
      asks: [playtest],
      notes: related
        ? [F.note("n73", "blocker", { task: playtest.task, detail: playtest.detail })]
        : [],
    },
    playtest.key,
    async () => {
      if (related) await expandNotes();
      renderPlaytestLists();
      // Closed, with the note still drawn, for Chromium to open.
      document.querySelector("details")?.removeAttribute("open");
    },
  );

test.each([
  [390, 844, 0, 0],
  [393, 852, 59, 34],
  [390, 600, 0, 0],
  [1280, 900, 0, 0],
] as const)(
  "the RAM-335 plan at %i × %i shows its start, and every answer whole",
  async (width, height, top, bottom) => {
    const { body, style } = await playtestMarkup(false);
    const touch = width < 640;
    await withRenderedPage(
      {
        viewport: { width, height },
        touch,
        html: pageHtml(
          style,
          inPane(body, width, height - top - bottom),
          Math.min(width - 32, 720),
          `margin:0;padding:${top}px 0 ${bottom}px`,
        ),
      },
      async (page) => {
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
        const seen = await readOpen(page);
        expect(seen).toMatchObject({ sideways: false, answers: true });
        const text = page.locator("[data-captain-text]");
        expect(await text.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
        // A phone shows its first 13rem; a wide pane holds all of it.
        if (touch) expect((await text.boundingBox())!.height).toBe(208);
        else expect(await text.evaluate((el) => el.scrollHeight - el.clientHeight)).toBe(0);
        const chips = await text.locator("li code").evaluateAll((nodes) =>
          nodes.map((node) => {
            const style = getComputedStyle(node);
            const line = getComputedStyle(node.parentElement!);
            return {
              compact:
                parseFloat(style.fontSize) < parseFloat(line.fontSize) &&
                style.paddingBlock === "0px" &&
                style.paddingInline === "4px",
              fits:
                parseFloat(style.lineHeight) <= parseFloat(line.lineHeight) &&
                style.overflowWrap === "anywhere" &&
                style.whiteSpace === "normal",
            };
          }),
        );
        expect(chips).toEqual(Array.from({ length: 6 }, () => ({ compact: true, fits: true })));
        if (!touch) return;
        const answers = (await page.locator("[data-captain-answers]").boundingBox())!;
        const inner = answers.width - 28;
        const [approve, changes, hold, later, dismiss, read] = await Promise.all(
          ["Approve", "Request changes", "Hold", "Remind me later", /^Dismiss/u, "Read plan"].map(
            async (name) => (await page.getByRole("button", { name, exact: true }).boundingBox())!,
          ),
        );
        // Approve leads on a line of its own, and so does Read plan, last.
        expect([approve!.width, read!.width]).toEqual([inner, inner]);
        expect([hold!.y, later!.y, dismiss!.y]).toEqual(Array(3).fill(changes!.y));
        expect(changes!.x + changes!.width).toBeLessThan(hold!.x);
        expect(hold!.x + hold!.width).toBeLessThan(later!.x);
        expect(later!.x + later!.width).toBeLessThan(dismiss!.x);
        expect(dismiss!.x + dismiss!.width).toBeCloseTo(approve!.x + inner, 0);
        expect(approve!.y).toBeLessThan(changes!.y);
        expect(read!.y).toBeGreaterThan(changes!.y);
        expect(await layoutIssues(page)).toEqual([]);
      },
    );
  },
  30_000,
);

test.each([
  [390, 844],
  [1280, 600],
] as const)(
  "at %i × %i a note folded into a plan opens above its answers, which stay put",
  async (width, height) => {
    const { body, style } = await playtestMarkup(true);
    await inThread(body, style, [width, height], async (page) => {
      const answers = page.locator("[data-captain-answers]");
      const room = roomOf([width, height]);
      const before = await readOpen(page);
      expect(before).toMatchObject({ answers: true, sideways: false });
      const summary = page.locator('summary[aria-label="Pending · 1 related note"]');
      await summary.click();
      const after = await readOpen(page);
      expect(after).toMatchObject({ answers: true, scrolls: true, sideways: false });
      expect(after.height).toBeLessThanOrEqual(room);
      const pinned = await answers.boundingBox();
      await scrollItem(page, "end");
      expect(await answers.boundingBox()).toEqual(pinned);
      // The whole note is above the answers now.
      const note = (await page.locator("details").boundingBox())!;
      expect(note.y + note.height).toBeLessThanOrEqual(pinned!.y);
      expect(await outOfReach(page)).toEqual([]);
      await summary.click();
      expect((await readOpen(page)).height).toBe(before.height);
    });
  },
  30_000,
);

test("the list fades at the edge that has more past it, and only there", async () => {
  const previous = globalThis.ResizeObserver;
  const observer = A.mockResizeObserver();
  try {
    const slot = renderBanner({ asks: [playtest] });
    await shows(playtest.text);
    const list = document.querySelector<HTMLElement>("[data-captain-body]")!;
    let height = 496;
    const readHeight = vi.fn(() => height);
    const readViewport = vi.fn(() => 222);
    Object.defineProperties(list, {
      clientHeight: { get: readViewport },
      scrollHeight: { get: readHeight },
    });
    /** How far it fades at the top and at the bottom. */
    const fades = () => (list.style.maskImage.match(/\d+(?=px)/gu) ?? []).map(Number);
    observer.notify();
    // A resize reads its size once: a second read would lay the page out again.
    expect([readHeight.mock.calls.length, readViewport.mock.calls.length]).toEqual([1, 1]);
    expect(fades()).toEqual([0, 16]);
    list.scrollTop = 100;
    fireEvent.scroll(list);
    expect(fades()).toEqual([16, 16]);
    list.scrollTop = 274;
    fireEvent.scroll(list);
    expect(fades()).toEqual([16, 0]);
    list.scrollTop = 0;
    height = 222;
    observer.notify();
    expect(list.style.maskImage).toBe("");
    slot.unmount();
  } finally {
    A.cleanupBannerTest();
    vi.stubGlobal("ResizeObserver", previous);
  }
});

/**
 * A section loads in a placeholder of the height it last had, so nothing under it moves on the next
 * visit. Measured on a phone and beside the thread, with short, long and empty sections.
 */
test("on the next visit every Overview section loads at the height it had", async () => {
  const drive = (count: number) => () => ({
    total: count,
    truncated: false,
    files: F.FILES.slice(0, count),
    folder: null,
  });
  const tasks = (rows: CaptainTaskItem[]) => () => ({
    ...A.EMPTY_TASKS,
    tasks: rows,
    total: rows.length,
  });
  const presets = () => ({ presets: [] });
  const cases: Record<string, [Queue, Overrides]> = {
    long: [{ asks: [decision, ship, F.plan] }, {}],
    short: [
      { asks: [decision], routines: ROUTINES.slice(0, 1) },
      { drive: drive(1), tasks: tasks(F.TASKS.slice(0, 1)) },
    ],
    empty: [{ routines: [] }, { drive: drive(0), tasks: tasks([]), routinePresets: presets }],
  };
  const reads = ["asks", "notes", "crew", "tasks", "routines", "routinePresets", "drive"];
  const held = Object.fromEntries(reads.map((read) => [read, () => new Promise<never>(() => {})]));
  type Section = { name: string; id: string; body: number };
  /** Each case's Overview, of a Captain of its own: loaded, or loading after a visit that `had` these. */
  const draw = async (had?: Section[]) => {
    const pages: string[] = [];
    for (const [name, [queue, rpc]] of Object.entries(cases)) {
      const heights = had?.filter((s) => s.name === name).map(({ id, body }) => [id, body]);
      if (heights)
        localStorage.setItem(
          `captain:overview-heights:thr_${name}`,
          JSON.stringify(Object.fromEntries(heights)),
        );
      const props = { threadId: `thr_${name}`, environment: null };
      const slot = renderIn(tab, props, F.rpcFor(queue, had ? held : rpc));
      const html = await capture(slot, () =>
        waitFor(() =>
          expect(slot.container.querySelectorAll("[data-section] [aria-busy=true]").length).toBe(
            had ? 4 : 0,
          ),
        ),
      );
      pages.push(`<div data-case="${name}">${html}</div>`);
    }
    return pages.join("");
  };
  /** How tall what is under each section's heading is. */
  const measure = async (html: string, touch: boolean, width: number): Promise<Section[]> => {
    const style = (await compileCss(html)) + CONTROLS_CSS + (touch ? TOUCH_TYPE : "");
    const viewport = { width: touch ? PHONE_WIDTH : 1200, height: 1600 };
    const page = pageHtml(style, html, width);
    return withRenderedPage({ viewport, touch, html: page }, (at) =>
      at.locator("[data-section]").evaluateAll((all) =>
        all.map((el) => ({
          name: el.closest<HTMLElement>("[data-case]")!.dataset["case"]!,
          id: (el as HTMLElement).dataset["section"]!,
          body: Math.round(
            el.querySelector(".flow-root, [aria-busy=true]")!.getBoundingClientRect().height,
          ),
        })),
      ),
    );
  };
  const loaded = await draw();
  // A phone, a wide panel, and one so narrow that the Drive has one column.
  for (const [touch, width] of [
    [true, PHONE_WIDTH],
    [false, 775],
    [false, 240],
  ] as const) {
    const had = await measure(loaded, touch, width);
    expect(had).toHaveLength(12);
    const has = await measure(await draw(had), touch, width);
    const moved = had.flatMap(({ name, id, body }, i) =>
      // A longer section is cut to 640px.
      Math.abs(has[i]!.body - Math.min(body, 640)) > 1
        ? [`${name} ${id}: ${body} -> ${has[i]!.body}`]
        : [],
    );
    expect(moved, `${width}px`).toEqual([]);
  }
}, 60_000);
