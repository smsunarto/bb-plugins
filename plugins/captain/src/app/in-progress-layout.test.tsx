// @vitest-environment jsdom
/**
 * The banner's in-progress rows as Chromium lays them out on a phone. jsdom
 * has no layout, so this renders the real banner, compiles Tailwind v4 for
 * the classes it uses (as the prompt-banner contract does), loads the markup
 * with the UI kit's `controls.css` into a touch Chromium, and measures each
 * row: one line, a readable title prefix, a whole key, nothing overflowing,
 * and 44px hit areas.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup } from "@testing-library/react";
import { chromium, type Browser } from "playwright";
import { compile as compileTailwind } from "tailwindcss";
import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { captainContract, type CaptainTaskItem } from "../contract/rpc.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const require = createRequire(import.meta.url);
const app = await loadPluginApp(() => import("./app.tsx"));
const banner = app.composerCustomizations.find((each) => each.id === "needs-you")!.banners![0]!;

const CAPTAIN = "thr_layout_captain";
const NOW = Date.now();
const DAY = 86_400_000;
const LONG = "Convex P0: foundations, auth bridge, and the schema every later Convex task waits on";
const pr = (number: number) => ({
  number,
  url: `https://github.com/smsunarto/bb-plugins/pull/${number}`,
});

/** The widest rows: a long key and title, a crew, and two PRs; then every crew state. */
const TASKS: CaptainTaskItem[] = [
  {
    key: "GAMESTUDIO-137",
    title: LONG,
    status: "in_review",
    ready: true,
    crew: { threadId: "thr_a", role: "Implement", state: "idle", since: NOW, reportedAt: NOW },
    pullRequests: [pr(1234), pr(1235)],
    updatedAt: NOW,
  },
  {
    key: "GAMESTUDIO-138",
    title: LONG,
    status: "in_review",
    ready: true,
    crew: null,
    pullRequests: [pr(1236)],
    updatedAt: NOW,
  },
  {
    key: "GAMESTUDIO-139",
    title: LONG,
    status: "in_progress",
    ready: false,
    crew: {
      threadId: "thr_c",
      role: "Implement",
      state: "idle",
      since: NOW - 6 * DAY,
      reportedAt: NOW - 6 * DAY,
    },
    updatedAt: NOW,
  },
  {
    key: "GAMESTUDIO-140",
    title: LONG,
    status: "in_review",
    ready: false,
    crew: { threadId: "thr_d", role: "Review", state: "working", since: NOW - 3_725_000 },
    updatedAt: NOW,
  },
  {
    key: "GAMESTUDIO-141",
    title: LONG,
    status: "in_progress",
    ready: false,
    crew: { threadId: "thr_e", role: "Implement", state: "needs-input" },
    updatedAt: NOW,
  },
  {
    key: "GAMESTUDIO-142",
    title: LONG,
    status: "in_progress",
    ready: false,
    crew: null,
    updatedAt: NOW,
  },
];

/**
 * Rows whose key is long enough that the title would get under ten characters
 * if it had no floor: the state label must give way instead.
 */
const LONG_KEY_TASKS: CaptainTaskItem[] = [
  {
    key: "WORKSPACEMOBILEAPP-1234",
    title: LONG,
    status: "in_progress",
    ready: false,
    crew: {
      threadId: "thr_f",
      role: "Implement",
      state: "idle",
      since: NOW - 6 * DAY,
      reportedAt: NOW - 6 * DAY,
    },
    updatedAt: NOW,
  },
  {
    key: "WORKSPACEMOBILEAPP-1235",
    title: LONG,
    status: "in_review",
    ready: false,
    crew: { threadId: "thr_g", role: "Review", state: "working", since: NOW - 43_500_000 },
    updatedAt: NOW,
  },
];

/** The real banner's in-progress list for `tasks`, as markup. */
async function renderList(tasks: CaptainTaskItem[]): Promise<string> {
  const slot = renderSlot(banner as never, {} as never, {
    experimental_rpcContract: captainContract,
    composer: { scope: { kind: "thread", threadId: CAPTAIN } },
    experimental_panel: { openTab: () => true },
    openUrl: () => true,
    rpc: {
      captains: () => ({ ids: [CAPTAIN] }),
      asks: () => ({ items: [] }),
      crew: () => ({ items: [] }),
      activeTasks: () => ({
        tasks,
        total: tasks.length,
        truncated: false,
        crewError: null,
        unavailable: [],
        owners: "ready" as const,
      }),
    } as never,
  });
  const list = await slot.findByTestId("captain-in-progress-list");
  const html = list.outerHTML;
  slot.unmount();
  cleanup();
  return html;
}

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

type RowReport = {
  key: string;
  height: number;
  /** The height, in px, that every visible part, key and title included, has in common. */
  sharedBand: number;
  /** The crew button's box, or null when the row has no crew or it is not shown. */
  crew: { width: number; height: number; name: string; title: string } | null;
  overflow: number;
  keyClipped: boolean;
  titleWidth: number;
  titlePrefixWidth: number;
  smallTargets: string[];
};

/**
 * bb's touch type scale, as the real banner computes it on a phone (14px
 * titles, 11px keys and labels), so rows are measured at their real widths.
 */
const TOUCH_TYPE = `@media (pointer: coarse) { :root { --text-xs: 0.875rem; --text-2xs: 0.6875rem; } }`;

let browser: Browser;
let css: string;
let markup: string;
let longKeyMarkup: string;

beforeAll(async () => {
  markup = await renderList(TASKS);
  longKeyMarkup = await renderList(LONG_KEY_TASKS);
  css =
    (await compileCss(markup + longKeyMarkup)) +
    readFileSync(resolve(ROOT, "packages/ui/src/controls.css"), "utf8");
  browser = await chromium.launch();
}, 120_000);

afterAll(async () => {
  await browser?.close();
});

afterEach(() => cleanup());

/** Lay the list out in a `width`px banner on a touch phone and measure each row. */
async function measure(width: number, list = markup): Promise<RowReport[]> {
  const context = await browser.newContext({
    viewport: { width: width + 32, height: 900 },
    hasTouch: true,
    isMobile: true,
  });
  try {
    const page = await context.newPage();
    await page.setContent(
      `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}${TOUCH_TYPE}</style></head>
       <body style="margin:0;padding:16px;font-family:sans-serif">
         <div style="width:${width}px" data-bb-plugin="captain">${list}</div>
       </body></html>`,
    );
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
    return await page.evaluate(() => {
      const rows = [...document.querySelectorAll("[data-testid=captain-in-progress-list] li")];
      return rows.map((li) => {
        const box = li.getBoundingClientRect();
        const line = li.querySelector("[data-testid=captain-task-row-line]")!;
        const [key, title] = [...line.children] as HTMLElement[];
        // The width the title's first ten characters take in its own font.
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
        const smallTargets = [...li.querySelectorAll("a, button")]
          .filter((target) => {
            const rect = target.getBoundingClientRect();
            if (rect.width === 0 && rect.height === 0) return false;
            return rect.width < 43.5 || rect.height < 43.5;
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
                },
          overflow: li.scrollWidth - li.clientWidth,
          keyClipped: key!.scrollWidth > key!.clientWidth + 0.5,
          titleWidth: title!.getBoundingClientRect().width,
          titlePrefixWidth,
          smallTargets,
        };
      });
    });
  } finally {
    await context.close();
  }
}

/** Every row: one line, the whole key, ten title characters, no overflow, 44px targets. */
function expectReadableRows(rows: RowReport[], tasks: CaptainTaskItem[]): void {
  expect(rows.map((row) => row.key)).toEqual(tasks.map((task) => task.key));
  for (const [index, row] of rows.entries()) {
    // Parts side by side overlap one band; a wrapped or stacked part sits below it.
    expect(row.sharedBand, `${row.key} sits on one line`).toBeGreaterThan(4);
    expect(row.height, `${row.key} is one 44px row`).toBeLessThan(50);
    expect(row.overflow, `${row.key} overflows its row`).toBeLessThanOrEqual(0);
    expect(row.keyClipped, `${row.key} key is whole`).toBe(false);
    expect(
      row.titleWidth,
      `${row.key} title shows its first ten characters (${row.titlePrefixWidth}px)`,
    ).toBeGreaterThanOrEqual(row.titlePrefixWidth - 0.5);
    expect(row.smallTargets, `${row.key} hit areas under 44px`).toEqual([]);
    if (tasks[index]!.crew === null) continue;
    // The crew thread stays one tap away, named and titled by its label first.
    expect(row.crew, `${row.key} shows its crew button`).not.toBeNull();
    expect(row.crew!.name).toMatch(/^[A-Z][a-z]+( [A-Z]?[a-z]+)?: open .+ thread$/u);
    expect(row.crew!.title.startsWith(row.crew!.name)).toBe(true);
  }
}

// The banner's width on each phone: the viewport less the composer's 16px edges.
for (const [label, width] of [
  ["320px phone", 288],
  ["iPhone SE", 343],
  ["iPhone 16", 361],
  ["iPhone 17 Pro Max", 408],
] as const) {
  test(`on a ${label} every in-progress row is one line with a readable title and 44px targets`, async () => {
    expectReadableRows(await measure(width), TASKS);
  }, 60_000);
}

// Here the title's 10ch floor is what keeps it readable: without it the state
// label keeps its width and the title gets what is left.
for (const [label, width] of [
  ["iPhone SE", 343],
  ["iPhone 16", 361],
] as const) {
  test(`on a ${label} a long key keeps ten title characters and the state label gives way`, async () => {
    expectReadableRows(await measure(width, longKeyMarkup), LONG_KEY_TASKS);
  }, 60_000);
}
