// A tag's dot paints its colour as a colour only, so no stored value can make CSS fetch an image.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Dot } from "./icons";

describe("Dot", () => {
  it("sets background-color, never the background shorthand", () => {
    const html = renderToStaticMarkup(createElement(Dot, { c: "var(--ansi-4)" }));
    expect(html).toContain("background-color:var(--ansi-4)");
    expect(html).not.toMatch(/background:/);
  });
});
