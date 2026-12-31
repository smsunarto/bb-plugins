import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "vite-plus/test";
import { compactShelfInset, depthStep, grid, shelfInset } from "../lib/inbox-window.ts";
import { mountPhoneDrawerStyle } from "../lib/phone-drawer-style.ts";
import { installDom } from "@bb-plugins/testing";

installDom();

const strip = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");
const appCss = strip(readFileSync(new URL("../app.css", import.meta.url), "utf8"));
const controller = new AbortController();
mountPhoneDrawerStyle(document, controller.signal);
const railCss = strip(document.querySelector("[data-gtd-phone-drawer-style]")!.textContent);
controller.abort();

/** The first value `css` gives `property` in a rule for exactly `selector`. */
function declared(css: string, selector: string, property: string): string {
  for (const [, selectors, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!selectors!.split(/,(?![^(]*\))/).some((part) => part.trim() === selector)) continue;
    for (const declaration of body!.split(";")) {
      const colon = declaration.indexOf(":");
      if (declaration.slice(0, colon).trim() === property)
        return declaration.slice(colon + 1).trim();
    }
  }
  throw new Error(`${selector} sets no ${property}`);
}

/** `value` with each var() replaced by what `vars` or its fallback gives. */
function resolve(value: string, vars: Record<string, string>): string {
  const start = value.indexOf("var(");
  if (start < 0) return value;
  let end = start + 4;
  for (let depth = 1; depth > 0; end++) {
    if (value[end] === "(") depth++;
    else if (value[end] === ")") depth--;
  }
  const [name, ...fallback] = value.slice(start + 4, end - 1).split(",");
  const found = vars[name!.trim()] ?? (fallback.length ? fallback.join(",") : undefined);
  if (found === undefined) throw new Error(`${name} is unset in ${value}`);
  return `${value.slice(0, start)}(${resolve(found, vars)})${resolve(value.slice(end), vars)}`;
}

/** Pixels a length made of px, calc(), max(), min() and var() comes to. */
function px(value: string, vars: Record<string, string>): number {
  const math = resolve(value, vars)
    .replace(/calc|px/g, "")
    .replace(/(max|min)\(/g, "Math.$1(");
  assert.match(math, /^(?:Math\.m(?:ax|in)|[\d\s.,()+*/-])+$/);
  return new Function(`return (${math})`)() as number;
}

const LIST = "[data-gtd-sidebar-thread-list]";
const railVars = Object.fromEntries(
  ["--gtd-rail-gap", "--sidebar-content-start"].map((name) => [
    name,
    railCss.match(new RegExp(`${name}:([^;]+);`))![1]!.trim(),
  ]),
);

/** Where the list's columns land, in px from bb's scrollport, which clips at 0. */
function columns({ gutter, frame, inset }: { gutter: number; frame: number; inset: number }) {
  const vars: Record<string, string> = {
    ...railVars,
    "--gtd-rail-gutter": `${gutter}px`,
    "--gtd-frame-edge": `${frame}px`,
    "--gtd-shelf-inset": `${inset}px`,
    "--gtd-row-gap": `${grid}px`,
    "--gtd-depth-step": `${depthStep}px`,
  };
  const list = appCss.slice(appCss.indexOf(`${LIST} {`)).split("}")[0]!;
  for (const [, name, value] of list.matchAll(/(--gtd-[\w-]+):([^;]+);/g)) vars[name!] = value!;
  // A root under the folders, where a row's chevron starts furthest left: it sets no
  // inset and no depth, so app.css's own fallbacks are its columns.
  vars["--gtd-in"] = declared(appCss, "button.gtd-disclosure", "--gtd-in");
  vars["--gtd-nudge"] = declared(appCss, ".gtd-disclosure", "--gtd-nudge");
  const at = (selector: string, property: string) => px(declared(appCss, selector, property), vars);
  const row = at(`${LIST} [data-gtd-thread-scroll]`, "margin-left");
  const chevron = row + at(".gtd-disclosure", "left");
  const title = declared(appCss, ".gtd-thread-row", "padding").replace(/^0 \S+ 0\s+/, "");
  return {
    row,
    button: chevron - at(".gtd-disclosure", "width") / 2,
    label: row + at(".gtd-shelf-header", "padding-left"),
    title: row + px(title, vars),
    chevron,
    guides: row + at(".gtd-tree-line", "left"),
  };
}

describe("a row's left edge", () => {
  // bb's sidebar scrollport clips at the list's left edge. Rows drew their
  // focus, drop and selection rings one pixel left of it in the framed macOS
  // window, so every ring and rounded corner lost its left side (BBP-181).
  const layouts = {
    "framed macOS window": { gutter: 8, frame: 1, inset: shelfInset },
    "unframed desktop": { gutter: 8, frame: 0, inset: shelfInset },
    "framed, coarse pointer": { gutter: 2, frame: 1, inset: shelfInset },
    phone: { gutter: 2, frame: 0, inset: compactShelfInset },
  };
  for (const [name, layout] of Object.entries(layouts)) {
    it(`starts inside bb's scrollport: ${name}`, () => {
      const { row, button } = columns(layout);
      assert.ok(row >= 0, `rows start ${-row}px left of the clip`);
      assert.ok(button >= 0, `the chevron button starts ${-button}px left of the clip`);
    });
  }

  it("keeps every column where the unframed window has it, less the frame's 1px", () => {
    const framed = columns(layouts["framed macOS window"]);
    const { row: _row, button: _button, ...unframed } = columns(layouts["unframed desktop"]);
    for (const [column, left] of Object.entries(unframed)) {
      assert.equal(framed[column as keyof typeof framed], left - 1, column);
    }
  });
});
