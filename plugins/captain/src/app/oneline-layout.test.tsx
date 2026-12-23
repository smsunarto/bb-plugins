// @vitest-environment jsdom
/**
 * The one-line rule (BBP-286): on a 390px touch phone, every title, header,
 * label, row name, status, button label and chip in Captain's UI stays on one
 * line and truncates; only paragraph text, marked `data-captain-prose`, wraps.
 *
 * jsdom has no layout, so this renders each real surface with long fixture
 * text, compiles Tailwind v4 for the classes it uses (as the in-progress
 * layout test does), loads the markup with the UI kit's `controls.css` into a
 * touch Chromium, and runs `onelineProbe` over it. Each surface also names
 * labels its fixture must actually clip, so the check cannot pass vacuously,
 * and every clipped label must keep its whole text in a tooltip, an
 * accessible name or a marked disclosure.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { chromium, type Browser, type Page } from "playwright";
import { compile as compileTailwind } from "tailwindcss";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { onelineProbeScript, type OnelineReport } from "../../test/oneline-probe.ts";
import { captainContract, type AdoptOptions, type CaptainTaskItem } from "../contract/rpc.ts";
import { toShipPreview, type ShipSummary } from "../contract/ship.ts";
import * as A from "../../test/app-fixtures.ts";
import * as F from "../../test/oneline-fixtures.ts";
import { openAdopt } from "./adopt.tsx";
import { observeBannerOverflow } from "./banner.tsx";
import { shipTitleClipped } from "./ship-ask.tsx";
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
A.mockMatchMedia((query) =>
  query.split(",").some((part) =>
    [...part.matchAll(/\(([^)]+)\)/gu)].every(([, f]) => {
      const [name, val] = f!.split(":").map((s) => s.trim());
      if (name === "pointer" || name === "any-pointer") return val === "coarse";
      if (name === "hover" || name === "any-hover") return val === "none";
      if (name === "max-width") return PHONE_WIDTH <= Number.parseFloat(val!);
      return name === "min-width" && PHONE_WIDTH >= Number.parseFloat(val!);
    }),
  ),
);

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const require = createRequire(import.meta.url);
const U = A.ui;
const {
  banner,
  overview: tab,
  crewModels,
  captainIcons,
  adoptOverlay: overlay,
} = await A.loadCaptainSlots();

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
};

/** Settle every pending read, then the markup of the page, portals included. */
async function capture(slot: Slot, ready: (slot: Slot) => Promise<unknown>): Promise<string> {
  await ready(slot);
  await act(() => U.settle(50));
  const html = document.body.innerHTML;
  slot.unmount();
  cleanup();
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

const bSurf = (
  label: string,
  queue: Queue,
  text: string | RegExp,
  clips: string[],
  then?: (s: Slot) => Promise<unknown> | void,
  ov?: Overrides,
): Surface => ({
  name: `banner: ${label}`,
  width: BANNER,
  clips,
  html: () => capture(renderBanner(queue, ov), async (s) => (await shows(text), await then?.(s))),
});
const askSurf = (label: string, item: NonNullable<Queue["asks"]>[number], ...extra: string[]) =>
  bSurf(label, { asks: [item] }, ASK, [ASK, ...extra]);
const crewSurf = (
  label: string,
  item: NonNullable<Queue["crew"]>[number],
  text: RegExp,
  ...clips: string[]
) => bSurf(label, { crew: [item] }, text, clips);
const stepSurf = (label: string, at: number, ...extra: string[]) =>
  bSurf(
    `guided steps, ${label}`,
    { asks: [{ ...F.steps, stepProgress: { at, outcomes: STEPS.map(() => null) } }] },
    STEPS[at]!.title,
    [STEPS[at]!.title, ...extra],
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
const setSurf = (
  name: string,
  comp: unknown,
  rpc: Record<string, unknown>,
  text: string,
  clips: string[] = [],
): Surface => ({
  name,
  width: BANNER,
  clips,
  html: () =>
    capture(renderIn(comp, {}, rpc), async (s) => {
      await shows(text);
      if (comp === crewModels) {
        await U.clickFound(s, "Reset to default");
        await shows("Affected Captains");
      }
    }),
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
const expandNotes = async () => {
  await shows(/related note/u);
  const disclosure = document.querySelector("details")!;
  disclosure.open = true;
  await waitFor(() => expect(disclosure.querySelector("[data-captain-answer-row]")).not.toBeNull());
};
test.each([
  { surface: "Overview", render: renderOverview, state: "pending" },
  { surface: "Overview", render: renderOverview, state: "failed" },
  { surface: "Banner", render: renderBanner, state: "failed" },
])("asks and notes render in $surface with crew $state", async ({ render, state }) => {
  await capture(
    render(grouped, {
      crew: () =>
        state === "pending" ? new Promise(() => {}) : Promise.reject(new Error("offline")),
    }),
    async () => {
      await shows(ASK);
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
    await s.findByRole("toolbar", {
      name: `Needs you, ${count} ${count === 1 ? "item" : "items"}`,
    });
    if (count === 2) {
      fireEvent.click(s.getByRole("button", { name: "Next item" }));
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
const SURFACES: Surface[] = [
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

  bSurf("head unknown", { asks: [ship] }, /Head not checked/u, [], undefined, {
    shipReview: () => ({
      summary: F.failedChecksSummary,
      liveHead: "unknown",
      unavailableReason: null,
    }),
  }),
  // Every name a ship ask shows, longer than its line.
  bSurf(
    "ship ask, long names",
    { asks: [{ ...ship, task: LONG_TASK_KEY, ship: toShipPreview(LONG_SHIP) }] },
    /PR #1234567/u,
    [LONG_BRANCH],
    undefined,
    { shipReview: () => ({ summary: LONG_SHIP, liveHead: "matched", unavailableReason: null }) },
  ),
  bSurf("grouped", grouped, ASK, [], expandNotes),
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
  bSurf("stale head", { asks: [ship] }, /PR moved to/u, [], undefined, {
    shipReview: () => ({
      summary: {
        ...F.failedChecksSummary,
        checksStale: true,
        headMoved: { currentHead: "e".repeat(40), source: "pr" },
      },
      liveHead: "moved",
      unavailableReason: null,
    }),
  }),
  askSurf("decision ask", decision),
  // The key sits beneath the title; a long one truncates too, its whole text in the tooltip.
  askSurf("decision ask, long task key", { ...decision, task: LONG_TASK_KEY }, LONG_TASK_KEY),
  askSurf(
    "an older ask with long options",
    F.ask("a8", { options: [LEGACY_OPTION, "SQLite local"] }),
    LEGACY_OPTION,
  ),
  askSurf("access ask with a link", F.access),
  askSurf("improve ask", F.improve),
  askSurf("plan ask", F.plan),
  askSurf("guided steps", F.steps, STEPS[0]!.title),
  stepSurf("a choice", 2),
  stepSurf("a secret", 3),
  stepSurf("a confirm", 1, F.CONFIRM_LABEL),
  bSurf("ship ask", { asks: [ship] }, /Convex P0/u, ["Convex P0"]),
  // A ship ask whose text omits its key: the key follows the title in metadata.
  bSurf(
    "ship ask, key not in its text",
    { asks: [{ ...ship, text: SHIP_NO_KEY }] },
    /Approve deployment/u,
    [SHIP_NO_KEY],
  ),
  bSurf(
    "ship ask, two checks failed",
    { asks: [{ ...ship, ship: toShipPreview(F.failedChecksSummary) }] },
    /checks failed/u,
    ["2 checks failed (Build and validate"],
    undefined,
    { shipReview: () => ({ summary: F.failedChecksSummary, unavailableReason: null }) },
  ),
  bSurf(
    "ship ask, preview loading",
    { asks: [{ ...ship, ship: null }] },
    /Convex P0/u,
    [],
    undefined,
    {
      shipReview: () => new Promise(() => {}),
    },
  ),
  bSurf(
    "ship ask, a link leads",
    {
      asks: [
        {
          ...ship,
          link: { url: "https://example.com/preview", label: "Open preview", bbBrowser: false },
        },
      ],
    },
    /Open preview/u,
    [],
  ),
  ovSurf("a ship ask open", { asks: [ship] }, [], async (s) => {
    fireEvent.click((await s.findAllByText(/Convex P0/u))[0]!);
    await U.findBtn(s, "Don’t ship");
    await U.findId(s, "ship-work-summary");
  }),
  ovSurf(
    "a ship ask with a third option open",
    { asks: [{ ...ship, id: "a61", key: "ask:a61", options: ["Ship", "Hold", LEGACY_OPTION] }] },
    [LEGACY_OPTION],
    async (s) => {
      fireEvent.click((await s.findAllByText(/Convex P0/u))[0]!);
      await U.findBtn(s, "Don’t ship");
      await U.findId(s, "ship-work-summary");
    },
  ),
  // No review message yet, so the review link opens the task: a long key
  // must stay one line and end in an ellipsis, its whole name in the tooltip.
  bSurf(
    "ship ask, review link falls back to a long task",
    { asks: [{ ...ship, task: LONG_TASK_KEY, messageSeq: null }] },
    /Convex P0/u,
    [LONG_TASK_KEY],
  ),
  bSurf("an answer sending", { asks: [{ ...decision, answer: TASK_TITLE }] }, /Sending/u, [
    `Answered "${TASK_TITLE.slice(0, 20)}`,
  ]),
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
  ),
  ...(["answer", "result", "blocker"] as const).map((k, i) =>
    bSurf(`${k} note`, { notes: [F.note(`n${i + 1}`, k)] }, NOTE, [NOTE]),
  ),
  bSurf(
    "many items, Other… open",
    {
      asks: [decision, F.ask("a7", { text: `${ASK.slice(0, 70)} second` })],
      notes: [
        F.note("n1", "answer"),
        F.note("n2", "result"),
        F.note("n4", "result"),
        F.note("n5", "result"),
      ],
    },
    ASK,
    [ASK, NOTE],
    async (s) => {
      await U.clickFound(s, "Other…");
      await expandNotes();
    },
  ),
  bSurf("all clear, in progress open", {}, "Captain", [], (s) =>
    U.findId(s, "captain-in-progress-list"),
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
          options: [LEGACY_OPTION, "SQLite local", LEGACY_PLAIN],
          optionDetails: [
            "One cache every runner shares, so a dependency downloads once",
            "Each runner keeps its own cache on disk",
            null,
          ],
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
  setSurf(
    "Settings: Crew models",
    crewModels,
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
    "Implement",
  ),
  setSurf(
    "Settings: Captain icons",
    captainIcons,
    {
      captainIcons: () => ({
        captains: [
          {
            threadId: F.CAPTAIN,
            name: "Game studio production Captain for every studio repo and the shared runners",
            icon: { kind: "icon", name: "Star" },
          },
        ],
      }),
    },
    "Game studio production",
    ["Game studio production Captain"],
  ),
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

/** The reviewer's ship title that Chromium overflows by one pixel at some width. */
const OFF_BY_ONE = "update release plan audit";
const OFF_BY_ONE_KEY = "ship title, off by one";

let tailwindCompiler: ReturnType<typeof compileTailwind> | undefined;

async function compileCss(html: string): Promise<string> {
  const tokens = new Set(
    [...html.matchAll(/class="([^"]+)"/gu)]
      .flatMap(([, c]) => c!.replaceAll("&amp;", "&").replaceAll("&gt;", ">").split(/\s+/u))
      .filter(Boolean),
  );
  tailwindCompiler ??= compileTailwind(
    `@import "tailwindcss";\n@theme inline { --color-background: var(--background); --text-2xs: 0.625rem; --text-2xs--line-height: 0.875rem; }`,
    {
      loadStylesheet: async (id) => {
        if (id !== "tailwindcss") throw new Error(`Unexpected stylesheet import: ${id}`);
        const tailwindPath = require.resolve("tailwindcss/index.css");
        return { path: tailwindPath, base: ROOT, content: readFileSync(tailwindPath, "utf8") };
      },
    },
  );
  return (await tailwindCompiler).build([...tokens]);
}

const CONTROLS_CSS = readFileSync(resolve(ROOT, "packages/ui/src/controls.css"), "utf8");
/** bb's touch type scale (14px body text, 11px small labels), as a phone computes it. */
const TOUCH_TYPE = `@media (pointer: coarse) { :root { --text-xs: 0.875rem; --text-2xs: 0.6875rem; } }`;

async function withRenderedPage<T>(
  o: {
    viewport: { width: number; height: number };
    touch: boolean;
    noPointer?: boolean;
    deviceScaleFactor?: number;
    html: string;
  },
  use: (page: Page) => Promise<T>,
): Promise<T> {
  // Chromium defaults to a mouse. Override its primary pointer for the
  // no-input case, and assert the effective media query in the test.
  const pointerless = o.noPointer
    ? await chromium.launch({
        args: ["--blink-settings=primaryPointerType=1,availablePointerTypes=1"],
      })
    : null;
  const context = await (pointerless ?? browser).newContext({
    viewport: o.viewport,
    ...(o.touch && {
      hasTouch: true,
      isMobile: true,
      ...(o.deviceScaleFactor && { deviceScaleFactor: o.deviceScaleFactor }),
    }),
  });
  try {
    const page = await context.newPage();
    await page.setContent(o.html);
    // Attach production refs to the static markup in React's child-first order.
    // The inner preview establishes its scroll boundary before the body measures.
    if (o.html.includes("data-captain-body")) {
      await page.evaluate(
        `Array.from(document.querySelectorAll("[data-captain-body],[data-captain-footer],[data-plan-preview]")).reverse().forEach(${String(observeBannerOverflow)})`,
      );
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
    }
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(o.touch);
    return await use(page);
  } finally {
    await context.close();
    await pointerless?.close();
  }
}

let browser: Browser;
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

beforeAll(async () => {
  checkFixtures();
  for (const surface of SURFACES) markup.set(surface.name, await surface.html());
  markup.set(
    OFF_BY_ONE_KEY,
    await capture(
      renderBanner({ asks: [{ ...ship, text: `Ship ${ship.task}: ${OFF_BY_ONE}` }] }),
      () => shows(OFF_BY_ONE),
    ),
  );
  css = (await compileCss([...markup.values()].join("\n"))) + CONTROLS_CSS;
  browser = await chromium.launch();
}, 120_000);

afterAll(async () => void (await browser?.close()));

/** A touch page at phone width holding `body`, with the compiled CSS, handed to `use`. */
const onPhone = <T,>(body: string, width: number, use: (page: Page) => Promise<T>): Promise<T> =>
  withRenderedPage(
    {
      viewport: { width: PHONE_WIDTH, height: 1600 },
      touch: true,
      html: pageHtml(css + TOUCH_TYPE, body, width),
    },
    use,
  );

const probe = (surface: Surface): Promise<OnelineReport> =>
  onPhone(markup.get(surface.name)!, surface.width, (p) =>
    p.evaluate(onelineProbeScript("document.body")),
  );

describe("on a 390px touch phone, Captain's labels stay on one line", () => {
  test.each(SURFACES)(
    "$name",
    async (surface) => {
      const r = await probe(surface);
      const fmt = (xs: { text: string; where: string }[]) =>
        xs.map((e) => `${e.text} (${e.where})`);
      expect(r.checked).toBeGreaterThan(0);
      expect(
        r.wrapped.map((e) => `${e.lines} lines: ${e.text} (${e.where})`),
        "non-paragraph text wraps",
      ).toEqual([]);
      expect(fmt(r.overflowing), "text set to truncate spills past its parent instead").toEqual([]);
      for (const text of surface.clips)
        expect(
          r.clipped.some((e) => e.text.includes(text.slice(0, 30))),
          `the fixture clips "${text.slice(0, 30)}…"`,
        ).toBe(true);
      expect(fmt(r.hardCut), "clipped text cut off with no ellipsis or fade").toEqual([]);
      expect(
        fmt(r.clipped.filter((e) => !e.reachable)),
        "clipped text with no tooltip, accessible name or disclosure",
      ).toEqual([]);
    },
    60_000,
  );
});

test("banner CSS avoids universal shrink selectors", () => {
  expect(css).not.toMatch(/>\s*\*\s*\{\s*flex-shrink:\s*0/u);
});

test.each([
  [1280, 900],
  [390, 844],
  [390, 480],
] as const)(
  "banner at %i × %i keeps actions reachable",
  async (width, height) => {
    for (const name of ["decision ask", "ship ask", "plan ask", "health", "answer note"]) {
      const body = markup.get("banner: " + name)!;
      const touch = width === 390;
      await withRenderedPage(
        {
          viewport: { width, height },
          touch,
          html: pageHtml(css + TOUCH_TYPE, body, Math.min(width - 32, 720)),
        },
        async (page) => {
          const frame = page.locator("[data-testid=captain-needs-you]");
          const roomy = name.endsWith("ask");
          const metrics = await frame.evaluate((el) => {
            const content = el.querySelector<HTMLElement>("[data-captain-body]")!;
            const footer = el.querySelector<HTMLElement>("[data-captain-footer]")!;
            const option = footer.querySelector<HTMLButtonElement>("[data-captain-answers] button");
            option?.focus();
            const outline = option && getComputedStyle(option);
            const top = footer.getBoundingClientRect().top;
            content.scrollTop = content.scrollHeight;
            return {
              ring: outline && [
                outline.outlineStyle,
                parseFloat(outline.outlineWidth),
                parseFloat(outline.outlineOffset),
              ],
              scrollModes: [content, footer].map((node) => [
                getComputedStyle(node).overflowY,
                node.scrollHeight > node.clientHeight ? "auto" : "visible",
              ]),
              pinned: footer.getBoundingClientRect().top === top,
              height: el.clientHeight,
              body: content.clientHeight,
              footer: footer.clientHeight,
              overflow: [el, content, footer].some((e) => e.scrollWidth > e.clientWidth),
              small: [...footer.querySelectorAll("button")]
                .filter((b) => b.offsetWidth && (b.offsetHeight < 44 || b.offsetWidth < 44))
                .map((b) => b.textContent),
            };
          });
          for (const [actual, expected] of metrics.scrollModes) expect(actual, name).toBe(expected);
          if (roomy) {
            expect(metrics.ring?.[0], name).toBe("solid");
            expect(Number(metrics.ring?.[1])).toBeGreaterThanOrEqual(2);
            expect(Number(metrics.ring?.[1]) + Number(metrics.ring?.[2])).toBeLessThanOrEqual(0);
          }
          expect(metrics, name).toMatchObject({
            overflow: false,
            pinned: true,
            ...(touch ? { small: [] } : {}),
          });
          expect(metrics.height).toBeLessThanOrEqual(
            touch && name === "plan ask"
              ? Math.min(510, Math.ceil(height * 0.68))
              : Math.ceil(height * 0.55),
          );
          expect(metrics.body, name).toBeGreaterThan(0);
          if (!touch && !roomy) {
            const footer = frame.locator("[data-captain-footer]");
            if (name === "health")
              expect(await footer.getByRole("button", { name: "Retry wake" }).count()).toBe(1);
            expect(
              await footer.evaluate((el) => {
                el.scrollTop = 10;
                return [
                  getComputedStyle(el).overflowY,
                  el.scrollTop,
                  el.scrollHeight - el.clientHeight,
                ];
              }),
            ).toEqual(["visible", 0, 0]);
          }
          if (roomy)
            expect(metrics.footer, name).toBeLessThanOrEqual(
              Math.min(258, Math.ceil(height * 0.3)),
            );
          expect(metrics.footer, name).toBeGreaterThanOrEqual(touch ? 44 : 20);
          expect(await frame.locator("[data-testid=captain-meta]").count()).toBe(roomy ? 1 : 0);
          if (roomy)
            expect(await frame.locator("[data-testid=captain-task-key]").first().innerText()).toBe(
              F.KEY,
            );
        },
      );
    }
  },
  60_000,
);

const SHIP_SURFACES = [
  ["banner: ship ask", true],
  ["banner: ship ask, two checks failed", false],
  ["banner: ship ask, preview loading", true],
  ["banner: ship ask, long names", true],
  ["banner: ship ask, a link leads", true],
  ["Overview tab: a ship ask open", true],
  ["Overview tab: a ship ask with a third option open", true],
] as const;
/** A phone's safe areas: status bar and Dynamic Island above, home indicator below. */
const INSETS = "margin:0;padding:59px 0 34px;font-family:sans-serif";
test.each([
  [1280, 900, 720],
  [390, 844, 390],
  [393, 852, 393, INSETS],
  [390, 480, 390],
  // Narrower than any supported phone.
  [240, 844, 240],
  // A side panel dragged narrow beside a desktop thread.
  [1280, 900, 291],
  [1280, 900, 471],
] as [number, number, number, string?][])(
  "Ship and Don’t ship share one row, unclipped, at %i × %i in a %ipx panel",
  async (width, height, panel, bodyStyle) => {
    const touch = width < 640;
    for (const [name] of SHIP_SURFACES) {
      // Three 44px targets with whole labels need more room than this.
      if (width === 240 && name.includes("third option")) continue;
      await withRenderedPage(
        {
          viewport: { width, height },
          touch,
          html: pageHtml(
            css + TOUCH_TYPE,
            markup.get(name)!,
            name.startsWith("banner") ? Math.min(width - 32, panel) : panel,
            bodyStyle,
          ),
        },
        async (page) => {
          const row = page.locator("[data-captain-ship-answers]");
          const { buttons, spill, pageSpill } = await row.evaluate((el) => ({
            spill: el.scrollWidth - el.clientWidth,
            pageSpill: document.documentElement.scrollWidth - innerWidth,
            buttons: [...el.querySelectorAll("button")].map((b) => {
              const r = b.getBoundingClientRect();
              const texts = [...b.querySelectorAll<HTMLElement>("span:not(.sr-only)")].filter(
                (span) => span.textContent !== "",
              );
              const label = texts[0]!;
              const style = getComputedStyle(label);
              return {
                texts: texts.map((span) => span.textContent),
                clipped: texts.some((span) => span.scrollWidth > span.clientWidth),
                titled: (b.title || label.title) !== "",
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
          ).toEqual([["Ship"], ["Don’t ship"], ...third]);
          const [ship, hold] = buttons;
          expect(ship!.top, name).toBe(hold!.top);
          expect(ship!.height, name).toBe(hold!.height);
          expect(ship!.right, name).toBeLessThan(hold!.left);
          if (name.startsWith("banner")) expect(ship!.width, name).toBeCloseTo(hold!.width, 1);
          expect([ship!.clipped, hold!.clipped], name).toEqual([false, false]);
          expect([spill, pageSpill], name).toEqual([0, 0]);
          for (const b of buttons) {
            expect(b, name).toMatchObject({
              titled: true,
              inside: true,
              ellipsis: ["nowrap", "ellipsis"],
            });
            expect(b.lines, name).toBeLessThan(1.5);
            if (touch) expect(Math.min(b.width, b.height), name).toBeGreaterThanOrEqual(44);
          }
        },
      );
    }
  },
  60_000,
);

test("under bb Monokai Dark, Ship is filled with the foreground at rest, focused, and pressed, and lightens on hover", async () => {
  const theme = readFileSync(resolve(ROOT, "plugins/monokai/themes/bb-monokai.css"), "utf8");
  for (const [name, recommended] of SHIP_SURFACES)
    await withRenderedPage(
      {
        viewport: { width: 1280, height: 900 },
        touch: false,
        html: pageHtml(css + theme, markup.get(name)!, 720).replace(
          "<html>",
          '<html class="dark">',
        ),
      },
      async (page) => {
        const ship = page.locator("[data-captain-ship-answers] button").first();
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

test("long task keys truncate below the title with a tooltip", async () =>
  onPhone(markup.get("banner: decision ask, long task key")!, BANNER, async (page) => {
    const key = page.locator("[data-testid=captain-task-key]");
    expect(await key.getAttribute("title")).toBe(LONG_TASK_KEY);
    expect(await key.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  }));
describe("the probe and the ship title's More", () => {
  test("the probe reports a hard cut, and a title holding only the text's start", async () => {
    const start = "A".repeat(40);
    const nowrap = "width:60px;white-space:nowrap;overflow:hidden";
    const report = await onPhone(
      `<p style="${nowrap};text-overflow:clip" title="${start}">${start} missing suffix</p>
       <p style="${nowrap};text-overflow:ellipsis" title="${start} kept suffix">${start} kept suffix</p>`,
      PANEL,
      (p) => p.evaluate<OnelineReport>(onelineProbeScript("document.body")),
    );
    expect(report.clipped.map((e) => [e.text, e.marked, e.reachable])).toEqual([
      [`${start} missing suffix`, false, false],
      [`${start} kept suffix`, true, true],
    ]);
    expect(report.hardCut.map((e) => e.text)).toEqual([`${start} missing suffix`]);
  });

  test("More shows when the title overflows by a single pixel", async () => {
    const result = await onPhone(markup.get(OFF_BY_ONE_KEY)!, BANNER, (page) =>
      page.evaluate((clippedSource) => {
        const clipped = new Function(`return ${clippedSource}`)() as (node: HTMLElement) => boolean;
        const title = document.querySelector<HTMLElement>("[data-testid=ship-title]")!;
        const range = document.createRange();
        range.selectNodeContents(title);
        const natural = Math.ceil(range.getBoundingClientRect().width);
        // Narrow the title until Chromium reports exactly one pixel of overflow.
        for (let w = natural + 2; w > natural - 4; w -= 0.25) {
          title.style.width = `${w}px`;
          if (title.scrollWidth - title.clientWidth === 1) {
            return {
              text: title.textContent,
              scrollWidth: title.scrollWidth,
              clientWidth: title.clientWidth,
              clipped: clipped(title),
            };
          }
        }
        return null;
      }, String(shipTitleClipped)),
    );
    expect(result).toEqual({
      text: OFF_BY_ONE,
      scrollWidth: (result?.clientWidth ?? -1) + 1,
      clientWidth: expect.any(Number),
      clipped: true,
    });
  });
});

// ---------------------------------------------------------------------------
// In-progress phone row layout & 44px touch targets (folded from in-progress-layout.test.tsx)
// ---------------------------------------------------------------------------
describe("in-progress phone row layout", () => {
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
    ip("GAMESTUDIO-143", work("thr_h", "Implement", F.NOW - 89_000)),
  ];
  const LONG_KEY_TASKS = [
    ip("WORKSPACEMOBILEAPP-1234", idle("thr_f", F.NOW - 6 * F.DAY)),
    ip("WORKSPACEMOBILEAPP-1235", work("thr_g", "Review", F.NOW - 43_500_000), {
      status: "in_review",
    }),
  ];

  async function renderList(tasks: CaptainTaskItem[]): Promise<string> {
    const { slot } = A.renderCaptainBanner(banner, { tasks });
    const html = (await U.findId(slot, "captain-in-progress-list")).outerHTML;
    slot.unmount();
    cleanup();
    return html;
  }

  let [listHtml, longKeyHtml, listCss] = ["", "", ""];
  beforeAll(async () => {
    // Render the crew clocks at NOW, so the elapsed labels do not depend on how
    // long the run took to get here. Only Date is faked: polling stays real.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(F.NOW);
    try {
      listHtml = await renderList(IP_TASKS);
      longKeyHtml = await renderList(LONG_KEY_TASKS);
    } finally {
      vi.useRealTimers();
    }
    listCss = (await compileCss(listHtml + longKeyHtml)) + CONTROLS_CSS;
  }, 120_000);

  const measureRows = (width: number, list = listHtml, touch = true) =>
    withRenderedPage(
      {
        viewport: { width: width + 32, height: 900 },
        touch,
        html: pageHtml(
          listCss + TOUCH_TYPE,
          list,
          width,
          "margin:0;padding:16px;font-family:sans-serif",
          `width:${width}px`,
        ),
      },
      (page) =>
        page.evaluate(() => {
          const rect = (el: Element) => el.getBoundingClientRect();
          const shown = (el: Element) => {
            const r = rect(el);
            return r.width > 0 && r.height > 0;
          };
          // A glyph is an svg, or the test Icon's data-icon span; measure the glyph, not its wrapper.
          const GLYPH = "svg, [data-icon]";
          return [...document.querySelectorAll("[data-testid=captain-in-progress-list] li")].map(
            (li) => {
              const [key, title] = [
                ...li.querySelector("[data-testid=captain-task-row-line]")!.children,
              ] as HTMLElement[];
              const probeEl = Object.assign(document.createElement("span"), {
                textContent: title!.textContent!.slice(0, 10),
              });
              Object.assign(probeEl.style, {
                font: getComputedStyle(title!).font,
                whiteSpace: "pre",
                position: "absolute",
              });
              document.body.append(probeEl);
              const titlePrefixWidth = rect(probeEl).width;
              probeEl.remove();
              const boxes = [...[...li.children].filter(shown), key!, title!].map(rect);
              const crewBtn = [...li.querySelectorAll("button")].find((b) =>
                (b.getAttribute("aria-label") ?? "").endsWith(" thread"),
              );
              const crewRect = crewBtn ? rect(crewBtn) : undefined;
              const leadGlyph = li.querySelector(`:scope > a > span:first-child :is(${GLYPH})`);
              const crewGlyphs = crewBtn ? [...crewBtn.querySelectorAll(GLYPH)].filter(shown) : [];
              const pr = li.querySelector('[data-testid="captain-task-pr-link"]');
              const smallTargets = [...li.querySelectorAll("a, button")]
                .map((t) => [t, rect(t)] as const)
                .filter(
                  ([, r]) => (r.width > 0 || r.height > 0) && (r.width < 43.5 || r.height < 43.5),
                )
                .map(([t, r]) => `${t.textContent} ${Math.round(r.width)}x${Math.round(r.height)}`);
              return {
                key: key!.textContent!,
                height: rect(li).height,
                sharedBand:
                  Math.min(...boxes.map((r) => r.bottom)) - Math.max(...boxes.map((r) => r.top)),
                crew:
                  !crewBtn || !crewRect || crewRect.width === 0
                    ? null
                    : {
                        width: crewRect.width,
                        height: crewRect.height,
                        name: crewBtn.getAttribute("aria-label")!,
                        title: crewBtn.getAttribute("title")!,
                        glyphs: crewGlyphs.length,
                        icon: crewGlyphs[0]?.getAttribute("data-icon") ?? null,
                        label: crewBtn.innerText.replace(/\s+/gu, " ").trim(),
                      },
                statusIcon: leadGlyph?.getAttribute("data-icon"),
                linkText: (li.querySelector("a") as HTMLElement).innerText,
                leadGlyph: leadGlyph !== null && shown(leadGlyph),
                overflow: li.scrollWidth - li.clientWidth,
                prVisible: pr !== null && shown(pr) && rect(pr).right <= rect(li).right,
                keyOverflow: getComputedStyle(key!).textOverflow,
                keyTooltip: key!.getAttribute("title"),
                keyClipped: key!.scrollWidth > key!.clientWidth + 0.5,
                titleWidth: rect(title!).width,
                titlePrefixWidth,
                smallTargets,
              };
            },
          );
        }),
    );

  function expectReadableRows(
    rows: Awaited<ReturnType<typeof measureRows>>,
    tasks: CaptainTaskItem[],
    touch = true,
  ): void {
    expect(rows.map((r) => r.key)).toEqual(tasks.map((t) => t.key));
    for (const [i, row] of rows.entries()) {
      expect(row.sharedBand, `${row.key} sits on one line`).toBeGreaterThan(4);
      expect(row.height, `${row.key} row height`).toBeLessThan(touch ? 50 : 36);
      expect(row.overflow, `${row.key} overflows its row`).toBeLessThanOrEqual(0);
      expect(row.keyClipped, `${row.key} key is whole`).toBe(false);
      expect(
        row.titleWidth,
        `${row.key} title shows its first ten characters (${row.titlePrefixWidth}px)`,
      ).toBeGreaterThanOrEqual(row.titlePrefixWidth - 0.5);
      // A mouse needs no 44px floor; only touch layouts grow their hit areas.
      if (touch) expect(row.smallTargets, `${row.key} hit areas under 44px`).toEqual([]);
      expect(row.leadGlyph).toBe(true);
      expect(row.linkText.replace(/\s/gu, "")).toBe(
        (row.key + tasks[i]!.title).replace(/\s/gu, ""),
      );
      if (tasks[i]!.crew === null) continue;
      expect(row.crew, `${row.key} shows its crew button`).not.toBeNull();
      expect(row.crew!.name).toMatch(/^[A-Z][a-z]+( [A-Z]?[a-z]+)?: open .+ thread$/u);
      expect(row.crew!.title.startsWith(row.crew!.name)).toBe(true);
      if (touch) {
        expect(row.crew!.width).toBeGreaterThanOrEqual(44);
        expect(row.crew!.height).toBeGreaterThanOrEqual(44);
      }
      if (row.crew!.label === "") {
        expect(row.crew!.glyphs).toBe(1);
        expect(row.crew!.icon).toBe("ArrowUpRight");
      } else {
        expect(row.crew!.glyphs).toBe(0);
        expect(row.crew!.label).toMatch(/^(now|\d+[dhms]( \d+[ms])?)$/u);
      }
    }
  }

  test.each([
    ["320px phone", 288],
    ["iPhone SE", 343],
    ["iPhone 16", 361],
    ["iPhone 17 Pro Max", 408],
  ] as const)(
    "on a %s every in-progress row is one line with a readable title and 44px targets",
    async (_label, width) => expectReadableRows(await measureRows(width), IP_TASKS),
    60_000,
  );

  test.each([
    [1280, false],
    [390, true],
    [358, true],
    [335, true],
  ] as const)(
    "at %ipx the left icon carries status and the crew control shows only time or an arrow",
    async (viewport, touch) => {
      const width = viewport - 32;
      const rows = await measureRows(width, listHtml, touch);
      expectReadableRows(rows, IP_TASKS, touch);
      const row = (key: number) => rows.find((r) => r.key === `GAMESTUDIO-${key}`)!;
      expect(rows.map((r) => r.statusIcon)).toEqual([
        "GitMerge",
        "GitMerge",
        "Clock",
        "Eye",
        "MessageQuestion",
        null,
        "AlertTriangle",
        "MessageSquare",
        "Play",
        "Play",
      ]);
      for (const key of [137, 141, 144, 145, 146]) expect(row(key).crew!.icon).toBe("ArrowUpRight");
      if (width < 336) {
        for (const key of [139, 140, 143]) expect(row(key).crew!.icon).toBe("ArrowUpRight");
      } else {
        expect(row(143).crew!.label).toBe("1m 29s");
        expect(row(140).crew!.label).toMatch(/^\d+h \d+m$/u);
        expect(row(139).crew!.label).toBe("6d");
      }
    },
    60_000,
  );

  test.each([320, 335, 358, 390, 1280])(
    "at %ipx a long key yields to the crew and PR controls without overflowing",
    async (viewport) => {
      const key = "WORKSPACEMOBILE-137";
      const list = await renderList([{ ...IP_TASKS[0]!, key }]);
      const row = (await measureRows(viewport - 32, list, viewport < 1280))[0]!;
      expect(row.overflow).toBe(0);
      expect(row.leadGlyph).toBe(true);
      expect(row.prVisible).toBe(true);
      expect(row.crew?.icon).toBe("ArrowUpRight");
      if (viewport < 1280) expect(row.smallTargets).toEqual([]);
      expect(row.titleWidth).toBeGreaterThanOrEqual(row.titlePrefixWidth - 0.5);
      expect(row.keyOverflow).toBe("ellipsis");
      expect(row.keyTooltip).toBe(key);
      if (viewport >= 390) expect(row.keyClipped).toBe(false);
    },
    60_000,
  );

  test.each([
    ["iPhone SE", 343],
    ["iPhone 16", 361],
  ] as const)(
    "on a %s a long key keeps ten title characters and the state label gives way",
    async (_label, width) =>
      expectReadableRows(await measureRows(width, longKeyHtml), LONG_KEY_TASKS),
    60_000,
  );
});

// ---------------------------------------------------------------------------
// Ship ask loading placeholder heights (folded from ship-ask-heights.test.tsx)
// ---------------------------------------------------------------------------
describe("ship ask placeholders reserve the loaded height", () => {
  afterEach(() => cleanup());

  const heightSummary = (o: Partial<ShipSummary> = {}): ShipSummary =>
    A.makeShipSummary({
      files: Array.from({ length: 3 }, (_, i) => A.fileChange(`src/f${i}.ts`, 1, 1)),
      totalAdditions: 3,
      totalDeletions: 3,
      checks: A.makeShipChecks({ passed: 1, items: [] }),
      ...o,
    });

  async function askMarkup(data: ShipSummary, state: "loading" | "loaded"): Promise<string> {
    const { slot } = A.renderShipBanner(banner, {
      summary: data,
      preview: null,
      ask: { text: "Ship BBP-282: Heights" },
      pendingReview: state === "loading",
    });
    const el = await U.findId(slot, "captain-ship-ask");
    if (state === "loaded")
      await waitFor(() =>
        expect(el.querySelector("[data-testid=ship-checks-badge]")).not.toBeNull(),
      );
    else expect(el.getAttribute("aria-busy")).toBe("true");
    // With the container its rows measure.
    const html = el.parentElement!.outerHTML;
    cleanup();
    return html;
  }

  const DEVICES = [
    { name: "phone touch", width: 393, height: 852, touch: true, askWidth: 341 },
    { name: "desktop mouse", width: 1280, height: 900, touch: false, askWidth: 720 },
  ];

  const layOut = async (d: (typeof DEVICES)[number], html: string): Promise<number> =>
    withRenderedPage(
      {
        viewport: { width: d.width, height: d.height },
        touch: d.touch,
        deviceScaleFactor: d.touch ? 3 : undefined,
        html: pageHtml(
          (await compileCss(html)) + CONTROLS_CSS,
          html,
          d.askWidth,
          "margin:0;font-family:sans-serif",
          `width:${d.askWidth}px;font-family:sans-serif`,
        ),
      },
      (p) =>
        p.evaluate(
          () =>
            document.querySelector("[data-testid=captain-ship-ask]")!.getBoundingClientRect()
              .height,
        ),
    );

  test.each([
    ["a PR", heightSummary()],
    ["a direct ship", heightSummary({ path: "direct", pr: null })],
  ])(
    "%s without a cached preview: the placeholder matches the loaded ask on phone and desktop",
    async (_name, data) => {
      const [loading, loaded] = [await askMarkup(data, "loading"), await askMarkup(data, "loaded")];
      for (const device of DEVICES) {
        expect(
          Math.abs((await layOut(device, loading)) - (await layOut(device, loaded))),
          device.name,
        ).toBeLessThanOrEqual(1);
      }
    },
  );
});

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
            rollback: "closed",
            warning: "Rollback closed",
            operator: "Operator CLI",
            pending: { reports: 0, answers: 0, recoveries: 0, missedSchedules: 0 },
            decisions: [
              {
                id: crypto.randomUUID(),
                incident,
                head: "a".repeat(40),
                action: "rollback",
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
        const section = page.locator("section[data-bb-plugin=captain]");
        expect(await section.getByRole("button").allTextContents()).toEqual(["Approve", "Reject"]);
        expect(await section.locator("strong").innerText()).toBe("Captain maintenance is on");
        expect(await section.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
        const report = await page.evaluate<OnelineReport>(
          onelineProbeScript('document.querySelector("section[data-bb-plugin=captain]")'),
        );
        expect(report.checked).toBeGreaterThanOrEqual(4);
        expect(report.wrapped).toEqual([]);
        expect(report.overflowing).toEqual([]);
        expect(report.hardCut).toEqual([]);
        expect(report.clipped.filter((item) => !item.reachable)).toEqual([]);
      },
    );
  },
);

const SHOT = "The Needs you banner after the fix, with a caption longer than one line of a phone";
const shot = (id: string, width = 1600, height = 900) =>
  A.itemImage(id, `${SHOT} ${id}`, width, height, F.CAPTAIN);
const PAIR = `Before and after, on a phone.\n\n${shot("1")} ${shot("2")}\n\nThe row stays.`;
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
  vi.spyOn(globalThis, "fetch").mockImplementation(
    async () => new Response(null, { status: 404, headers: { "Content-Type": "image/png" } }),
  );
  fireEvent.load(await slot.findByAltText(`${SHOT} 1`));
  for (let i = 0; i < 3; i++) {
    const failing = await slot.findByAltText(`${SHOT} 2`, {}, { timeout: 6_000 });
    fireEvent.error(failing);
  }
  await slot.findByText("Retry");
}

describe.each([
  "banner question",
  "banner note",
  "related note",
  "banner ship",
  "overview note",
  "overview ship",
])("%s images", (surface) => {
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
      if (related) await expandNotes();
      if (overview) {
        const region = await slot.findByRole("region", { name: "Needs you" });
        await waitFor(() => expect(region.querySelector("li button[aria-controls]")).toBeTruthy());
        const row = region.querySelector("li button[aria-controls]")!;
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
          expect(one.height).toBeLessThanOrEqual(320);
          for (const box of boxes) expect(box.right).toBeLessThanOrEqual(phone ? 390 : 1280);
          if (phone) {
            expect(two.top).toBeGreaterThanOrEqual(one.bottom);
            expect(one.width).toBeGreaterThan(250);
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

test("a ship ask's facts come before its reason: two lines, or three on a phone", async () => {
  const detail = `${PAIR}\n\n${"One more line of the reason.\n\n".repeat(12)}`;
  const body = await capture(renderBanner({ asks: [{ ...ship, detail }] }, A.imageRpc), (slot) =>
    U.findId(slot, "ship-checks-badge"),
  );
  const style = (await compileCss(body)) + CONTROLS_CSS + TOUCH_TYPE;
  for (const [width, height, lines] of [
    [1280, 900, 2],
    [390, 844, 3],
    [360, 740, 3],
  ] as const) {
    await withRenderedPage(
      {
        viewport: { width, height },
        touch: width < 640,
        html: pageHtml(style, body, Math.min(width - 32, 720)),
      },
      async (page) => {
        const seen = await page.evaluate(() => {
          const box = (selector: string) =>
            document.querySelector(selector)!.getBoundingClientRect();
          const facts = document.querySelector("[data-testid=captain-ship-ask]")!;
          const middles = [...facts.querySelectorAll("[data-testid], button")]
            .filter((el) => el.querySelector("[data-testid]") === null)
            .map((el) => el.getBoundingClientRect())
            .map((rect) => Math.round((rect.top + rect.height / 2) / 8));
          return {
            lines: new Set(middles).size,
            // Nothing to scroll before the facts are read, and the buttons never move.
            whole: facts.getBoundingClientRect().bottom <= box("[data-captain-body]").bottom,
            first: facts.getBoundingClientRect().bottom <= box("[data-captain-prose]").top,
            image: box("[data-captain-image]").bottom <= box("[data-captain-body]").bottom,
          };
        });
        expect(seen, `${width}`).toEqual({
          lines,
          whole: true,
          first: true,
          image: true,
        });
      },
    );
  }
});

/** What bb gives a thread: all of a phone, and under two bars from 768px. */
const paneOf = (width: number, height: number) => (width < 768 ? height : height - 96);
const inPane = (body: string, width: number, height: number) =>
  `<div data-thread-window style="container-type:size;height:${paneOf(width, height)}px">${body}</div>`;
/** What is left of that above bb's composer, and below a phone's header. */
const roomOf = (width: number, height: number) =>
  paneOf(width, height) - (width < 768 ? 144 + 48 : 156);
const troubled = (over: Partial<typeof F.failedChecksSummary>) => ({
  ...A.imageRpc,
  shipReview: () => ({
    summary: { ...F.failedChecksSummary, ...over },
    unavailableReason: null,
  }),
});
const SEVERAL = {
  verdict: "skipped",
  headMoved: { currentHead: "e".repeat(40), source: "pr" },
} as const;

test.each([
  [390, 600],
  [390, 480],
  [844, 390],
  [740, 360],
] as const)("at %i × %i, no height hides what is wrong or the answers", async (width, height) => {
  for (const [over, notes] of [
    [{}, []],
    [SEVERAL, []],
    [SEVERAL, [F.note("n9", "result")]],
  ] as const) {
    const body = await capture(
      renderBanner({ asks: [{ ...ship, detail: PAIR }], notes: [...notes] }, troubled(over)),
      (slot) => waitFor(() => U.hasText(U.byId(slot, "ship-checks-badge"), "failed")),
    );
    const style = (await compileCss(body)) + CONTROLS_CSS + TOUCH_TYPE;
    // The sidebar takes its share of a wide screen.
    const box = width < 768 ? width - 32 : 476;
    await withRenderedPage(
      {
        viewport: { width, height },
        touch: true,
        html: pageHtml(style, inPane(body, width, height), box),
      },
      async (page) => {
        const seen = await page.evaluate(() => {
          const box = (selector: string) =>
            document.querySelector(selector)!.getBoundingClientRect();
          const [frame, trouble, footer, ship] = [
            "[data-testid=captain-needs-you]",
            "[data-testid=ship-trouble]",
            "[data-captain-footer]",
            "[data-captain-ship-answers]",
          ].map(box) as [DOMRect, DOMRect, DOMRect, DOMRect];
          return {
            wrong: trouble.top >= frame.top && trouble.bottom <= footer.top,
            ship: ship.bottom <= Math.min(footer.bottom, frame.bottom),
            height: frame.height,
          };
        });
        expect(seen).toMatchObject({ wrong: true, ship: true });
        expect(seen.height).toBeLessThanOrEqual(roomOf(width, height));
      },
    );
  }
});

test("tall, wide and tiny images keep a readable, pressable box", async () => {
  const sizes = [
    [780, 1688],
    [4000, 200],
    [16, 16],
    [100, 9000],
  ] as const;
  const detail = sizes.map(([w, h], i) => shot(String(i + 1), w, h)).join("\n\n");
  const body = await capture(
    renderBanner({ asks: [{ ...decision, detail }] }, A.imageRpc),
    async (slot) => void (await slot.findByAltText(`${SHOT} 4`)),
  );
  const style = (await compileCss(body)) + CONTROLS_CSS + TOUCH_TYPE;
  await withRenderedPage(
    { viewport: { width: 390, height: 1600 }, touch: true, html: pageHtml(style, body, BANNER) },
    async (page) => {
      const boxes = await imageBoxes(page);
      expect(boxes.map(({ height }) => Math.round(height))).toEqual([320, 44, 44, 320]);
      for (const { width, right } of boxes) {
        expect(width).toBeGreaterThanOrEqual(44);
        expect(right).toBeLessThanOrEqual(390);
      }
    },
  );
});

describe.each([
  [1920, 1080],
  [390, 844],
  // An iPhone 16 without its safe areas.
  [393, 759],
] as const)("at %i × %i, the first image is whole before any scroll", (width, height) => {
  // Each shape that Review tried, after a text of three lines on a phone.
  const words =
    "The row keeps its place while the images load, and the caption says what each one shows.";
  test.each([
    ["wide", 1280, 720],
    ["short", 700, 460],
    ["tall", 480, 960],
  ] as const)("%s", async (_, w, h) => {
    const detail = `${words}\n\n${shot("1", w, h)} ${shot("2", w, h)}\n\nThe row stays.`;
    const queues = {
      note: { notes: [{ ...grouped.notes[0]!, detail }] },
      answer: { notes: [F.note("n9", "answer", { detail })] },
      decision: { asks: [{ ...decision, detail }] },
      "decision with others": {
        asks: [{ ...decision, detail }],
        notes: [F.note("n9", "result")],
      },
      ship: { asks: [{ ...ship, detail }] },
      "ship with trouble and others": {
        asks: [{ ...ship, detail }],
        notes: [F.note("n9", "result")],
      },
      plan: { asks: [{ ...playtest, detail }] },
    };
    for (const [name, queue] of Object.entries(queues)) {
      const rpc = name.includes("trouble") ? troubled(SEVERAL) : A.imageRpc;
      const body = await capture(renderBanner(queue, rpc), async (slot) => {
        await slot.findByAltText(`${SHOT} 1`);
        if (name.includes("trouble")) await U.findId(slot, "ship-head-moved");
        if (name === "plan" && width > 640)
          fireEvent.click(slot.getByRole("button", { name: "Read plan" }));
      });
      // On a phone a plan opens in the deck, which the test below measures.
      if (name === "plan" && width < 640) continue;
      const style = (await compileCss(body)) + CONTROLS_CSS + TOUCH_TYPE;
      await withRenderedPage(
        {
          viewport: { width, height },
          touch: width < 640,
          html: pageHtml(style, inPane(body, width, height), Math.min(width - 32, 728)),
        },
        async (page) => {
          const seen = await page.evaluate(
            (room) => {
              const image = document.querySelector("[data-captain-image]")!;
              const rect = image.getBoundingClientRect();
              // A strip under a fade is not whole.
              const fade = (el: Element) =>
                Number(
                  /100% - (\d+)px/u.exec((el as HTMLElement).style?.maskImage ?? "")?.[1] ?? 0,
                );
              const cut = [...document.querySelectorAll("*")].filter(
                (el) =>
                  el.contains(image) &&
                  getComputedStyle(el).overflowY !== "visible" &&
                  (el.getBoundingClientRect().bottom - fade(el) < rect.bottom ||
                    el.getBoundingClientRect().top > rect.top),
              );
              const footer = document.querySelector("[data-captain-footer]")!;
              return {
                cut: cut.map((el) => [
                  el.id,
                  Math.round(el.getBoundingClientRect().bottom - rect.bottom),
                  Math.round(el.getBoundingClientRect().height),
                  Math.round(rect.height),
                  footer.clientHeight,
                ]),
                readable: Math.round(rect.height) >= 112,
                answers: [
                  ...footer.querySelectorAll(
                    "[data-captain-answers] button, [data-captain-ship-answers] button",
                  ),
                ].every(
                  (button) =>
                    button.getBoundingClientRect().bottom <=
                    footer.getBoundingClientRect().bottom + 1,
                ),
                page:
                  document.querySelector("[data-testid=captain-needs-you]")!.clientHeight <= room,
              };
            },
            roomOf(width, height),
          );
          expect(seen, name).toEqual({ cut: [], readable: true, answers: true, page: true });
        },
      );
    }
  });
});

test.each([
  [1280, 900],
  [390, 844],
  [390, 480],
] as const)("images scroll above a pinned footer at %i × %i", async (width, height) => {
  const detail = `Check the navigation.\n\n${[1, 2, 3].map((i) => shot(String(i))).join("\n\n")}`;
  const body = await capture(
    renderBanner({ asks: [{ ...decision, detail }], notes: [F.note("n9", "result")] }, A.imageRpc),
    async (slot) => void (await slot.findByAltText(`${SHOT} 3`)),
  );
  const style = (await compileCss(body)) + CONTROLS_CSS + TOUCH_TYPE;
  await withRenderedPage(
    {
      viewport: { width, height },
      touch: width === 390,
      html: pageHtml(style, body, Math.min(width - 32, 728)),
    },
    async (page) => {
      const frame = page.getByTestId("captain-needs-you");
      const scroll = frame.locator("[data-captain-body]");
      const footer = frame.locator("[data-captain-footer]");
      const pinned = await footer.boundingBox();
      expect(await footer.getByRole("button", { name: /Redis/u }).count()).toBeGreaterThan(0);
      await scroll.evaluate((el) => {
        el.setAttribute("data-overflow", "");
        el.scrollTop = el.scrollHeight;
      });
      expect(
        await page
          .locator("[data-captain-image]")
          .last()
          .evaluate((el) => {
            const body = el.closest("[data-captain-body]")!.getBoundingClientRect();
            return el.getBoundingClientRect().bottom <= body.bottom + 1;
          }),
      ).toBe(true);
      expect(await footer.boundingBox()).toEqual(pinned);
      expect(
        await frame.evaluate(
          (el) => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight + 1,
        ),
      ).toBe(true);
    },
  );
});

test.each([390, 1280])(
  "multi-item result fits the content at %i",
  async (width) => {
    sessionStorage.removeItem(`captain.banner.selected.${F.CAPTAIN}`);
    const note = F.note("n52", "result", {
      task: "BBP-321",
      text: "Build complete",
      detail: "All checks passed.",
    });
    const body = await capture(renderBanner({ asks: [decision], notes: [note] }), async (slot) => {
      await shows(ASK);
      fireEvent.click(slot.getByRole("button", { name: "Next item" }));
      await shows(note.detail);
    });
    const style = (await compileCss(body)) + CONTROLS_CSS + TOUCH_TYPE;
    await withRenderedPage(
      {
        viewport: { width, height: width === 390 ? 844 : 900 },
        touch: width === 390,
        noPointer: width === 1280,
        html: pageHtml(style, body, Math.min(width - 32, 720)),
      },
      async (page) => {
        const frame = page.locator('[data-captain-fixed="true"]');
        expect(await page.evaluate(() => matchMedia("(pointer:none)").matches)).toBe(
          width === 1280,
        );
        expect(await frame.evaluate((el) => el.clientHeight)).toBeLessThan(200);
        const region = frame.locator("[data-captain-body]");
        expect(
          await region.evaluate((el) => el.clientHeight - el.firstElementChild!.clientHeight),
        ).toBeLessThanOrEqual(1);
      },
    );
  },
  30_000,
);
test("resizing a stacked footer restores visible overflow once it fits", async () => {
  await withRenderedPage(
    {
      viewport: { width: 390, height: 480 },
      touch: true,
      html: pageHtml(css + TOUCH_TYPE, markup.get("banner: decision ask")!, 358),
    },
    async (page) => {
      const footer = page.locator("[data-captain-footer]");
      expect(await footer.evaluate((el) => getComputedStyle(el).overflowY)).toBe("auto");
      await footer.evaluate((el) => (el.scrollTop = el.scrollHeight));
      expect(await footer.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.waitForFunction(
        () =>
          getComputedStyle(document.querySelector("[data-captain-footer]")!).overflowY ===
          "visible",
      );
    },
  );
}, 30_000);

test.each([1, 4])("Delivered 1/2 uses only complete preview lines (%i copies)", async (copies) => {
  sessionStorage.removeItem(`captain.banner.selected.${F.CAPTAIN}`);
  const text = "Feedback calibration verification";
  const detail =
    "26 active records including 17 notes. All nine highlights reviewed. Eight fit on the standard sheet and the...";
  const body = await capture(
    renderBanner({
      notes: [
        F.note("n81", "result", {
          task: null,
          text,
          detail: detail.repeat(copies),
          since: F.NOW - F.HOUR,
        }),
        F.note("n82", "result", { task: null, text: "Another result" }),
      ],
    }),
    async (slot) => {
      await slot.findByText(text);
    },
  );
  const style = (await compileCss(body)) + CONTROLS_CSS + TOUCH_TYPE;
  await withRenderedPage(
    { viewport: { width: 390, height: 844 }, touch: true, html: pageHtml(style, body, 358) },
    async (page) => {
      const frame = page.getByTestId("captain-needs-you");
      expect(await frame.locator("[data-captain-position]").innerText()).toBe("1 / 2");
      expect((await frame.locator("[data-captain-title]").boundingBox())!.width).toBeGreaterThan(
        175,
      );
      const box = frame.locator("[data-detail-box]");
      const sizes = await box.evaluate((el) => ({
        lines: el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight),
        overflow: el.scrollHeight > el.clientHeight + 1,
      }));
      expect(sizes.overflow).toBe(copies > 1);
      expect(sizes.lines).toBeCloseTo(copies > 1 ? 5 : Math.round(sizes.lines), 1);
      const footer = frame.locator("[data-captain-footer]");
      expect(
        (await footer.boundingBox())!.y -
          (await box.boundingBox())!.y -
          (await box.boundingBox())!.height,
      ).toBeLessThanOrEqual(5);
      expect(await footer.evaluate((el) => el.scrollHeight <= el.clientHeight)).toBe(true);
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

async function playtestPage(related: boolean) {
  const notes = related
    ? [
        F.note("n73", "result", {
          task: playtest.task,
          text: "Related playtest notes",
          detail: playtest.detail,
        }),
      ]
    : [];
  const html = await capture(renderBanner({ asks: [playtest], notes }), async () => {
    await shows(playtest.text);
    if (related) await expandNotes();
    renderPlaytestLists();
  });
  // Start closed while retaining the mounted note for native toggles in Chromium.
  return html.replace(' open=""', "");
}

test("the mounted RAM-335 preview clears its fade at the bottom and after content shrinks", async () => {
  const previous = globalThis.ResizeObserver;
  const observer = A.mockResizeObserver();
  try {
    const slot = renderBanner({ asks: [playtest] });
    await shows(playtest.text);
    const preview = document.querySelector<HTMLElement>("[data-plan-preview]")!;
    let height = 496;
    const readHeight = vi.fn(() => height);
    const readViewport = vi.fn(() => 222);
    Object.defineProperties(preview, {
      clientHeight: { get: readViewport },
      scrollHeight: { get: readHeight },
    });
    const fades = () => !/^$|100% - 0px/u.test(preview.style.maskImage);
    observer.notify();
    expect(readHeight).toHaveBeenCalledTimes(1);
    expect(readViewport).toHaveBeenCalledTimes(1);
    expect(fades()).toBe(true);
    preview.scrollTop = 274;
    fireEvent.scroll(preview);
    expect(fades()).toBe(false);
    preview.scrollTop = 0;
    fireEvent.scroll(preview);
    expect(fades()).toBe(true);
    height = 222;
    observer.notify();
    expect(preview.hasAttribute("data-overflow")).toBe(false);
    expect(fades()).toBe(false);
    slot.unmount();
  } finally {
    cleanup();
    vi.stubGlobal("ResizeObserver", previous);
  }
});

test.each([
  [390, 844, 0, 0],
  [393, 852, 59, 34],
  [390, 480, 0, 0],
  [1280, 900, 0, 0],
] as const)(
  "RAM-335 plan at %i × %i gives priority to the preview",
  async (width, height, top, bottom) => {
    const body = await playtestPage(false);
    const touch = width < 640;
    await withRenderedPage(
      {
        viewport: { width, height },
        touch,
        html: pageHtml(
          css + TOUCH_TYPE,
          body,
          Math.min(width - 32, 720),
          `margin:0;padding:${top}px 0 ${bottom}px`,
        ),
      },
      async (page) => {
        const preview = page.locator("[data-plan-preview]");
        const footer = page.locator("[data-captain-footer]");
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
        expect(
          await page
            .locator(
              "[data-captain-panel],[data-captain-body],[data-plan-preview],[data-captain-footer]",
            )
            .evaluateAll((nodes) => nodes.every((n) => n.scrollWidth <= n.clientWidth)),
        ).toBe(true);
        if (height === 480) {
          expect(await preview.isVisible()).toBe(false);
        } else {
          const chips = await preview.locator("li code").evaluateAll((nodes) =>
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
          // How far the text fades at the top and at the bottom.
          const fades = () =>
            preview.evaluate((el) => el.style.maskImage.match(/\d+(?=px)/gu)!.map(Number));
          expect(await fades()).toEqual([0, 16]);
          await preview.evaluate((el) => (el.scrollTop = el.scrollHeight));
          await expect.poll(fades).toEqual([16, 0]);
        }
        if (!touch) return;
        const button = (name: string) => page.getByRole("button", { name, exact: true });
        expect(await button("Read plan").count()).toBe(0);
        expect(await button("Read full plan").isVisible()).toBe(true);
        const [approve, changes, hold] = await Promise.all(
          ["Approve", "Request changes", "Hold"].map((name) => button(name).boundingBox()),
        );
        expect(approve!.width).toBe((await footer.boundingBox())!.width);
        expect(changes!.y).toBe(hold!.y);
        expect(changes!.x + changes!.width).toBeLessThan(hold!.x);
        const styles = await Promise.all(
          ["Remind me later", "Dismiss"].map((name) =>
            button(name).evaluate((el) => [
              getComputedStyle(el).backgroundColor,
              getComputedStyle(el).borderWidth,
            ]),
          ),
        );
        expect(styles[0]).toEqual(styles[1]);
        expect(
          await page
            .locator("[data-captain-panel] button:visible")
            .evaluateAll((nodes) =>
              nodes.every(
                (n) =>
                  n.getBoundingClientRect().height >= 44 && n.getBoundingClientRect().width >= 44,
              ),
            ),
        ).toBe(true);
        if (height > 640) {
          const box = (await preview.boundingBox())!;
          expect(box.height).toBeGreaterThanOrEqual(180);
          expect(box.height).toBeGreaterThan((await footer.boundingBox())!.height);
          expect(
            await preview.evaluate(
              (el) =>
                el.closest("[data-captain-body]")!.clientHeight >=
                el.closest("[data-captain-body]")!.scrollHeight,
            ),
          ).toBe(true);
        }
      },
    );
  },
  30000,
);

test.each([
  [390, 844, 0, 0],
  [393, 852, 59, 34],
  [1280, 900, 0, 0],
] as const)(
  "RAM-335 related note scrolls independently of the footer at %i × %i",
  async (width, height, top, bottom) => {
    const html = await playtestPage(true);
    const style = (await compileCss(html)) + CONTROLS_CSS + TOUCH_TYPE;
    await withRenderedPage(
      {
        viewport: { width, height },
        touch: width < 640,
        html: pageHtml(
          style,
          html,
          Math.min(width - 32, 720),
          `margin:0;padding:${top}px 0 ${bottom}px`,
        ),
      },
      async (page) => {
        const body = page.locator("[data-captain-body]");
        const footer = page.locator("[data-captain-footer]");
        const preview = page.locator("[data-plan-preview]");
        const summary = body.locator('summary[aria-label="Pending · 1 related note"]');
        const pinned = await footer.boundingBox();
        const initial = await preview.boundingBox();
        const mode = () => body.evaluate((el) => getComputedStyle(el).overflowY);
        expect(await mode()).toBe("visible");
        if (width < 640) {
          expect(initial!.height).toBeGreaterThanOrEqual(200);
          expect(pinned!.height).toBe(146);
        }
        await summary.click();
        await expect.poll(mode).toBe("auto");
        expect(await body.getAttribute("data-overflow")).toBe("");
        const bottomEdge = await body.evaluate((el) => {
          el.scrollTop = el.scrollHeight;
          return el.getBoundingClientRect().bottom;
        });
        expect(await body.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
        expect(bottomEdge).toBeLessThanOrEqual(pinned!.y);
        expect(await footer.boundingBox()).toEqual(pinned);
        const end = width < 640 ? page.getByRole("button", { name: "Read full plan" }) : preview;
        const box = (await end.boundingBox())!;
        expect(box.y + box.height).toBeLessThanOrEqual(bottomEdge + 1);
        await end.click({ trial: true });
        await summary.click();
        await expect.poll(mode).toBe("visible");
        expect(await preview.boundingBox()).toEqual(initial);

        // A row can mount empty, grow without resizing its flex parent, then disappear.
        await body.evaluate(async (el) => {
          el.firstElementChild!.append(document.createElement("div"));
          await new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          );
        });
        expect(await mode()).toBe("visible");
        await body.evaluate((el) =>
          el.firstElementChild!.lastElementChild!.setAttribute("style", "min-height:800px"),
        );
        await expect.poll(mode).toBe("auto");
        await body.evaluate((el) => el.firstElementChild!.lastElementChild!.remove());
        await expect.poll(mode).toBe("visible");
      },
    );
  },
  30000,
);
