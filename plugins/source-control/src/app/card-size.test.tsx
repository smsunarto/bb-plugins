// @vitest-environment jsdom
/**
 * Browser layout checks for Source Control's chat card, Changes tab, and held
 * composer strip, sharing one Chromium instance and compiled Tailwind cache.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act, cleanup, waitFor } from "@testing-library/react";
import { renderSlot, type PluginRpcTestHandlers } from "@get-bb/plugin-sdk/testing/app";
import { chromium, type Browser, type Page } from "playwright-core";
import type { ComponentType } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vite-plus/test";
import {
  deferred,
  makeChangeDetail,
  makeChangeReview,
  makeChangeRow,
  makeBranch,
  makeCheckoutChange,
  makeKey,
  makePullRequest,
  makeWorkspace,
  mapKeys,
} from "../../test/builders.ts";
import { compileCss } from "../../test/compile-css.ts";
import { renderSourceControl } from "../../test/review-harness.ts";
import type { ThreadChange } from "../core/change.ts";
import { sourceControlContract } from "../contract/rpc.ts";
import { ChangesTab } from "./changes-tab.tsx";
import { ChangeDirective } from "./chat-card.tsx";
import { StripAction, StripSummary } from "./composer-strip.tsx";
import { writeSnapshot } from "./snapshot.ts";

const CONTROLS_CSS = readFileSync(
  resolve(dirname(fileURLToPath(import.meta.url)), "../../../../packages/ui/src/controls.css"),
  "utf8",
);

const BRANCH = "scott/forge-host";
const KEY = makeKey(BRANCH);
/** The thread's row, which the composer strip has usually read already: with a pull request, and with three buttons. */
const ROWS = {
  "pull request": makeCheckoutChange({
    pullRequest: makePullRequest({ isDraft: false }),
    workspace: makeWorkspace({
      branch: makeBranch({
        name: BRANCH,
        remote: { ref: `origin/${BRANCH}`, name: BRANCH },
        status: "pushed",
        push: "none",
      }),
    }),
  }),
  "branch to ship": makeCheckoutChange(),
};

/** `own`: `::source-control` alone, the thread's own work, with nothing read yet while it loads. */
async function cardMarkup(row: ThreadChange, testId: string, own = false) {
  const slot = renderSourceControl(
    ChangeDirective,
    {
      attributes: (own ? {} : { key: encodeURIComponent(KEY), revision: "c0ffee1" }) as Record<
        string,
        string
      >,
      source: "",
      message: { id: "m1", threadId: "thread-a", turnId: null, projectId: null },
      openWorkspaceFile: null,
    },
    {
      changeForThread: ({ keys }) =>
        own && testId === "sc-card-loading" ? new Promise(() => {}) : mapKeys(keys, row),
      changeDetail: ({ keys }) =>
        mapKeys(keys, testId === "sc-card" ? detail : { state: "pending" as const }),
      checksForChange: ({ keys }) => mapKeys(keys, { read: null, problem: null }),
      reviewForChange: ({ keys }) => mapKeys(keys, makeChangeReview()),
    },
  );
  await waitFor(() => expect(slot.getByTestId(testId)).toBeTruthy());
  await act(async () => {});
  const html = slot.container.innerHTML;
  cleanup();
  return html;
}
const detail = makeChangeDetail({
  row: makeChangeRow({
    key: KEY,
    branch: BRANCH,
    title: "Route gh through the checkout host",
    number: 482,
    state: "open",
  }),
});

type StripProps = { threadId: string; environment: { id: string }; segments: never[] };
type Handlers = PluginRpcTestHandlers<typeof sourceControlContract>;

/** A pushed branch with no pull request, whose action is the tallest: Create PR and Ship to main. */
const PUSHED = "feat/pushed";
const shippable = makeCheckoutChange({
  branch: PUSHED,
  key: makeKey(PUSHED, "acme/api", "scott"),
  localAt: 1000,
  forgeAt: 1000,
  pullRequest: null,
  workspace: makeWorkspace({
    checkedOut: PUSHED,
    github: { repo: { owner: "acme", name: "api" }, headOwner: "scott" },
    stacks: [
      {
        key: "s1",
        branches: [
          makeBranch({
            name: PUSHED,
            remote: { ref: `origin/${PUSHED}`, name: PUSHED },
            status: "pushed",
            push: "none",
            commits: [{ id: "a".repeat(40), subject: "work", createdAt: null, conflicted: false }],
          }),
        ],
      },
    ],
  }),
});

async function stripMarkup(
  row: ThreadChange,
  testId: string,
  part: typeof StripSummary | typeof StripAction = StripSummary,
): Promise<string> {
  const slot = renderSlot(
    { component: part as unknown as ComponentType<StripProps> },
    { threadId: "thr_a", environment: { id: "env" }, segments: [] },
    {
      experimental_rpcContract: sourceControlContract,
      pluginId: "source-control",
      rpc: { changeForThread: () => ({ thr_a: row }) } as Partial<Handlers> as Handlers,
    },
  );
  const found = await slot.findByTestId(testId);
  // An action is drawn whole, around the button it is found by.
  const html = part === StripAction ? slot.container.innerHTML : found.outerHTML;
  slot.unmount();
  cleanup();
  return html;
}

let browser: Browser;
let desktopPage: Page;
let touchPage: Page;
let cardCss = "";
const cards: Record<string, string> = {};
const OWN = "the thread's own work";

let holdLoading = "";
let holdStrip = "";
let holdFailed = "";
let holdWithAction = "";
let holdCss = "";

beforeAll(async () => {
  for (const [name, row] of Object.entries(ROWS)) {
    cards[`${name} loading`] = await cardMarkup(row, "sc-card-loading");
    cards[name] = await cardMarkup(row, "sc-card");
  }
  cards[`${OWN} loading`] = await cardMarkup(ROWS["pull request"], "sc-card-loading", true);
  cards[OWN] = await cardMarkup(ROWS["pull request"], "sc-card", true);
  cardCss = (await compileCss(Object.values(cards).join(""))) + CONTROLS_CSS;

  holdLoading = await stripMarkup({ state: "pending" }, "sc-strip-loading");
  holdStrip = await stripMarkup(makeCheckoutChange(), "sc-strip");
  holdFailed = await stripMarkup(
    makeCheckoutChange({
      local: {
        read: null,
        problem: {
          kind: "tool-missing",
          tool: "git",
          host: "a-build-machine-with-a-very-long-name.local",
          detail: "",
        },
      },
    }),
    "sc-strip-failed",
  );
  holdWithAction =
    (await stripMarkup(shippable, "sc-strip")) +
    (await stripMarkup(shippable, "sc-strip-ship-to-main", StripAction));
  const holdClasses = `<div class="flex items-center"></div>${holdLoading}${holdFailed}${holdStrip}${holdWithAction}`;
  // bb's touch type scale, which the strip's own text follows.
  holdCss = `${await compileCss(holdClasses)}${CONTROLS_CSS}
@media (pointer: coarse) { :root { --text-xs: 0.875rem; --text-xs--line-height: 1.25rem; } }`;

  browser = await chromium.launch();
  desktopPage = await (
    await browser.newContext({ viewport: { width: 728, height: 900 } })
  ).newPage();
  touchPage = await (
    await browser.newContext({
      viewport: { width: 390, height: 400 },
      hasTouch: true,
      isMobile: true,
    })
  ).newPage();
}, 120_000);

afterEach(() => {
  cleanup();
  localStorage.clear();
});

afterAll(async () => {
  await browser?.close();
});

describe("chat card placeholder size", () => {
  test.each([576, 358])(
    "the placeholder takes the space of the card that replaces it, at %i px",
    async (width) => {
      await desktopPage.setViewportSize({ width, height: 900 });
      const heights: Record<string, number> = {};
      for (const [name, html] of Object.entries(cards)) {
        await desktopPage.setContent(
          `<!doctype html><style>${cardCss}</style><body style="margin:0;font-family:sans-serif"><div id="card" style="display:flow-root"><p style="margin:12px 0">Above</p>${html}<p style="margin:12px 0">Below</p></div>`,
        );
        heights[name] = await desktopPage
          .locator("#card")
          .evaluate((element) => element.getBoundingClientRect().height);
      }
      for (const name of [...Object.keys(ROWS), OWN]) {
        expect(heights[name]).toBeGreaterThan(160);
        expect([name, heights[name]]).toEqual([name, heights[`${name} loading`]]);
      }
    },
  );
});

describe("changes tab layout", () => {
  test("resolving the snapshot read keeps the actions and cards at the same height", async () => {
    const row = makeCheckoutChange({
      localAt: Date.now() - 600_000,
      pullRequest: makePullRequest({
        isDraft: false,
        mergeable: "conflicting",
        additions: 308705,
        deletions: 2502,
        commits: 34,
      }),
      workspace: makeWorkspace({ uncommitted: [{ path: "app/main.ts", kind: "modified" }] }),
    });
    writeSnapshot("thread", row);
    const read = deferred<Record<string, typeof row>>();
    const slot = renderSlot(
      { component: ChangesTab },
      { threadId: "thread" },
      {
        experimental_rpcContract: sourceControlContract,
        rpc: { changeForThread: () => read.promise },
      },
    );
    await slot.findByTestId("sc-uncommitted");
    expect(slot.getByTestId("sc-read-state").textContent).toMatch(/Read /);
    const snapshot = slot.container.innerHTML;
    read.resolve({ thread: row });
    await waitFor(() => expect(slot.queryByTestId("sc-read-state")).toBeNull());
    const healthy = slot.container.innerHTML;

    const css = await compileCss(snapshot + healthy);
    await desktopPage.setViewportSize({ width: 728, height: 900 });
    const selectors = [
      '[data-testid="sc-open-review"]',
      'a[aria-label$="on GitHub"]',
      '[data-host-bound="pull"]',
      '[data-testid="sc-uncommitted"]',
      '[data-testid="sc-branch"]',
    ];
    async function positions(markup: string) {
      await desktopPage.setContent(
        `<!doctype html><style>${css}</style><main style="width:320px">${markup}</main>`,
      );
      return desktopPage.evaluate(
        (targets) =>
          targets.map((selector) => document.querySelector(selector)!.getBoundingClientRect().y),
        selectors,
      );
    }
    const before = await positions(snapshot);
    expect(before[4]).toBeGreaterThan(before[3]!);
    expect(await positions(healthy)).toEqual(before);
  }, 30_000);

  const LONG = "a-very-long-name-that-goes-on-well-past-the-width-of-a-phone-screen";
  const uncommitted = { uncommitted: [], moreUncommitted: 12_345 };

  test("the line under the branch name is one row at 390px, and only the name in it is cut", async () => {
    const cases = {
      "a long repository name": {
        cut: LONG,
        row: makeCheckoutChange({
          workspace: makeWorkspace({
            github: { repo: { owner: "smsunarto", name: LONG }, headOwner: "smsunarto" },
            ...uncommitted,
          }),
        }),
      },
      "a long branch with a pull request": {
        cut: LONG,
        row: makeCheckoutChange({
          branch: `scott/${LONG}`,
          pullRequest: makePullRequest({ additions: 308_705, deletions: 2_502, commits: 34 }),
        }),
      },
      "no branch name": {
        cut: "This thread has no branch of its own here",
        row: makeCheckoutChange({ branch: null, workspace: makeWorkspace(uncommitted) }),
      },
    };
    const markup: Record<string, string> = {};
    for (const [name, { row }] of Object.entries(cases)) {
      const slot = renderSlot(
        { component: ChangesTab },
        { threadId: "thread" },
        {
          experimental_rpcContract: sourceControlContract,
          rpc: { changeForThread: () => ({ thread: row }) },
        },
      );
      await slot.findByTestId("sc-local-line");
      markup[name] = slot.container.innerHTML;
      cleanup();
      localStorage.clear();
    }
    const css = await compileCss(Object.values(markup).join(""));
    await desktopPage.setViewportSize({ width: 390, height: 844 });
    for (const [name, { cut }] of Object.entries(cases)) {
      await desktopPage.setContent(`<!doctype html><style>${css}</style>${markup[name]}`);
      const measured = await desktopPage.evaluate(() => {
        const line = document.querySelector<HTMLElement>('[data-testid="sc-local-line"]')!;
        const box = line.getBoundingClientRect();
        const parts = [...line.children].map((each) => each.getBoundingClientRect());
        const clipped = [line, ...line.querySelectorAll<HTMLElement>("*")].filter(
          (each) => each.clientWidth > 0 && each.scrollWidth > each.clientWidth,
        );
        return {
          parts: parts.length,
          oneRow:
            Math.max(...parts.map((each) => each.top)) <
            Math.min(...parts.map((each) => each.bottom)),
          inside: box.right <= 390 && parts.every((each) => each.right <= box.right + 0.5),
          cut: clipped.map((each) => [
            each.textContent,
            getComputedStyle(each).textOverflow,
            each.clientWidth > 40,
          ]),
        };
      });
      expect(measured, name).toEqual({
        parts: expect.any(Number),
        oneRow: true,
        inside: true,
        cut: [[expect.stringContaining(cut), "ellipsis", true]],
      });
      expect(measured.parts, name).toBeGreaterThan(1);
    }
  }, 30_000);
});

describe("composer strip held row", () => {
  for (const [name, width, touch, height] of [
    ["a 728px thread column, mouse", 728, false, 24],
    ["a 390px phone, touch", 390, true, 44],
  ] as const)
    test(`the held row is as tall as the strip that replaces it, on ${name}`, async () => {
      const page = touch ? touchPage : desktopPage;
      await page.setViewportSize({ width, height: 400 });
      // Each alone in its row: bb's card is at least 35px tall, which would hide a shorter one.
      await page.setContent(
        `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${holdCss}</style></head>
         <body style="margin:0;font-family:sans-serif"><div class="flex items-center">${holdLoading}</div><div class="flex items-center">${holdFailed}</div><div class="flex items-center">${holdStrip}</div><div id="with-action" class="flex items-center">${holdWithAction}</div></body></html>`,
      );
      const heightOf = (id: string) =>
        page
          .getByTestId(id)
          .first()
          .evaluate((el) => el.getBoundingClientRect().height);
      expect(await heightOf("sc-strip")).toBe(height);
      // Beside its tallest action, the row stays as tall.
      expect(await page.getByTestId("sc-strip-create-pr").isVisible()).toBe(true);
      expect(await page.getByTestId("sc-strip-ship-to-main").isVisible()).toBe(true);
      const row = page.locator("#with-action");
      expect(await row.evaluate((el) => el.getBoundingClientRect().height)).toBe(height);
      expect(await heightOf("sc-strip-loading")).toBe(height);
      // So does a failed read, whose Retry stays whole beside a long reason.
      expect(await heightOf("sc-strip-failed")).toBe(height);
      const retry = page.getByTestId("sc-strip-failed").getByRole("button", { name: "Retry" });
      const box = (await retry.boundingBox())!;
      expect(box.x + box.width).toBeLessThanOrEqual(width);
    });

  test("the held row shows its bar only after 400 ms, with no fade", async () => {
    await desktopPage.setViewportSize({ width: 728, height: 400 });
    await desktopPage.setContent(`<style>${holdCss}</style><div id="host"></div>`);
    const shown = await desktopPage.evaluate((html) => {
      document.getElementById("host")!.innerHTML = html;
      const bar = document.querySelector<HTMLElement>('[data-testid="sc-strip-loading"] > *')!;
      const visibility = () => getComputedStyle(bar).visibility;
      const start = visibility();
      // The other animation is the shimmer's pulse, which never stops.
      const [reveal, ...others] = bar
        .getAnimations()
        .filter((each) => each instanceof CSSTransition);
      if (!reveal || others.length > 0) throw new Error("expected one reveal");
      reveal.pause();
      const at = (ms: number) => {
        reveal.currentTime = ms;
        return visibility();
      };
      return { start, before: at(399), after: at(400) };
    }, holdLoading);
    expect(shown).toEqual({ start: "hidden", before: "hidden", after: "visible" });
  });
});
