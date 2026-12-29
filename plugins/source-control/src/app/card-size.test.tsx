// @vitest-environment jsdom
/** A chat card's placeholder beside the card that replaces it, measured in a browser: the messages below must not move. */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act, cleanup, waitFor } from "@testing-library/react";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, expect, test } from "vitest";
import {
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
import { ChangeDirective } from "./chat-card.tsx";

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
async function markup(row: ThreadChange, testId: string, own = false) {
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

let browser: Browser;
let css = "";
const cards: Record<string, string> = {};
const OWN = "the thread's own work";
beforeAll(async () => {
  for (const [name, row] of Object.entries(ROWS)) {
    cards[`${name} loading`] = await markup(row, "sc-card-loading");
    cards[name] = await markup(row, "sc-card");
  }
  cards[`${OWN} loading`] = await markup(ROWS["pull request"], "sc-card-loading", true);
  cards[OWN] = await markup(ROWS["pull request"], "sc-card", true);
  const controls = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../../../../packages/ui/src/controls.css",
  );
  css = (await compileCss(Object.values(cards).join(""))) + readFileSync(controls, "utf8");
  browser = await chromium.launch();
}, 120_000);
afterAll(async () => {
  await browser?.close();
});

test.each([576, 358])(
  "the placeholder takes the space of the card that replaces it, at %i px",
  async (width) => {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    try {
      const heights: Record<string, number> = {};
      for (const [name, html] of Object.entries(cards)) {
        await page.setContent(
          `<!doctype html><style>${css}</style><body style="margin:0;font-family:sans-serif"><div id="card" style="display:flow-root"><p style="margin:12px 0">Above</p>${html}<p style="margin:12px 0">Below</p></div>`,
        );
        heights[name] = await page
          .locator("#card")
          .evaluate((element) => element.getBoundingClientRect().height);
      }
      console.info(width, heights);
      for (const name of [...Object.keys(ROWS), OWN]) {
        expect(heights[name]).toBeGreaterThan(160);
        expect([name, heights[name]]).toEqual([name, heights[`${name} loading`]]);
      }
    } finally {
      await page.close();
    }
  },
);
