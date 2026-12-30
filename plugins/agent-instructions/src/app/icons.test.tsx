import {
  ArrowDataTransferHorizontalIcon,
  Directions01Icon,
  FileDiffIcon,
  Files02Icon,
  FloppyDiskIcon,
  Login01Icon,
  Logout01Icon,
  McpServerIcon,
  PowerOffIcon,
  Undo02Icon,
  Wrench01Icon,
} from "@hugeicons/core-free-icons";
import { expect, test } from "vite-plus/test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ICONS } from "./icons.tsx";

/** The library's icon each glyph's outlines come from. */
const SOURCES: Record<string, typeof Files02Icon> = {
  "ai/rule": Directions01Icon,
  "ai/duplicates": Files02Icon,
  "ai/mcp": McpServerIcon,
  "ai/tool": Wrench01Icon,
  "ai/save": FloppyDiskIcon,
  "ai/revert": Undo02Icon,
  "ai/diff": FileDiffIcon,
  "ai/swap": ArrowDataTransferHorizontalIcon,
  "ai/sign-in": Login01Icon,
  "ai/sign-out": Logout01Icon,
  "ai/off": PowerOffIcon,
};
const STROKE = ["stroke", "stroke-width", "stroke-linecap", "stroke-linejoin"];
/** What SVG draws when neither the path nor the svg says. */
const INITIAL = ["none", "1", "butt", "miter"];

const attributes = (tag: string) =>
  Object.fromEntries(
    [...tag.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, name, value]) => [name, value]),
  );

/** Each path as it is drawn: its outline, then its stroke with what it inherits from the svg. */
function drawn(markup: string) {
  const [svg, ...paths] = [...markup.matchAll(/<(?:svg|path)[^>]*>/g)].map(([tag]) =>
    attributes(tag),
  );
  return paths.map((path) => ({
    outline: path["d"],
    stroke: STROKE.map((name, index) => path[name] ?? svg![name] ?? INITIAL[index]),
  }));
}

test("draws every glyph as the icon library does", () => {
  expect(ICONS.map(({ name }) => name)).toEqual(Object.keys(SOURCES));
  for (const { name, component } of ICONS) {
    const source = SOURCES[name]!;
    const original = createElement(
      "svg",
      null,
      source.map(([tag, own]) => createElement(tag, own)),
    );
    expect(drawn(renderToStaticMarkup(createElement(component)))).toEqual(
      drawn(renderToStaticMarkup(original)),
    );
  }
});
