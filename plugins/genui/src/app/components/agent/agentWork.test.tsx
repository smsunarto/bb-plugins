// @vitest-environment jsdom
// Local (bb-plugins): the Agent components' clock and axis, mounted. Waiting
// keeps one 1s clock while its root is on screen, through an error and back,
// and sorts by age on each tick; Retries' axis is proportional.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { Value } from "../../../core/language/types";
import { Retries, Waiting } from "./agentWork";

vi.mock("../../block/render", () => ({ RenderNodes: () => null, RenderNode: () => null }));
vi.mock("@bb-plugins/ui/icon", () => ({ Icon: () => null }));

const start = Date.parse("2026-12-05T12:00:00Z");
let host: HTMLDivElement;
let root: Root;
let notify: ((entries: { isIntersecting: boolean }[]) => void) | null;
let observed: Element | null;

const draw = (items: Value) => act(() => root.render(<Waiting props={{ items } as never} />));
const show = (visible: boolean) => act(() => notify?.([{ isIntersecting: visible }]));
const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms));
const live = (age: number, what = "live") => ({
  what,
  on: "ci",
  since: new Date(start - age * 1000).toISOString(),
});
const fixed = (age: number) => ({ what: "fixed", on: "ci", waited: age });
const rows = () => [...host.querySelectorAll("li")].map((li) => li.textContent ?? "");

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
  vi.setSystemTime(start);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  notify = null;
  observed = null;
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: typeof notify) {
        notify = callback;
      }
      observe(element: Element) {
        observed = element;
      }
      disconnect() {
        observed = null;
      }
    },
  );
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => "visible",
  });
  Object.defineProperty(Element.prototype, "animate", {
    configurable: true,
    value: () => ({ cancel() {} }),
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("runs one 1s clock only while the card is on screen, and sorts on each tick", () => {
  // jsdom's animation frames run on their own interval; count only the 1s clock.
  const started = vi.spyOn(window, "setInterval");
  const clocks = () => started.mock.calls.filter((call) => call[1] === 1000).length;
  draw([fixed(120), live(119)]);
  expect(clocks()).toBe(0);
  show(true);
  expect(clocks()).toBe(1);
  advance(2000);
  expect(clocks()).toBe(1);
  expect(rows()[0]).toContain("live");
  expect(rows()[0]).toContain("2m");
  const stopped = vi.spyOn(window, "clearInterval");
  show(false);
  expect(stopped).toHaveBeenCalled();
  const shown = rows()[0];
  advance(5000);
  expect(rows()[0]).toBe(shown);
});

it("keeps observing the card's root through an error and back", () => {
  draw([]);
  const card = observed;
  expect(card).not.toBeNull();
  draw([live(30)]);
  expect(observed).toBe(card);
  show(true);
  advance(2000);
  expect(rows()[0]).toContain("32s");
  draw([]);
  draw([live(30)]);
  expect(observed).toBe(card);
  advance(3000);
  expect(rows()[0]).toContain("35s");
});

const axis = (attempts: object[]) => {
  act(() => root.render(<Retries props={{ attempts } as never} />));
  return [...host.querySelectorAll<HTMLElement>("[aria-hidden] > span > span")].filter(
    (span) => span.style.flex !== "",
  );
};
const grows = (segments: HTMLElement[]) =>
  segments.map((span) => Number(span.style.flex.split(" ")[0]));

it("draws the retry axis as each span's share of the run, with a floor only on the last try", () => {
  const segments = axis([
    { status: "failed", duration: 31 },
    { status: "failed", duration: 3, waited: 2 },
    { status: "passed", duration: 0, waited: 8 },
  ]);
  const weights = grows(segments);
  expect(weights.map((weight) => Math.round(weight * 44))).toEqual([31, 2, 3, 8, 0]);
  expect(weights.reduce((sum, weight) => sum + weight, 0)).toBeCloseTo(1);
  expect(segments.map((span) => span.style.minWidth)).toEqual(["", "", "", "", "2px"]);
});

it("fills the axis for a sub-second run", () => {
  const weights = grows(
    axis([
      { status: "failed", duration: 0.1 },
      { status: "passed", duration: 0.2 },
    ]),
  );
  expect(weights[0]).toBeCloseTo(1 / 3);
  expect(weights[1]).toBeCloseTo(2 / 3);
});
