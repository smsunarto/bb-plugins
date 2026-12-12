/**
 * Input-modality tracking (overlay-trigger.ts). bb 0.52+ shares one tracker per page under
 * Symbol.for("bb.overlay-trigger.input-modality"); without it, the kit falls back to its own
 * document listener pair, held only while a trigger that reads it is mounted.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { installDom } from "@bb-plugins/testing";

installDom();
const { installTestPluginRuntime } = await import("@get-bb/plugin-sdk/testing/app");
installTestPluginRuntime();

// Radix Menu adds its own keydown capture listener, so match the kit's handlers by name.
const KIT_HANDLERS = new Set(["markKeyboard", "markPointer"]);
const added = spyOn(document, "addEventListener");
const removed = spyOn(document, "removeEventListener");
const modalityCalls = (spy: typeof added | typeof removed) =>
  spy.mock.calls.filter(
    ([type, listener]) =>
      (type === "keydown" || type === "pointerdown") &&
      typeof listener === "function" &&
      KIT_HANDLERS.has(listener.name),
  );
const { Event, KeyboardEvent } = window;

const { isLastInputKeyboard } = await import("../src/overlay-trigger");
const { Tooltip, TooltipProvider, TooltipTrigger } = await import("../src/tooltip");
const { DropdownMenu, DropdownMenuTrigger } = await import("../src/dropdown-menu");
const { cleanup, render } = await import("@testing-library/react");

const SHARED = Symbol.for("bb.overlay-trigger.input-modality");
type SharedDocument = Document & { [SHARED]?: { lastInputWasKeyboard: boolean } };

function Trigger({ label }: { label: string }) {
  return (
    <Tooltip>
      <TooltipTrigger>{label}</TooltipTrigger>
    </Tooltip>
  );
}

afterEach(() => {
  cleanup();
  delete (document as SharedDocument)[SHARED];
  added.mockClear();
  removed.mockClear();
});

describe("input modality tracking without bb's shared tracker", () => {
  test("importing the kit adds no document listeners", () => {
    const anyModalityListener = added.mock.calls.filter(
      ([type]) => type === "keydown" || type === "pointerdown",
    );
    expect(anyModalityListener).toEqual([]);
  });

  test("mounted triggers share one capture pair, removed when the last unmounts", () => {
    const first = render(
      <TooltipProvider>
        <Trigger label="one" />
      </TooltipProvider>,
    );
    const second = render(
      <TooltipProvider>
        <Trigger label="two" />
      </TooltipProvider>,
    );

    const installs = modalityCalls(added);
    expect(installs.map(([type]) => type).sort()).toEqual(["keydown", "pointerdown"]);
    expect(installs.every(([, , options]) => (options as AddEventListenerOptions).capture)).toBe(
      true,
    );

    document.dispatchEvent(new KeyboardEvent("keydown"));
    expect(isLastInputKeyboard()).toBe(true);
    document.dispatchEvent(new Event("pointerdown"));
    expect(isLastInputKeyboard()).toBe(false);

    first.unmount();
    expect(modalityCalls(removed)).toEqual([]);

    document.dispatchEvent(new KeyboardEvent("keydown"));
    second.unmount();
    const removals = modalityCalls(removed);
    expect(removals.map(([type]) => type).sort()).toEqual(["keydown", "pointerdown"]);
    for (const [type, listener] of installs) {
      expect(removals.some(([t, l]) => t === type && l === listener)).toBe(true);
    }

    // Released: no stale keyboard reading, and later input is no longer observed.
    expect(isLastInputKeyboard()).toBe(false);
    document.dispatchEvent(new KeyboardEvent("keydown"));
    expect(isLastInputKeyboard()).toBe(false);
  });

  test("menu, select and popover roots hold the pair while mounted", () => {
    const menu = render(
      <DropdownMenu>
        <DropdownMenuTrigger>Open</DropdownMenuTrigger>
      </DropdownMenu>,
    );
    expect(modalityCalls(added)).toHaveLength(2);
    menu.unmount();
    expect(modalityCalls(removed)).toHaveLength(2);
  });
});

describe("input modality tracking with bb's shared tracker", () => {
  test("reads bb's tracker and adds no listeners", () => {
    const shared = { lastInputWasKeyboard: true };
    (document as SharedDocument)[SHARED] = shared;

    const view = render(
      <TooltipProvider>
        <Trigger label="shared" />
      </TooltipProvider>,
    );
    expect(modalityCalls(added)).toEqual([]);
    expect(isLastInputKeyboard()).toBe(true);
    shared.lastInputWasKeyboard = false;
    expect(isLastInputKeyboard()).toBe(false);

    view.unmount();
    expect(modalityCalls(removed)).toEqual([]);
  });
});
