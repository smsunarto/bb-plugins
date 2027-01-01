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
import { act, fireEvent, waitFor } from "@testing-library/react";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vite-plus/test";
import { onelineProbeScript, type OnelineReport } from "../../test/oneline-probe.ts";
import type { AskItem } from "../core/queue.ts";
import { captainContract, type AdoptOptions, type CaptainTaskItem } from "../contract/rpc.ts";
import { toShipPreview, type ShipReviewResult, type ShipSummary } from "../core/ship.ts";
import * as A from "../../test/app-fixtures.ts";
import { compileCss, CONTROLS_CSS, TOUCH_TYPE } from "../../test/browser-css.ts";
import * as F from "../../test/oneline-fixtures.ts";
import { openAdopt } from "./adopt.ts";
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
});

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
