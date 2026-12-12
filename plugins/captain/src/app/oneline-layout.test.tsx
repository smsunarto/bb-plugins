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
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { onelineProbeScript, type OnelineReport } from "../../test/oneline-probe.ts";
import { captainContract, type AdoptOptions, type CaptainTaskItem } from "../contract/rpc.ts";
import { toShipPreview, type ShipReviewResult, type ShipSummary } from "../contract/ship.ts";
import {
  loadCaptainSlots,
  makeShipAsk,
  makeShipSummary,
  makeTaskItem,
  renderCaptainBanner,
} from "../../test/app-fixtures.ts";
import {
  access,
  ask,
  ASK,
  CAPTAIN,
  CONFIRM_LABEL,
  decision,
  failedChecksSummary,
  form,
  health,
  improve,
  KEY,
  note,
  NOW,
  DAY,
  PRESETS,
  NOTE,
  plan,
  planRequest,
  HOUR,
  ROUTINES,
  rpcFor,
  secret,
  ship,
  steps,
  STEPS,
  shipSummary,
  sudo,
  TASK_TITLE,
} from "../../test/oneline-fixtures.ts";
import { openAdopt } from "./adopt.tsx";
import { shipTitleClipped } from "./ship-ask.tsx";

// Radix Select asks for pointer capture, which jsdom lacks.
Element.prototype.hasPointerCapture ??= () => false;
import { revealSnoozed } from "./snooze.tsx";

/** A task key long enough that the ship row's `Open <key>` link must clip on a phone. */
const LONG_TASK_KEY = "GAMESTUDIOPRODUCTIONMONOREPOFOUNDATIONSAUTHBRIDGE-13700";
const SHIP_NO_KEY = "Approve deployment of the Convex P0 foundations and auth bridge to production";

/** An option from before options were capped at 12 columns. */
const LEGACY_OPTION = "Use the shared Redis cache on every build runner";
/** An older option with no explanation, so its button holds only the name. */
const LEGACY_PLAIN = "Skip the shared cache until the runners move to the new pool";

// The phone branch: bb's phone breakpoints and a coarse pointer.
const PHONE_WIDTH = 390;
function phoneMatches(query: string): boolean {
  return query.split(",").some((part) =>
    [...part.matchAll(/\(([^)]+)\)/gu)].every(([, feature]) => {
      const [name, value] = feature!.split(":").map((each) => each.trim());
      if (name === "pointer" || name === "any-pointer") return value === "coarse";
      if (name === "hover" || name === "any-hover") return value === "none";
      if (name === "max-width") return PHONE_WIDTH <= Number.parseFloat(value!);
      if (name === "min-width") return PHONE_WIDTH >= Number.parseFloat(value!);
      return false;
    }),
  );
}
window.matchMedia = ((query: string) => ({
  matches: phoneMatches(query),
  media: query,
  onchange: null,
  addEventListener: () => {},
  removeEventListener: () => {},
  addListener: () => {},
  removeListener: () => {},
  dispatchEvent: () => false,
})) as typeof window.matchMedia;

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const require = createRequire(import.meta.url);
const {
  banner,
  overview: tab,
  crewModels,
  captainIcons,
  adoptOverlay: overlay,
} = await loadCaptainSlots();

const sdk = {
  experimental_rpcContract: captainContract,
  pluginId: "captain",
  composer: {
    scope: {
      kind: "thread" as const,
      threadId: CAPTAIN,
      projectId: "proj_home",
      environmentId: null,
    },
  },
  context: { projectId: "proj_home", threadId: CAPTAIN },
  experimental_panel: { openTab: () => true, selectTab: () => true },
  experimental_panelTabs: { open: true, selectedKey: "overview", tabs: [] },
  openUrl: () => true,
  openFilePreview: () => true,
  openFileExternally: () => true,
  canOpenFileExternally: () => true,
};

type Slot = ReturnType<typeof renderSlot>;

/** Settle every pending read, then the markup of the page, portals included. */
async function capture(slot: Slot, ready: (slot: Slot) => Promise<unknown>): Promise<string> {
  await ready(slot);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  const html = document.body.innerHTML;
  slot.unmount();
  cleanup();
  return html;
}

type Queue = Parameters<typeof rpcFor>[0];
type Overrides = Parameters<typeof rpcFor>[1];

function renderBanner(queue: Queue, overrides?: Overrides): Slot {
  return renderSlot(banner as never, {} as never, {
    ...sdk,
    rpc: rpcFor(queue, overrides) as never,
  });
}

function renderOverview(queue: Queue, overrides?: Overrides): Slot {
  return renderSlot(tab as never, { threadId: CAPTAIN, environment: null } as never, {
    ...sdk,
    rpc: rpcFor(queue, overrides) as never,
  });
}

/** Wait until the page's text shows `text`, however the surface splits it across elements. */
const shows = (text: string | RegExp) =>
  waitFor(
    () =>
      expect(document.body.textContent).toMatch(
        typeof text === "string" ? text.slice(0, 40) : text,
      ),
    { timeout: 5_000 },
  );

type Surface = {
  name: string;
  /** The surface's width on a 390px phone, in CSS px. */
  width: number;
  html: () => Promise<string>;
  /** Text of labels the fixture must clip: each proves the rule is checked here. */
  clips: string[];
};

// The banner and the composer sit 16px in from each edge; the panel tab and
// a phone dialog take the whole width.
const BANNER = PHONE_WIDTH - 32;
const PANEL = PHONE_WIDTH;

const bannerSurface = (
  name: string,
  queue: Queue,
  text: string | RegExp,
  clips: string[],
  then?: (slot: Slot) => Promise<void> | void,
  overrides?: Overrides,
): Surface => ({
  name,
  width: BANNER,
  clips,
  html: () =>
    capture(renderBanner(queue, overrides), async (slot) => {
      await shows(text);
      await then?.(slot);
    }),
});

const SURFACES: Surface[] = [
  bannerSurface("banner: decision ask", { asks: [decision] }, ASK, [ASK]),
  bannerSurface(
    // The key shares the title's line; a long one truncates too, its whole text in the tooltip.
    "banner: decision ask, long task key",
    { asks: [{ ...decision, task: LONG_TASK_KEY }] },
    ASK,
    [ASK, LONG_TASK_KEY],
  ),
  bannerSurface(
    "banner: an older ask with long options",
    { asks: [ask("a8", { options: [LEGACY_OPTION, "SQLite local"] })] },
    ASK,
    [ASK, LEGACY_OPTION],
  ),
  bannerSurface("banner: access ask with a link", { asks: [access] }, ASK, [ASK]),
  bannerSurface("banner: improve ask", { asks: [improve] }, ASK, [ASK]),
  bannerSurface("banner: plan ask", { asks: [plan] }, ASK, [ASK]),
  bannerSurface("banner: guided steps", { asks: [steps] }, ASK, [ASK, STEPS[0]!.title]),
  bannerSurface(
    "banner: guided steps, a choice",
    { asks: [{ ...steps, stepProgress: { at: 2, outcomes: STEPS.map(() => null) } }] },
    STEPS[2]!.title,
    [STEPS[2]!.title],
  ),
  bannerSurface(
    "banner: guided steps, a secret",
    { asks: [{ ...steps, stepProgress: { at: 3, outcomes: STEPS.map(() => null) } }] },
    STEPS[3]!.title,
    [STEPS[3]!.title],
  ),
  bannerSurface(
    "banner: guided steps, a confirm",
    { asks: [{ ...steps, stepProgress: { at: 1, outcomes: STEPS.map(() => null) } }] },
    STEPS[1]!.title,
    [STEPS[1]!.title, CONFIRM_LABEL],
  ),
  bannerSurface("banner: ship ask", { asks: [ship] }, /Convex P0/u, ["Convex P0"]),
  bannerSurface(
    // A ship ask whose text omits its key: the key follows the title on its line.
    "banner: ship ask, key not in its text",
    { asks: [{ ...ship, text: SHIP_NO_KEY }] },
    /Approve deployment/u,
    [SHIP_NO_KEY],
  ),
  bannerSurface(
    "banner: ship ask, two checks failed",
    { asks: [{ ...ship, ship: toShipPreview(failedChecksSummary) }] },
    /checks failed/u,
    ["2 checks failed (Build and validate"],
    undefined,
    { shipReview: () => ({ summary: failedChecksSummary, unavailableReason: null }) },
  ),
  bannerSurface(
    // No review message yet, so the review link opens the task: a long key
    // must stay one line and end in an ellipsis, its whole name in the tooltip.
    "banner: ship ask, review link falls back to a long task",
    { asks: [{ ...ship, task: LONG_TASK_KEY, messageSeq: null }] },
    /Convex P0/u,
    [`Open ${LONG_TASK_KEY}`, LONG_TASK_KEY],
  ),
  bannerSurface(
    "banner: ship ask, Commits dialog",
    { asks: [ship] },
    /Convex P0/u,
    [shipSummary.commits[0]!.subject, shipSummary.commits[1]!.subject],
    async (slot) => {
      // View diff opens the change; the dialog's Commits tab lists the commits.
      fireEvent.click(await slot.findByRole("button", { name: /View diff/u }));
      await slot.findByTestId("captain-ship-diff-dialog");
      fireEvent.click(await slot.findByRole("tab", { name: /Commits/u }));
      await slot.findByTestId("ship-dialog-commits");
    },
  ),
  bannerSurface(
    "banner: an answer sending",
    { asks: [{ ...decision, answer: TASK_TITLE }] },
    /Sending/u,
    [`Answered "${TASK_TITLE.slice(0, 20)}`],
  ),
  bannerSurface("banner: secret request", { crew: [secret] }, /CONVEX_PRODUCTION/u, [
    "Implement needs secrets",
  ]),
  bannerSurface("banner: sudo approval", { crew: [sudo] }, /Implement needs sudo/u, [
    "Implement needs sudo",
  ]),
  bannerSurface("banner: crew plan", { crew: [planRequest] }, /waits for your review/u, []),
  bannerSurface("banner: crew form", { crew: [form] }, /Implement needs you/u, [
    "Implement needs you",
  ]),
  bannerSurface("banner: health", { asks: [health] }, health.title, [health.title]),
  bannerSurface("banner: answer note", { notes: [note("n1", "answer")] }, NOTE, [NOTE]),
  bannerSurface("banner: result note", { notes: [note("n2", "result")] }, NOTE, [NOTE]),
  bannerSurface("banner: blocker note", { notes: [note("n3", "blocker")] }, NOTE, [NOTE]),
  bannerSurface(
    "banner: many items, Other… open",
    {
      asks: [decision, ask("a7", { text: `${ASK.slice(0, 70)} second` })],
      notes: [
        note("n1", "answer"),
        note("n2", "result"),
        note("n4", "result"),
        note("n5", "result"),
      ],
    },
    ASK,
    // The selected item is the decision, so the note's text shows only in its tab.
    [ASK, NOTE],
    async (slot) => {
      fireEvent.click(await slot.findByRole("button", { name: "Other…" }));
    },
  ),
  {
    name: "Overview tab: Needs you, Tasks, Routines and Drive",
    width: PANEL,
    clips: [ASK, TASK_TITLE],
    html: () =>
      capture(
        renderSlot(tab as never, { threadId: CAPTAIN, environment: null } as never, {
          ...sdk,
          rpc: rpcFor({ asks: [decision, ship, steps], crew: [health, secret] }) as never,
        }),
        async (slot) => {
          await slot.findAllByText(ASK);
          await slot.findAllByText(TASK_TITLE);
          await slot.findAllByText(ROUTINES[0]!.name);
          await slot.findAllByText("CAPTAIN.md");
        },
      ),
  },
  bannerSurface("banner: all clear, in progress open", {}, "In progress", [], async (slot) => {
    await slot.findByTestId("captain-in-progress-list");
  }),
  {
    name: "Overview tab: an ask open with option details, and Later",
    width: PANEL,
    // Each option's name truncates, with or without an explanation; an explanation is a sentence and wraps.
    clips: [ASK, LEGACY_OPTION, LEGACY_PLAIN],
    html: () => {
      revealSnoozed(CAPTAIN);
      return capture(
        renderSlot(tab as never, { threadId: CAPTAIN, environment: null } as never, {
          ...sdk,
          rpc: rpcFor({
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
              { ...improve, key: "ask:a9", id: "a9", snoozedUntil: NOW + DAY },
            ],
          }) as never,
        }),
        async (slot) => {
          fireEvent.click((await slot.findAllByText(ASK))[0]!);
          await slot.findByTestId("captain-overview-answer");
          await slot.findByTestId("captain-snoozed");
        },
      );
    },
  },
  {
    name: "Overview tab: no routines, presets",
    width: PANEL,
    clips: [PRESETS[0]!.name],
    html: () =>
      capture(
        renderSlot(tab as never, { threadId: CAPTAIN, environment: null } as never, {
          ...sdk,
          rpc: rpcFor({ routines: [] }) as never,
        }),
        () => shows(PRESETS[0]!.name),
      ),
  },
  {
    name: "Overview tab: a routine open",
    width: PANEL,
    clips: [ROUTINES[0]!.name, "Every weekday at 9:00 AM · America", "Scheduled · Failed"],
    html: () =>
      capture(
        renderSlot(tab as never, { threadId: CAPTAIN, environment: null } as never, {
          ...sdk,
          rpc: rpcFor({}) as never,
        }),
        async (slot) => {
          fireEvent.click(await slot.findByText(ROUTINES[0]!.name));
          await slot.findByRole("button", { name: "Edit" });
        },
      ),
  },
  {
    name: "Overview tab: a routine's Test run failed",
    width: PANEL,
    clips: ["Test failed: the Captain thread was busy"],
    html: () =>
      capture(
        renderOverview(
          {},
          {
            routineAction: () => ({ runId: "arun_1", requestedAt: NOW }),
            routineRuns: () => ({
              runs: [
                {
                  id: 3,
                  routineId: ROUTINES[0]!.id,
                  trigger: "test",
                  automationRunId: "arun_1",
                  status: "failed",
                  reason:
                    "the Captain thread was busy with a turn for over ten minutes and timed out",
                  at: NOW - HOUR / 60,
                },
              ],
            }),
          },
        ),
        async (slot) => {
          // The row stays open from the surface before: Routines keeps its state per Captain.
          await slot.findByText(ROUTINES[0]!.name);
          if (slot.queryByRole("button", { name: "Test run · starts agent" }) === null) {
            fireEvent.click(slot.getByText(ROUTINES[0]!.name));
          }
          fireEvent.click(await slot.findByRole("button", { name: "Test run · starts agent" }));
          await shows(/Test failed: the Captain thread/u);
        },
      ),
  },
  {
    name: "Overview tab: an answer sending, open",
    width: PANEL,
    clips: [`Answered "${TASK_TITLE.slice(0, 20)}`],
    html: () =>
      capture(renderOverview({ asks: [{ ...decision, answer: TASK_TITLE }] }), async (slot) => {
        await slot.findAllByText(ASK);
        // The row may stay open from the surface before: the Overview keeps it per ask.
        if (slot.queryByTestId("captain-overview-answer") === null) {
          fireEvent.click(slot.getAllByText(ASK)[0]!);
        }
        await slot.findByTestId("captain-overview-answer");
        await shows(/Sending/u);
      }),
  },
  {
    name: "Overview tab: a routine open and editing",
    width: PANEL,
    clips: ["When to run · Every weekday"],
    html: () =>
      capture(
        renderSlot(tab as never, { threadId: CAPTAIN, environment: null } as never, {
          ...sdk,
          rpc: rpcFor({}) as never,
        }),
        async (slot) => {
          // The row stays open from the surface before: Routines keeps its state per Captain.
          await slot.findByText(ROUTINES[0]!.name);
          if (slot.queryByRole("button", { name: "Edit" }) === null) {
            fireEvent.click(slot.getByText(ROUTINES[0]!.name));
          }
          fireEvent.click(await slot.findByRole("button", { name: "Edit" }));
          await slot.findByTestId("captain-routine-form");
        },
      ),
  },
  {
    name: "Settings: Crew models",
    width: BANNER,
    clips: [],
    html: () =>
      capture(
        renderSlot(crewModels as never, {} as never, {
          ...sdk,
          rpc: {
            ladders: () => {
              const rungs = [
                { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "xhigh" },
                {
                  providerId: "acp-antigravity-enterprise-preview",
                  model: "gemini-4-neon-pro-max-preview-2026-11",
                  reasoningLevel: "high",
                },
              ];
              return {
                roles: [
                  { role: "implement", label: "Implement", rungs, custom: true, defaults: rungs },
                  { role: "review", label: "Review", rungs, custom: false, defaults: rungs },
                ],
              };
            },
          } as never,
        }),
        () => shows("Implement"),
      ),
  },
  {
    name: "Settings: Captain icons",
    width: BANNER,
    clips: ["Game studio production Captain"],
    html: () =>
      capture(
        renderSlot(captainIcons as never, {} as never, {
          ...sdk,
          rpc: {
            captainIcons: () => ({
              captains: [
                {
                  threadId: CAPTAIN,
                  name: "Game studio production Captain for every studio repo and the shared runners",
                  icon: { kind: "icon", name: "Star" },
                },
              ],
            }),
          } as never,
        }),
        () => shows("Game studio production"),
      ),
  },
  {
    name: "Adopt dialog",
    width: PHONE_WIDTH,
    clips: [],
    html: () => {
      const options: AdoptOptions = {
        thread: {
          id: "thr_side",
          title: "Fix the sidebar flicker when a thread moves between projects on phones",
          projectId: "proj_plugins",
        },
        captains: [
          {
            id: CAPTAIN,
            name: "Game studio production Captain for every studio repo",
            repos: [
              { key: "GAMESTUDIO", name: "game-studio-production-monorepo", bbProjectId: "proj_a" },
            ],
            tasks: [{ key: KEY, title: TASK_TITLE, status: "todo", held: [] }],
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
      const slot = renderSlot(overlay as never, {} as never, {
        ...sdk,
        rpc: { adoptOptions: () => options, adopt: () => ({ ok: true }) } as never,
      });
      return capture(slot, async (each) => {
        act(() => openAdopt("thr_side"));
        await each.findByRole("button", { name: "Adopt" });
        // The Task picker open: its options name each task in full.
        const trigger = each.getByLabelText("Task");
        fireEvent.pointerDown(trigger, { button: 0, pointerType: "mouse" });
        fireEvent.keyDown(trigger, { key: "Enter" });
        await each.findAllByRole("option");
      });
    },
  },
];

/** The reviewer's ship title that Chromium overflows by one pixel at some width. */
const OFF_BY_ONE = "Ship GAMESTUDIO-137: update release plan audit";
const OFF_BY_ONE_KEY = "ship title, off by one";

async function compileCss(html: string): Promise<string> {
  const tokens = new Set<string>();
  for (const match of html.matchAll(/class="([^"]+)"/gu)) {
    for (const token of match[1]!.split(/\s+/u)) if (token) tokens.add(token);
  }
  const tailwindPath = require.resolve("tailwindcss/index.css");
  const compiled = await compileTailwind(
    `@import "tailwindcss";
@theme inline {
  --text-2xs: 0.625rem;
  --text-2xs--line-height: 0.875rem;
}`,
    {
      loadStylesheet: async (id) => {
        if (id !== "tailwindcss") throw new Error(`Unexpected stylesheet import: ${id}`);
        return { path: tailwindPath, base: ROOT, content: readFileSync(tailwindPath, "utf8") };
      },
    },
  );
  return compiled.build([...tokens]);
}

/** bb's touch type scale (14px body text, 11px small labels), as a phone computes it. */
const TOUCH_TYPE = `@media (pointer: coarse) { :root { --text-xs: 0.875rem; --text-2xs: 0.6875rem; } }`;

let browser: Browser;
const markup = new Map<string, string>();
let css = "";

/** Each fixture read as the contract's output schema takes it, so a bad fixture fails here, by name. */
function checkFixtures(): void {
  const all = rpcFor({
    asks: [decision, access, improve, plan, steps, ship, health],
    crew: [secret, sudo, planRequest, form],
    notes: [note("n1", "answer"), note("n2", "result"), note("n3", "blocker")],
  });
  const contract = captainContract as unknown as Record<
    string,
    { output: { "~standard": { validate: (value: unknown) => unknown } } }
  >;
  for (const [method, read] of Object.entries(all)) {
    const result = contract[method]!.output["~standard"].validate(
      (read as (input: never) => unknown)({} as never),
    ) as {
      issues?: { path?: unknown[]; message: string }[];
    };
    expect(
      (result.issues ?? []).map((issue) => `${JSON.stringify(issue.path)} ${issue.message}`),
      `${method} fixture`,
    ).toEqual([]);
  }
}

beforeAll(async () => {
  checkFixtures();
  for (const surface of SURFACES) markup.set(surface.name, await surface.html());
  markup.set(
    OFF_BY_ONE_KEY,
    await capture(renderBanner({ asks: [{ ...ship, text: OFF_BY_ONE }] }), () => shows(OFF_BY_ONE)),
  );
  if (process.env.ONELINE_HTML) {
    const { writeFileSync } = await import("node:fs");
    for (const [name, html] of markup)
      writeFileSync(`${process.env.ONELINE_HTML}/${name.replace(/\W+/gu, "-")}.html`, html);
  }
  css =
    (await compileCss([...markup.values()].join("\n"))) +
    readFileSync(resolve(ROOT, "packages/ui/src/controls.css"), "utf8");
  browser = await chromium.launch();
}, 120_000);

afterAll(async () => {
  await browser?.close();
});

/** A touch page at phone width holding `body`, with the compiled CSS, handed to `use`. */
async function onPhone<T>(
  body: string,
  width: number,
  use: (page: Page) => Promise<T>,
): Promise<T> {
  const context = await browser.newContext({
    viewport: { width: PHONE_WIDTH, height: 1600 },
    hasTouch: true,
    isMobile: true,
  });
  try {
    const page = await context.newPage();
    await page.setContent(
      `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}${TOUCH_TYPE}</style></head>
       <body style="margin:0;font-family:sans-serif">
         <div style="width:${width}px;margin:0 auto" data-bb-plugin="captain">${body}</div>
       </body></html>`,
    );
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
    return await use(page);
  } finally {
    await context.close();
  }
}

function probe(surface: Surface): Promise<OnelineReport> {
  return onPhone(markup.get(surface.name)!, surface.width, (page) =>
    page.evaluate(onelineProbeScript("document.body")),
  );
}

describe("on a 390px touch phone, Captain's labels stay on one line", () => {
  for (const surface of SURFACES) {
    test(
      surface.name,
      async () => {
        const report = await probe(surface);
        if (process.env.ONELINE_AUDIT) {
          const { appendFileSync } = await import("node:fs");
          appendFileSync(
            process.env.ONELINE_AUDIT,
            `${JSON.stringify({ surface: surface.name, ...report })}\n`,
          );
        }
        expect(report.checked).toBeGreaterThan(0);
        expect(
          report.wrapped.map((each) => `${each.lines} lines: ${each.text} (${each.where})`),
          "non-paragraph text wraps",
        ).toEqual([]);
        expect(
          report.overflowing.map((each) => `${each.text} (${each.where})`),
          "text set to truncate spills past its parent instead",
        ).toEqual([]);
        for (const text of surface.clips) {
          expect(
            report.clipped.some((each) => each.text.includes(text.slice(0, 30))),
            `the fixture clips "${text.slice(0, 30)}…"`,
          ).toBe(true);
        }
        expect(
          report.hardCut.map((each) => `${each.text} (${each.where})`),
          "clipped text cut off with no ellipsis or fade",
        ).toEqual([]);
        expect(
          report.clipped
            .filter((each) => !each.reachable)
            .map((each) => `${each.text} (${each.where})`),
          "clipped text with no tooltip, accessible name or disclosure",
        ).toEqual([]);
      },
      60_000,
    );
  }
});

describe("the task key on the title's line", () => {
  /** The title and key boxes in the banner's title row, as a phone lays them out. */
  const measure = (name: string) =>
    onPhone(markup.get(name)!, BANNER, (page) =>
      page.evaluate(() => {
        const row = document.querySelector<HTMLElement>("[data-testid=captain-title-row]")!;
        const title = row.querySelector<HTMLElement>("p")!;
        const key = row.querySelector<HTMLElement>("[data-testid=captain-task-key]")!;
        const box = (node: HTMLElement) => {
          const rect = node.getBoundingClientRect();
          return {
            left: rect.left,
            right: rect.right,
            top: rect.top,
            bottom: rect.bottom,
            clipped: node.scrollWidth > node.clientWidth,
          };
        };
        return {
          row: { ...box(row), height: row.getBoundingClientRect().height },
          title: { ...box(title), height: title.getBoundingClientRect().height },
          key: { ...box(key), text: key.textContent, tooltip: key.title },
        };
      }),
    );

  test("a long title truncates and the key after it stays whole, on one line", async () => {
    const { row, title, key } = await measure("banner: decision ask");
    expect(title.clipped).toBe(true);
    expect(key.clipped).toBe(false);
    expect(key.text).toBe(KEY);
    expect(key.left).toBeGreaterThan(title.right);
    expect(key.right).toBeLessThanOrEqual(row.right + 0.5);
    // Inline, not a second line: the row is no taller than the title alone.
    expect(key.top).toBeLessThan(title.bottom);
    expect(row.height).toBeLessThanOrEqual(title.height + 0.5);
  });

  test("a ship ask's title without its key keeps the key whole after it, on one line", async () => {
    const { row, title, key } = await measure("banner: ship ask, key not in its text");
    expect(title.clipped).toBe(true);
    expect(key.clipped).toBe(false);
    expect(key.text).toBe(KEY);
    expect(key.left).toBeGreaterThan(title.right);
    expect(key.right).toBeLessThanOrEqual(row.right + 0.5);
    expect(row.height).toBeLessThanOrEqual(title.height + 0.5);
  });

  test("a very long key truncates at two fifths of the row and keeps its text in the tooltip", async () => {
    const { row, title, key } = await measure("banner: decision ask, long task key");
    expect(key.clipped).toBe(true);
    expect(key.tooltip).toBe(LONG_TASK_KEY);
    expect(key.right - key.left).toBeLessThanOrEqual((row.right - row.left) * 0.4 + 0.5);
    expect(title.right - title.left).toBeGreaterThan(
      row.right - row.left - (key.right - key.left) - 16,
    );
  });
});

describe("the probe and the ship title's More", () => {
  test("the probe reports a hard cut, and a title holding only the text's start", async () => {
    const start = "A".repeat(40);
    const nowrap = "width:60px;white-space:nowrap;overflow:hidden";
    const report = await onPhone(
      `<p style="${nowrap};text-overflow:clip" title="${start}">${start} missing suffix</p>
       <p style="${nowrap};text-overflow:ellipsis" title="${start} kept suffix">${start} kept suffix</p>`,
      PANEL,
      (page) => page.evaluate<OnelineReport>(onelineProbeScript("document.body")),
    );
    expect(report.clipped.map((each) => [each.text, each.marked, each.reachable])).toEqual([
      [`${start} missing suffix`, false, false],
      [`${start} kept suffix`, true, true],
    ]);
    expect(report.hardCut.map((each) => each.text)).toEqual([`${start} missing suffix`]);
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
        for (let width = natural + 2; width > natural - 4; width -= 0.25) {
          title.style.width = `${width}px`;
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
    expect(result).not.toBeNull();
    expect(result!.text).toBe(OFF_BY_ONE);
    expect(result!.scrollWidth).toBe(result!.clientWidth + 1);
    expect(result!.clipped).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// In-progress phone row layout & 44px touch targets (folded from in-progress-layout.test.tsx)
// ---------------------------------------------------------------------------
describe("in-progress phone row layout", () => {
  const pr = (number: number) => ({
    number,
    url: `https://github.com/smsunarto/bb-plugins/pull/${number}`,
  });
  const IP_TASKS: CaptainTaskItem[] = [
    makeTaskItem({
      key: "GAMESTUDIO-137",
      title: TASK_TITLE,
      status: "in_review",
      ready: true,
      crew: { threadId: "thr_a", role: "Implement", state: "idle", since: NOW, reportedAt: NOW },
      pullRequests: [pr(1234), pr(1235)],
      updatedAt: NOW,
    }),
    makeTaskItem({
      key: "GAMESTUDIO-138",
      title: TASK_TITLE,
      status: "in_review",
      ready: true,
      crew: null,
      pullRequests: [pr(1236)],
      updatedAt: NOW,
    }),
    makeTaskItem({
      key: "GAMESTUDIO-139",
      title: TASK_TITLE,
      crew: {
        threadId: "thr_c",
        role: "Implement",
        state: "idle",
        since: NOW - 6 * DAY,
        reportedAt: NOW - 6 * DAY,
      },
      updatedAt: NOW,
    }),
    makeTaskItem({
      key: "GAMESTUDIO-140",
      title: TASK_TITLE,
      status: "in_review",
      crew: { threadId: "thr_d", role: "Review", state: "working", since: NOW - 3_725_000 },
      updatedAt: NOW,
    }),
    makeTaskItem({
      key: "GAMESTUDIO-141",
      title: TASK_TITLE,
      crew: { threadId: "thr_e", role: "Implement", state: "needs-input" },
      updatedAt: NOW,
    }),
    makeTaskItem({ key: "GAMESTUDIO-142", title: TASK_TITLE, crew: null, updatedAt: NOW }),
    makeTaskItem({
      key: "GAMESTUDIO-143",
      title: TASK_TITLE,
      crew: { threadId: "thr_h", role: "Implement", state: "working", since: NOW - 89_000 },
      updatedAt: NOW,
    }),
  ];
  const LONG_KEY_TASKS: CaptainTaskItem[] = [
    makeTaskItem({
      key: "WORKSPACEMOBILEAPP-1234",
      title: TASK_TITLE,
      crew: {
        threadId: "thr_f",
        role: "Implement",
        state: "idle",
        since: NOW - 6 * DAY,
        reportedAt: NOW - 6 * DAY,
      },
      updatedAt: NOW,
    }),
    makeTaskItem({
      key: "WORKSPACEMOBILEAPP-1235",
      title: TASK_TITLE,
      status: "in_review",
      crew: { threadId: "thr_g", role: "Review", state: "working", since: NOW - 43_500_000 },
      updatedAt: NOW,
    }),
  ];

  async function renderList(tasks: CaptainTaskItem[]): Promise<string> {
    const { slot } = renderCaptainBanner(banner, { tasks });
    const list = await slot.findByTestId("captain-in-progress-list");
    const html = list.outerHTML;
    slot.unmount();
    cleanup();
    return html;
  }

  let listHtml = "";
  let longKeyHtml = "";
  let listCss = "";
  beforeAll(async () => {
    listHtml = await renderList(IP_TASKS);
    longKeyHtml = await renderList(LONG_KEY_TASKS);
    listCss =
      (await compileCss(listHtml + longKeyHtml)) +
      readFileSync(resolve(ROOT, "packages/ui/src/controls.css"), "utf8");
  }, 120_000);

  async function measureRows(width: number, list = listHtml, touch = true) {
    const context = await browser.newContext({
      viewport: { width: width + 32, height: 900 },
      hasTouch: touch,
      isMobile: touch,
    });
    try {
      const page = await context.newPage();
      await page.setContent(
        `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${listCss}${TOUCH_TYPE}</style></head>
         <body style="margin:0;padding:16px;font-family:sans-serif">
           <div style="width:${width}px" data-bb-plugin="captain">${list}</div>
         </body></html>`,
      );
      expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(touch);
      return await page.evaluate(() =>
        [...document.querySelectorAll("[data-testid=captain-in-progress-list] li")].map((li) => {
          const box = li.getBoundingClientRect();
          const line = li.querySelector("[data-testid=captain-task-row-line]")!;
          const [key, title] = [...line.children] as HTMLElement[];
          const probe = document.createElement("span");
          probe.style.font = getComputedStyle(title!).font;
          probe.style.whiteSpace = "pre";
          probe.style.position = "absolute";
          probe.textContent = title!.textContent!.slice(0, 10);
          document.body.append(probe);
          const titlePrefixWidth = probe.getBoundingClientRect().width;
          probe.remove();
          const parts = [...li.children].filter((child) => {
            const rect = child.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0;
          });
          const boxes = [...parts, key!, title!].map((child) => child.getBoundingClientRect());
          const crewButton = [...li.querySelectorAll("button")].find((button) =>
            (button.getAttribute("aria-label") ?? "").endsWith(" thread"),
          );
          const crewRect = crewButton?.getBoundingClientRect();
          const shown = (el: Element) => {
            const rect = el.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0;
          };
          // A glyph is an svg, or the test Icon's data-icon span; measure the glyph, not its wrapper.
          const GLYPH = "svg, [data-icon]";
          const leadGlyph = li.querySelector(`:scope > a > span:first-child :is(${GLYPH})`);
          const crewGlyphs = crewButton
            ? [...crewButton.querySelectorAll(GLYPH)].filter((glyph) => shown(glyph))
            : [];
          const smallTargets = [...li.querySelectorAll("a, button")]
            .filter((target) => {
              const rect = target.getBoundingClientRect();
              return (
                (rect.width > 0 || rect.height > 0) && (rect.width < 43.5 || rect.height < 43.5)
              );
            })
            .map((target) => {
              const rect = target.getBoundingClientRect();
              return `${target.textContent} ${Math.round(rect.width)}x${Math.round(rect.height)}`;
            });
          return {
            key: key!.textContent!,
            height: box.height,
            sharedBand:
              Math.min(...boxes.map((rect) => rect.bottom)) -
              Math.max(...boxes.map((rect) => rect.top)),
            crew:
              crewButton === undefined || crewRect === undefined || crewRect.width === 0
                ? null
                : {
                    width: crewRect.width,
                    height: crewRect.height,
                    name: crewButton.getAttribute("aria-label")!,
                    title: crewButton.getAttribute("title")!,
                    glyphs: crewGlyphs.length,
                    icon: crewGlyphs[0]?.getAttribute("data-icon") ?? null,
                    label: crewButton.innerText.replace(/\s+/gu, " ").trim(),
                  },
            leadGlyph: leadGlyph !== null && shown(leadGlyph),
            overflow: li.scrollWidth - li.clientWidth,
            keyClipped: key!.scrollWidth > key!.clientWidth + 0.5,
            titleWidth: title!.getBoundingClientRect().width,
            titlePrefixWidth,
            smallTargets,
          };
        }),
      );
    } finally {
      await context.close();
    }
  }

  function expectReadableRows(
    rows: Awaited<ReturnType<typeof measureRows>>,
    tasks: CaptainTaskItem[],
    touch = true,
  ): void {
    expect(rows.map((row) => row.key)).toEqual(tasks.map((each) => each.key));
    for (const [index, row] of rows.entries()) {
      expect(row.sharedBand, `${row.key} sits on one line`).toBeGreaterThan(4);
      expect(row.height, `${row.key} is one 44px row`).toBeLessThan(50);
      expect(row.overflow, `${row.key} overflows its row`).toBeLessThanOrEqual(0);
      expect(row.keyClipped, `${row.key} key is whole`).toBe(false);
      expect(
        row.titleWidth,
        `${row.key} title shows its first ten characters (${row.titlePrefixWidth}px)`,
      ).toBeGreaterThanOrEqual(row.titlePrefixWidth - 0.5);
      // A mouse needs no 44px floor; only touch layouts grow their hit areas.
      if (touch) expect(row.smallTargets, `${row.key} hit areas under 44px`).toEqual([]);
      if (tasks[index]!.crew === null) continue;
      expect(row.crew, `${row.key} shows its crew button`).not.toBeNull();
      expect(row.crew!.name).toMatch(/^[A-Z][a-z]+( [A-Z]?[a-z]+)?: open .+ thread$/u);
      expect(row.crew!.title.startsWith(row.crew!.name)).toBe(true);
      // BBP-365: the row shows its state once, never a crew glyph beside the leading one.
      const glyphs = row.crew!.glyphs + (row.leadGlyph ? 1 : 0);
      expect(glyphs, `${row.key} shows one status glyph`).toBe(1);
      if (row.crew!.label === "") {
        expect(row.crew!.glyphs, `${row.key} icon-only crew button keeps its glyph`).toBe(1);
      } else {
        expect(row.crew!.glyphs, `${row.key} labelled crew button has no glyph`).toBe(0);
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
    async (_label, width) => {
      expectReadableRows(await measureRows(width), IP_TASKS);
    },
    60_000,
  );

  test("on a desktop banner each crew row shows its label with only the leading glyph", async () => {
    const rows = await measureRows(720, listHtml, false);
    expectReadableRows(rows, IP_TASKS, false);
    for (const [index, row] of rows.entries()) {
      if (IP_TASKS[index]!.crew === null) continue;
      expect(row.leadGlyph, `${row.key} keeps its leading glyph`).toBe(true);
      expect(row.crew!.label, `${row.key} crew label`).not.toBe("");
    }
    // A running crew shows its label and its elapsed time, both visible.
    const label = (key: string) => rows.find((row) => row.key === key)!.crew!.label;
    expect(label("GAMESTUDIO-143")).toMatch(/^Working · 1m \d{2}s$/u);
    expect(label("GAMESTUDIO-140")).toMatch(/^Reviewing · \d+h \d+m$/u);
  }, 60_000);

  test("on a 320px phone each crew row shows only the crew glyph", async () => {
    const rows = await measureRows(288);
    for (const [index, row] of rows.entries()) {
      if (IP_TASKS[index]!.crew === null) continue;
      expect(row.leadGlyph, `${row.key} drops its leading glyph`).toBe(false);
      expect(row.crew!.label, `${row.key} crew button is icon-only`).toBe("");
    }
    // Working and Reviewing keep different marks once their labels are gone.
    const icon = (key: string) => rows.find((row) => row.key === key)!.crew!.icon;
    expect(icon("GAMESTUDIO-143")).toBe("MessageSquare");
    expect(icon("GAMESTUDIO-140")).toBe("Eye");
  }, 60_000);

  test.each([
    ["iPhone SE", 343],
    ["iPhone 16", 361],
  ] as const)(
    "on a %s a long key keeps ten title characters and the state label gives way",
    async (_label, width) => {
      expectReadableRows(await measureRows(width, longKeyHtml), LONG_KEY_TASKS);
    },
    60_000,
  );
});

// ---------------------------------------------------------------------------
// Ship ask loading placeholder heights (folded from ship-ask-heights.test.tsx)
// ---------------------------------------------------------------------------
describe("ship ask placeholders reserve the loaded height", () => {
  afterEach(() => cleanup());

  const heightSummary = (overrides: Partial<ShipSummary> = {}): ShipSummary =>
    makeShipSummary({
      commits: [
        { sha: "c".repeat(40), subject: "feat(captain): flatten" },
        { sha: "d".repeat(40), subject: "test(captain): heights" },
      ],
      files: Array.from({ length: 3 }, (_, index) => ({
        path: `src/f${index}.ts`,
        previousPath: null,
        status: "modified" as const,
        additions: 1,
        deletions: 1,
        binary: false,
      })),
      totalAdditions: 3,
      totalDeletions: 3,
      checks: { status: "passed", passed: 1, pending: 0, failed: 0, total: 1, items: [] },
      ...overrides,
    });

  async function askMarkup(
    data: ShipSummary,
    state: "loading" | "loaded",
    cached: boolean,
  ): Promise<string> {
    const item = makeShipAsk(cached ? data : null, {
      text: "Ship BBP-282: Heights",
      shipPath: data.path,
    });
    const review = (): ShipReviewResult | Promise<ShipReviewResult> =>
      state === "loading"
        ? new Promise<never>(() => {})
        : { summary: data, unavailableReason: null };
    const { slot } = renderCaptainBanner(banner, {
      asks: [item],
      context: { projectId: "proj_home", threadId: CAPTAIN },
      rpc: { shipReview: review },
    });
    const el = await slot.findByTestId("captain-ship-ask");
    if (state === "loaded") {
      await waitFor(() =>
        expect(el.querySelector("[data-testid=ship-work-summary]")).not.toBeNull(),
      );
      if (data.files.length > 0) await slot.findByText("feat(captain): flatten");
    } else if (!cached) {
      await slot.findByTestId("ship-loading");
    } else {
      await slot.findByTestId("ship-worklist-skeleton");
    }
    const html = el.outerHTML;
    cleanup();
    return html;
  }

  type Device = { name: string; width: number; height: number; touch: boolean; askWidth: number };
  const PHONE: Device = {
    name: "phone touch",
    width: 393,
    height: 852,
    touch: true,
    askWidth: 341,
  };
  const LANDSCAPE: Device = {
    name: "landscape touch",
    width: 844,
    height: 390,
    touch: true,
    askWidth: 760,
  };
  const DESKTOP: Device = {
    name: "desktop mouse",
    width: 1280,
    height: 900,
    touch: false,
    askWidth: 720,
  };
  const CONTROLS_CSS = readFileSync(resolve(ROOT, "packages/ui/src/controls.css"), "utf8");

  async function layOut<T = undefined>(
    device: Device,
    html: string,
    probeFn?: () => T,
  ): Promise<{ height: number; probe: T | undefined }> {
    const context = await browser.newContext(
      device.touch
        ? {
            viewport: { width: device.width, height: device.height },
            hasTouch: true,
            isMobile: true,
            deviceScaleFactor: 3,
          }
        : { viewport: { width: device.width, height: device.height } },
    );
    try {
      const page = await context.newPage();
      await page.setContent(
        `<meta name="viewport" content="width=device-width, initial-scale=1"><style>${await compileCss(html)}</style><style>${CONTROLS_CSS}</style><div style="width:${device.askWidth}px;font-family:sans-serif">${html}</div>`,
      );
      expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(device.touch);
      const height = await page.evaluate(
        () =>
          document.querySelector("[data-testid=captain-ship-ask]")!.getBoundingClientRect().height,
      );
      return { height, probe: probeFn === undefined ? undefined : await page.evaluate(probeFn) };
    } finally {
      await context.close();
    }
  }

  test.each([
    ["a PR", heightSummary()],
    ["a direct ship", heightSummary({ path: "direct", pr: null })],
  ])(
    "%s without a cached preview: the phone placeholder matches the loaded ask",
    async (_name, data) => {
      const loading = await askMarkup(data, "loading", false);
      const loaded = await askMarkup(data, "loaded", false);
      const reserved = await layOut(PHONE, loading);
      const drawn = await layOut(PHONE, loaded);
      expect(reserved.height).toBeGreaterThan(100);
      expect(Math.abs(reserved.height - drawn.height), PHONE.name).toBeLessThanOrEqual(1);
    },
  );

  test("a cached preview's commit and file placeholders match the loaded lists, on touch and mouse", async () => {
    const data = heightSummary();
    const loading = await askMarkup(data, "loading", true);
    const loaded = await askMarkup(data, "loaded", true);
    for (const device of [LANDSCAPE, DESKTOP, PHONE]) {
      const reserved = await layOut(device, loading);
      const drawn = await layOut(device, loaded);
      expect(Math.abs(reserved.height - drawn.height), device.name).toBeLessThanOrEqual(1);
    }
  });

  test("landscape touch: Show all sits inside its heading and clears the first file row", async () => {
    const files = Array.from({ length: 8 }, (_, index) => ({
      path: `src/f${index}.ts`,
      previousPath: null,
      status: "modified" as const,
      additions: 1,
      deletions: 1,
      binary: false,
    }));
    const loaded = await askMarkup(heightSummary({ files }), "loaded", true);
    const { probe: result } = await layOut(LANDSCAPE, loaded, () => {
      const list = document.querySelector("[data-testid=ship-files]")!;
      const heading = list.firstElementChild!.getBoundingClientRect();
      const toggle = list.firstElementChild!.querySelector("button")!.getBoundingClientRect();
      const firstRow = list.querySelector("ul button")!.getBoundingClientRect();
      return {
        toggleHeight: toggle.height,
        inside: toggle.top >= heading.top - 0.5 && toggle.bottom <= heading.bottom + 0.5,
        clearsRow: toggle.bottom <= firstRow.top + 0.5,
        rowHeight: firstRow.height,
      };
    });
    expect(result).toEqual({ toggleHeight: 44, inside: true, clearsRow: true, rowHeight: 44 });
  });
});
