import "./helpers/dom.ts";
import "./helpers/bb-keybindings.ts";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import type { PluginContentScriptContext } from "@get-bb/plugin-sdk/app";
import { mountLinkHints, setBbNavigation } from "../src/app/link-hints.ts";
import { setProviderShortcuts } from "../src/app/provider-shortcuts.ts";

function contextWith(signal: AbortSignal): PluginContentScriptContext {
  return { pluginId: "vimium", generation: 1, signal };
}

/** jsdom brand-checks listener options, so signals must come from its own realm. */
function newController(): AbortController {
  return new window.AbortController();
}

function giveRect(element: Element, left: number, top: number): void {
  Object.defineProperty(element, "getBoundingClientRect", {
    configurable: true,
    value: () => ({
      x: left,
      y: top,
      left,
      top,
      width: 60,
      height: 20,
      right: left + 60,
      bottom: top + 20,
      toJSON: () => ({}),
    }),
  });
}

function pressKey(
  key: string,
  target: EventTarget = window,
  init: Omit<KeyboardEventInit, "key"> = {},
): boolean {
  return target.dispatchEvent(
    new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }),
  );
}

test("Escape then A activates Agentation from the composer without consuming normal typing", () => {
  document.body.innerHTML =
    "<div data-app-composer><textarea></textarea></div>" +
    '<div data-footer-item="plugin:agentation/toggle-toolbar"><button data-sidebar="menu-button" aria-label="Annotate bb UI">Annotate bb UI</button></div>';
  const button = document.querySelector("button")!;
  const editor = document.querySelector("textarea")!;
  giveRect(button, 100, 100);
  let activations = 0;
  button.addEventListener("click", () => activations++);
  const controller = newController();
  const dispose = mountLinkHints(contextWith(controller.signal));
  try {
    expect(pressKey("a", editor)).toBe(true);
    expect(activations).toBe(0);
    pressKey("Escape", editor);
    expect(pressKey("a", editor)).toBe(false);
    expect(activations).toBe(1);
    expect(pressKey("a", editor, { repeat: true })).toBe(false);
    expect(activations).toBe(1);
    // Escape can dismiss an Agentation submenu while leaving feedback active.
    // The open sequence must then leave it active rather than click its toggle.
    const host = document.createElement("agentation-toolbar");
    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = "<div data-agentation-toolbar></div>";
    document.body.append(host);
    pressKey("Escape", editor);
    expect(pressKey("a", editor)).toBe(false);
    expect(activations).toBe(1);
    host.remove();
    pressKey("Escape", editor);
    pressKey("x", editor);
    expect(pressKey("a", editor)).toBe(true);
    expect(activations).toBe(1);
    button.remove();
    pressKey("Escape", editor);
    expect(pressKey("a", editor)).toBe(true);
  } finally {
    void dispose();
    controller.abort();
    document.body.innerHTML = "";
  }
});

test("an open modal dialog keeps Escape and the next letter: no sequence fires behind it", () => {
  document.body.innerHTML =
    "<div data-app-composer><textarea></textarea></div>" +
    '<div data-footer-item="plugin:agentation/toggle-toolbar"><button data-sidebar="menu-button" aria-label="Annotate bb UI">Annotate bb UI</button></div>' +
    // bb keeps closed panels mounted as inert modals below 768px; they must not count.
    '<div role="dialog" aria-modal="true" inert data-state="closed"><button>Sidebar</button></div>' +
    '<div id="editor" role="dialog" aria-modal="true" tabindex="-1"><button id="inside">Tool</button>' +
    '<div data-app-composer><textarea id="modal-composer"></textarea></div></div>';
  const button = document.querySelector<HTMLButtonElement>(
    '[data-footer-item="plugin:agentation/toggle-toolbar"] button',
  )!;
  const dialog = document.getElementById("editor")!;
  const editor = document.querySelector("textarea")!;
  giveRect(button, 100, 100);
  let activations = 0;
  button.addEventListener("click", () => activations++);
  const shortcuts: string[] = [];
  setProviderShortcuts((action) => (shortcuts.push(action), true));
  const controller = newController();
  const dispose = mountLinkHints(contextWith(controller.signal));
  try {
    // Focus in the dialog, as a focus trap keeps it, fallen to <body>, or in the composer behind.
    for (const target of [dialog, document.getElementById("inside")!, document.body, editor]) {
      pressKey("Escape", target);
      pressKey("a", target);
      pressKey("Escape", target);
      pressKey("m", target);
      expect(activations).toBe(0);
      expect(shortcuts).toEqual([]);
    }
    // A composer inside the dialog (source-control's Fix dialog) still takes the sequence, but
    // m, r and ; change the page's composer behind the dialog, so they wait for it to close.
    const modalComposer = document.getElementById("modal-composer")!;
    pressKey("Escape", modalComposer);
    expect(pressKey("a", modalComposer)).toBe(false);
    expect(activations).toBe(1);
    for (const key of ["m", "r", ";"]) {
      pressKey("Escape", modalComposer);
      expect(pressKey(key, modalComposer)).toBe(true);
    }
    expect(shortcuts).toEqual([]);
    // Once the dialog closes, the sequences work again.
    dialog.remove();
    pressKey("Escape", editor);
    expect(pressKey("a", editor)).toBe(false);
    expect(activations).toBe(2);
    pressKey("Escape", editor);
    expect(pressKey("m", editor)).toBe(false);
    expect(shortcuts).toEqual(["provider"]);
  } finally {
    setProviderShortcuts(null);
    void dispose();
    controller.abort();
    document.body.innerHTML = "";
  }
});

interface ScrollFixture {
  readonly area: HTMLElement;
  readonly scrolls: Array<{ top: number; behavior: ScrollBehavior | undefined }>;
}

/** A conversation scroller. jsdom neither lays out nor scrolls, so both are stubbed. */
function installScroller(): ScrollFixture {
  document.body.innerHTML =
    '<div id="area" style="overflow-y: auto"><div data-timeline-row-list="top-level"><button>In</button></div></div>' +
    '<textarea id="editor"></textarea>';
  const area = document.getElementById("area") as HTMLElement;
  const fixture: ScrollFixture = { area, scrolls: [] };
  Object.defineProperty(area, "scrollTop", { configurable: true, writable: true, value: 0 });
  Object.defineProperty(area, "scrollHeight", { configurable: true, value: 1000 });
  Object.defineProperty(area, "clientHeight", { configurable: true, value: 400 });
  Object.defineProperty(area, "scrollBy", {
    configurable: true,
    value: (options: ScrollToOptions) => {
      const top = options.top ?? 0;
      fixture.scrolls.push({ top, behavior: options.behavior });
      area.scrollTop = Math.max(0, Math.min(area.scrollTop + top, 600));
    },
  });
  return fixture;
}

/**
 * The scroll animator runs on animation frames, so tests drive them by hand.
 * Each run() advances one frame of 16ms.
 */
function installFrames(): { run: (frames: number) => void; restore: () => void } {
  const original = window.requestAnimationFrame;
  let pending: Array<(timestamp: number) => void> = [];
  let now = 0;
  Object.defineProperty(window, "requestAnimationFrame", {
    configurable: true,
    writable: true,
    value: (callback: (timestamp: number) => void) => {
      pending.push(callback);
      return pending.length;
    },
  });
  return {
    run(frames: number) {
      for (let index = 0; index < frames; index += 1) {
        const due = pending;
        pending = [];
        now += 16;
        for (const callback of due) callback(now);
      }
    },
    restore() {
      Object.defineProperty(window, "requestAnimationFrame", {
        configurable: true,
        writable: true,
        value: original,
      });
    },
  };
}

/** A press and its release, the pair the scroll animator tracks. */
function tapKey(
  key: string,
  code: string,
  target: EventTarget = window,
  init: Omit<KeyboardEventInit, "key"> = {},
): boolean {
  const accepted = pressKey(key, target, { code, ...init });
  target.dispatchEvent(new KeyboardEvent("keyup", { key, code, bubbles: true }));
  return accepted;
}

function markers(): string[] {
  return [...document.querySelectorAll(".vimium-hint-marker")].map(
    (marker) => marker.textContent ?? "",
  );
}

// The hint code polls on chained 60-80 ms timers. Every test runs on fake
// timers, so those windows pass instantly and never drift under load.
// setImmediate stays real, so it lets promise continuations run between steps.
async function wait(ms: number): Promise<void> {
  for (let elapsed = 0; elapsed < ms; elapsed += 10) {
    vi.advanceTimersByTime(Math.min(10, ms - elapsed));
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** Retry an assertion until it holds, advancing the fake clock between tries. */
async function eventually(assertion: () => void, timeoutMs = 2000): Promise<void> {
  for (let elapsed = 0; ; elapsed += 20) {
    try {
      assertion();
      return;
    } catch (error) {
      if (elapsed >= timeoutMs) throw error;
      await wait(20);
    }
  }
}

/**
 * A dropdown trigger that appends a two-item menu on click, like a Radix
 * portal; picking an item records it and, unless the popup is persistent
 * like bb's model dialog, closes the menu.
 */
function installMenuTrigger(
  trigger: HTMLElement,
  picked: string[],
  options: { closeOnPick?: boolean; names?: readonly string[]; search?: string } = {},
): void {
  const closeOnPick = options.closeOnPick ?? true;
  const names = options.names ?? ["Sol", "Luna"];
  trigger.addEventListener("click", () => {
    const menu = document.createElement("div");
    menu.id = "trigger-menu";
    menu.setAttribute("role", "menu");
    if (options.search) {
      const input = document.createElement("input");
      input.setAttribute("aria-label", options.search);
      menu.appendChild(input);
    }
    for (const name of names) {
      const item = document.createElement("div");
      item.setAttribute("role", "menuitem");
      item.textContent = name;
      item.addEventListener("click", () => {
        picked.push(name);
        if (closeOnPick) menu.remove();
      });
      menu.appendChild(item);
    }
    document.body.appendChild(menu);
    for (const [index, item] of [...menu.children].entries()) {
      giveRect(item, 10, 40 + index * 30);
    }
    trigger.setAttribute("aria-controls", "trigger-menu");
  });
}

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
});

afterEach(() => {
  vi.useRealTimers();
  setBbNavigation(null);
  document.body.innerHTML = "";
});

// The suite is several same-titled blocks, so full test names read "mountLinkHints <test>".
// Entry, typing, and pinned labels.
describe("mountLinkHints", () => {
  test("hints skip excluded controls before layout and reuse the visible rect for placement", () => {
    document.body.innerHTML =
      "<div data-timeline-row-list><button>Timeline</button></div>" +
      '<div aria-hidden="true"><button>Hidden</button></div>' +
      '<div inert><button aria-label="Settings">Settings</button></div>' +
      '<button disabled></button><button aria-disabled="true"></button><div tabindex="-1"></div>' +
      '<div data-app-composer-role="primary"><div data-follow-up-composer-footer><div><button>Locked</button></div></div>' +
      '<button aria-label="Scroll to latest event"></button><button id="stop" aria-label="Stop run" tabindex="-1"></button></div>';
    const stop = document.getElementById("stop")!;
    const settings = document.querySelector('button[aria-label="Settings"]')!;
    const measured: Element[] = [];
    for (const target of document.querySelectorAll("button, [tabindex]")) {
      target.getBoundingClientRect = () => {
        measured.push(target);
        return new DOMRect(23, 45, 60, 20);
      };
    }
    const controller = newController();
    mountLinkHints(contextWith(controller.signal));
    try {
      pressKey("f");
      expect(markers()).toEqual(["dd"]);
      expect(measured.map((element) => element.id)).toEqual([stop.id]);
      const marker = document.querySelector<HTMLElement>(".vimium-hint-marker")!;
      expect([marker.style.left, marker.style.top]).toEqual(["23px", "45px"]);
      window.dispatchEvent(new window.Event("resize"));
      expect(markers()).toEqual([]);
      const click = vi.fn(() => {});
      settings.addEventListener("click", click);
      pressKey(",");
      expect(click).toHaveBeenCalledTimes(1);
    } finally {
      controller.abort();
    }
  });

  test("hints check style and ancestor opacity only for viewport candidates", () => {
    document.body.innerHTML =
      '<button id="zero"></button><button id="above"></button><button id="below"></button><button id="right"></button>' +
      '<button id="none" style="display:none"></button><button id="hidden" style="visibility:hidden"></button>' +
      '<button id="transparent"></button><button id="visible"></button><div id="fallback" tabindex="0"></div>';
    giveRect(document.getElementById("above")!, 10, -20);
    giveRect(document.getElementById("below")!, 10, window.innerHeight);
    giveRect(document.getElementById("right")!, window.innerWidth, 10);
    for (const id of ["none", "hidden", "transparent", "visible", "fallback"]) {
      giveRect(document.getElementById(id)!, 10, 10);
    }
    document.getElementById("transparent")!.checkVisibility = () => false;
    document.getElementById("visible")!.checkVisibility = () => true;
    const controller = newController();
    mountLinkHints(contextWith(controller.signal));
    const style = vi.spyOn(window, "getComputedStyle");
    try {
      pressKey("f");
      expect(markers()).toEqual(["dd", "df"]);
      const styled = style.mock.calls.map(([element]) => element.id).filter(Boolean);
      expect(styled).toEqual(["none", "hidden", "transparent", "visible", "fallback"]);
    } finally {
      style.mockRestore();
      controller.abort();
    }
  });

  test("filter and backspace update the badges in place and still pick the right control", () => {
    document.body.innerHTML =
      '<button>Other</button><button aria-label="Settings">Settings</button>';
    for (const button of document.querySelectorAll("button")) giveRect(button, 10, 10);
    const click = vi.fn(() => {});
    document.querySelector("button")!.addEventListener("click", click);
    const controller = newController();
    mountLinkHints(contextWith(controller.signal));
    try {
      pressKey("f");
      expect(markers()).toEqual(["dd", ","]);
      const [other, settings] = document.querySelectorAll<HTMLElement>(".vimium-hint-marker");
      const suffix = other!.lastElementChild!;
      pressKey("d");
      expect(suffix.isConnected).toBe(true);
      expect(suffix.textContent).toBe("d");
      expect(settings!.style.display).toBe("none");
      pressKey("Backspace");
      expect(suffix.textContent).toBe("dd");
      expect(settings!.style.display).toBe("");
      pressKey("d");
      pressKey("d");
      expect(click).toHaveBeenCalledTimes(1);
      expect(markers()).toEqual([]);
    } finally {
      controller.abort();
    }
  });

  test("plain i focuses the composer from idle and active hint modes", () => {
    const controller = newController();
    const dispose = mountLinkHints(contextWith(controller.signal));

    document.body.innerHTML =
      '<div data-app-composer><div id="editor" role="textbox"></div></div>' +
      '<button id="only">Only</button>';
    giveRect(document.getElementById("editor") as HTMLElement, 10, 10);
    giveRect(document.getElementById("only") as HTMLElement, 10, 10);
    let focusCalls = 0;
    (document.getElementById("editor") as HTMLElement).focus = () => {
      focusCalls += 1;
    };

    for (const init of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
      expect(pressKey("i", window, init)).toBe(true);
    }
    // Shift+i arrives as "I", which is not a direct key.
    expect(pressKey("I", window, { shiftKey: true })).toBe(true);
    expect(focusCalls).toBe(0);

    expect(pressKey("i")).toBe(false);
    expect(focusCalls).toBe(1);

    pressKey("f");
    expect(markers()).toEqual(["i", "dd"]);
    expect(pressKey("i", window, { metaKey: true })).toBe(true);
    expect(focusCalls).toBe(1);
    expect(document.querySelector(".vimium-hint-layer")).toBeNull();

    pressKey("f");
    expect(markers()).toEqual(["i", "dd"]);
    expect(pressKey("i")).toBe(false);
    expect(focusCalls).toBe(2);
    expect(document.querySelector(".vimium-hint-layer")).toBeNull();

    void dispose();
    controller.abort();
  });

  test("plain i stays available to editable targets while hint mode is idle", () => {
    const controller = newController();
    const dispose = mountLinkHints(contextWith(controller.signal));

    document.body.innerHTML =
      '<div data-app-composer><div id="composer" role="textbox"></div></div>' +
      '<input id="input"><textarea id="textarea"></textarea><select id="select"></select>' +
      '<div id="contenteditable" contenteditable="true"></div>' +
      '<div id="textbox" role="textbox"></div><button id="only">Only</button>';
    giveRect(document.getElementById("only") as HTMLElement, 10, 10);
    let focusCalls = 0;
    (document.getElementById("composer") as HTMLElement).focus = () => {
      focusCalls += 1;
    };

    for (const id of ["input", "textarea", "select", "contenteditable", "textbox"]) {
      expect(pressKey("i", document.getElementById(id) as HTMLElement)).toBe(true);
    }
    expect(focusCalls).toBe(0);

    void dispose();
    controller.abort();
  });
});

// Dropdown pickers, quiet zones, and scoped reprompts.
describe("mountLinkHints", () => {
  test("permission modes use the left home row", async () => {
    const controller = newController();
    const dispose = mountLinkHints(contextWith(controller.signal));

    document.body.innerHTML =
      '<div data-app-composer><button id="permission" aria-label="Permission mode" aria-haspopup="menu">Ask</button></div>';
    const trigger = document.getElementById("permission") as HTMLElement;
    giveRect(trigger, 10, 10);
    installMenuTrigger(trigger, [], {
      names: ["Ask", "Plan", "Auto", "Read only", "Full", "Custom"],
    });

    pressKey("f");
    pressKey("k");
    await eventually(() => expect(markers()).toEqual(["a", "s", "d", "f", "g", "h"]));

    void dispose();
    controller.abort();
  });

  test("active agents hide locked composer controls until the run stops", () => {
    const controller = newController();
    const dispose = mountLinkHints(contextWith(controller.signal));

    document.body.innerHTML =
      '<button id="scroll" aria-label="Scroll to latest event">Latest</button>' +
      '<div data-app-composer data-app-composer-role="primary">' +
      '<div id="editor" role="textbox"></div>' +
      '<button id="stop" aria-label="Stop run" data-promptbox-submit-action>Stop</button>' +
      "<div data-follow-up-composer-footer>" +
      '<div><button id="project" data-promptbox-project-control>Monorepo</button>' +
      '<button id="machine" aria-label="Environment">Build Mac</button></div>' +
      '<div><button id="permission" aria-label="Permission mode">Ask</button></div>' +
      "</div></div>";
    for (const [index, id] of [
      "scroll",
      "editor",
      "stop",
      "project",
      "machine",
      "permission",
    ].entries()) {
      giveRect(document.getElementById(id) as HTMLElement, 10, 10 + index * 30);
    }

    pressKey("f");
    expect(markers()).toEqual(["i", "j", "k"]);

    pressKey("Escape");
    document.getElementById("stop")?.setAttribute("aria-label", "Submit");
    pressKey("f");
    expect(markers()).toHaveLength(6);
    expect(markers()).toEqual(expect.arrayContaining(["i", "j", "p", "l", "k"]));

    void dispose();
    controller.abort();
  });

  test("a scroll away from the hints keeps the prompt, a window scroll exits", () => {
    const controller = newController();
    const dispose = mountLinkHints(contextWith(controller.signal));

    document.body.innerHTML =
      '<div id="quiet" data-timeline-row-list><button>In</button></div>' +
      '<button id="outside">Out</button>';
    giveRect(document.getElementById("outside") as HTMLElement, 10, 10);

    pressKey("f");
    expect(document.querySelector(".vimium-hint-layer")).not.toBeNull();

    document.getElementById("quiet")?.dispatchEvent(new window.Event("scroll", { bubbles: true }));
    expect(document.querySelector(".vimium-hint-layer")).not.toBeNull();

    document.dispatchEvent(new window.Event("scroll", { bubbles: true }));
    expect(document.querySelector(".vimium-hint-layer")).toBeNull();

    void dispose();
    controller.abort();
  });

  test("thread rows count 1-0 and zero picks the tenth row", () => {
    const controller = newController();
    const dispose = mountLinkHints(contextWith(controller.signal));

    document.body.innerHTML = `${Array.from(
      { length: 11 },
      (_, index) =>
        `<a id="t${index + 1}" data-sidebar-thread-shortcut-target href="#">${index + 1}</a>`,
    ).join("")}<button id="other">Other</button>`;
    for (const [index, id] of [
      ...Array.from({ length: 11 }, (_, row) => `t${row + 1}`),
      "other",
    ].entries()) {
      giveRect(document.getElementById(id) as HTMLElement, 10, 10 + index * 30);
    }
    const clicked: string[] = [];
    document.getElementById("t10")?.addEventListener("click", (event) => {
      event.preventDefault();
      clicked.push("t10");
    });

    pressKey("f");
    const labels = markers();
    expect(labels.slice(0, 10)).toEqual(["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"]);
    expect(labels[10]?.length).toBe(2);

    pressKey("0");
    expect(clicked).toEqual(["t10"]);
    expect(document.querySelector(".vimium-hint-layer")).toBeNull();

    void dispose();
    controller.abort();
  });

  test("the force chord replaces a scoped reprompt with a whole-screen prompt", async () => {
    const controller = newController();
    const dispose = mountLinkHints(contextWith(controller.signal));

    document.body.innerHTML = '<button id="trigger" aria-haspopup="menu">Model</button>';
    const trigger = document.getElementById("trigger") as HTMLElement;
    giveRect(trigger, 10, 10);
    installMenuTrigger(trigger, []);

    pressKey("f");
    pressKey("d");
    pressKey("d");
    await eventually(() => expect(markers()).toEqual(["f", "j"]));

    // The chord is swallowed at once, then the dismissal poll gives up on the
    // Escape-deaf test menu (~8 ticks of 60ms) and prompts over it anyway:
    // trigger plus both menu items, with general labels.
    const propagated = pressKey("F", window, { code: "KeyF", metaKey: true, shiftKey: true });
    expect(propagated).toBe(false);
    await eventually(() => expect(markers()).toEqual(["dd", "df", "dw"]));

    void dispose();
    controller.abort();
  });

  test("a pick that leaves the popup open re-prompts scoped to it", async () => {
    const controller = newController();
    const dispose = mountLinkHints(contextWith(controller.signal));

    document.body.innerHTML = '<button id="trigger" aria-haspopup="menu">Model</button>';
    const trigger = document.getElementById("trigger") as HTMLElement;
    giveRect(trigger, 10, 10);
    const picked: string[] = [];
    installMenuTrigger(trigger, picked, { closeOnPick: false });

    pressKey("f");
    pressKey("d");
    pressKey("d");
    await eventually(() => expect(markers()).toEqual(["f", "j"]));

    pressKey("f");
    expect(picked).toEqual(["Sol"]);
    expect(markers()).toEqual([]);

    // The after-pick poll waits ~6 ticks of 80ms for the popup to close, then
    // follows it with a fresh scoped prompt.
    await eventually(() => expect(markers()).toEqual(["f", "j"]));

    void dispose();
    controller.abort();
  });

  test("dismissing the popup dismisses the scoped prompt", async () => {
    const controller = newController();
    const dispose = mountLinkHints(contextWith(controller.signal));

    document.body.innerHTML = '<button id="trigger" aria-haspopup="menu">Model</button>';
    const trigger = document.getElementById("trigger") as HTMLElement;
    giveRect(trigger, 10, 10);
    installMenuTrigger(trigger, []);

    pressKey("f");
    pressKey("d");
    pressKey("d");
    await eventually(() => expect(markers()).toEqual(["f", "j"]));

    document.getElementById("trigger-menu")?.remove();
    // The popup watcher polls on a 100ms timer.
    await eventually(() => expect(document.querySelector(".vimium-hint-layer")).toBeNull());

    void dispose();
    controller.abort();
  });

  test("picking from a composer dropdown hands focus back to the composer", async () => {
    const controller = newController();
    const dispose = mountLinkHints(contextWith(controller.signal));

    document.body.innerHTML =
      '<div data-app-composer><button id="trigger" aria-haspopup="menu">Actions</button>' +
      '<div id="editor" role="textbox"></div></div>';
    const trigger = document.getElementById("trigger") as HTMLElement;
    giveRect(trigger, 10, 10);
    const picked: string[] = [];
    installMenuTrigger(trigger, picked);
    let focusCalls = 0;
    (document.getElementById("editor") as HTMLElement).focus = () => {
      focusCalls += 1;
    };

    pressKey("f");
    pressKey("d");
    pressKey("d");
    await eventually(() => expect(markers()).toEqual(["f", "j"]));

    pressKey("f");
    expect(picked).toEqual(["Sol"]);
    // The refocus poll waits for the menu to close, then claims focus on the
    // next 80ms tick.
    await eventually(() => expect(focusCalls).toBeGreaterThanOrEqual(1));

    void dispose();
    controller.abort();
  });
});

// Navigation controls.
describe("mountLinkHints", () => {
  test("plugin rail, badge labels, list links, and unbound New thread retain their bindings", () => {
    const controller = newController();
    const dispose = mountLinkHints(contextWith(controller.signal));
    document.body.innerHTML =
      '<div data-testid="app-nav-rail"><button id="home" aria-label="Home">Home</button><button id="more" aria-label="More, Docs: 2 open pages">More</button></div><div data-sidebar-header-slot><button id="new">New thread</button><button id="other">Other action</button></div><div data-sidebar-navigation-item="__bb__/search-threads"><button id="search">Search threads</button></div><a id="settings" href="/settings" aria-label="Settings (⌘ ,)">Settings</a>';
    const clicked: string[] = [];
    for (const [index, id] of ["home", "more", "new", "other", "search", "settings"].entries()) {
      const button = document.getElementById(id)!;
      giveRect(button, 10, 10 + index * 30);
      button.addEventListener("click", (event) => {
        event.preventDefault();
        clicked.push(id);
      });
    }
    pressKey("f");
    expect(markers()).toEqual(["h", "e", "n", "dd", "s", ","]);
    pressKey("Escape");
    for (const key of ["n", "s", ",", "h"]) expect(pressKey(key)).toBe(false);
    expect(clicked).toEqual(["new", "search", "settings", "home"]);
    void dispose();
    controller.abort();
  });

  // bb lazy-loads the palette (#9247). Its dialog chunk opens the newest
  // pending request once it loads, and its body chunk's placeholder already
  // shows the search field but no actions. Picking Search threads switches the
  // same dialog to threads mode.
  function installLazyPalette(signal: AbortSignal) {
    let dialogLoaded = false;
    let bodyLoaded = false;
    let requested = false;
    let dialog: HTMLElement | null = null;
    let paletteRequests = 0;
    let searchOpens = 0;
    const addOption = (into: HTMLElement): void => {
      const option = document.createElement("div");
      option.setAttribute("role", "option");
      option.setAttribute("data-palette-action-kind", "drill-in");
      option.textContent = "Search threads…";
      option.addEventListener("click", () => {
        searchOpens += 1;
        into.querySelector("input")?.setAttribute("aria-label", "Search threads");
        option.remove();
      });
      into.appendChild(option);
      giveRect(option, 10, 10);
    };
    const mount = (): void => {
      dialog = document.createElement("div");
      dialog.setAttribute("role", "dialog");
      dialog.innerHTML = '<input aria-label="Search commands" />';
      document.body.appendChild(dialog);
      if (bodyLoaded) addOption(dialog);
    };
    window.addEventListener(
      "keydown",
      (event) => {
        if (event.key !== "k" || (!event.metaKey && !event.ctrlKey)) return;
        event.preventDefault();
        paletteRequests += 1;
        if (!dialogLoaded) requested = true;
        else if (dialog === null) mount();
      },
      { signal },
    );
    return {
      loadDialog: (): void => {
        dialogLoaded = true;
        if (requested && dialog === null) mount();
      },
      loadBody: (): void => {
        bodyLoaded = true;
        if (dialog !== null) addOption(dialog);
      },
      /** The user closes the palette, or reopens it from a palette button. */
      close: (): void => {
        dialog?.remove();
        dialog = null;
      },
      open: (): void => {
        if (dialog === null) mount();
      },
      paletteRequests: () => paletteRequests,
      searchOpens: () => searchOpens,
    };
  }

  test("a poll that runs late, past the deadline, does not drill in", async () => {
    const controller = newController();
    const dispose = mountLinkHints(contextWith(controller.signal));
    const palette = installLazyPalette(controller.signal);

    expect(pressKey("s")).toBe(false);
    palette.loadDialog();
    await wait(100);
    // The main thread stalls: the clock moves, the pending timer has not fired.
    vi.setSystemTime(Date.now() + 10_250);
    palette.loadBody();
    await wait(100);
    expect(palette.searchOpens()).toBe(0);

    void dispose();
    controller.abort();
  });

  test("an s after an expired request's deadline starts a new request", async () => {
    const controller = newController();
    const dispose = mountLinkHints(contextWith(controller.signal));
    const palette = installLazyPalette(controller.signal);

    expect(pressKey("s")).toBe(false);
    await wait(100);
    // The renderer stalls past the deadline; another s arrives before the old timer fires.
    vi.setSystemTime(Date.now() + 11_000);
    expect(pressKey("s")).toBe(false);
    expect(palette.paletteRequests()).toBe(2);
    palette.loadDialog();
    palette.loadBody();
    await wait(100);
    expect(palette.searchOpens()).toBe(1);

    void dispose();
    controller.abort();
  });

  test("a Shift shortcut, such as Shift+E for undo archive, cancels a waiting s", async () => {
    const controller = newController();
    const dispose = mountLinkHints(contextWith(controller.signal));
    const palette = installLazyPalette(controller.signal);

    expect(pressKey("s")).toBe(false);
    await wait(100);
    pressKey("E", document.body, { shiftKey: true });
    palette.loadDialog();
    palette.loadBody();
    await wait(500);
    expect(palette.searchOpens()).toBe(0);

    void dispose();
    controller.abort();
  });

  test("unmounting cancels the Search threads request it started", async () => {
    const controller = newController();
    const dispose = mountLinkHints(contextWith(controller.signal));
    installLazyPalette(controller.signal);
    const timersBefore = vi.getTimerCount();

    expect(pressKey("s")).toBe(false);
    expect(vi.getTimerCount()).toBe(timersBefore + 1);
    void dispose();
    controller.abort();
    expect(vi.getTimerCount()).toBe(timersBefore);
  });
});

// Thread stepping, settling, scrolling, and disposal.
describe("mountLinkHints", () => {
  test("l opens the renamed Machine control", async () => {
    const controller = newController();
    const dispose = mountLinkHints(contextWith(controller.signal));
    document.body.innerHTML =
      '<div data-app-composer><button id="machine" aria-label="Machine" aria-haspopup="menu">Local Mac</button></div>';
    const machine = document.getElementById("machine") as HTMLElement;
    giveRect(machine, 10, 10);
    const picked: string[] = [];
    installMenuTrigger(machine, picked);

    expect(pressKey("l")).toBe(false);
    await wait(700);
    expect(markers()).toEqual([]);
    expect(pressKey("f", document.querySelector('[role="menu"]')!)).toBe(true);
    expect(picked).toEqual([]);

    void dispose();
    controller.abort();
  });

  test("a command with no control on screen does nothing, and k with no conversation is left to bb", () => {
    const controller = newController();
    const dispose = mountLinkHints(contextWith(controller.signal));

    document.body.innerHTML = '<button id="only">Only</button>';
    const only = document.getElementById("only") as HTMLElement;
    giveRect(only, 10, 10);
    let clicks = 0;
    only.addEventListener("click", () => clicks++);

    for (const key of ["n", "m", "p", "l", "b", "s", ",", "[", "]", "e"]) pressKey(key);
    expect(pressKey("k")).toBe(true);
    expect(clicks).toBe(0);
    expect(document.querySelector(".vimium-hint-layer")).toBeNull();

    void dispose();
    controller.abort();
  });

  test("] and [ step through sidebar thread rows around the active thread", () => {
    const controller = newController();
    const dispose = mountLinkHints(contextWith(controller.signal));

    document.body.innerHTML =
      '<a id="t1" data-sidebar-thread-shortcut-target data-sidebar-thread-id="thr_1" href="#">One</a>' +
      '<a id="t2" data-sidebar-thread-shortcut-target data-sidebar-thread-id="thr_2" href="#">Two</a>' +
      '<a id="t3" href="/projects/p/threads/thr_3">Three</a>' +
      '<div aria-hidden="true"><a id="t4" data-sidebar-thread-shortcut-target data-sidebar-thread-id="thr_4" href="#">Four</a></div>';
    const clicked: string[] = [];
    for (const id of ["t1", "t2", "t3", "t4"]) {
      document.getElementById(id)?.addEventListener("click", (event) => {
        event.preventDefault();
        clicked.push(id);
      });
    }

    window.history.pushState({}, "", "/projects/p/threads/thr_2");
    expect(pressKey("]")).toBe(false);
    expect(clicked).toEqual(["t3"]);
    expect(pressKey("[")).toBe(false);
    expect(clicked).toEqual(["t3", "t1"]);

    // From the last thread ] wraps to the first; the hidden row never counts.
    window.history.pushState({}, "", "/projects/p/threads/thr_3");
    expect(pressKey("]")).toBe(false);
    expect(clicked).toEqual(["t3", "t1", "t1"]);

    // Off any thread, ] starts at the top and [ at the bottom.
    window.history.pushState({}, "", "/settings");
    pressKey("]");
    pressKey("[");
    expect(clicked).toEqual(["t3", "t1", "t1", "t1", "t3"]);

    window.history.pushState({}, "", "/");
    void dispose();
    controller.abort();
  });

  test("thread stepping includes BB's unmounted sidebar rows in list order", () => {
    const controller = newController();
    const dispose = mountLinkHints(contextWith(controller.signal));
    document.body.innerHTML =
      '<a data-sidebar-thread-id="thr_1" data-sidebar-thread-shortcut-target href="#">One</a>' +
      '<div data-sidebar-windowed-nav="thr_2:proj_a thr_3:proj_a"></div>' +
      '<a data-sidebar-thread-id="thr_4" data-sidebar-thread-shortcut-target href="#">Four</a>';
    const opened: string[] = [];
    setBbNavigation({ openThread: (id) => opened.push(id), openCheatsheet: () => {} });

    window.history.pushState({}, "", "/threads/thr_1");
    expect(pressKey("]")).toBe(false);
    expect(opened).toEqual(["thr_2"]);
    window.history.pushState({}, "", "/threads/thr_3");
    expect(pressKey("[")).toBe(false);
    expect(opened).toEqual(["thr_2", "thr_2"]);

    // Without the SDK bridge, the key cannot open a windowed-out row.
    setBbNavigation(null);
    window.history.pushState({}, "", "/threads/thr_1");
    pressKey("]");
    expect(opened).toEqual(["thr_2", "thr_2"]);

    window.history.pushState({}, "", "/");
    void dispose();
    controller.abort();
  });

  test("e settles the active thread through its row's settle button", () => {
    const controller = newController();
    const dispose = mountLinkHints(contextWith(controller.signal));

    document.body.innerHTML =
      '<div><a id="t1" data-sidebar-thread-shortcut-target data-sidebar-thread-id="thr_1" href="#">One</a>' +
      '<span style="display:none"><button id="settle-1" aria-label="Settle"></button></span></div>' +
      '<div><a id="t2" data-sidebar-thread-shortcut-target data-sidebar-thread-id="thr_2" href="#">Two</a>' +
      '<span style="display:none"><button id="settle-2" aria-label="Settle"></button></span></div>';
    const settled: string[] = [];
    for (const id of ["settle-1", "settle-2"]) {
      document.getElementById(id)?.addEventListener("pointerdown", () => settled.push(id));
    }

    window.history.pushState({}, "", "/threads/thr_2");
    expect(pressKey("e")).toBe(false);
    expect(settled).toEqual(["settle-2"]);

    window.history.pushState({}, "", "/settings");
    pressKey("e");
    expect(settled).toEqual(["settle-2"]);

    window.history.pushState({}, "", "/");
    void dispose();
    controller.abort();
  });

  test("e settles the focused child pane even when the URL belongs to its parent", () => {
    const controller = newController();
    const dispose = mountLinkHints(contextWith(controller.signal));
    document.body.innerHTML =
      '<div data-sidebar-thread-focused="false"><a data-sidebar-thread-shortcut-target data-sidebar-thread-id="parent" href="#">Parent</a><button id="parent-settle" aria-label="Settle"></button></div>' +
      '<div data-sidebar-thread-focused="true"><a data-sidebar-thread-shortcut-target data-sidebar-thread-id="child" href="#">Child</a><button id="child-settle" aria-label="Settle"></button></div>';
    const settled = vi.fn<(id: string) => void>(() => {});
    for (const id of ["parent", "child"]) {
      document.getElementById(`${id}-settle`)!.addEventListener("pointerdown", () => settled(id));
    }
    window.history.pushState({}, "", "/threads/parent");
    expect(pressKey("e")).toBe(false);
    expect(settled.mock.calls).toEqual([["child"]]);

    // A collapsed child must never redirect a destructive shortcut to its parent.
    document.querySelector('[data-sidebar-thread-focused="true"]')!.remove();
    pressKey("e");
    expect(settled.mock.calls).toEqual([["child"]]);
    window.history.pushState({}, "", "/");
    void dispose();
    controller.abort();
  });

  test("j, k, and J scroll the conversation's scroller with wheel intent", () => {
    const controller = newController();
    const dispose = mountLinkHints(contextWith(controller.signal));

    const frames = installFrames();
    const { area, scrolls } = installScroller();
    const wheelDeltas: number[] = [];
    area.addEventListener("wheel", (event) => wheelDeltas.push((event as WheelEvent).deltaY));

    expect(tapKey("j", "KeyJ")).toBe(false);
    frames.run(20);
    expect(area.scrollTop).toBe(60);
    expect(wheelDeltas).toEqual([60]);
    expect(scrolls.every((call) => call.behavior === "instant")).toBe(true);

    expect(tapKey("k", "KeyK")).toBe(false);
    frames.run(20);
    expect(area.scrollTop).toBe(0);
    expect(wheelDeltas).toEqual([60, -60]);

    expect(tapKey("J", "KeyJ", window, { shiftKey: true })).toBe(false);
    frames.run(30);
    expect(area.scrollTop).toBe(600);
    expect(wheelDeltas).toEqual([60, -60]);

    // Inside a text field the same keys are just typing.
    expect(tapKey("j", "KeyJ", document.getElementById("editor") as HTMLElement)).toBe(true);
    frames.run(20);
    expect(area.scrollTop).toBe(600);

    // With no timeline on the page the key falls through to bb.
    document.body.innerHTML = '<div style="overflow-y: auto"><button>Only</button></div>';
    expect(pressKey("j", window, { code: "KeyJ" })).toBe(true);

    frames.restore();
    void dispose();
    controller.abort();
  });

  test("a held j keeps scrolling past one step until its keyup", () => {
    const controller = newController();
    const dispose = mountLinkHints(contextWith(controller.signal));

    const frames = installFrames();
    const { area } = installScroller();

    expect(pressKey("j", window, { code: "KeyJ" })).toBe(false);
    // A keyboard repeat starts no second animator; the running one carries on.
    expect(pressKey("j", window, { code: "KeyJ", repeat: true })).toBe(false);
    frames.run(20);
    const held = area.scrollTop;
    expect(held).toBeGreaterThan(60);

    window.dispatchEvent(new KeyboardEvent("keyup", { key: "j", code: "KeyJ" }));
    frames.run(10);
    expect(area.scrollTop).toBe(held);

    frames.restore();
    void dispose();
    controller.abort();
  });

  test("a thread step preserves editor autofocus", async () => {
    const controller = newController();
    const dispose = mountLinkHints(contextWith(controller.signal));

    document.body.innerHTML =
      '<a id="t1" data-sidebar-thread-shortcut-target data-sidebar-thread-id="thr_1" href="#">One</a>' +
      '<a id="t2" data-sidebar-thread-shortcut-target data-sidebar-thread-id="thr_2" href="#">Two</a>' +
      '<div id="editor" contenteditable="true" tabindex="0"></div>';
    const editor = document.getElementById("editor") as HTMLElement;
    const clicked: string[] = [];
    for (const id of ["t1", "t2"]) {
      document.getElementById(id)?.addEventListener("click", (event) => {
        event.preventDefault();
        clicked.push(id);
        // The docs panel's markdown editor autofocuses as it remounts.
        window.setTimeout(() => editor.focus(), 20);
      });
    }

    window.history.pushState({}, "", "/threads/thr_1");
    expect(pressKey("]")).toBe(false);
    expect(clicked).toEqual(["t2"]);
    await wait(60);
    expect(document.activeElement).toBe(editor);

    editor.blur();
    window.history.pushState({}, "", "/threads/thr_2");
    expect(pressKey("[")).toBe(false);
    expect(clicked).toEqual(["t2", "t1"]);
    await wait(60);
    expect(document.activeElement).toBe(editor);

    window.history.pushState({}, "", "/");
    void dispose();
    controller.abort();
  });
});
