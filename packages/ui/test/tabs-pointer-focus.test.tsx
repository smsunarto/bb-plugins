import { afterEach, describe, expect, test } from "bun:test";
import { installDom } from "@bb-plugins/testing";

installDom();
const { installTestPluginRuntime } = await import("@get-bb/plugin-sdk/testing/app");
installTestPluginRuntime();
const { act, cleanup, createEvent, fireEvent, render, screen } =
  await import("@testing-library/react");
const { Tabs, TabsList, TabsTrigger } = await import("../src/tabs");

afterEach(cleanup);

function renderTabs() {
  render(
    <Tabs defaultValue="rules">
      <TabsList>
        <TabsTrigger value="rules">Rules</TabsTrigger>
        <TabsTrigger value="folders">Folders</TabsTrigger>
      </TabsList>
    </Tabs>,
  );
  return screen.getByRole("tab", { name: "Folders" });
}

// jsdom's pointer events carry no button, modifier or pointerType, so set them on the event.
function pointer(
  tab: HTMLElement,
  type: "pointerDown" | "pointerUp" | "pointerCancel",
  init: { button?: number; ctrlKey?: boolean; pointerType?: string } = {},
) {
  const event = createEvent[type](tab);
  Object.defineProperties(event, {
    button: { value: init.button ?? 0 },
    ctrlKey: { value: init.ctrlKey ?? false },
    pointerType: { value: init.pointerType ?? "mouse" },
  });
  fireEvent(tab, event);
}

const focus = (tab: HTMLElement) => act(() => tab.focus());
const blur = (tab: HTMLElement) => act(() => tab.blur());
const marked = (tab: HTMLElement) => tab.hasAttribute("data-pointer-focus");

// Radix focuses a tab from script on mousedown, which Chrome counts as :focus-visible, so the
// keyboard ring showed on a click. The ring skips a tab that took focus from a primary press.
describe("tab trigger focus ring", () => {
  test("the ring classes skip a pointer-focused tab", () => {
    const classes = renderTabs().className.split(/\s+/);
    expect(classes.filter((name) => name.startsWith("focus-visible:ring"))).toEqual([]);
    expect(classes).toContain("focus-visible:not-data-[pointer-focus]:ring-2");
  });

  test("a primary mouse press that focuses the tab marks it until a key or blur", () => {
    const tab = renderTabs();
    pointer(tab, "pointerDown");
    focus(tab);
    pointer(tab, "pointerUp");
    expect(marked(tab)).toBe(true);
    fireEvent.keyDown(tab, { key: "ArrowRight" });
    expect(marked(tab)).toBe(false);

    pointer(tab, "pointerDown");
    focus(tab);
    blur(tab);
    expect(marked(tab)).toBe(false);
  });

  test("a touch tap marks the tab when its focus lands after the finger lifts", () => {
    const tab = renderTabs();
    pointer(tab, "pointerDown", { pointerType: "touch" });
    pointer(tab, "pointerUp", { pointerType: "touch" });
    focus(tab);
    expect(marked(tab)).toBe(true);
  });

  test("middle-click, Ctrl-click, a cancelled touch and an unfocusing mouse press leave keyboard focus its ring", () => {
    const tab = renderTabs();
    const keyboardFocusAfter = (press: () => void) => {
      press();
      // Focus that arrives later comes from the keyboard.
      focus(tab);
      const result = marked(tab);
      blur(tab);
      return result;
    };
    expect(keyboardFocusAfter(() => pointer(tab, "pointerDown", { button: 1 }))).toBe(false);
    expect(keyboardFocusAfter(() => pointer(tab, "pointerDown", { ctrlKey: true }))).toBe(false);
    expect(
      keyboardFocusAfter(() => {
        pointer(tab, "pointerDown", { pointerType: "touch" });
        pointer(tab, "pointerCancel", { pointerType: "touch" });
      }),
    ).toBe(false);
    expect(
      keyboardFocusAfter(() => {
        pointer(tab, "pointerDown");
        pointer(tab, "pointerUp");
      }),
    ).toBe(false);
  });
});
