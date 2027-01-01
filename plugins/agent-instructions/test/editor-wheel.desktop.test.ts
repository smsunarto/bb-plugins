/// <reference types="vite-plus/client" />
/**
 * The wheel over the shared Markdown editor's stylesheet in Chromium: a box with nothing more to
 * show lets the page scroll, also when the wheel is a little slanted, as a trackpad's is.
 */
import { beforeAll, describe, expect, test } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import editorCss from "../../../packages/markdown-editor/src/editor.css?raw";
import proseCss from "../../../packages/markdown-editor/src/prose.css?raw";
import monokai from "../../monokai/themes/bb-monokai.css?raw";

const css = [proseCss, editorCss].map((text) => text.replace(/^@import.*$/mu, "")).join("\n");
const themes = { "its own styles": "", "bb Monokai": monokai };
const editor = (html: string, over = "") =>
  `<div class="bb-markdown-editor"><div class="bb-markdown-editor-surface" ${over}><div class="tiptap bb-markdown-prose">${html}</div></div></div>`;
const table = (width: number) =>
  editor(
    `<div class="tableWrapper" data-over><table><tr><td style="min-width:${width}px">cell</td></tr></table></div>`,
  );
const code = (text: string) => editor(`<pre data-over>${text}</pre>`);
const nextFrame = () =>
  new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));

beforeAll(() => page.viewport(400, 600));

describe.each(Object.keys(themes) as (keyof typeof themes)[])("under %s", (theme) => {
  /** Draws an editor halfway down a long page, and gives the box the wheel is to turn over. */
  function show(html: string) {
    document.documentElement.className = themes[theme] && "dark";
    document.body.style.overflow = "visible";
    document.body.innerHTML = `<style>${css}</style><style>${themes[theme]}</style>
      <div style="height:900px"></div>${html}<div style="height:900px"></div>`;
    return document.querySelector<HTMLElement>("[data-over]")!;
  }
  /** Turns the wheel over the middle of the box, and says how far the page and the box went. */
  async function wheel(box: HTMLElement, x: number, y: number) {
    box.scrollIntoView({ block: "center" });
    const from = { page: scrollY, box: box.scrollLeft };
    await userEvent.wheel(box, { delta: { x, y } });
    await nextFrame();
    return { page: scrollY - from.page, box: box.scrollLeft - from.box };
  }

  test.each([
    ["a narrow table", table(50)],
    ["a short code block", code("code")],
    ["an editor as tall as its text", editor("<p>text</p>", "data-over")],
  ])("a slanted wheel scrolls the page over %s", async (_, html) => {
    const box = show(html);
    for (const x of [1, -1])
      for (const y of [120, -120]) expect(await wheel(box, x, y)).toEqual({ page: y, box: 0 });
  });

  test.each([
    ["table", table(900)],
    ["code block", code("code ".repeat(99))],
  ])("a wide %s scrolls sideways, and the page up and down", async (_, html) => {
    const box = show(html);
    expect(await wheel(box, 100, 0)).toEqual({ page: 0, box: 100 });
    // A pixel and a half too tall for its box, which it must not scroll by.
    box.style.boxSizing = "border-box";
    box.style.height = `${box.getBoundingClientRect().height - 1.5}px`;
    expect(box.scrollHeight - box.clientHeight).toBeGreaterThan(0);
    for (const y of [120, -120]) expect(await wheel(box, 0, y)).toEqual({ page: y, box: 0 });
  });

  test.each([
    ["table", table(900)],
    ["code block", code("code ".repeat(99))],
    ["editor", editor('<p style="width:900px">text</p>', "data-over")],
  ])("a swipe past a wide %s's edge does not go back a page", async (_, html) => {
    const box = show(html);
    // The box's own scroll timeline, which says that it overflows, starts with the next frame.
    await nextFrame();
    expect(getComputedStyle(box).overscrollBehaviorX).toBe("contain");
  });
});
