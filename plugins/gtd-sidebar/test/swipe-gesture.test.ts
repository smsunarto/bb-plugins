import assert from "node:assert/strict";
import { afterEach, describe, it } from "vite-plus/test";
import { createElement, useLayoutEffect } from "react";
import {
  beginSwipeDrag,
  computeSwipeBounds,
  endSwipeDrag,
  FULL_SWIPE_HYSTERESIS_PX,
  moveSwipeDrag,
  SWIPE_LOCK_DISTANCE_PX,
} from "../lib/swipe-gesture.ts";
import { dispatchTouch, installReactDom } from "./helpers.ts";

installReactDom();
const { installTestPluginRuntime } = await import("@get-bb/plugin-sdk/testing/app");
installTestPluginRuntime();
const { act, cleanup, render } = await import("@testing-library/react");
const { SwipeableThreadRow, SwipeRowArea, useCloseOpenSwipeRow } =
  await import("../components/inbox/swipe-row.tsx");

afterEach(() => {
  cleanup();
  delete (window as { bb?: unknown }).bb;
});

const touchStart = (target: Element, touches: Array<{ clientX: number; clientY: number }>) =>
  dispatchTouch(target, "touchstart", touches);
const touchMove = (target: Element, touches: Array<{ clientX: number; clientY: number }>) =>
  dispatchTouch(target, "touchmove", touches);
const touchEnd = (target: Element, type: "touchend" | "touchcancel" = "touchend") =>
  dispatchTouch(target, type);

describe("swipe-gesture state machine (one-side rightward)", () => {
  const bounds = computeSwipeBounds({ rowWidth: 320, actionCount: 3 });

  it("signals full-swipe threshold once with hysteresis, un-arms past hysteresis, and cancels cleanly", () => {
    let state = beginSwipeDrag(20, 100, 0, 0);
    state = moveSwipeDrag(state, 40, 100, 16, () => bounds).state;

    const cross = moveSwipeDrag(
      state,
      20 + SWIPE_LOCK_DISTANCE_PX + bounds.fullThreshold + 4,
      100,
      32,
      () => bounds,
    );
    assert.equal(cross.crossedThreshold, true);
    assert.equal(cross.state.kind, "horizontal");
    assert.equal(cross.state.armed, true);

    // Dragging further stays armed without re-signalling
    const further = moveSwipeDrag(
      cross.state,
      20 + SWIPE_LOCK_DISTANCE_PX + bounds.fullThreshold + 30,
      100,
      48,
      () => bounds,
    );
    assert.equal(further.crossedThreshold, false);
    assert.equal(further.state.kind, "horizontal");
    assert.equal(further.state.armed, true);

    // Pull-back inside hysteresis stays armed without re-buzzing
    const insideHysteresis = moveSwipeDrag(
      further.state,
      20 + SWIPE_LOCK_DISTANCE_PX + (bounds.fullThreshold - FULL_SWIPE_HYSTERESIS_PX + 2),
      100,
      64,
      () => bounds,
    );
    assert.equal(insideHysteresis.crossedThreshold, false);
    assert.equal(insideHysteresis.state.kind, "horizontal");
    assert.equal(insideHysteresis.state.armed, true);

    // Pull-back past hysteresis un-arms cleanly
    const outsideHysteresis = moveSwipeDrag(
      insideHysteresis.state,
      20 + SWIPE_LOCK_DISTANCE_PX + (bounds.fullThreshold - FULL_SWIPE_HYSTERESIS_PX - 6),
      100,
      80,
      () => bounds,
    );
    assert.equal(outsideHysteresis.crossedThreshold, false);
    assert.equal(outsideHysteresis.state.kind, "horizontal");
    assert.equal(outsideHysteresis.state.armed, false);

    // Re-crossing arms and signals again
    const recross = moveSwipeDrag(
      outsideHysteresis.state,
      20 + SWIPE_LOCK_DISTANCE_PX + bounds.fullThreshold + 4,
      100,
      96,
      () => bounds,
    );
    assert.equal(recross.crossedThreshold, true);
    assert.deepEqual(endSwipeDrag(recross.state), { kind: "trigger" });
    assert.deepEqual(endSwipeDrag(recross.state, true), { kind: "close" });
  });
});

describe("SwipeableThreadRow component", () => {
  function sampleActions(calls: string[]) {
    return [
      {
        id: "archive",
        label: "Archive",
        ariaLabel: "Archive",
        icon: "Archive" as const,
        tone: "destructive" as const,
        onAction: () => calls.push("archive"),
      },
      {
        id: "pin",
        label: "Pin",
        ariaLabel: "Pin",
        icon: "Pin" as const,
        tone: "primary" as const,
        onAction: () => calls.push("pin"),
      },
      {
        id: "read",
        label: "Read",
        ariaLabel: "Mark read",
        icon: "MailOpen" as const,
        tone: "info" as const,
        onAction: () => calls.push("read"),
      },
    ];
  }

  it("settles cleanly on every exit path: vertical scroll on open row, second finger, and touchcancel", () => {
    const calls: string[] = [];
    let closeAll!: () => void;
    function CloseGrabber() {
      const close = useCloseOpenSwipeRow();
      useLayoutEffect(() => {
        closeAll = close;
      }, [close]);
      return null;
    }

    const view = render(
      createElement(
        SwipeRowArea,
        { enabled: true },
        createElement(CloseGrabber),
        createElement(
          SwipeableThreadRow,
          { threadId: "t1", actions: sampleActions(calls) },
          createElement("div", null, "Thread one"),
        ),
      ),
    );
    const row = view.container.querySelector("[data-gtd-swipe-row='t1']") as HTMLElement;
    const content = view.container.querySelector("[data-gtd-swipe-content]") as HTMLElement;
    Object.defineProperty(row, "clientWidth", { value: 320, configurable: true });

    // Exit path 1 (Bug 1 repro): open row, touch same row, scroll vertically + closeAll, release
    act(() => {
      touchStart(row, [{ clientX: 20, clientY: 20 }]);
      touchMove(row, [{ clientX: 160, clientY: 20 }]);
      touchEnd(row);
    });
    assert.equal(row.getAttribute("data-gtd-swipe-state"), "open");

    act(() => {
      touchStart(row, [{ clientX: 180, clientY: 20 }]);
      touchMove(row, [{ clientX: 180, clientY: 60 }]);
      closeAll();
      touchEnd(row);
    });
    assert.equal(row.getAttribute("data-gtd-swipe-state"), "closed");
    assert.equal(content.style.transform, "translate3d(0px, 0px, 0px)");

    // Exit path 2 (Bug 2 repro): drag 60px rightward, second finger lands on touchstart, lift both
    act(() => {
      touchStart(row, [{ clientX: 20, clientY: 20 }]);
      touchMove(row, [{ clientX: 90, clientY: 20 }]);
      touchStart(row, [
        { clientX: 90, clientY: 20 },
        { clientX: 140, clientY: 20 },
      ]);
      touchEnd(row);
    });
    assert.equal(row.getAttribute("data-gtd-swipe-state"), "closed");
    assert.equal(content.style.transform, "translate3d(0px, 0px, 0px)");

    // Exit path 3: drag rightward then touchcancel
    act(() => {
      touchStart(row, [{ clientX: 20, clientY: 20 }]);
      touchMove(row, [{ clientX: 110, clientY: 20 }]);
      touchEnd(row, "touchcancel");
    });
    assert.equal(row.getAttribute("data-gtd-swipe-state"), "closed");
    assert.equal(content.style.transform, "translate3d(0px, 0px, 0px)");
  });

  it("blocks bb's target-level horizontal-dismiss handler when a rightward swipe reverses left (M1)", () => {
    const calls: string[] = [];
    const view = render(
      createElement(
        SwipeRowArea,
        { enabled: true },
        createElement(
          SwipeableThreadRow,
          { threadId: "t1", actions: sampleActions(calls) },
          createElement("a", { href: "#" }, "Thread one"),
        ),
      ),
    );
    const row = view.container.querySelector("[data-gtd-swipe-row='t1']") as HTMLElement;
    const anchor = row.querySelector("a")!;
    Object.defineProperty(row, "clientWidth", { value: 320, configurable: true });

    // Mirrors bb's useHorizontalDismissDrag: listens on e.target in bubble phase,
    // aborts if !dragging && event.defaultPrevented, otherwise tracks leftward drags.
    let drawerActive = false;
    let drawerDragging = false;
    let drawerAborted = false;
    let drawerStartX = 0;
    const onTargetStart = (e: Event) => {
      const te = e as TouchEvent;
      if (te.target instanceof Element && te.target.closest("[data-no-sidebar-swipe]")) return;
      drawerActive = true;
      drawerDragging = false;
      drawerAborted = false;
      drawerStartX = te.touches[0]!.clientX;
    };
    const onTargetMove = (e: Event) => {
      if (!drawerActive) return;
      const te = e as TouchEvent;
      if (!drawerDragging && te.defaultPrevented) {
        drawerActive = false;
        drawerAborted = true;
        return;
      }
      const dx = te.touches[0]!.clientX - drawerStartX;
      if (!drawerDragging && dx < -12) drawerDragging = true;
    };
    anchor.addEventListener("touchstart", onTargetStart);
    anchor.addEventListener("touchmove", onTargetMove);

    // 1. Start rightward on closed row, then reverse leftward past startX:
    // capture-phase preventDefault aborts bb's drawer handler on the claim frame.
    act(() => {
      touchStart(anchor, [{ clientX: 120, clientY: 20 }]);
      touchMove(anchor, [{ clientX: 180, clientY: 20 }]);
      touchMove(anchor, [{ clientX: 40, clientY: 20 }]);
      touchEnd(anchor);
    });
    assert.equal(drawerAborted, true);
    assert.equal(drawerDragging, false);
    assert.equal(row.getAttribute("data-gtd-swipe-state"), "closed");

    // 2. A swipe that starts as leftward still reaches bb's drawer handler untouched.
    act(() => {
      touchStart(anchor, [{ clientX: 200, clientY: 20 }]);
      touchMove(anchor, [{ clientX: 140, clientY: 20 }]);
      touchEnd(anchor);
    });
    assert.equal(drawerAborted, false);
    assert.equal(drawerDragging, true);
    assert.equal(row.getAttribute("data-gtd-swipe-state"), "closed");
  });
});
