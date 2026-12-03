// @vitest-environment jsdom
/**
 * The ship ask's loading placeholders reserve the heights the loaded ask
 * draws (BBP-282), as BBP-243's banner loader does for the card. Renders the
 * real banner in jsdom, then lays its markup out in Chromium with real
 * Tailwind and the kit's controls.css, on touch and with a mouse, and
 * compares the placeholder's height with the loaded ask's.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { cleanup, waitFor } from "@testing-library/react";
import { chromium, type Browser } from "playwright";
import { compile as compileTailwind } from "tailwindcss";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { QueueItem } from "../contract/queue.ts";
import { captainContract } from "../contract/rpc.ts";
import { toShipPreview, type ShipReviewResult, type ShipSummary } from "../contract/ship.ts";

const app = await loadPluginApp(() => import("./app.tsx"));
const banner = app.composerCustomizations.find((each) => each.id === "needs-you")!.banners![0]!;
// Vitest runs in the plugin's folder; jsdom's `URL` cannot read `import.meta.url`.
const PLUGIN = process.cwd();
const TAILWIND_INDEX = createRequire(resolve(PLUGIN, "package.json")).resolve(
  "tailwindcss/index.css",
);
const CONTROLS_CSS = readFileSync(resolve(PLUGIN, "../../packages/ui/src/controls.css"), "utf8");

const CAPTAIN = "thr_captain1";
const HEAD = "a".repeat(40);
const TASK = "BBP-282";

afterEach(cleanup);

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
});
afterAll(async () => {
  await browser.close();
});

function summary(overrides: Partial<ShipSummary> = {}): ShipSummary {
  return {
    path: "pr",
    head: HEAD,
    mergeBase: "b".repeat(40),
    targetBranch: "main",
    repo: "smsunarto/bb-plugins",
    crewBranch: "scott/bbp-282",
    pr: {
      number: 402,
      title: "fix(captain): calmer ship ask",
      url: "https://github.com/smsunarto/bb-plugins/pull/402",
      state: "open",
      baseBranch: "main",
      headSha: HEAD,
      headBranch: "scott/bbp-282",
      headOwner: "smsunarto",
    },
    verdict: "passed",
    reviewRounds: 2,
    note: null,
    commits: [
      { sha: "c".repeat(40), subject: "feat(captain): flatten" },
      { sha: "d".repeat(40), subject: "test(captain): heights" },
    ],
    commitsTruncated: false,
    files: Array.from({ length: 3 }, (_, index) => ({
      path: `src/f${index}.ts`,
      previousPath: null,
      status: "modified" as const,
      additions: 1,
      deletions: 1,
      binary: false,
    })),
    filesTruncated: false,
    totalAdditions: 3,
    totalDeletions: 3,
    checks: { status: "passed", passed: 1, pending: 0, failed: 0, total: 1, items: [] },
    checksCapturedAt: Date.now(),
    checksStale: false,
    headMoved: null,
    unavailableReason: null,
    diffAvailable: true,
    ...overrides,
  };
}

/** The ask's markup, from the real banner, while `shipReview` is pending or once it resolves. */
async function askMarkup(
  data: ShipSummary,
  state: "loading" | "loaded",
  cached: boolean,
): Promise<string> {
  const item: QueueItem = {
    kind: "ask",
    key: "ask:a1",
    id: "a1",
    askKind: "ship",
    text: `Ship ${TASK}: Heights`,
    detail: "Review passed.",
    options: ["Ship", "Hold"],
    task: TASK,
    since: Date.now(),
    answer: null,
    head: HEAD,
    verdict: "passed",
    shipPath: data.path,
    ship: cached ? toShipPreview(data) : null,
    captainProjectId: "proj_home",
    snoozedUntil: null,
    skipOrder: null,
  };
  const review = (): ShipReviewResult | Promise<ShipReviewResult> =>
    state === "loading" ? new Promise<never>(() => {}) : { summary: data, unavailableReason: null };
  const slot = renderSlot(banner as never, {} as never, {
    experimental_rpcContract: captainContract,
    composer: { scope: { kind: "thread", threadId: CAPTAIN } },
    context: { projectId: "proj_home", threadId: CAPTAIN },
    openUrl: () => true,
    rpc: {
      captains: () => ({ ids: [CAPTAIN] }),
      asks: () => ({ items: [item] }),
      crew: () => ({ items: [] }),
      shipReview: review,
    },
  });
  const ask = await slot.findByTestId("captain-ship-ask");
  if (state === "loaded") {
    await waitFor(() =>
      expect(ask.querySelector("[data-testid=ship-work-summary]")).not.toBeNull(),
    );
    if (data.files.length > 0) await slot.findByText("feat(captain): flatten");
  } else if (!cached) {
    await slot.findByTestId("ship-loading");
  } else {
    await slot.findByTestId("ship-worklist-skeleton");
  }
  const html = ask.outerHTML;
  cleanup();
  return html;
}

async function css(html: string): Promise<string> {
  const tokens = new Set<string>();
  for (const match of html.matchAll(/class="([^"]+)"/gu)) {
    for (const token of match[1]!.split(/\s+/u)) if (token) tokens.add(token);
  }
  const compiled = await compileTailwind(
    `@import "tailwindcss";
@theme inline {
  --color-muted: #eee;
  --color-muted-foreground: #666;
  --color-foreground: #111;
  --color-success-foreground: #075;
  --color-warning-text: #850;
  --color-destructive-text: #a03;
  --text-2xs: 0.625rem;
  --text-2xs--line-height: 0.875rem;
}`,
    {
      loadStylesheet: async () => ({
        path: TAILWIND_INDEX,
        base: process.cwd(),
        content: readFileSync(TAILWIND_INDEX, "utf8"),
      }),
    },
  );
  return compiled.build([...tokens]);
}

type Device = { name: string; width: number; height: number; touch: boolean; askWidth: number };
const PHONE: Device = { name: "phone touch", width: 393, height: 852, touch: true, askWidth: 341 };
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

/** Lays the markup out on the device and returns the ask's height and, when asked, a probe's result. */
async function layOut<T = undefined>(
  device: Device,
  html: string,
  probe?: () => T,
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
      `<meta name="viewport" content="width=device-width, initial-scale=1"><style>${await css(html)}</style><style>${CONTROLS_CSS}</style><div style="width:${device.askWidth}px;font-family:sans-serif">${html}</div>`,
    );
    const coarse = await page.evaluate(() => matchMedia("(pointer: coarse)").matches);
    expect(coarse).toBe(device.touch);
    const height = await page.evaluate(
      () =>
        document.querySelector("[data-testid=captain-ship-ask]")!.getBoundingClientRect().height,
    );
    return { height, probe: probe === undefined ? undefined : await page.evaluate(probe) };
  } finally {
    await context.close();
  }
}

describe("ship ask placeholders reserve the loaded height", () => {
  test.each([
    ["a PR", summary()],
    ["a direct ship", summary({ path: "direct", pr: null })],
  ])(
    "%s without a cached preview: the phone placeholder matches the loaded ask",
    async (_name, data) => {
      const loading = await askMarkup(data, "loading", false);
      const loaded = await askMarkup(data, "loaded", false);
      for (const device of [PHONE]) {
        const reserved = await layOut(device, loading);
        const drawn = await layOut(device, loaded);
        expect(reserved.height).toBeGreaterThan(100);
        expect(Math.abs(reserved.height - drawn.height), device.name).toBeLessThanOrEqual(1);
      }
    },
  );

  test("a cached preview's commit and file placeholders match the loaded lists, on touch and mouse", async () => {
    const data = summary();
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
    const loaded = await askMarkup(summary({ files }), "loaded", true);
    const { probe } = await layOut(LANDSCAPE, loaded, () => {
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
    expect(probe).toEqual({ toggleHeight: 44, inside: true, clearsRow: true, rowHeight: 44 });
  });
});
