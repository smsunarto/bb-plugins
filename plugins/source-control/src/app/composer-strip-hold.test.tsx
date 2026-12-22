// @vitest-environment jsdom
/** The row the strip holds while a thread is unread, drawn in a browser beside the strip that replaces it. */
import { cleanup } from "@testing-library/react";
import { chromium, type Browser } from "playwright";
import type { ComponentType } from "react";
import { afterAll, beforeAll, expect, test } from "vitest";
import { renderSlot, type PluginRpcTestHandlers } from "@get-bb/plugin-sdk/testing/app";
import { makeCheckoutChange } from "../../test/builders.ts";
import { compileCss } from "../../test/compile-css.ts";
import type { ThreadChange } from "../core/change.ts";
import { sourceControlContract } from "../contract/rpc.ts";
import { StripSummary } from "./composer-strip.tsx";

type Props = { threadId: string; environment: { id: string }; segments: never[] };
type Handlers = PluginRpcTestHandlers<typeof sourceControlContract>;

async function markup(row: ThreadChange, testId: string): Promise<string> {
  const slot = renderSlot(
    { component: StripSummary as unknown as ComponentType<Props> },
    { threadId: "thr_a", environment: { id: "env" }, segments: [] },
    {
      experimental_rpcContract: sourceControlContract,
      pluginId: "source-control",
      rpc: { changeForThread: () => ({ thr_a: row }) } as Partial<Handlers> as Handlers,
    },
  );
  const html = (await slot.findByTestId(testId)).outerHTML;
  slot.unmount();
  cleanup();
  return html;
}

let browser: Browser;
let loading = "";
let strip = "";
let css = "";

beforeAll(async () => {
  loading = await markup({ state: "pending" }, "sc-strip-loading");
  strip = await markup(makeCheckoutChange(), "sc-strip");
  // bb's touch type scale, which the strip's own text follows.
  css = `${await compileCss(`<div class="flex items-center"></div>${loading}${strip}`)}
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
         <body style="margin:0;font-family:sans-serif"><div class="flex items-center">${loading}</div><div class="flex items-center">${strip}</div></body></html>`,
      );
      const heightOf = (id: string) =>
        page.getByTestId(id).evaluate((el) => el.getBoundingClientRect().height);
      expect(await heightOf("sc-strip")).toBe(height);
      expect(await heightOf("sc-strip-loading")).toBe(height);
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
