import assert from "node:assert/strict";
import { afterEach, describe, it } from "bun:test";
import { createElement, useEffect, useLayoutEffect, useState } from "react";
import { installDom } from "@bb-plugins/testing";
import {
  beginSwipeDrag,
  computeSwipeBounds,
  endSwipeDrag,
  FULL_SWIPE_HYSTERESIS_PX,
  moveSwipeDrag,
  SWIPE_LOCK_DISTANCE_PX,
  SWIPE_TILE_WIDTH_PX,
} from "../lib/swipe-gesture.ts";

installDom();
const { installTestPluginRuntime } = await import("@get-bb/plugin-sdk/testing/app");
installTestPluginRuntime();
const { act, cleanup, fireEvent, render } = await import("@testing-library/react");
const { SwipeableThreadRow, SwipeRowArea, useCloseOpenSwipeRow } =
  await import("../components/inbox/swipe-row.tsx");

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

function touchStart(target: Element, touches: Array<{ clientX: number; clientY: number }>) {
  const event = new window.Event("touchstart", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "touches", { value: touches });
  target.dispatchEvent(event);
  return event;
}

function touchMove(target: Element, touches: Array<{ clientX: number; clientY: number }>) {
  const event = new window.Event("touchmove", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "touches", { value: touches });
  target.dispatchEvent(event);
  return event;
}

function touchEnd(target: Element, type: "touchend" | "touchcancel" = "touchend") {
  const event = new window.Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "touches", { value: [] });
  target.dispatchEvent(event);
  return event;
}

describe("swipe-gesture state machine (one-side rightward)", () => {
  const bounds = computeSwipeBounds({ rowWidth: 320, actionCount: 3 });

  it("stays pending below lock slop and locks vertical without calling getBounds", () => {
    let boundReads = 0;
    const getBounds = () => {
      boundReads += 1;
      return bounds;
    };
    const start = beginSwipeDrag(100, 100, 0, 0);

    const small = moveSwipeDrag(start, 105, 102, 16, getBounds);
    assert.equal(small.state.kind, "pending");
    assert.equal(small.crossedThreshold, false);

    const vertical = moveSwipeDrag(start, 102, 124, 32, getBounds);
    assert.equal(vertical.state.kind, "vertical");
    assert.equal(endSwipeDrag(vertical.state).kind, "none");

    const diagonal = moveSwipeDrag(start, 115, 115, 32, getBounds);
    assert.equal(diagonal.state.kind, "vertical");
    assert.equal(boundReads, 0);
  });

  it("rejects leftward drags on closed rows without calling getBounds so bb drawer receives them", () => {
    let boundReads = 0;
    const getBounds = () => {
      boundReads += 1;
      return bounds;
    };
    const start = beginSwipeDrag(200, 100, 0, 0);
    const left = moveSwipeDrag(start, 170, 100, 16, getBounds);
    assert.equal(left.state.kind, "rejected");
    assert.equal(left.crossedThreshold, false);
    assert.equal(endSwipeDrag(left.state).kind, "none");
    assert.equal(boundReads, 0);
  });

  it("measures bounds once at rightward lock and snaps open past half reveal", () => {
    let boundReads = 0;
    const getBounds = () => {
      boundReads += 1;
      return bounds;
    };
    let state = beginSwipeDrag(40, 100, 0, 0);
    const locked = moveSwipeDrag(state, 40 + SWIPE_LOCK_DISTANCE_PX + 2, 101, 16, getBounds);
    assert.equal(locked.state.kind, "horizontal");
    assert.equal(boundReads, 1);
    state = locked.state;

    // Drag rightward 120px (past 45% of 192px reveal, below full-swipe threshold)
    const half = moveSwipeDrag(state, 170, 101, 200, getBounds);
    assert.equal(half.state.kind, "horizontal");
    assert.equal(half.crossedThreshold, false);
    assert.equal(half.state.armed, false);
    assert.equal(boundReads, 1);

    assert.deepEqual(endSwipeDrag(half.state), {
      kind: "open",
      offset: 3 * SWIPE_TILE_WIDTH_PX,
    });
  });

  it("snaps closed on a short rightward drag below the open ratio", () => {
    let state = beginSwipeDrag(40, 100, 0, 0);
    state = moveSwipeDrag(state, 70, 100, 300, () => bounds).state;
    assert.deepEqual(endSwipeDrag(state), { kind: "close" });
  });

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

  it("supports 2-action Captain rows with Pin as primary", () => {
    const captainBounds = computeSwipeBounds({ rowWidth: 320, actionCount: 2 });
    assert.equal(captainBounds.revealWidth, 2 * SWIPE_TILE_WIDTH_PX);
    assert.ok(captainBounds.fullThreshold >= captainBounds.revealWidth + 36);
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

  it("never claims leftward drags on closed rows so bb's drawer handler receives them untouched", () => {
    const calls: string[] = [];
    const drawerMoves: Array<{ defaultPrevented: boolean; hasNoSwipeAttr: boolean }> = [];

    const view = render(
      createElement(
        "div",
        { "data-testid": "drawer-host" },
        createElement(
          SwipeRowArea,
          { enabled: true },
          createElement(
            SwipeableThreadRow,
            { threadId: "t1", actions: sampleActions(calls) },
            createElement("a", { href: "#" }, "Thread one"),
          ),
        ),
      ),
    );

    const drawerHost = view.getByTestId("drawer-host");
    drawerHost.addEventListener("touchmove", (event) => {
      const target = event.target as Element;
      drawerMoves.push({
        defaultPrevented: event.defaultPrevented,
        hasNoSwipeAttr: target.closest("[data-no-sidebar-swipe]") !== null,
      });
    });

    const row = view.container.querySelector("[data-gtd-swipe-row='t1']") as HTMLElement;
    assert.ok(row);
    // Closed row must NOT carry data-no-sidebar-swipe
    assert.equal(row.hasAttribute("data-no-sidebar-swipe"), false);
    Object.defineProperty(row, "clientWidth", { value: 320, configurable: true });

    let move1!: Event;
    let move2!: Event;
    act(() => {
      touchStart(row, [{ clientX: 280, clientY: 20 }]);
      move1 = touchMove(row, [{ clientX: 240, clientY: 20 }]);
      move2 = touchMove(row, [{ clientX: 160, clientY: 20 }]);
      touchEnd(row);
    });

    assert.equal(move1.defaultPrevented, false);
    assert.equal(move2.defaultPrevented, false);
    assert.equal(drawerMoves.length, 2);
    assert.deepEqual(drawerMoves, [
      { defaultPrevented: false, hasNoSwipeAttr: false },
      { defaultPrevented: false, hasNoSwipeAttr: false },
    ]);
    assert.equal(row.getAttribute("data-gtd-swipe-state"), "closed");
    assert.deepEqual(calls, []);
  });

  it("leaves vertical touchmoves untouched without defaultPrevented or clientWidth reads", () => {
    const calls: string[] = [];
    const view = render(
      createElement(
        SwipeRowArea,
        { enabled: true },
        createElement(
          SwipeableThreadRow,
          { threadId: "t1", actions: sampleActions(calls) },
          createElement("div", null, "Thread one"),
        ),
      ),
    );
    const row = view.container.querySelector("[data-gtd-swipe-row='t1']") as HTMLElement;
    let widthReads = 0;
    Object.defineProperty(row, "clientWidth", {
      configurable: true,
      get() {
        widthReads += 1;
        return 320;
      },
    });

    let move1!: Event;
    let move2!: Event;
    act(() => {
      touchStart(row, [{ clientX: 100, clientY: 40 }]);
      move1 = touchMove(row, [{ clientX: 102, clientY: 80 }]);
      move2 = touchMove(row, [{ clientX: 103, clientY: 160 }]);
      touchEnd(row);
    });

    assert.equal(move1.defaultPrevented, false);
    assert.equal(move2.defaultPrevented, false);
    assert.equal(widthReads, 0);
    assert.equal(row.getAttribute("data-gtd-swipe-state"), "closed");
  });

  it("opens all three actions on half rightward swipe and triggers primary Archive on full rightward swipe", () => {
    const posted = installFakeHapticBridge();
    const calls: string[] = [];

    const view = render(
      createElement(
        SwipeRowArea,
        { enabled: true },
        createElement(
          SwipeableThreadRow,
          { threadId: "t1", actions: sampleActions(calls) },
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
    Object.defineProperty(row, "clientWidth", { value: 320, configurable: true });

    // Half rightward swipe reveals Archive, Pin, Read
    let moveEvt!: Event;
    act(() => {
      touchStart(row, [{ clientX: 20, clientY: 20 }]);
      moveEvt = touchMove(row, [{ clientX: 160, clientY: 20 }]);
      touchEnd(row);
    });
    assert.equal(moveEvt.defaultPrevented, true);
    assert.equal(row.getAttribute("data-gtd-swipe-state"), "open");
    assert.equal(row.hasAttribute("data-no-sidebar-swipe"), true);
    assert.deepEqual(posted, []);

    // Trailing synthetic click synthesized right after touchend must be swallowed
    // without navigating OR closing the newly opened row.
    const anchor = row.querySelector("a")!;
    fireEvent.click(anchor);
    assert.equal(row.getAttribute("data-gtd-swipe-state"), "open");
    assert.deepEqual(calls, []);

    assert.ok(view.getByRole("button", { name: "Archive" }));
    assert.ok(view.getByRole("button", { name: "Mark read" }));
    const pinBtn = view.getByRole("button", { name: "Pin" });
    fireEvent.click(pinBtn);
    assert.deepEqual(calls, ["pin"]);
    assert.equal(row.getAttribute("data-gtd-swipe-state"), "closed");
    assert.equal(row.hasAttribute("data-no-sidebar-swipe"), false);

    // Full rightward swipe fires selection haptic once and runs primary (Archive)
    act(() => {
      touchStart(row, [{ clientX: 20, clientY: 20 }]);
      touchMove(row, [{ clientX: 120, clientY: 20 }]);
      touchMove(row, [{ clientX: 270, clientY: 20 }]);
      touchMove(row, [{ clientX: 295, clientY: 20 }]);
      touchEnd(row);
    });
    assert.deepEqual(posted, [{ type: "haptic", kind: "selection" }]);
    assert.deepEqual(calls, ["pin", "archive"]);
    assert.equal(row.getAttribute("data-gtd-swipe-state"), "closed");
  });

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
    assert.equal(content.style.transform, "translate3d(0px, 0, 0)");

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
    assert.equal(content.style.transform, "translate3d(0px, 0, 0)");

    // Exit path 3: drag rightward then touchcancel
    act(() => {
      touchStart(row, [{ clientX: 20, clientY: 20 }]);
      touchMove(row, [{ clientX: 110, clientY: 20 }]);
      touchEnd(row, "touchcancel");
    });
    assert.equal(row.getAttribute("data-gtd-swipe-state"), "closed");
    assert.equal(content.style.transform, "translate3d(0px, 0, 0)");
  });

  it("closes an open row and swallows taps anywhere outside its action tiles", () => {
    const calls: string[] = [];
    let externalClicks = 0;

    const view = render(
      createElement(
        "div",
        null,
        createElement(
          "button",
          {
            type: "button",
            onClick: () => {
              externalClicks += 1;
            },
          },
          "Other header",
        ),
        createElement(
          SwipeRowArea,
          { enabled: true },
          createElement(
            SwipeableThreadRow,
            { threadId: "t1", actions: sampleActions(calls) },
            createElement("div", null, "Thread one"),
          ),
        ),
      ),
    );

    const row = view.container.querySelector("[data-gtd-swipe-row='t1']") as HTMLElement;
    const header = view.getByRole("button", { name: "Other header" });
    Object.defineProperty(row, "clientWidth", { value: 320, configurable: true });

    // Open row A
    act(() => {
      touchStart(row, [{ clientX: 20, clientY: 20 }]);
      touchMove(row, [{ clientX: 160, clientY: 20 }]);
      touchEnd(row);
    });
    assert.equal(row.getAttribute("data-gtd-swipe-state"), "open");

    // Touch tap on external header closes row A and swallows the click
    act(() => {
      touchStart(header, [{ clientX: 50, clientY: 5 }]);
      touchEnd(header);
      fireEvent.click(header);
    });
    assert.equal(row.getAttribute("data-gtd-swipe-state"), "closed");
    assert.equal(externalClicks, 0);
  });

  it("never remounts children when disabled toggles (long-press / inline rename)", () => {
    let mounts = 0;
    function Child() {
      useEffect(() => {
        mounts += 1;
      }, []);
      return createElement("div", null, "Row body");
    }

    let setDisabled!: (v: boolean) => void;
    function Harness() {
      const [disabled, update] = useState(false);
      useLayoutEffect(() => {
        setDisabled = update;
      }, []);
      return createElement(
        SwipeRowArea,
        { enabled: true },
        createElement(
          SwipeableThreadRow,
          { threadId: "t1", disabled, actions: sampleActions([]) },
          createElement(Child),
        ),
      );
    }

    render(createElement(Harness));
    assert.equal(mounts, 1);

    act(() => setDisabled(true));
    act(() => setDisabled(false));
    act(() => setDisabled(true));
    act(() => setDisabled(false));
    assert.equal(mounts, 1);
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

  it("allows the very next row swipe after closing an open row by tapping outside SwipeRowArea (M2)", () => {
    const calls: string[] = [];
    const view = render(
      createElement(
        "div",
        null,
        createElement("header", { "data-testid": "bb-header" }, "bb header"),
        createElement(
          SwipeRowArea,
          { enabled: true },
          createElement(
            SwipeableThreadRow,
            { threadId: "t1", actions: sampleActions(calls) },
            createElement("div", null, "Thread one"),
          ),
        ),
      ),
    );
    const outside = view.getByTestId("bb-header");
    const row = view.container.querySelector("[data-gtd-swipe-row='t1']") as HTMLElement;
    Object.defineProperty(row, "clientWidth", { value: 320, configurable: true });

    // Open row
    act(() => {
      touchStart(row, [{ clientX: 20, clientY: 20 }]);
      touchMove(row, [{ clientX: 160, clientY: 20 }]);
      touchEnd(row);
    });
    assert.equal(row.getAttribute("data-gtd-swipe-state"), "open");

    // Tap completely outside SwipeRowArea (touchend never hits SwipeRowArea)
    act(() => {
      touchStart(outside, [{ clientX: 20, clientY: 5 }]);
      touchEnd(outside);
    });
    assert.equal(row.getAttribute("data-gtd-swipe-state"), "closed");

    // Immediately swipe the row again — must NOT be swallowed
    let secondMove!: Event;
    act(() => {
      touchStart(row, [{ clientX: 20, clientY: 20 }]);
      secondMove = touchMove(row, [{ clientX: 160, clientY: 20 }]);
      touchEnd(row);
    });
    assert.equal(secondMove.defaultPrevented, true);
    assert.equal(row.getAttribute("data-gtd-swipe-state"), "open");
  });

  it("detaches document capture listeners after closing a row by swipe or full swipe (L4)", async () => {
    const added: string[] = [];
    const removed: string[] = [];
    const origAdd = document.addEventListener.bind(document);
    const origRemove = document.removeEventListener.bind(document);
    document.addEventListener = ((
      type: string,
      listener: EventListenerOrEventListenerObject,
      opts?: unknown,
    ) => {
      if (type === "touchstart" || type === "click") added.push(type);
      return origAdd(type, listener, opts as AddEventListenerOptions);
    }) as typeof document.addEventListener;
    document.removeEventListener = ((
      type: string,
      listener: EventListenerOrEventListenerObject,
      opts?: unknown,
    ) => {
      if (type === "touchstart" || type === "click") removed.push(type);
      return origRemove(type, listener, opts as EventListenerOptions);
    }) as typeof document.removeEventListener;

    try {
      const calls: string[] = [];
      const view = render(
        createElement(
          SwipeRowArea,
          { enabled: true },
          createElement(
            SwipeableThreadRow,
            { threadId: "t1", actions: sampleActions(calls) },
            createElement("div", null, "Thread one"),
          ),
        ),
      );
      const row = view.container.querySelector("[data-gtd-swipe-row='t1']") as HTMLElement;
      Object.defineProperty(row, "clientWidth", { value: 320, configurable: true });

      // Open row -> attaches touchstart & click; swipe closed -> detaches both after suppress window
      act(() => {
        touchStart(row, [{ clientX: 20, clientY: 20 }]);
        touchMove(row, [{ clientX: 160, clientY: 20 }]);
        touchEnd(row);
      });
      assert.deepEqual(added, ["touchstart", "click"]);
      assert.deepEqual(removed, []);

      act(() => {
        touchStart(row, [{ clientX: 200, clientY: 20 }]);
        touchMove(row, [{ clientX: 30, clientY: 20 }]);
        touchEnd(row);
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 380));
      });
      assert.deepEqual(removed, ["touchstart", "click"]);

      // Full swipe -> detaches both after suppress window too
      added.length = 0;
      removed.length = 0;
      act(() => {
        touchStart(row, [{ clientX: 20, clientY: 20 }]);
        touchMove(row, [{ clientX: 280, clientY: 20 }]);
        touchEnd(row);
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 380));
      });
      assert.deepEqual(added, ["touchstart", "click"]);
      assert.deepEqual(removed, ["touchstart", "click"]);
    } finally {
      document.addEventListener = origAdd;
      document.removeEventListener = origRemove;
    }
  });

  it("hides partially uncovered tile labels mid-drag so labels never clip (L9)", async () => {
    const view = render(
      createElement(
        SwipeRowArea,
        { enabled: true },
        createElement(
          SwipeableThreadRow,
          { threadId: "t1", actions: sampleActions([]) },
          createElement("div", null, "Thread one"),
        ),
      ),
    );
    const row = view.container.querySelector("[data-gtd-swipe-row='t1']") as HTMLElement;
    Object.defineProperty(row, "clientWidth", { value: 320, configurable: true });

    // Drag 50px (40px net after 10px slop): Archive tile is < 52px uncovered -> hidden
    act(() => {
      touchStart(row, [{ clientX: 20, clientY: 20 }]);
      touchMove(row, [{ clientX: 70, clientY: 20 }]);
    });
    const inners = () =>
      [...row.querySelectorAll<HTMLElement>("[data-gtd-swipe-tile-inner]")].map((el) =>
        Number(el.style.opacity),
      );
    assert.deepEqual(inners(), [0, 0, 0]);

    // Drag to 100px net (clientX 130): Archive fully visible (1), Pin only 36px uncovered -> hidden (0)
    act(() => {
      touchMove(row, [{ clientX: 130, clientY: 20 }]);
    });
    assert.deepEqual(inners(), [1, 0, 0]);

    // Release at 160px: Read is still under the row as it slides open, so its
    // label waits; once the row has settled open at 192px all 3 labels show.
    act(() => {
      touchMove(row, [{ clientX: 190, clientY: 20 }]);
      touchEnd(row);
    });
    assert.deepEqual(inners(), [1, 1, 0]);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 300));
    });
    assert.deepEqual(inners(), [1, 1, 1]);
  });
});
