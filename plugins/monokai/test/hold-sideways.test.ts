/**
 * Which boxes hold a sideways swipe in Chromium. One that scrolls sideways stops at its edge. One
 * with nothing to scroll that way must not hold it, or a slightly slanted wheel over it stops dead,
 * and neither may the thread's own scroller, or swiping back a page ends across bb.
 */
import { readFileSync } from "node:fs";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";

const theme = readFileSync(new URL("../themes/bb-monokai.css", import.meta.url), "utf8");
let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(() => browser?.close());

test("only a box that overflows sideways holds the swipe, and it keeps its fades", async () => {
  const page = await browser.newPage({ viewport: { width: 400, height: 300 } });
  const box = (id: string, classes: string, overflow: string, width: number, inside = "") =>
    `<div id="${id}" class="${classes}" style="overflow:${overflow};height:60px"><div style="width:${width}px;height:200px">${inside}</div></div>`;
  // In parts, or the plugin's build takes them for classes it uses.
  const scrolls = (axis: "x" | "y", how = "auto") => `overflow-${axis}-${how}`;
  await page.setContent(
    `<!doctype html><html class="dark"><style>${theme}</style>${[
      box("wide", scrolls("x"), "auto", 900, box("inner", scrolls("y"), "auto", 1200)),
      box("fits", scrolls("x"), "auto", 50),
      box("thread", `${scrolls("x", "hidden")} ${scrolls("y")}`, "hidden auto", 900),
    ].join("")}`,
  );
  const boxes = await page.evaluate(async () => {
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    return Object.fromEntries(
      ["wide", "inner", "fits", "thread"].map((id) => {
        const style = getComputedStyle(document.getElementById(id)!);
        return [id, [style.overscrollBehaviorX, style.maskImage !== "none"]];
      }),
    );
  });
  expect(boxes).toEqual({
    wide: ["none", true],
    inner: ["auto", true],
    fits: ["auto", true],
    thread: ["auto", true],
  });
});
