/// <reference types="vite-plus/client" />
/**
 * Which boxes hold a sideways swipe in Chromium. One that scrolls sideways stops at its edge. One
 * with nothing to scroll that way must not hold it, or a slightly slanted wheel over it stops dead,
 * and neither may the thread's own scroller, or swiping back a page ends across bb.
 */
import { expect, test } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import theme from "../themes/bb-monokai.css?raw";

test("only a box that overflows sideways holds the swipe, and it keeps its fades", async () => {
  await page.viewport(400, 300);
  const box = (id: string, classes: string, overflow: string, width: number, inside = "") =>
    `<div id="${id}" class="${classes}" style="overflow:${overflow};height:60px"><div style="width:${width}px;height:200px">${inside}</div></div>`;
  // In parts, or the plugin's build takes them for classes it uses.
  const scrolls = (axis: "x" | "y", how = "auto") => `overflow-${axis}-${how}`;
  document.documentElement.className = "dark";
  document.body.innerHTML = [
    `<style>${theme}</style>`,
    box("wide", scrolls("x"), "auto", 900, box("inner", scrolls("y"), "auto", 1200)),
    box("fits", scrolls("x"), "auto", 50),
    box("thread", `${scrolls("x", "hidden")} ${scrolls("y")}`, "hidden auto", 900),
  ].join("");
  await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
  const held = (id: string) => {
    const style = getComputedStyle(document.getElementById(id)!);
    return [style.overscrollBehaviorX, style.maskImage !== "none"];
  };
  expect(held("wide")).toEqual(["none", true]);
  expect(held("inner")).toEqual(["auto", true]);
  expect(held("fits")).toEqual(["auto", true]);
  expect(held("thread")).toEqual(["auto", true]);
});
