// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/motion.test.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Unchanged apart from this header and formatting.
// @vitest-environment jsdom
// useFlip reads every row's position before it starts any glide, so a reorder lays the list out once instead of once
// per row, and rows that are off screen before and after just move.
import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { useFlip } from "./motion";

const ROW = 30;
let log: string[] = [];
let root: Root | null = null;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  window.matchMedia = ((q: string) => ({
    matches: false,
    media: q,
  })) as unknown as typeof window.matchMedia;
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    if (this.dataset.flip) log.push("read");
    const top = [...(this.parentElement?.children ?? [])].indexOf(this) * ROW;
    return {
      top,
      bottom: top + ROW,
      left: 0,
      right: 200,
      width: 200,
      height: ROW,
      x: 0,
      y: top,
      toJSON: () => ({}),
    } as DOMRect;
  };
  HTMLElement.prototype.animate = function (this: HTMLElement) {
    log.push("glide " + this.dataset.flip);
    return { playState: "running", cancel() {} } as unknown as Animation;
  };
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

function List({ keys }: { keys: string[] }) {
  const ref = useRef<HTMLDivElement>(null);
  useFlip(ref);
  return createElement(
    "div",
    { ref },
    ...keys.map((k) => createElement("div", { key: k, "data-flip": k })),
  );
}

const render = (keys: string[]) => {
  const host = document.body.appendChild(document.createElement("div"));
  root ??= createRoot(host);
  act(() => root!.render(createElement(List, { keys })));
};

describe("useFlip", () => {
  it("reads every position before the first glide starts", () => {
    window.innerHeight = 1000;
    render(["a", "b", "c", "d"]);
    log = [];
    render(["d", "c", "b", "a"]);
    const first = log.findIndex((x) => x.startsWith("glide"));
    expect(log.filter((x) => x.startsWith("glide")).sort()).toEqual([
      "glide a",
      "glide b",
      "glide c",
      "glide d",
    ]);
    expect(log.slice(first).every((x) => x.startsWith("glide"))).toBe(true);
  });

  it("leaves rows that are off screen before and after without a glide", () => {
    window.innerHeight = 2 * ROW;
    render(["a", "b", "c", "d", "e", "f"]);
    log = [];
    render(["b", "a", "c", "d", "f", "e"]);
    expect(log.filter((x) => x.startsWith("glide")).sort()).toEqual(["glide a", "glide b"]);
  });
});
