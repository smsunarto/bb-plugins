import assert from "node:assert/strict";
import { afterEach, describe, it } from "bun:test";
import { createElement, useLayoutEffect, useMemo, useRef, useState } from "react";
import { installDom } from "@bb-plugins/testing";
import {
  beginPull,
  endPull,
  movePull,
  PULL_HYSTERESIS_PX,
  PULL_MAX_OFFSET_PX,
  PULL_START_SLOP_PX,
  PULL_TRIGGER_PX,
  rubberBandPull,
} from "../lib/pull-to-refresh.ts";

installDom();
const { installTestPluginRuntime } = await import("@get-bb/plugin-sdk/testing/app");
installTestPluginRuntime();
const { act, cleanup, render } = await import("@testing-library/react");
const { usePullToRefresh } = await import("../hooks/use-pull-to-refresh.ts");
const { PullToRefreshSurface } = await import("../components/inbox/pull-to-refresh.tsx");

afterEach(() => {
  cleanup();
  delete (window as { bb?: unknown }).bb;
});

function installFakeHapticBridge() {
  const posted: unknown[] = [];
  (window as { bb?: unknown }).bb = {
    native: {
      bridgeVersion: 5,
      capabilities: ["haptic"],
      post: (message: unknown) => posted.push(message),
    },
  };
  return posted;
}

function dispatchTouches(
  target: Element,
  type: "touchstart" | "touchmove" | "touchend" | "touchcancel",
  touches: Array<{ clientX: number; clientY: number }>,
) {
  const event = new window.Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "touches", {
    value: type === "touchend" || type === "touchcancel" ? [] : touches,
  });
  target.dispatchEvent(event);
  return event;
}

describe("pull-to-refresh state machine", () => {
  it("applies asymptotic rubber-band resistance bounded by PULL_MAX_OFFSET_PX", () => {
    assert.equal(rubberBandPull(0), 0);
    assert.equal(rubberBandPull(-20), 0);
    const mid = rubberBandPull(125);
    assert.ok(mid >= PULL_TRIGGER_PX, `expected ${mid} >= ${PULL_TRIGGER_PX}`);
    assert.ok(mid < PULL_MAX_OFFSET_PX);
    assert.ok(rubberBandPull(5000) <= PULL_MAX_OFFSET_PX);
  });

  it("never engages when scrollTop is greater than 0 and aborts cleanly if scrollTop rises mid-pull", () => {
    const rejected = beginPull({ kind: "idle" }, 100, 100, 12);
    assert.equal(rejected.kind, "rejected");

    const moved = movePull(rejected, 100, 260, 12);
    assert.equal(moved.state.kind, "rejected");
    assert.equal(moved.crossedTrigger, false);
    assert.equal(moved.aborted, false);

    // Pending -> scrollTop > 0 rejects
    const pending = beginPull({ kind: "idle" }, 100, 100, 0);
    const scrolled = movePull(pending, 100, 140, 4);
    assert.equal(scrolled.state.kind, "rejected");
    assert.equal(scrolled.aborted, false);

    // Pulling -> scrollTop > 0 aborts and resets to idle
    const pulling = movePull(pending, 100, 160, 0).state;
    assert.equal(pulling.kind, "pulling");
    const aborted = movePull(pulling, 100, 180, 10);
    assert.equal(aborted.state.kind, "idle");
    assert.equal(aborted.aborted, true);
  });

  it("rejects horizontal drags and upward scrolls so swipe actions and scrolling stay smooth", () => {
    const start = beginPull({ kind: "idle" }, 100, 100, 0);
    assert.equal(movePull(start, 100, 60, 0).state.kind, "rejected");
    assert.equal(movePull(start, 140, 110, 0).state.kind, "rejected");
  });

  it("enforces trigger hysteresis: stays armed within hysteresis, un-arms below it, and re-arms on re-cross", () => {
    const start = beginPull({ kind: "idle" }, 100, 50, 0);
    const below = movePull(start, 100, 50 + PULL_START_SLOP_PX + 40, 0);
    assert.equal(below.state.kind, "pulling");
    assert.equal(below.state.armed, false);
    assert.equal(below.crossedTrigger, false);
    assert.equal(endPull(below.state).kind, "reset");

    // Cross trigger (offset >= 56px)
    const cross = movePull(below.state, 100, 50 + PULL_START_SLOP_PX + 140, 0);
    assert.equal(cross.state.kind, "pulling");
    assert.equal(cross.state.armed, true);
    assert.equal(cross.crossedTrigger, true);

    // Pull back to ~52px (inside PULL_HYSTERESIS_PX below 56px): stays armed, does not re-trigger
    // rubberBandPull(100) = 9600/185 = 51.89px (in [48, 56))
    const insideHysteresis = movePull(cross.state, 100, 50 + PULL_START_SLOP_PX + 100, 0);
    assert.equal(insideHysteresis.state.kind, "pulling");
    assert.ok(
      insideHysteresis.state.offset < PULL_TRIGGER_PX &&
        insideHysteresis.state.offset >= PULL_TRIGGER_PX - PULL_HYSTERESIS_PX,
    );
    assert.equal(insideHysteresis.state.armed, true);
    assert.equal(insideHysteresis.crossedTrigger, false);

    // Pull back below 48px (rubberBandPull(70) = 6720/155 = 43.35px): un-arms
    const belowHysteresis = movePull(insideHysteresis.state, 100, 50 + PULL_START_SLOP_PX + 70, 0);
    assert.equal(belowHysteresis.state.kind, "pulling");
    assert.ok(belowHysteresis.state.offset < PULL_TRIGGER_PX - PULL_HYSTERESIS_PX);
    assert.equal(belowHysteresis.state.armed, false);
    assert.equal(belowHysteresis.crossedTrigger, false);

    // Crossing trigger again re-arms and signals crossedTrigger once more
    const recross = movePull(belowHysteresis.state, 100, 50 + PULL_START_SLOP_PX + 140, 0);
    assert.equal(recross.state.kind, "pulling");
    assert.equal(recross.state.armed, true);
    assert.equal(recross.crossedTrigger, true);

    const release = endPull(recross.state);
    assert.equal(release.kind, "refresh");
    assert.equal(release.state.kind, "refreshing");
  });
});

function PullHarness({ enabled, onRefresh }: { enabled: boolean; onRefresh: () => Promise<void> }) {
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const scrollRef = useMemo(() => ({ current: element }), [element]);
  return createElement(
    "div",
    { ref: setElement, "data-testid": "scroller" },
    createElement(
      PullToRefreshSurface,
      { scrollRef, enabled: enabled && element !== null, onRefresh },
      createElement("div", { "data-testid": "rows" }, "rows"),
    ),
  );
}

describe("PullToRefreshSurface & usePullToRefresh", () => {
  it("fires selection haptic at trigger, refetches on release, and never re-renders list children during pull frames", async () => {
    const posted = installFakeHapticBridge();
    let refreshes = 0;
    let resolveRefresh!: () => void;
    let listRenders = 0;
    function CountingList() {
      listRenders += 1;
      return createElement("div", null, "rows");
    }
    const onRefresh = () => {
      refreshes++;
      return new Promise<void>((resolve) => {
        resolveRefresh = resolve;
      });
    };

    function Harness() {
      const [element, setElement] = useState<HTMLDivElement | null>(null);
      const scrollRef = useMemo(() => ({ current: element }), [element]);
      return createElement(
        "div",
        { ref: setElement, "data-testid": "scroller" },
        createElement(
          PullToRefreshSurface,
          { scrollRef, enabled: element !== null, onRefresh },
          createElement(CountingList),
        ),
      );
    }

    const view = render(createElement(Harness));
    const scroller = view.getByTestId("scroller");
    const content = view.container.querySelector("[data-gtd-pull-content]") as HTMLElement;
    scroller.scrollTop = 0;
    const rendersBeforePull = listRenders;

    act(() => {
      dispatchTouches(scroller, "touchstart", [{ clientX: 100, clientY: 40 }]);
      for (const y of [70, 90, 110, 130, 160, 210, 240]) {
        dispatchTouches(scroller, "touchmove", [{ clientX: 100, clientY: y }]);
      }
    });
    // List children never re-rendered across all 7 pull frames
    assert.equal(listRenders, rendersBeforePull);
    assert.equal(scroller.getAttribute("data-gtd-pull-state"), "pulling");
    assert.equal(scroller.getAttribute("data-gtd-pull-armed"), "true");
    assert.ok(content.style.transform.includes("translate3d(0,"));
    assert.deepEqual(posted, [{ type: "haptic", kind: "selection" }]);

    act(() => {
      dispatchTouches(scroller, "touchend", []);
    });
    assert.equal(refreshes, 1);
    assert.equal(scroller.getAttribute("data-gtd-pull-state"), "refreshing");

    await act(async () => {
      resolveRefresh();
      await new Promise((r) => setTimeout(r, 320));
    });
    assert.equal(scroller.getAttribute("data-gtd-pull-state"), "idle");
    assert.equal(content.style.transform, "");
  });

  it("settles cleanly to 0 on second finger mid-pull, scrollTop > 0 mid-pull, and touchcancel", () => {
    const view = render(createElement(PullHarness, { enabled: true, onRefresh: async () => {} }));
    const scroller = view.getByTestId("scroller");
    const content = view.container.querySelector("[data-gtd-pull-content]") as HTMLElement;
    scroller.scrollTop = 0;

    // Bug 3 repro: pull down, second finger touches down, release -> resets to 0
    act(() => {
      dispatchTouches(scroller, "touchstart", [{ clientX: 100, clientY: 40 }]);
      dispatchTouches(scroller, "touchmove", [{ clientX: 100, clientY: 110 }]);
      dispatchTouches(scroller, "touchstart", [
        { clientX: 100, clientY: 110 },
        { clientX: 160, clientY: 110 },
      ]);
      dispatchTouches(scroller, "touchend", []);
    });
    assert.equal(scroller.getAttribute("data-gtd-pull-state"), "idle");
    assert.equal(content.style.transform, "");

    // scrollTop > 0 mid-pull on a non-cancelable move resets to 0
    act(() => {
      dispatchTouches(scroller, "touchstart", [{ clientX: 100, clientY: 40 }]);
      dispatchTouches(scroller, "touchmove", [{ clientX: 100, clientY: 110 }]);
      scroller.scrollTop = 12;
      const nonCancelable = new window.Event("touchmove", { bubbles: true, cancelable: false });
      Object.defineProperty(nonCancelable, "touches", { value: [{ clientX: 100, clientY: 130 }] });
      scroller.dispatchEvent(nonCancelable);
      dispatchTouches(scroller, "touchend", []);
    });
    assert.equal(scroller.getAttribute("data-gtd-pull-state"), "idle");
    assert.equal(content.style.transform, "");

    // touchcancel mid-pull resets to 0
    scroller.scrollTop = 0;
    act(() => {
      dispatchTouches(scroller, "touchstart", [{ clientX: 100, clientY: 40 }]);
      dispatchTouches(scroller, "touchmove", [{ clientX: 100, clientY: 110 }]);
      dispatchTouches(scroller, "touchcancel", []);
    });
    assert.equal(scroller.getAttribute("data-gtd-pull-state"), "idle");
    assert.equal(content.style.transform, "");
  });

  it("never triggers when scrollTop > 0 and skips scrollTop reads while rejected or cancelably pulling (L7)", () => {
    let refreshes = 0;
    let scrollTopReads = 0;
    function SpyHarness() {
      const [el, setEl] = useState<HTMLDivElement | null>(null);
      const scrollRef = useRef<HTMLDivElement>(null);
      useLayoutEffect(() => {
        scrollRef.current = el;
      }, [el]);
      usePullToRefresh({
        scrollRef,
        enabled: el !== null,
        onRefresh: async () => {
          refreshes += 1;
        },
      });
      return createElement("div", { ref: setEl, "data-testid": "scroller" }, "rows");
    }

    const view = render(createElement(SpyHarness));
    const scroller = view.getByTestId("scroller");
    let currentScrollTop = 48;
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get() {
        scrollTopReads += 1;
        return currentScrollTop;
      },
      set(value: number) {
        currentScrollTop = value;
      },
    });

    act(() => {
      dispatchTouches(scroller, "touchstart", [{ clientX: 100, clientY: 40 }]);
      const readsAfterStart = scrollTopReads;
      // Rejected gesture must NOT read scrollTop on any subsequent touchmove
      dispatchTouches(scroller, "touchmove", [{ clientX: 100, clientY: 180 }]);
      dispatchTouches(scroller, "touchmove", [{ clientX: 100, clientY: 260 }]);
      assert.equal(scrollTopReads, readsAfterStart);
      dispatchTouches(scroller, "touchend", []);
    });
    assert.equal(refreshes, 0);

    // Cancelable pulling frames read scrollTop only at start/pending, never per frame
    currentScrollTop = 0;
    scrollTopReads = 0;
    act(() => {
      dispatchTouches(scroller, "touchstart", [{ clientX: 100, clientY: 40 }]);
      dispatchTouches(scroller, "touchmove", [{ clientX: 100, clientY: 80 }]); // locks pulling
      const readsAtLock = scrollTopReads;
      for (const y of [100, 120, 140, 160, 180, 200]) {
        dispatchTouches(scroller, "touchmove", [{ clientX: 100, clientY: y }]);
      }
      assert.equal(scrollTopReads, readsAtLock);
      dispatchTouches(scroller, "touchcancel", []);
    });
  });
});
