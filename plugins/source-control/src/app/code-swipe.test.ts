// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import {
  codeOverflows,
  guardCodeSwipe,
  NO_SIDEBAR_SWIPE,
  overflowsX,
  recheckCodeSwipe,
} from "./code-swipe.ts";

/** A wrapper around a diff whose shadow root holds one code scroller of the given widths. */
function diff(scrollWidth: number, clientWidth = 368) {
  const wrapper = document.createElement("div");
  const host = document.createElement("diffs-container");
  const code = document.createElement("code");
  code.setAttribute("data-code", "");
  host.attachShadow({ mode: "open" }).append(code);
  wrapper.append(host);
  const widths = { scrollWidth, clientWidth };
  Object.defineProperty(code, "scrollWidth", { get: () => widths.scrollWidth });
  Object.defineProperty(code, "clientWidth", { get: () => widths.clientWidth });
  document.body.append(wrapper);
  return { wrapper, host, code, widths };
}

let observed: Element[] = [];
let resized: (targets: Element[]) => void = () => {};
beforeEach(() => {
  observed = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: (entries: { target: Element }[]) => void) {
        resized = (targets) => callback(targets.map((target) => ({ target })));
      }
      observe(target: Element) {
        observed.push(target);
      }
      unobserve(target: Element) {
        observed = observed.filter((each) => each !== target);
      }
    },
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

test("code overflows only when it is wider than its box by more than bb's pixel of slack", () => {
  expect(overflowsX({ scrollWidth: 1027, clientWidth: 368 })).toBe(true);
  expect(overflowsX({ scrollWidth: 369, clientWidth: 368 })).toBe(false);
  expect(overflowsX({ scrollWidth: 368, clientWidth: 368 })).toBe(false);
});

test("a diff's code is found inside its shadow root", () => {
  expect(codeOverflows(diff(1027).wrapper)).toBe(true);
  expect(codeOverflows(diff(300).wrapper)).toBe(false);
  expect(codeOverflows(document.createElement("div"))).toBe(false);
});

test("a diff whose code scrolls sideways keeps bb's sidebar swipe off it, and gives it back once the code fits", () => {
  const { wrapper, widths } = diff(1027);
  const cleanup = guardCodeSwipe(wrapper);
  expect(observed).toContain(wrapper);
  resized([wrapper]);
  expect(wrapper.hasAttribute(NO_SIDEBAR_SWIPE)).toBe(true);
  // Wider panel or wrapped lines: the code fits, so a swipe on it opens the sidebar again.
  widths.clientWidth = 1100;
  resized([wrapper]);
  expect(wrapper.hasAttribute(NO_SIDEBAR_SWIPE)).toBe(false);
  widths.clientWidth = 368;
  resized([wrapper]);
  cleanup?.();
  expect(observed).not.toContain(wrapper);
  expect(wrapper.hasAttribute(NO_SIDEBAR_SWIPE)).toBe(false);
});

test("code that fits never blocks the sidebar swipe", () => {
  const { wrapper } = diff(320);
  guardCodeSwipe(wrapper);
  resized([wrapper]);
  expect(wrapper.hasAttribute(NO_SIDEBAR_SWIPE)).toBe(false);
});

test("a wide line a virtualized diff renders later marks it, though the wrapper keeps its size", () => {
  // The Files view reserves the file's full height, so rendering line 1201 resizes nothing.
  const { wrapper, host, code, widths } = diff(666, 666);
  guardCodeSwipe(wrapper);
  resized([wrapper]);
  expect(wrapper.hasAttribute(NO_SIDEBAR_SWIPE)).toBe(false);
  widths.scrollWidth = 4474;
  recheckCodeSwipe(host, undefined, "update");
  expect(observed).toContain(code);
  resized([code]);
  expect(wrapper.hasAttribute(NO_SIDEBAR_SWIPE)).toBe(true);
  // Scrolled back to narrow rows: a swipe on the code opens the sidebar again.
  widths.scrollWidth = 600;
  recheckCodeSwipe(host, undefined, "update");
  resized([code]);
  expect(wrapper.hasAttribute(NO_SIDEBAR_SWIPE)).toBe(false);
});

test("a render of a diff outside a guarded wrapper, or its unmount, observes nothing", () => {
  const { wrapper, host, code } = diff(4474);
  recheckCodeSwipe(host, undefined, "update");
  expect(observed).not.toContain(code);
  const cleanup = guardCodeSwipe(wrapper);
  recheckCodeSwipe(host, undefined, "unmount");
  expect(observed).not.toContain(code);
  recheckCodeSwipe(host, undefined, "mount");
  expect(observed).toContain(code);
  cleanup?.();
  expect(observed).toEqual([]);
});

test("ResizeObserver batches all geometry reads before all attribute writes across wrappers", () => {
  const log: string[] = [];
  const makeTracked = (id: string, scrollWidth: number) => {
    const wrapper = document.createElement("div");
    const host = document.createElement("diffs-container");
    const code = document.createElement("code");
    code.setAttribute("data-code", "");
    host.attachShadow({ mode: "open" }).append(code);
    wrapper.append(host);
    Object.defineProperty(code, "scrollWidth", {
      get: () => {
        log.push(`read:${id}`);
        return scrollWidth;
      },
    });
    Object.defineProperty(code, "clientWidth", { get: () => 368 });
    const origToggle = wrapper.toggleAttribute.bind(wrapper);
    wrapper.toggleAttribute = (name: string, force?: boolean) => {
      log.push(`write:${id}`);
      return origToggle(name, force);
    };
    document.body.append(wrapper);
    return wrapper;
  };

  const w1 = makeTracked("a", 1000);
  const w2 = makeTracked("b", 200);
  const w3 = makeTracked("c", 900);
  const c1 = guardCodeSwipe(w1);
  const c2 = guardCodeSwipe(w2);
  const c3 = guardCodeSwipe(w3);

  resized([w1, w2, w3]);

  const firstWrite = log.findIndex((entry) => entry.startsWith("write:"));
  const lastRead = log.findLastIndex((entry) => entry.startsWith("read:"));
  expect(firstWrite).toBeGreaterThan(0);
  expect(lastRead).toBeLessThan(firstWrite);
  expect(w1.hasAttribute(NO_SIDEBAR_SWIPE)).toBe(true);
  expect(w2.hasAttribute(NO_SIDEBAR_SWIPE)).toBe(false);
  expect(w3.hasAttribute(NO_SIDEBAR_SWIPE)).toBe(true);

  c1?.();
  c2?.();
  c3?.();
});
