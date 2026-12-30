// @vitest-environment jsdom
/** The row the strip holds while a thread is unread, drawn in a browser beside the strip that replaces it. */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup } from "@testing-library/react";
import { chromium, type Browser } from "playwright-core";
import type { ComponentType } from "react";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { renderSlot, type PluginRpcTestHandlers } from "@get-bb/plugin-sdk/testing/app";
import { makeBranch, makeCheckoutChange, makeKey, makeWorkspace } from "../../test/builders.ts";
import { compileCss } from "../../test/compile-css.ts";
import type { ThreadChange } from "../core/change.ts";
import { sourceControlContract } from "../contract/rpc.ts";
import { StripAction, StripSummary } from "./composer-strip.tsx";

type Props = { threadId: string; environment: { id: string }; segments: never[] };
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

async function markup(
  row: ThreadChange,
  testId: string,
  part: typeof StripSummary | typeof StripAction = StripSummary,
): Promise<string> {
  const slot = renderSlot(
    { component: part as unknown as ComponentType<Props> },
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

const CONTROLS_CSS = readFileSync(
  resolve(dirname(fileURLToPath(import.meta.url)), "../../../../packages/ui/src/controls.css"),
  "utf8",
);

let browser: Browser;
let loading = "";
let strip = "";
let failed = "";
let withAction = "";
let css = "";

beforeAll(async () => {
  loading = await markup({ state: "pending" }, "sc-strip-loading");
  strip = await markup(makeCheckoutChange(), "sc-strip");
  failed = await markup(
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
  withAction =
    (await markup(shippable, "sc-strip")) +
    (await markup(shippable, "sc-strip-ship-to-main", StripAction));
  const classes = `<div class="flex items-center"></div>${loading}${failed}${strip}${withAction}`;
  // bb's touch type scale, which the strip's own text follows.
  css = `${await compileCss(classes)}${CONTROLS_CSS}
@media (pointer: coarse) { :root { --text-xs: 0.875rem; --text-xs--line-height: 1.25rem; } }`;
  browser = await chromium.launch();
}, 120_000);

afterAll(async () => {
  await browser?.close();
});

for (const [name, width, touch, height] of [
  ["a 728px thread column, mouse", 728, false, 24],
  ["a 390px phone, touch", 390, true, 44],
] as const)
  test(`the held row is as tall as the strip that replaces it, on ${name}`, async () => {
    const context = await browser.newContext({
      viewport: { width, height: 400 },
      hasTouch: touch,
      isMobile: touch,
    });
    try {
      const page = await context.newPage();
      // Each alone in its row: bb's card is at least 35px tall, which would hide a shorter one.
      await page.setContent(
        `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head>
         <body style="margin:0;font-family:sans-serif"><div class="flex items-center">${loading}</div><div class="flex items-center">${failed}</div><div class="flex items-center">${strip}</div><div id="with-action" class="flex items-center">${withAction}</div></body></html>`,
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
    }, loading);
    expect(shown).toEqual({ start: "hidden", before: "hidden", after: "visible" });
  } finally {
    await page.close();
  }
});
