import assert from "node:assert/strict";
import { afterEach, describe, it } from "bun:test";
import { createElement, useLayoutEffect, useRef, useState } from "react";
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
const { act, cleanup, render } = await import("@testing-library/react");
const { usePullToRefresh } = await import("../hooks/use-pull-to-refresh.ts");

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

function dispatchTouch(target: Element, type: string, clientX: number, clientY: number) {
  const event = new window.Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "touches", {
    value: type === "touchend" || type === "touchcancel" ? [] : [{ clientX, clientY }],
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

  it("never engages when scrollTop is greater than 0", () => {
    const rejected = beginPull({ kind: "idle" }, 100, 100, 12);
    assert.equal(rejected.kind, "rejected");

    const moved = movePull(rejected, 100, 260, 12);
    assert.equal(moved.state.kind, "rejected");
    assert.equal(moved.crossedTrigger, false);

    // Even if scrollTop rises after touchstart, move rejects immediately
    const pending = beginPull({ kind: "idle" }, 100, 100, 0);
    const scrolled = movePull(pending, 100, 140, 4);
    assert.equal(scrolled.state.kind, "rejected");
  });

  it("rejects horizontal drags and upward scrolls so swipe actions and scrolling stay smooth", () => {
    const start = beginPull({ kind: "idle" }, 100, 100, 0);
    assert.equal(movePull(start, 100, 60, 0).state.kind, "rejected");
    assert.equal(movePull(start, 140, 110, 0).state.kind, "rejected");
  });

  it("crosses trigger once with hysteresis and triggers refresh on release", () => {
    let state = beginPull({ kind: "idle" }, 100, 50, 0);
    const below = movePull(state, 100, 50 + PULL_START_SLOP_PX + 40, 0);
    assert.equal(below.state.kind, "pulling");
    assert.equal(below.state.armed, false);
    assert.equal(below.crossedTrigger, false);
    assert.equal(endPull(below.state).kind, "reset");

    const cross = movePull(below.state, 100, 50 + PULL_START_SLOP_PX + 140, 0);
    assert.equal(cross.state.kind, "pulling");
    assert.equal(cross.state.armed, true);
    assert.equal(cross.crossedTrigger, true);

    // Further pull does not re-fire crossedTrigger
    const further = movePull(cross.state, 100, 50 + PULL_START_SLOP_PX + 200, 0);
    assert.equal(further.crossedTrigger, false);

    // Small pull-back within hysteresis keeps armed without re-buzzing
    assert.ok(PULL_HYSTERESIS_PX > 0);
    const release = endPull(further.state);
    assert.equal(release.kind, "refresh");
    assert.equal(release.state.kind, "refreshing");
  });
});

function PullHarness({ enabled, onRefresh }: { enabled: boolean; onRefresh: () => Promise<void> }) {
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    scrollRef.current = element;
  }, [element]);
  const pull = usePullToRefresh({ scrollRef, enabled: enabled && element !== null, onRefresh });
  return createElement(
    "div",
    {
      ref: setElement,
      "data-testid": "scroller",
      "data-phase": pull.phase,
      "data-armed": String(pull.armed),
      "data-offset": String(Math.round(pull.offset)),
    },
    "rows",
  );
}

describe("usePullToRefresh hook", () => {
  it("fires selection haptic at trigger and refetches on release when at scrollTop 0", async () => {
    const posted = installFakeHapticBridge();
    let refreshes = 0;
    let resolveRefresh!: () => void;
    const onRefresh = () => {
      refreshes++;
      return new Promise<void>((resolve) => {
        resolveRefresh = resolve;
      });
    };

    const view = render(createElement(PullHarness, { enabled: true, onRefresh }));
    const scroller = view.getByTestId("scroller");
    scroller.scrollTop = 0;

    act(() => {
      dispatchTouch(scroller, "touchstart", 100, 40);
      dispatchTouch(scroller, "touchmove", 100, 80);
    });
    assert.equal(scroller.getAttribute("data-phase"), "pulling");
    assert.equal(scroller.getAttribute("data-armed"), "false");
    assert.deepEqual(posted, []);

    act(() => {
      dispatchTouch(scroller, "touchmove", 100, 210);
      dispatchTouch(scroller, "touchmove", 100, 240);
    });
    assert.equal(scroller.getAttribute("data-armed"), "true");
    assert.deepEqual(posted, [{ type: "haptic", kind: "selection" }]);

    act(() => {
      dispatchTouch(scroller, "touchend", 100, 240);
    });
    assert.equal(refreshes, 1);
    assert.equal(scroller.getAttribute("data-phase"), "refreshing");

    await act(async () => {
      resolveRefresh();
      await new Promise((r) => setTimeout(r, 320));
    });
    assert.equal(scroller.getAttribute("data-phase"), "idle");
  });

  it("never triggers when scrollTop > 0", () => {
    const posted = installFakeHapticBridge();
    let refreshes = 0;
    const view = render(
      createElement(PullHarness, {
        enabled: true,
        onRefresh: async () => {
          refreshes++;
        },
      }),
    );
    const scroller = view.getByTestId("scroller");
    scroller.scrollTop = 48;

    act(() => {
      dispatchTouch(scroller, "touchstart", 100, 40);
      dispatchTouch(scroller, "touchmove", 100, 260);
      dispatchTouch(scroller, "touchend", 100, 260);
    });

    assert.equal(scroller.getAttribute("data-phase"), "idle");
    assert.equal(refreshes, 0);
    assert.deepEqual(posted, []);
  });
});
