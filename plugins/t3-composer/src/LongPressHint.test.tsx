// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DESKTOP_MEDIA, PHONE_MEDIA, TABLET_MEDIA, stubMatchMedia } from "../test-setup";
import { LongPressHint, TooltipHint } from "./LongPressHint";
import {
  LONG_PRESS_MS,
  drawerBackdrop,
  drawerHeader,
  drawerRows,
  openDrawer,
  touchHold,
  touchPress,
  touchTap,
} from "./test-touch";
import { TooltipProvider } from "@bb-plugins/ui/tooltip";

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

/** An option row that selects on click and Enter, as the model picker's does, around a star. */
function renderInsideRow() {
  const onRowSelect = vi.fn();
  const onFavorite = vi.fn();
  render(
    <div
      // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- mirrors ModelRow, whose <option> cannot hold a star.
      role="option"
      aria-label="Sonnet 5.5"
      aria-selected={false}
      tabIndex={-1}
      onClick={onRowSelect}
      onKeyDown={(event) => {
        if (event.key === "Enter") onRowSelect();
      }}
    >
      <LongPressHint
        label="Add to favorites"
        actions={[{ key: "favorite", label: "Add to favorites", onSelect: onFavorite }]}
      >
        {/* As ModelRow's star: out of the Tab order and the accessibility tree. */}
        <button type="button" tabIndex={-1} aria-hidden data-star="">
          star
        </button>
      </LongPressHint>
    </div>,
  );
  const star = document.querySelector<HTMLButtonElement>("[data-star]")!;
  return { star, onRowSelect, onFavorite };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, "bb");
});

describe("LongPressHint", () => {
  it("opens bb's drawer with the label and actions on a touch hold, with a light haptic", () => {
    vi.useFakeTimers();
    stubMatchMedia(TABLET_MEDIA);
    const posted = mockBridge();
    const { button, onClick, onSave } = renderSaveDraft();

    touchPress(button, LONG_PRESS_MS - 1);
    expect(openDrawer()).toBeNull();
    expect(posted).toEqual([]);

    touchHold(button);
    // The click that ends the hold must not also run the control.
    fireEvent.click(button);

    expect(onClick).not.toHaveBeenCalled();
    // Drawer form even above the compact breakpoint, as on a tablet.
    const drawer = openDrawer();
    expect(drawer).not.toBeNull();
    expect(drawerHeader(drawer!)?.textContent).toBe("Save draft");
    expect(posted).toEqual([{ type: "haptic", kind: "impact-light" }]);
    // A held finger must not start an iOS text selection on the target.
    expect(button.classList.contains("select-none")).toBe(true);
    // Rows reach 44px under the forced drawer, as bb's do on a phone.
    const [row] = drawerRows(drawer!);
    expect(row?.className).toContain("min-h-11");

    touchTap(row!);
    expect(onSave).toHaveBeenCalledOnce();
  });

  it("leaves a quick tap to the control", () => {
    vi.useFakeTimers();
    stubMatchMedia(PHONE_MEDIA);
    const posted = mockBridge();
    const { button, onClick } = renderSaveDraft();

    touchPress(button, 120);
    fireEvent.click(button);
    act(() => {
      vi.advanceTimersByTime(LONG_PRESS_MS);
    });

    expect(onClick).toHaveBeenCalledOnce();
    expect(openDrawer()).toBeNull();
    expect(posted).toEqual([]);
  });

  it("keeps a mouse right-click native on a fine pointer", () => {
    stubMatchMedia(DESKTOP_MEDIA);
    const { button } = renderSaveDraft();

    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    button.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(false);
    expect(openDrawer()).toBeNull();
  });

  it("explains a disabled Send held on the button itself", () => {
    vi.useFakeTimers();
    stubMatchMedia(PHONE_MEDIA);
    render(
      <TooltipProvider>
        <TooltipHint label="Wait for the upload to finish">
          <span>
            <button type="button" disabled>
              Send
            </button>
          </span>
        </TooltipHint>
      </TooltipProvider>,
    );

    touchHold(screen.getByRole("button", { name: "Send" }));

    const drawer = openDrawer();
    expect(drawer).not.toBeNull();
    expect(drawerHeader(drawer!)?.textContent).toBe("Wait for the upload to finish");
  });

  it("shows no header when the only action already names the control", () => {
    vi.useFakeTimers();
    stubMatchMedia(PHONE_MEDIA);
    render(
      <LongPressHint
        label="Save draft"
        header={false}
        actions={[{ key: "save", label: "Save draft", onSelect: () => {} }]}
      >
        <button type="button">icon</button>
      </LongPressHint>,
    );

    touchHold(screen.getByRole("button"));

    const drawer = openDrawer();
    expect(drawer).not.toBeNull();
    expect(drawerHeader(drawer!)).toBeNull();
    expect(drawerRows(drawer!).map((row) => row.textContent)).toEqual(["Save draft"]);
  });

  it("gives a disabled action its reason", () => {
    vi.useFakeTimers();
    stubMatchMedia(PHONE_MEDIA);
    const onSelect = vi.fn();
    render(
      <LongPressHint
        label="Daybreak"
        header={{ title: "Daybreak", description: "Plans before it edits." }}
        actions={[
          {
            key: "toggle",
            label: "Turn on Daybreak",
            disabled: true,
            reason: "Set by this model",
            onSelect,
          },
        ]}
      >
        <button type="button">row</button>
      </LongPressHint>,
    );

    touchHold(screen.getByRole("button"));

    const drawer = openDrawer()!;
    const header = drawerHeader(drawer)!;
    expect([...header.children].map((line) => line.textContent)).toEqual([
      "Daybreak",
      "Plans before it edits.",
    ]);
    // The name and description differ in weight, from shared tokens.
    expect(header.children[0]!.className).toContain("font-medium");
    expect(header.children[0]!.className).toContain("text-foreground");
    expect(header.children[1]!.className).toContain("font-normal");
    const [row] = drawerRows(drawer);
    expect(row?.textContent).toBe("Turn on DaybreakSet by this model");
    touchTap(row!);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("does nothing while disabled", () => {
    vi.useFakeTimers();
    stubMatchMedia(PHONE_MEDIA);
    render(
      <LongPressHint label="Save draft" disabled>
        <button type="button">icon</button>
      </LongPressHint>,
    );

    touchHold(screen.getByRole("button"));

    expect(openDrawer()).toBeNull();
  });

  it("returns focus to the editor when the action removes the control", () => {
    vi.useFakeTimers();
    stubMatchMedia(PHONE_MEDIA);
    function Removable() {
      const [shown, setShown] = useState(true);
      if (!shown) return null;
      return (
        <LongPressHint
          label="file.txt"
          actions={[{ key: "remove", label: "Remove", onSelect: () => setShown(false) }]}
        >
          <button type="button">tile</button>
        </LongPressHint>
      );
    }
    const editor = document.createElement("textarea");
    document.body.append(editor);
    render(<Removable />);
    editor.focus();

    touchHold(screen.getByRole("button", { name: "tile" }));
    touchTap(drawerRows(openDrawer()!)[0]!);
    act(() => {
      vi.advanceTimersByTime(50);
    });

    expect(screen.queryByRole("button", { name: "tile" })).toBeNull();
    expect(document.activeElement).toBe(editor);
    editor.remove();
  });
});

describe("LongPressHint inside a control that acts on click", () => {
  it("keeps a tap on the drawer's action from reaching the row", () => {
    vi.useFakeTimers();
    stubMatchMedia(PHONE_MEDIA);
    const { star, onRowSelect, onFavorite } = renderInsideRow();

    touchHold(star);
    touchTap(drawerRows(openDrawer()!)[0]!);

    expect(onFavorite).toHaveBeenCalledOnce();
    expect(onRowSelect).not.toHaveBeenCalled();
  });

  it("keeps a tap on the header or backdrop from reaching the row", () => {
    vi.useFakeTimers();
    stubMatchMedia(PHONE_MEDIA);
    const { star, onRowSelect, onFavorite } = renderInsideRow();

    touchHold(star);
    touchTap(drawerHeader(openDrawer()!)!);
    touchTap(drawerBackdrop()!);

    expect(onRowSelect).not.toHaveBeenCalled();
    expect(onFavorite).not.toHaveBeenCalled();
  });

  it("keeps Enter on the drawer's action from reaching the row", () => {
    vi.useFakeTimers();
    stubMatchMedia(PHONE_MEDIA);
    const { star, onRowSelect, onFavorite } = renderInsideRow();

    touchHold(star);
    const [row] = drawerRows(openDrawer()!);
    act(() => {
      fireEvent.keyDown(row!, { key: "Enter" });
      fireEvent.keyUp(row!, { key: "Enter" });
    });

    expect(onRowSelect).not.toHaveBeenCalled();
    expect(onFavorite).not.toHaveBeenCalled();
  });

  it("still lets Escape reach the document to close the drawer", () => {
    vi.useFakeTimers();
    stubMatchMedia(PHONE_MEDIA);
    const { star } = renderInsideRow();
    const seen: string[] = [];
    const onKey = (event: KeyboardEvent) => seen.push(event.key);
    document.addEventListener("keydown", onKey);

    touchHold(star);
    const [row] = drawerRows(openDrawer()!);
    act(() => {
      fireEvent.keyDown(row!, { key: "Tab" });
      fireEvent.keyDown(row!, { key: "Escape" });
    });
    act(() => {
      vi.advanceTimersByTime(400);
    });
    document.removeEventListener("keydown", onKey);

    expect(seen).toEqual(["Tab", "Escape"]);
    expect(openDrawer()).toBeNull();
  });
});
