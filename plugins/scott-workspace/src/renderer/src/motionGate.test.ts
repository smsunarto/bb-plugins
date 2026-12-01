// @vitest-environment jsdom
// With an arrangement signature, useFlip reads row positions only in a render where the arrangement changed: a render
// that moves nothing (an edit, a sync with the same order) reads no layout, and a real reorder still glides.
import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { useFlip } from "./motion";

const ROW = 30;
let reads = 0,
  glides: string[] = [];
let root: Root | null = null;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  window.matchMedia = ((q: string) => ({
    matches: false,
    media: q,
  })) as unknown as typeof window.matchMedia;
  window.innerHeight = 1000;
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    if (this.dataset.flip) reads++;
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
    } as DOMRect;
  };
  HTMLElement.prototype.animate = function (this: HTMLElement) {
    glides.push(this.dataset.flip!);
    return { playState: "running", cancel() {} } as unknown as Animation;
  };
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

function List({ keys, label }: { keys: string[]; label: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useFlip(ref, keys.join(","));
  return createElement(
    "div",
    { ref },
    ...keys.map((k) => createElement("div", { key: k, "data-flip": k }, `${k} ${label}`)),
  );
}

const render = (keys: string[], label = "") => {
  const host = document.body.appendChild(document.createElement("div"));
  root ??= createRoot(host);
  act(() => root!.render(createElement(List, { keys, label })));
};

describe("useFlip with an arrangement signature", () => {
  it("reads no positions when a render keeps the order", () => {
    render(["a", "b", "c"]);
    reads = 0;
    render(["a", "b", "c"], "edited");
    render(["a", "b", "c"], "synced");
    expect(reads).toBe(0);
  });

  it("still glides the rows a reorder moves", () => {
    render(["a", "b", "c"]);
    glides = [];
    render(["c", "b", "a"]);
    expect(glides.sort()).toEqual(["a", "c"]);
  });
});
