// @vitest-environment jsdom
import { fireEvent, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { useColumn } from "./files-view.tsx";

let resized: ((entries?: ResizeObserverEntry[]) => void) | null = null;
let disconnected = 0;

beforeEach(() => {
  disconnected = 0;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: ResizeObserverCallback) {
        resized = (entries = []) => callback(entries, this as unknown as ResizeObserver);
      }
      observe() {}
      unobserve() {}
      disconnect() {
        disconnected += 1;
      }
    },
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  resized = null;
});

/** A column whose picked card sits `top` px below the column's top, minus its scroll. */
function setup() {
  const box = document.createElement("div");
  const card = document.createElement("section");
  box.append(card);
  let top = 0;
  box.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
  card.getBoundingClientRect = () => ({ top: top - box.scrollTop }) as DOMRect;
  const { result } = renderHook(() => useColumn({ current: box }, () => {}));
  result.current.watch("a.ts", card, () => {});
  return { box, column: result.current, moveCard: (to: number) => (top = to) };
}

test("a picked card stays put while the cards above it draw and grow", () => {
  const { box, column, moveCard } = setup();
  moveCard(5000);
  box.scrollTop = 5000;
  column.pin("a.ts", box);
  expect(box.style.overflowAnchor).toBe("none");

  // A card above draws 600px taller than its placeholder.
  moveCard(5600);
  resized!();
  expect(box.scrollTop).toBe(5600);
});

test("the reader's own scroll lets the column go", () => {
  const { box, column, moveCard } = setup();
  moveCard(5000);
  box.scrollTop = 5000;
  column.pin("a.ts", box);

  fireEvent.wheel(box);
  expect(box.style.overflowAnchor).toBe("");
  moveCard(5600);
  resized!();
  expect(box.scrollTop).toBe(5000);
});

test("a pick near the end reaches the top once the cards below it draw", () => {
  const { box, column, moveCard } = setup();
  moveCard(5000);
  // The column ended 1000px too soon to put the card at its top.
  box.scrollTop = 4000;
  column.pin("a.ts", box);

  resized!();
  expect(box.scrollTop).toBe(5000);
});

test("a scroll just after the jump is undone while the column settles", () => {
  const { box, column, moveCard } = setup();
  moveCard(5000);
  box.scrollTop = 5000;
  column.pin("a.ts", box);

  // A re-render briefly shortened the column and clamped its scroll.
  box.scrollTop = 2300;
  fireEvent.scroll(box);
  expect(box.scrollTop).toBe(5000);
});

test("after the jump settles, a scroll the pin did not make is the reader's", () => {
  const now = vi.spyOn(performance, "now").mockReturnValue(1000);
  const { box, column, moveCard } = setup();
  moveCard(5000);
  box.scrollTop = 5000;
  column.pin("a.ts", box);

  // A scrollbar drag a second later: no wheel, key, or pointer event on the column.
  now.mockReturnValue(2000);
  box.scrollTop = 7000;
  fireEvent.scroll(box);
  expect(box.scrollTop).toBe(7000);
  expect(box.style.overflowAnchor).toBe("");
});

test("column.pin can pin an arbitrary element (such as an Outline group intro) and auto-releases after a quiet window", () => {
  vi.useFakeTimers();
  const { box, column } = setup();
  const intro = document.createElement("header");
  box.append(intro);
  let introTop = 2000;
  intro.getBoundingClientRect = () => ({ top: introTop - box.scrollTop }) as DOMRect;
  box.scrollTop = 2000;

  column.pin(intro, box);
  expect(box.style.overflowAnchor).toBe("none");

  // Cards above grow while settling: intro stays pinned at top.
  introTop = 2400;
  resized!();
  expect(box.scrollTop).toBe(2400);

  // Quiet window elapses without further resizes: pin releases automatically.
  vi.advanceTimersByTime(1600);
  expect(box.style.overflowAnchor).toBe("");
});

test("useColumn disconnects ResizeObserver on unmount and keys/clears heights by open state and revision", () => {
  const box = document.createElement("div");
  const card = document.createElement("section");
  card.setAttribute("data-open", "true");
  box.append(card);
  const { result, rerender, unmount } = renderHook(
    ({ rev }: { rev: string }) => useColumn({ current: box }, () => {}, rev),
    { initialProps: { rev: "rev-1" } },
  );
  result.current.watch("a.ts", card, () => {});
  resized!([
    {
      target: card,
      borderBoxSize: [{ blockSize: 420 }],
      contentRect: { height: 420 },
    } as unknown as ResizeObserverEntry,
  ]);
  card.setAttribute("data-open", "false");
  resized!([
    {
      target: card,
      borderBoxSize: [{ blockSize: 40 }],
      contentRect: { height: 40 },
    } as unknown as ResizeObserverEntry,
  ]);
  expect(result.current.heights.get("1:a.ts")).toBe(420);
  expect(result.current.heights.get("0:a.ts")).toBe(40);

  // Changing revision clears cached heights.
  rerender({ rev: "rev-2" });
  expect(result.current.heights.size).toBe(0);

  unmount();
  expect(disconnected).toBeGreaterThanOrEqual(1);
});
