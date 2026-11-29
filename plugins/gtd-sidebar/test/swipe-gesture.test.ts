import assert from "node:assert/strict";
import { afterEach, describe, it } from "bun:test";
import { createElement } from "react";
import { installDom } from "@bb-plugins/testing";
import {
  beginSwipeDrag,
  computeSwipeBounds,
  endSwipeDrag,
  FULL_SWIPE_HYSTERESIS_PX,
  LEADING_ACTION_WIDTH_PX,
  moveSwipeDrag,
  SWIPE_LOCK_DISTANCE_PX,
  TRAILING_ACTION_WIDTH_PX,
} from "../lib/swipe-gesture.ts";

installDom();
const { act, cleanup, fireEvent, render } = await import("@testing-library/react");
const { SwipeableThreadRow, SwipeRowArea } = await import("../components/inbox/swipe-row.tsx");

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

function touchMove(target: Element, clientX: number, clientY: number) {
  const event = new window.Event("touchmove", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "touches", {
    value: [{ clientX, clientY }],
  });
  target.dispatchEvent(event);
  return event;
}

function touchStart(target: Element, clientX: number, clientY: number) {
  const event = new window.Event("touchstart", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "touches", {
    value: [{ clientX, clientY }],
  });
  target.dispatchEvent(event);
  return event;
}

function touchEnd(target: Element) {
  const event = new window.Event("touchend", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "touches", { value: [] });
  target.dispatchEvent(event);
  return event;
}

describe("swipe-gesture state machine", () => {
  const bounds = computeSwipeBounds({ rowWidth: 374, leadingCount: 1, trailingCount: 2 });

  it("stays pending below the lock distance and locks vertical on vertical or steep diagonal drags", () => {
    const start = beginSwipeDrag(100, 100, 0, 0);

    // Below lock slop
    const small = moveSwipeDrag(start, 105, 102, 16, bounds);
    assert.equal(small.state.kind, "pending");
    assert.equal(small.crossedThreshold, false);

    // Pure vertical drag
    const vertical = moveSwipeDrag(start, 102, 124, 32, bounds);
    assert.equal(vertical.state.kind, "vertical");
    assert.equal(endSwipeDrag(vertical.state, bounds).kind, "none");

    // 45-degree diagonal still yields to vertical scroll
    const diagonal = moveSwipeDrag(start, 115, 115, 32, bounds);
    assert.equal(diagonal.state.kind, "vertical");
  });

  it("locks horizontal when horizontal motion dominates and snaps open past half reveal", () => {
    let state = beginSwipeDrag(200, 100, 0, 0);
    const locked = moveSwipeDrag(state, 200 - SWIPE_LOCK_DISTANCE_PX - 2, 101, 16, bounds);
    assert.equal(locked.state.kind, "horizontal");
    state = locked.state;

    // Drag trailing 90px (past 45% of 144px reveal, below 194px full-swipe threshold)
    const half = moveSwipeDrag(state, 100, 101, 200, bounds);
    assert.equal(half.state.kind, "horizontal");
    assert.equal(half.crossedThreshold, false);
    assert.equal(half.state.armedSide, null);

    const release = endSwipeDrag(half.state, bounds);
    assert.deepEqual(release, {
      kind: "open",
      side: "trailing",
      offset: -(2 * TRAILING_ACTION_WIDTH_PX),
    });
  });

  it("snaps closed on a tiny drag that does not reach the open ratio", () => {
    let state = beginSwipeDrag(100, 100, 0, 0);
    state = moveSwipeDrag(state, 120, 100, 300, bounds).state;
    assert.deepEqual(endSwipeDrag(state, bounds), { kind: "close" });
  });

  it("signals threshold crossing once with release hysteresis and triggers on full swipe", () => {
    let state = beginSwipeDrag(300, 100, 0, 0);
    state = moveSwipeDrag(state, 280, 100, 16, bounds).state;

    // Cross the trailing full-swipe threshold
    const cross = moveSwipeDrag(
      state,
      300 - SWIPE_LOCK_DISTANCE_PX - bounds.trailingThreshold - 4,
      100,
      32,
      bounds,
    );
    assert.equal(cross.crossedThreshold, true);
    assert.equal(cross.state.kind, "horizontal");
    assert.equal(cross.state.armedSide, "trailing");

    // Dragging further stays armed without re-signalling
    const further = moveSwipeDrag(
      cross.state,
      300 - SWIPE_LOCK_DISTANCE_PX - bounds.trailingThreshold - 30,
      100,
      48,
      bounds,
    );
    assert.equal(further.crossedThreshold, false);
    assert.equal(further.state.kind, "horizontal");
    assert.equal(further.state.armedSide, "trailing");

    // Small pull-back inside hysteresis stays armed and does not re-buzz
    const jitter = moveSwipeDrag(
      further.state,
      300 - SWIPE_LOCK_DISTANCE_PX - (bounds.trailingThreshold - FULL_SWIPE_HYSTERESIS_PX + 2),
      100,
      64,
      bounds,
    );
    assert.equal(jitter.crossedThreshold, false);
    assert.equal(jitter.state.kind, "horizontal");
    assert.equal(jitter.state.armedSide, "trailing");

    assert.deepEqual(endSwipeDrag(jitter.state, bounds), { kind: "trigger", side: "trailing" });
    // Cancelled swipe never triggers even when armed
    assert.deepEqual(endSwipeDrag(jitter.state, bounds, true), { kind: "close" });
  });

  it("supports leading swipe for read/unread and single-action trailing swipe for Captains", () => {
    const captainBounds = computeSwipeBounds({ rowWidth: 374, leadingCount: 1, trailingCount: 1 });
    assert.equal(captainBounds.leadingReveal, LEADING_ACTION_WIDTH_PX);
    assert.equal(captainBounds.trailingReveal, TRAILING_ACTION_WIDTH_PX);

    let state = beginSwipeDrag(20, 100, 0, 0);
    const cross = moveSwipeDrag(
      state,
      20 + SWIPE_LOCK_DISTANCE_PX + captainBounds.leadingThreshold + 6,
      100,
      50,
      captainBounds,
    );
    assert.equal(cross.crossedThreshold, true);
    assert.deepEqual(endSwipeDrag(cross.state, captainBounds), {
      kind: "trigger",
      side: "leading",
    });
  });
});

describe("SwipeableThreadRow component", () => {
  it("reveals actions on half-swipe, fires selection haptic once on full swipe, and ignores fine pointers", () => {
    const posted = installFakeHapticBridge();
    const calls: string[] = [];

    const view = render(
      createElement(
        SwipeRowArea,
        null,
        createElement(
          SwipeableThreadRow,
          {
            threadId: "t1",
            enabled: true,
            leadingAction: {
              id: "read",
              label: "Read",
              ariaLabel: "Mark read",
              icon: "MailOpen",
              tone: "primary",
              onAction: () => calls.push("read"),
            },
            trailingActions: [
              {
                id: "pin",
                label: "Pin",
                ariaLabel: "Pin",
                icon: "Pin",
                tone: "primary",
                onAction: () => calls.push("pin"),
              },
              {
                id: "archive",
                label: "Archive",
                ariaLabel: "Archive",
                icon: "Archive",
                tone: "destructive",
                onAction: () => calls.push("archive"),
              },
            ],
          },
          createElement(
            "a",
            {
              href: "#",
              onClick: (e: Event) => {
                e.preventDefault();
                calls.push("open");
              },
            },
            "Thread one",
          ),
        ),
      ),
    );

    const row = view.container.querySelector("[data-gtd-swipe-row='t1']") as HTMLElement;
    assert.ok(row);
    assert.equal(row.hasAttribute("data-no-sidebar-swipe"), true);
    Object.defineProperty(row, "clientWidth", { value: 374, configurable: true });

    // Fine pointer drag does nothing
    fireEvent.mouseDown(row, { clientX: 300, clientY: 20 });
    fireEvent.mouseMove(row, { clientX: 100, clientY: 20 });
    fireEvent.mouseUp(row);
    assert.equal(row.getAttribute("data-gtd-swipe-state"), "closed");
    assert.deepEqual(calls, []);

    // Half-swipe trailing reveals Pin and Archive buttons
    let moveEvt!: Event;
    act(() => {
      touchStart(row, 300, 20);
      moveEvt = touchMove(row, 180, 20);
      touchEnd(row);
    });
    assert.equal(moveEvt.defaultPrevented, true);
    assert.equal(row.getAttribute("data-gtd-swipe-state"), "open-trailing");
    assert.deepEqual(posted, []);

    const pinButton = view.getByRole("button", { name: "Pin" });
    assert.ok(view.getByRole("button", { name: "Archive" }));
    fireEvent.click(pinButton);
    assert.deepEqual(calls, ["pin"]);

    // Full swipe trailing fires selection haptic once and runs primary action (Archive)
    act(() => {
      touchStart(row, 320, 20);
      touchMove(row, 260, 20);
      touchMove(row, 90, 20);
      touchMove(row, 60, 20);
      touchEnd(row);
    });
    assert.deepEqual(posted, [{ type: "haptic", kind: "selection" }]);
    assert.deepEqual(calls, ["pin", "archive"]);
  });

  it("renders children directly without data-no-sidebar-swipe when disabled (desktop)", () => {
    const view = render(
      createElement(
        SwipeRowArea,
        null,
        createElement(
          SwipeableThreadRow,
          {
            threadId: "t1",
            enabled: false,
            leadingAction: null,
            trailingActions: [],
          },
          createElement("div", { "data-testid": "inner" }, "Desktop row"),
        ),
      ),
    );
    assert.equal(view.container.querySelector("[data-gtd-swipe-row]"), null);
    assert.equal(view.container.querySelector("[data-no-sidebar-swipe]"), null);
    assert.ok(view.getByTestId("inner"));
  });
});
