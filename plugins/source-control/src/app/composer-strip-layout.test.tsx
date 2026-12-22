// @vitest-environment jsdom
/**
 * workaround:source-control/strip-action-margin
 * Exercise bb's row with its own PR action, then without it. An arriving
 * host PR takes precedence even while our keyed read still says no PR.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { chromium, type Browser } from "playwright";
import { compile as compileTailwind } from "tailwindcss";
import type { ComponentType } from "react";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { renderSlot, type PluginRpcTestHandlers } from "@get-bb/plugin-sdk/testing/app";
import {
  makePullRequest,
  makeBranch,
  makeCheckoutChange,
  makeKey,
  makeWorkspace,
} from "../../test/builders.ts";
import type { ThreadChange } from "../core/change.ts";
import { sourceControlContract } from "../contract/rpc.ts";
import { mountPullRequestLinks } from "./pr-links.ts";
import { StripAction, StripSummary } from "./composer-strip.tsx";

const toasts = vi.hoisted(() => [] as string[]);
vi.mock("sonner", () => ({
  toast: {
    success: (message: string) => void toasts.push(message),
    error: (message: string) => void toasts.push(message),
  },
}));

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const require = createRequire(import.meta.url);
const BRANCH = "scott/polish-hexforge-overlay-augment-tracker-and-tft-academy-comps-panel";
const SEGMENTS = [
  { key: "bb--github-pr-status/pull-request", pluginId: "bb--github-pr-status" },
  { key: "source-control/change", pluginId: "source-control" },
];

function row(threadId: string): ThreadChange {
  return makeCheckoutChange({
    pullRequest:
      threadId === "open"
        ? makePullRequest({ isDraft: false, url: "https://github.com/acme/api/pull/482" })
        : threadId === "merged"
          ? makePullRequest({ state: "merged", isDraft: false })
          : null,
    placement: { hostId: "host-a", hostName: "dev-pc", path: "/w", environmentId: "env-1" },
    branch: BRANCH,
    key: makeKey(BRANCH, "acme/api", "scott"),
    localAt: 1000,
    forgeAt: 1000,
    workspace: makeWorkspace({
      path: "/w",
      checkedOut: BRANCH,
      github: { repo: { owner: "acme", name: "api" }, headOwner: "scott" },
      target: {
        ref: "origin/main",
        head: "b".repeat(40),
        behind: 0,
        base: null,
        lastFetched: null,
      },
      stacks: [
        {
          key: "s1",
          branches: [
            makeBranch({
              name: BRANCH,
              head: "a".repeat(40),
              remote: { ref: `origin/${BRANCH}`, name: BRANCH },
              status: "pushed",
              push: "none",
              ahead: 0,
              commits: [
                { id: "a".repeat(40), subject: "work", createdAt: null, conflicted: false },
              ],
            }),
          ],
        },
      ],
    }),
  });
}

type Props = { threadId: string; environment: { id: string }; segments: typeof SEGMENTS };
const options = {
  experimental_rpcContract: sourceControlContract,
  pluginId: "source-control",
  rpc: {
    changeForThread: ({ keys }: { keys: string[] }) =>
      Object.fromEntries(
        keys.map((key) => [key, key === "unread" ? { state: "pending" as const } : row(key)]),
      ),
    shipThread: () => ({
      ok: false as const,
      message: "The thread is busy; try again when its turn ends.",
    }),
  } as Partial<PluginRpcTestHandlers<typeof sourceControlContract>> as PluginRpcTestHandlers<
    typeof sourceControlContract
  >,
};
const props: Props = {
  threadId: "thr_a",
  environment: { id: "env-1" },
  segments: SEGMENTS.slice(1),
};

/** The row held for a thread whose Change has not been read. */
function held() {
  const slot = renderSlot(
    { component: StripSummary as unknown as ComponentType<Props> },
    { ...props, threadId: "unread" },
    options,
  );
  const html = slot.getByTestId("sc-strip-loading").outerHTML;
  slot.unmount();
  cleanup();
  return html;
}

/** The strip's summary and action markup, before Ship to main is pressed and after it failed. */
async function strip() {
  const summarySlot = renderSlot(
    { component: StripSummary as unknown as ComponentType<Props> },
    props,
    options,
  );
  await summarySlot.findByTestId("sc-strip");
  const summary = summarySlot.container.innerHTML;
  const actionSlot = renderSlot(
    { component: StripAction as unknown as ComponentType<Props> },
    props,
    options,
  );
  const ship = await actionSlot.findByTestId("sc-strip-ship-to-main");
  const idle = actionSlot.container.innerHTML;
  fireEvent.click(ship);
  await waitFor(() => expect(toasts).toContain("Couldn't ship to main"));
  await act(async () => {
    await new Promise((done) => setTimeout(done, 20));
  });
  const failed = actionSlot.container.innerHTML;
  const Action = StripAction as unknown as ComponentType<Props>;
  await act(async () => actionSlot.lifecycle.rerender(<Action {...props} segments={SEGMENTS} />));
  const Summary = StripSummary as unknown as ComponentType<Props>;
  await act(async () => summarySlot.lifecycle.rerender(<Summary {...props} segments={SEGMENTS} />));
  const knownSummary = summarySlot.container.innerHTML;
  const knownPr = actionSlot.container.innerHTML;
  summarySlot.unmount();
  actionSlot.unmount();
  cleanup();
  return { summary, idle, failed, knownPr, knownSummary };
}

/**
 * Fixture from bb d021dc15, ThreadPromptContextBanner, PluginSlotMount,
 * PluginThreadContextSegments and PullRequestContextSegment.
 * bb 0.52.0's composer strip row (thread-detail's context segment row) with
 * bb--github-pr-status's Merge action, as the app renders them: segment parts
 * in display:contents wrappers, summaries first, then actions, inside the
 * stack card that clips its overflow.
 */
function hostRow(summary: string, action: string, hostPR = true): string {
  return `<div class="overflow-hidden" style="min-height:35px"><div data-promptbox-shell style="container-type:inline-size;container-name:promptbox-shell">
  <div id="row" class="flex items-center gap-0.5 p-1 text-xs text-muted-foreground" style="min-height:32px">
${
  hostPR
    ? `    <div data-bb-plugin-root data-bb-plugin="bb--github-pr-status" class="contents"><span class="contents" role="group" aria-label="Pull request">
      <a href="https://github.com/acme/api/pull/482" class="flex min-h-6 min-w-8 items-center gap-1.5 overflow-hidden rounded px-2 py-1 text-xs"><span class="h-4 w-9"></span></a>
    </span></div>`
    : ""
}
    <div class="contents"><span class="contents" role="group" aria-label="Source Control">${summary}</span></div>
${
  hostPR
    ? `    <div class="contents"><div id="merge" class="ml-auto flex shrink-0 items-center gap-1.5 pr-2 text-xs text-muted-foreground" data-promptbox-hide-tiny="">
      <div id="merge-group" class="inline-flex overflow-hidden rounded border border-border">
        <button type="button" class="px-1.5 py-0.5 text-xs">Merge</button><button type="button" class="px-1 py-0.5 text-xs">v</button>
      </div>
    </div></div>`
    : ""
}
    <div data-bb-plugin-root data-bb-plugin="source-control" class="contents">${action}</div>
  </div>
</div></div>`;
}

/** bb's own rules the layout depends on: its xs type, the 22rem hide and its touch type scale. */
const HOST_CSS = `:root { --text-xs: 0.75rem; --text-xs--line-height: calc(1 / 0.75); }
@container promptbox-shell (width<=22rem){[data-promptbox-shell] [data-promptbox-hide-tiny]{display:none!important}}
@media (pointer: coarse) { :root { --text-xs: 0.875rem; --text-xs--line-height: 1.25rem; } }`;

async function compileCss(html: string): Promise<string> {
  const tokens = new Set<string>();
  for (const match of html.matchAll(/class="([^"]+)"/gu))
    for (const token of match[1]!.split(/\s+/u)) if (token) tokens.add(token);
  const tailwindPath = require.resolve("tailwindcss/index.css");
  const compiled = await compileTailwind(
    `@import "tailwindcss"; @theme inline { --color-state-hover: var(--state-hover); }`,
    {
      loadStylesheet: async () => ({
        path: tailwindPath,
        base: ROOT,
        content: readFileSync(tailwindPath, "utf8"),
      }),
    },
  );
  return compiled.build([...tokens]);
}

let browser: Browser;
let markup: Awaited<ReturnType<typeof strip>>;
let loading = "";
let css = "";

beforeAll(async () => {
  markup = await strip();
  loading = held();
  css =
    (await compileCss(Object.values(markup).join("\n") + loading + hostRow("", ""))) +
    readFileSync(resolve(ROOT, "packages/ui/src/controls.css"), "utf8") +
    readFileSync(resolve(ROOT, "plugins/source-control/src/app/composer-strip.css"), "utf8") +
    HOST_CSS;
  browser = await chromium.launch();
}, 120_000);

afterAll(async () => {
  await browser?.close();
});

type Layout = {
  inset: number;
  createPrHeight: number;
  shipHeight: number;

  overflow: number;
  /** How tall a strip of each button's center takes a tap, after clipping. */
  createPrHit: number;
  shipHit: number;
};

async function measure(action: string, width: number, touch: boolean): Promise<Layout> {
  const context = await browser.newContext({
    viewport: { width, height: 400 },
    hasTouch: touch,
    isMobile: touch,
    // A phone's 3x screen, where themes may draw the button's edge as an inset ring.
    deviceScaleFactor: touch ? 3 : 1,
  });
  try {
    const page = await context.newPage();
    await page.setContent(
      `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head>
       <body style="margin:0;font-family:sans-serif">${hostRow(markup.summary, action, false)}</body></html>`,
    );
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(touch);
    return await page.evaluate(() => {
      const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
      const row = document.getElementById("row")!;

      const createPr = box('[data-testid="sc-strip-create-pr"]');
      const ship = box('[data-testid="sc-strip-ship-to-main"]');
      const hitHeight = (selector: string, rect: DOMRect) => {
        const el = document.querySelector(selector)!;
        const x = rect.left + rect.width / 2;
        const y = rect.top + rect.height / 2;
        const hits = (dy: number) => {
          const target = document.elementFromPoint(x, y + dy);
          return target !== null && el.contains(target);
        };
        let up = 0;
        let down = 0;
        while (up < 40 && hits(-(up + 1))) up++;
        while (down < 40 && hits(down + 1)) down++;
        return up + down + 1;
      };
      return {
        inset: Math.round(box("#row").right - ship.right),
        createPrHeight: Math.round(createPr.height),
        shipHeight: Math.round(ship.height),

        overflow: row.scrollWidth - row.clientWidth,
        createPrHit: hitHeight('[data-testid="sc-strip-create-pr"]', createPr),
        shipHit: hitHeight('[data-testid="sc-strip-ship-to-main"]', ship),
      };
    });
  } finally {
    await context.close();
  }
}

// The 4px row padding and bb's 8px action inset.
const ROW_INSET = 12;

for (const [name, width, touch] of [
  ["a 728px thread column, mouse", 728, false],
  ["a 390px phone, touch", 390, true],
] as const)
  test(`bb's Merge replaces the no-PR actions without overflow, on ${name}`, async () => {
    const page = await browser.newPage({ viewport: { width, height: 400 }, hasTouch: touch });
    await page.setContent(
      `<style>${css}body{margin:0}</style>${hostRow(markup.knownSummary, markup.knownPr)}`,
    );
    expect(await page.locator("#merge-group").isVisible()).toBe(true);
    expect(markup.knownSummary).not.toMatch(/no PR|no pull request/i);
    expect(await page.getByTestId("sc-strip-create-pr").count()).toBe(0);
    expect(await page.getByTestId("sc-strip-ship-to-main").count()).toBe(0);
    expect(await page.locator("#row").evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
    const height = await page
      .locator("#merge-group")
      .evaluate((el) => Math.round(el.getBoundingClientRect().height));
    await page.close();
    expect(markup.failed).not.toContain("The thread is busy");
    for (const action of [markup.idle, markup.failed]) {
      const layout = await measure(action, width, touch);
      const { createPrHit, shipHit, ...box } = layout;
      expect(box).toEqual({
        inset: ROW_INSET,
        createPrHeight: height,
        shipHeight: height,
        overflow: 0,
      });
      // Under a finger, Apple's 44px minimum, whole after bb's card clips.
      if (touch) {
        expect(createPrHit).toBeGreaterThanOrEqual(44);
        expect(shipHit).toBeGreaterThanOrEqual(44);
      }
    }
  });

for (const [name, width, touch] of [
  ["a 728px thread column, mouse", 728, false],
  ["a 390px phone, touch", 390, true],
] as const)
  test(`the held row is exactly as tall as the strip that replaces it, on ${name}`, async () => {
    const context = await browser.newContext({
      viewport: { width, height: 400 },
      hasTouch: touch,
      isMobile: touch,
    });
    try {
      const page = await context.newPage();
      const card = async (summary: string, action: string) => {
        await page.setContent(
          `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head>
           <body style="margin:0;font-family:sans-serif">${hostRow(summary, action, false)}</body></html>`,
        );
        return page.locator("body > div").evaluate((el) => el.getBoundingClientRect().height);
      };
      const reserved = await card(loading, "");
      expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(touch);
      expect(reserved).toBeGreaterThanOrEqual(touch ? 44 : 32);
      // Without an action, and with the tallest: Create PR and Ship to main.
      expect(await card(markup.summary, "")).toBe(reserved);
      expect(await card(markup.summary, markup.idle)).toBe(reserved);
    } finally {
      await context.close();
    }
  });

test("the held row shows its bar only after 400 ms, with no fade", async () => {
  const page = await browser.newPage();
  try {
    await page.setContent(`<style>${css}</style><div id="host"></div>`);
    const shown = await page.evaluate((html) => {
      document.getElementById("host")!.innerHTML = html;
      const bar = document.querySelector<HTMLElement>('[data-testid="sc-strip-loading"] > span')!;
      const visibility = () => getComputedStyle(bar).visibility;
      const start = visibility();
      const [reveal, ...others] = bar.getAnimations();
      if (!reveal || others.length > 0) throw new Error("expected one reveal");
      reveal.pause();
      const at = (ms: number) => {
        reveal.currentTime = ms;
        return visibility();
      };
      return { start, before: at(399), after: at(400), opacity: getComputedStyle(bar).opacity };
    }, loading);
    expect(shown).toEqual({ start: "hidden", before: "hidden", after: "visible", opacity: "1" });
  } finally {
    await page.close();
  }
});

test("the Steps track spans the free space up to Merge through a resize", async () => {
  const page = await browser.newPage();
  try {
    await page.setContent(`<style>${css}</style>${hostRow(markup.knownSummary, markup.knownPr)}`);
    const strip = page.getByTestId("sc-strip");
    for (const width of [960, 390, 728, 960]) {
      await page.setViewportSize({ width, height: 400 });
      const { remaining, gap, columnGap } = await strip.evaluate((button) => {
        const track = button.getBoundingClientRect();
        const last = Array.from(button.lastElementChild!.children)
          .map((child) => child.getBoundingClientRect())
          .findLast((rect) => rect.width > 0)!;
        return {
          remaining: track.right - last.right - parseFloat(getComputedStyle(button).paddingRight),
          gap: document.getElementById("merge")!.getBoundingClientRect().left - track.right,
          columnGap: parseFloat(getComputedStyle(document.getElementById("row")!).columnGap),
        };
      });
      expect(Math.abs(remaining)).toBeLessThan(1);
      expect(Math.abs(gap - columnGap)).toBeLessThan(1);
    }
  } finally {
    await page.close();
  }
});

test("a merged summary lightens on hover and keeps the same paint on press", async () => {
  const slot = renderSlot(
    { component: StripSummary as unknown as ComponentType<Props> },
    { ...props, threadId: "merged", segments: [] },
    options,
  );
  const page = await browser.newPage();
  try {
    const summary = await slot.findByTestId("sc-strip");
    expect(summary.textContent).toContain("Merged");
    const html = summary.outerHTML;
    await page.setContent(
      `<style>${await compileCss(html)} :root{--state-hover: color-mix(in srgb, white 10%, transparent)}</style>${html}`,
    );
    const trigger = page.getByRole("button");
    const fill = () => trigger.evaluate((el) => getComputedStyle(el).backgroundColor);
    const rest = await fill();
    await trigger.hover();
    await trigger.evaluate(async (el) => {
      await Promise.all(el.getAnimations().map((a) => a.finished));
    });
    const hover = await fill();
    expect(hover).not.toBe(rest);
    await page.mouse.down();
    expect(await fill()).toBe(hover);
    await page.mouse.up();
  } finally {
    await page.close();
    slot.unmount();
    cleanup();
  }
});

test("the strip hides only a matching PR in its own row and leaves Merge visible", async () => {
  const stop = new AbortController();
  mountPullRequestLinks(document, stop.signal);
  const open = { ...props, threadId: "open", segments: SEGMENTS };
  const summary = renderSlot(
    { component: StripSummary as unknown as ComponentType<Props> },
    open,
    options,
  );
  const action = renderSlot(
    { component: StripAction as unknown as ComponentType<Props> },
    open,
    options,
  );
  const page = await browser.newPage({ viewport: { width: 390, height: 400 } });
  try {
    await summary.findByTestId("sc-strip");
    await action.findByRole("link", { name: "Open #482 on GitHub" });
    const style = document.head.querySelector("[data-sc-strip-style]")!;
    const row = hostRow(summary.container.innerHTML, action.container.innerHTML);
    await page.setContent(
      `<style>${css}${await compileCss(row)}${style.textContent}</style>${row}${hostRow(markup.knownSummary, markup.knownPr)}`,
    );
    const links = page.locator('[data-bb-plugin="bb--github-pr-status"] a');
    expect(await links.count()).toBe(2);
    const host = links.first();
    expect(await host.isVisible()).toBe(false);
    expect(await links.last().isVisible()).toBe(true);
    expect(await page.getByText("View PR").isVisible()).toBe(true);
    expect(await page.locator("#merge-group").first().isVisible()).toBe(true);
    expect(
      await page
        .locator("#row")
        .first()
        .evaluate((el) => el.scrollWidth - el.clientWidth),
    ).toBe(0);

    for (const url of [
      "https://github.com/acme/api/pull/483",
      "https://github.com/acme/web/pull/482",
    ]) {
      await host.evaluate((el, href) => el.setAttribute("href", href), url);
      expect(await host.isVisible()).toBe(true);
    }
    await host.evaluate((el) => el.setAttribute("href", "https://github.com/acme/api/pull/482"));
    expect(await host.isVisible()).toBe(false);
    await page.getByText("View PR").evaluate((el) => el.remove());
    expect(await host.isVisible()).toBe(true);
    action.unmount();
    expect(style.textContent).toBe("");
  } finally {
    stop.abort();
    cleanup();
    await page.close();
  }
});
