import { spawnSync } from "node:child_process";
/**
 * Input-modality tracking (overlay-trigger.ts). bb 0.52+ shares one tracker per page under
 * Symbol.for("bb.overlay-trigger.input-modality"); without it, the kit falls back to its own
 * document listener pair, held only while a trigger that reads it is mounted.
 */
import { afterAll, afterEach, describe, expect, test, vi } from "vite-plus/test";
import { installDom } from "@bb-plugins/testing";

installDom();
const { installTestPluginRuntime } = await import("@get-bb/plugin-sdk/testing/app");
installTestPluginRuntime();

type ListenerCall = [type: string, listener: unknown, options?: unknown];
const added = vi.spyOn(document, "addEventListener");
const removed = vi.spyOn(document, "removeEventListener");
const isCapture = (options: unknown) =>
  typeof options === "boolean" ? options : Boolean((options as AddEventListenerOptions)?.capture);
/** Document keydown/pointerdown capture registrations, optionally only the given callbacks. */
const modalityCalls = (spy: typeof added | typeof removed, only?: ReadonlySet<unknown>) =>
  (spy.mock.calls as ListenerCall[]).filter(
    ([type, listener, options]) =>
      (type === "keydown" || type === "pointerdown") &&
      isCapture(options) &&
      (only === undefined || only.has(listener)),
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

/** Mounts and unmounts one trigger, returning the kit's fallback callbacks by identity. */
function kitListeners(): ReadonlySet<unknown> {
  const view = render(
    <TooltipProvider>
      <Trigger label="probe" />
    </TooltipProvider>,
  );
  const listeners = new Set(modalityCalls(added).map(([, listener]) => listener));
  view.unmount();
  added.mockClear();
  removed.mockClear();
  return listeners;
}

// The DOM is shared by every file in the run; a later file's spy on these would reuse this mock.
afterAll(() => {
  added.mockRestore();
  removed.mockRestore();
});

afterEach(() => {
  cleanup();
  delete (document as SharedDocument)[SHARED];
  added.mockClear();
  removed.mockClear();
});

describe("input modality tracking without bb's shared tracker", () => {
  test("importing the kit adds no document listeners", () => {
    // A fresh process, so no earlier import of overlay-trigger can hide import-time listeners.
    const fixture = new URL("./fixtures/overlay-trigger-cold-import.ts", import.meta.url).pathname;
    const run = spawnSync("bun", [fixture]);
    expect(run.stderr.toString()).not.toContain("error:");
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout.toString())).toEqual([]);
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

    // Released: the last reading stays, and later input is no longer observed.
    expect(isLastInputKeyboard()).toBe(true);
    document.dispatchEvent(new Event("pointerdown"));
    expect(isLastInputKeyboard()).toBe(true);
  });

  test("a trigger replaced in the same commit keeps the keyboard reading", () => {
    const view = render(
      <TooltipProvider>
        <Trigger key="a" label="a" />
      </TooltipProvider>,
    );
    document.dispatchEvent(new Event("pointerdown"));
    document.dispatchEvent(new KeyboardEvent("keydown"));
    view.rerender(
      <TooltipProvider>
        <Trigger key="b" label="b" />
      </TooltipProvider>,
    );
    expect(modalityCalls(removed)).toHaveLength(2);
    expect(modalityCalls(added)).toHaveLength(4);
    expect(isLastInputKeyboard()).toBe(true);
  });

  test("menu, select and popover roots hold the pair while mounted", () => {
    // Radix Menu adds its own keydown capture listener, so match the kit's callbacks by identity.
    const kit = kitListeners();
    expect(kit.size).toBe(2);
    const menu = render(
      <DropdownMenu>
        <DropdownMenuTrigger>Open</DropdownMenuTrigger>
      </DropdownMenu>,
    );
    expect(modalityCalls(added, kit)).toHaveLength(2);
    menu.unmount();
    expect(modalityCalls(removed, kit)).toHaveLength(2);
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
