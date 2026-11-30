// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LongPressHint } from "./LongPressHint";

// jsdom has no PointerEvent, so fireEvent would drop pointerType and pointerId. Set it directly,
// not with vi.stubGlobal, so unstubAllGlobals after each test keeps it.
if (typeof window.PointerEvent !== "function") {
  class PointerEventPolyfill extends MouseEvent {
    readonly pointerId: number;
    readonly pointerType: string;
    readonly isPrimary: boolean;
    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 0;
      this.pointerType = init.pointerType ?? "";
      this.isPrimary = init.isPrimary ?? false;
    }
  }
  Reflect.set(window, "PointerEvent", PointerEventPolyfill);
}

/** bb's CompactLongPressMenu hold, which the drawer keeps to match the host. */
const LONG_PRESS_MS = 700;

/** A tablet-wide touch screen: coarse, but above the 767px compact breakpoint. */
function mockPointer(coarse: boolean) {
  vi.stubGlobal(
    "matchMedia",
    (query: string) =>
      ({
        matches: query === "(pointer: coarse)" ? coarse : false,
        media: query,
        addEventListener() {},
        removeEventListener() {},
        addListener() {},
        removeListener() {},
      }) as unknown as MediaQueryList,
  );
}

function mockBridge() {
  const posted: unknown[] = [];
  Reflect.set(window, "bb", {
    native: {
      bridgeVersion: 5,
      capabilities: ["haptic"],
      post: (message: unknown) => posted.push(message),
    },
  });
  return posted;
}

function touchDown(target: Element) {
  fireEvent.pointerDown(target, {
    pointerId: 1,
    pointerType: "touch",
    isPrimary: true,
    clientX: 100,
    clientY: 100,
  });
}

function touchUp(target: Element) {
  fireEvent.pointerUp(target, { pointerId: 1, pointerType: "touch", isPrimary: true });
}

function renderSaveDraft() {
  const onClick = vi.fn();
  const onSave = vi.fn();
  render(
    <LongPressHint
      label="Save draft"
      actions={[{ key: "save", label: "Save it", onSelect: onSave }]}
    >
      <button type="button" aria-label="Save draft" onClick={onClick}>
        icon
      </button>
    </LongPressHint>,
  );
  return { button: screen.getByRole("button", { name: "Save draft" }), onClick, onSave };
}

/** The drawer realizes its content a frame or two after it opens. */
function settle() {
  act(() => {
    vi.advanceTimersByTime(300);
  });
}

const drawerLabel = () => document.querySelector("[data-t3-long-press-label]");

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, "bb");
});

describe("LongPressHint", () => {
  it("opens bb's drawer with the label and actions on a touch hold, with a light haptic", () => {
    vi.useFakeTimers();
    mockPointer(true);
    const posted = mockBridge();
    const { button, onClick, onSave } = renderSaveDraft();

    touchDown(button);
    act(() => {
      vi.advanceTimersByTime(LONG_PRESS_MS - 1);
    });
    expect(drawerLabel()).toBeNull();
    expect(posted).toEqual([]);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    touchUp(button);
    // The click that ends the hold must not also run the control.
    fireEvent.click(button);
    settle();

    expect(onClick).not.toHaveBeenCalled();
    expect(drawerLabel()?.textContent).toBe("Save draft");
    // Drawer form even above the compact breakpoint, as on a tablet.
    const drawer = document.querySelector("[data-persistent-drawer-content]");
    expect(drawer?.getAttribute("data-state")).toBe("open");
    expect(posted).toEqual([{ type: "haptic", kind: "impact-light" }]);
    // A held finger must not start an iOS text selection on the target.
    expect(button.classList.contains("select-none")).toBe(true);

    fireEvent.click(screen.getByRole("menuitem", { name: "Save it" }));
    expect(onSave).toHaveBeenCalledOnce();
  });

  it("leaves a quick tap to the control", () => {
    vi.useFakeTimers();
    mockPointer(true);
    const posted = mockBridge();
    const { button, onClick } = renderSaveDraft();

    touchDown(button);
    act(() => {
      vi.advanceTimersByTime(120);
    });
    touchUp(button);
    fireEvent.click(button);
    act(() => {
      vi.advanceTimersByTime(LONG_PRESS_MS);
    });

    expect(onClick).toHaveBeenCalledOnce();
    expect(drawerLabel()).toBeNull();
    expect(posted).toEqual([]);
  });

  it("keeps a mouse right-click native on a fine pointer", () => {
    mockPointer(false);
    const { button } = renderSaveDraft();

    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    button.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(false);
    expect(drawerLabel()).toBeNull();
  });

  it("explains a disabled control held through its wrapper", () => {
    vi.useFakeTimers();
    mockPointer(true);
    render(
      <LongPressHint label="Wait for the upload to finish">
        <span data-testid="wrapper">
          <button type="button" disabled>
            Send
          </button>
        </span>
      </LongPressHint>,
    );
    const wrapper = screen.getByTestId("wrapper");

    touchDown(wrapper);
    act(() => {
      vi.advanceTimersByTime(LONG_PRESS_MS);
    });
    settle();

    expect(drawerLabel()?.textContent).toBe("Wait for the upload to finish");
  });

  it("shows an icon button's own action once when the tooltip names it", () => {
    vi.useFakeTimers();
    mockPointer(true);
    render(
      <LongPressHint
        label="Add to favorites"
        actions={[{ key: "star", label: "Add to favorites", onSelect: () => {} }]}
      >
        <button type="button">star</button>
      </LongPressHint>,
    );

    touchDown(screen.getByRole("button"));
    act(() => {
      vi.advanceTimersByTime(LONG_PRESS_MS);
    });
    settle();

    expect(drawerLabel()).toBeNull();
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "Add to favorites",
    ]);
  });

  it("does nothing while disabled", () => {
    vi.useFakeTimers();
    mockPointer(true);
    render(
      <LongPressHint label="Save draft" disabled>
        <button type="button">icon</button>
      </LongPressHint>,
    );

    touchDown(screen.getByRole("button"));
    act(() => {
      vi.advanceTimersByTime(LONG_PRESS_MS);
    });

    expect(drawerLabel()).toBeNull();
  });
});
