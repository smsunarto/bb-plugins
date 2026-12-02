// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/textField.test.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Unchanged apart from this header and formatting.
import { describe, expect, it } from "vitest";
import { inTextField } from "./textField";

type Fake = {
  tagName: string;
  attrs: Record<string, string>;
  parentElement: Fake | null;
  isContentEditable?: boolean;
  closest(sel: string): Fake | null;
};

/** A tiny element: closest() matches tag names, [attr] and [attr="value"], walking up its parents like the DOM's. */
function el(
  tagName: string,
  attrs: Record<string, string> = {},
  parentElement: Fake | null = null,
): Fake {
  const matches = (n: Fake, one: string) => {
    const a = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(one);
    return a
      ? a[1]! in n.attrs && (a[2] === undefined || n.attrs[a[1]!] === a[2])
      : n.tagName.toLowerCase() === one;
  };
  const self: Fake = {
    tagName,
    attrs,
    parentElement,
    isContentEditable: "contenteditable" in attrs || !!parentElement?.isContentEditable,
    closest: (sel) => {
      for (let n: Fake | null = self; n; n = n.parentElement)
        if (sel.split(",").some((one) => matches(n!, one.trim()))) return n;
      return null;
    },
  };
  return self;
}

describe("inTextField: where ⌘Z, ⌃Z and single-letter keys belong to the field", () => {
  it("is true in an input, a textarea, a select, a combobox, and anywhere inside a contenteditable composer", () => {
    const composer = el("DIV", { contenteditable: "true" });
    for (const target of [
      el("INPUT"),
      el("TEXTAREA"),
      el("SELECT"),
      el("DIV", { role: "combobox" }),
      composer,
      el("SPAN", {}, el("P", {}, composer)),
    ])
      expect(inTextField(target as unknown as EventTarget)).toBe(true);
  });

  it("is false on a button, an In flight row or the page itself, so yoji takes the key", () => {
    const panel = el("ASIDE", { class: "flight" });
    for (const target of [el("BUTTON", { class: "flight-row" }, panel), panel, el("BODY")])
      expect(inTextField(target as unknown as EventTarget)).toBe(false);
    expect(inTextField(null)).toBe(false);
    expect(inTextField({} as EventTarget)).toBe(false);
  });
});
