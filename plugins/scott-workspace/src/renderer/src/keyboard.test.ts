// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/keyboard.test.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { commands, ui, layer, hovered, setUI, settings, closeTop } = vi.hoisted(() => ({
  hovered: { current: [] as { dataset: Record<string, string> }[] },
  setUI: vi.fn(),
  closeTop: vi.fn(),
  settings: { openSettings: vi.fn(), toggleSidebar: vi.fn(), toggleFlight: vi.fn() },
  commands: Object.fromEntries(
    [
      "openAgents",
      "addToBlock",
      "boardStep",
      "copyId",
      "delSel",
      "extendPick",
      "goPage",
      "goToday",
      "moveSel",
      "openCmdk",
      "openFilters",
      "openQuick",
      "openSel",
      "pick",
      "pickAll",
      "pickSubtaskDate",
      "removeFromCalendar",
      "renameSel",
      "renameSubtask",
      "shiftView",
      "showKeys",
      "toggleDone",
      "toggleLayout",
      "togglePick",
      "setCalView",
      "undo",
    ].map((name) => [name, vi.fn()]),
  ),
  ui: {
    page: "cal",
    flight: false,
    layers: [],
    sel: null as null | { kind: string; id: string },
    picked: [] as string[],
    peek: null,
    editing: null,
  },
  layer: { current: null as { kind: string } | null },
}));

vi.mock("./actions", () => commands);
vi.mock("./store", () => ({
  getUI: () => ui,
  topLayer: () => layer.current,
  layerOpen: () => !!layer.current,
  closeTop,
  setUI,
  ...settings,
}));

import { installKeyboard } from "./keyboard";

const handlers = new Map<string, (event: unknown) => void>();
let cleanup: () => void;

function press(key: string, options: Record<string, unknown> = {}) {
  const event = {
    key,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    defaultPrevented: false,
    isComposing: false,
    // Workspace: keys count only when aimed at the page, so the target sits inside the page root.
    target: { closest: (selector: string) => (selector.includes("data-bb-plugin") ? {} : null) },
    preventDefault: vi.fn(),
    ...options,
  };
  handlers.get("keydown")!(event);
  return event;
}

beforeEach(() => {
  vi.clearAllMocks();
  ui.page = "cal";
  ui.flight = false;
  layer.current = null;
  ui.sel = null;
  hovered.current = [];
  vi.stubGlobal("document", {
    addEventListener: (type: string, fn: (event: unknown) => void) => handlers.set(type, fn),
    removeEventListener: (type: string) => handlers.delete(type),
    querySelectorAll: () => hovered.current,
  });
  cleanup = installKeyboard();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("activation keys", () => {
  // Workspace: a focused control, such as the header's New project, takes Enter and Space itself.
  const control = (clicked: boolean) => ({
    matches: (selector: string) => selector.includes("button"),
    closest: (selector: string) =>
      selector.includes("data-bb-plugin") || (clicked && selector === "[data-pointer]") ? {} : null,
  });

  it("lets a keyboard-focused control take Enter and Space", () => {
    ui.page = "tasks";
    for (const key of ["Enter", " "]) {
      const e = press(key, { target: control(false) });
      expect(e.preventDefault).not.toHaveBeenCalled();
    }
    expect(commands.openSel).not.toHaveBeenCalled();
  });

  // Each navigation command, run from a focused control: one that moves the selection takes focus off the control.
  const moves: [string, Record<string, unknown>, string, () => void][] = [
    ["J", { key: "j" }, "moveSel", () => (ui.sel = { kind: "task", id: "t1" })],
    ["Down", { key: "ArrowDown" }, "moveSel", () => (ui.sel = { kind: "task", id: "t1" })],
    [
      "Board Right",
      { key: "ArrowRight" },
      "boardStep",
      () => (ui.sel = { kind: "task", id: "t1" }),
    ],
    ["Shift+Down", { key: "ArrowDown", shiftKey: true }, "extendPick", () => (ui.picked = ["t1"])],
  ];
  for (const [name, options, command, moved] of moves) {
    it(`takes focus off the control when ${name} moves the selection`, () => {
      ui.page = "tasks";
      ui.picked = [];
      const target = { ...control(false), blur: vi.fn() };
      vi.mocked(commands[command]).mockImplementationOnce(() => {
        moved();
        return true;
      });
      press(options.key as string, { ...options, target });
      expect(commands[command]).toHaveBeenCalled();
      expect(target.blur).toHaveBeenCalled();
    });

    it(`leaves focus on the control when ${name} has nowhere to go`, () => {
      ui.page = "tasks";
      ui.picked = [];
      const target = { ...control(false), blur: vi.fn() };
      press(options.key as string, { ...options, target });
      expect(target.blur).not.toHaveBeenCalled();
    });
  }

  it("keeps Enter as the open key after a click", () => {
    ui.page = "tasks";
    press("Enter", { target: control(true) });
    expect(commands.openSel).toHaveBeenCalled();
  });
});

describe("hover targeting", () => {
  it("points single-key commands at the hovered task", () => {
    ui.page = "tasks";
    hovered.current = [{ dataset: { task: "t1" } }];
    press("s");
    expect(setUI).toHaveBeenCalledWith({ sel: { kind: "task", id: "t1" } });
    expect(commands.pick).toHaveBeenCalledWith("status");
  });

  it("keeps the current selection when nothing is hovered", () => {
    ui.sel = { kind: "task", id: "kept" };
    press("p");
    expect(setUI).not.toHaveBeenCalled();
    expect(commands.pick).toHaveBeenCalledWith("prio");
  });

  it("ignores hover for navigation keys", () => {
    hovered.current = [{ dataset: { task: "t1" } }];
    press("j");
    expect(setUI).not.toHaveBeenCalled();
  });
});
