import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, vi } from "vite-plus/test";
import {
  createElement,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type {
  ExperimentalSidebarNavigationItem,
  ExperimentalSidebarNavigationProps,
} from "@get-bb/plugin-sdk/app";
import { deferred, installReactDom, makeNavItem as item, setWindowMatchMedia } from "./helpers.ts";

installReactDom();
// jsdom's listeners take only its own signals.
vi.stubGlobal("AbortController", window.AbortController);
const { act, cleanup, fireEvent, waitFor } = await import("@testing-library/react");
const { installTestPluginRuntime, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
installTestPluginRuntime();
const sdk = { ...(await import("@get-bb/plugin-sdk/app")) };

const SOURCE_CONTROL = "source-control/source-control";
const SEARCH = "__bb__/search-threads";
const SLOPCOP = "slopcop/slopcop";
const INSTRUCTIONS = "agent-instructions/agent-instructions";
const DOCS = "docs/docs";
/** The user's saved pins. bb lists Search before Source Control; the rail does not. */
const LIVE = INSTRUCTIONS + "=Always show," + SLOPCOP + "=Always show";
const MOVED = ",custom-order=Always show";

const panel = (id: string, label: string, over: Partial<ExperimentalSidebarNavigationItem> = {}) =>
  item(
    id,
    label,
    { kind: "open-plugin-panel", pluginId: id.split("/")[0]!, panelId: id.split("/")[1]! },
    "extensions",
    over,
  );

const makeItems = () => [
  item("__bb__/new-thread", "New thread", { kind: "new-thread" }, "new-thread"),
  item(SEARCH, "Search threads", { kind: "search-threads" }, "search", {
    shortcut: { label: "⌘K", ariaKeyShortcuts: "Meta+K" },
  }),
  panel(SOURCE_CONTROL, "Source Control"),
  panel(DOCS, "Docs"),
  panel(SLOPCOP, "SlopCop"),
  panel("skills/skills", "Skills"),
  panel(INSTRUCTIONS, "Agent Instructions"),
];

/** bb: one saved order and one settings value, which every open window follows. */
function makeBb() {
  const listeners = new Set<() => void>();
  interface Shown {
    items: readonly ExperimentalSidebarNavigationItem[];
    /** Undefined while they load. */
    settings: { railVisibility: string } | undefined;
  }
  const shown: Shown = { items: makeItems(), settings: { railVisibility: LIVE } };
  const bb = {
    ...shown,
    saved: LIVE,
    orders: [] as string[][],
    opened: [] as string[],
    splits: [] as string[],
    /** The icons drawn, by item. */
    drawn: [] as string[],
    /** Runs before a settings write lands. Throw to fail it. */
    gate: async () => {},
    change(next: Partial<Shown>) {
      Object.assign(bb, next);
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    actions: {
      activate: (id: string, { target }: { target: string }) => bb.opened.push(target + " " + id),
      goHome: () => bb.opened.push("home"),
      setOrder: (ids: readonly string[]) => {
        bb.orders.push([...ids]);
        // Ids left out go last, as in bb.
        const at = (entry: { id: string }) => ids.indexOf(entry.id) + 1 || Infinity;
        bb.change({ items: [...bb.items].sort((a, b) => at(a) - at(b)) });
      },
    },
  };
  return bb;
}
let bb = makeBb();

vi.doMock("@get-bb/plugin-sdk/app", () => ({
  ...sdk,
  experimental_useSidebarNavigation: () => {
    const mounted = useRef(false);
    useLayoutEffect(() => {
      mounted.current = true;
      return () => void (mounted.current = false);
    }, []);
    return {
      items: useSyncExternalStore(bb.subscribe, () => bb.items),
      activeItemId: null,
      isHomeActive: true,
      isShortcutModifierHeld: false,
      actions: useMemo(
        () => ({
          ...bb.actions,
          // bb drops the calls of a component that has gone.
          setOrder: (ids: readonly string[]) => mounted.current && bb.actions.setOrder(ids),
        }),
        [],
      ),
    };
  },
  experimental_SidebarNavigationIcon: ({ icon }: { icon: unknown }) => {
    const drawn = bb.items.find((entry) => entry.icon === icon);
    if (drawn) bb.drawn.push(drawn.id);
    return null;
  },
  experimental_useSidebarNavigationSplit: (id: string) => ({
    splitProps: { onPointerDown: () => bb.splits.push(id) },
    isAvailable: true,
    layout: null,
  }),
  useSettings: () => {
    const values = useSyncExternalStore(bb.subscribe, () => bb.settings);
    return { values, isLoading: values === undefined };
  },
}));
const { COMPACT_VIEWPORT_QUERY } = await import("@bb-plugins/ui/hooks/use-compact-viewport");
const load = async () => ({
  ...(await import("../components/nav/linear-rail.tsx")),
  ...(await import("../hooks/use-captain.ts")),
});
let app = await load();
/** Closes the windows and forgets all that the plugin held in memory. */
async function reload() {
  cleanup();
  app.disposeCaptainAvailability();
  vi.resetModules();
  app = await load();
}

const pause = (ms = 0) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

/** One bb window. A second call opens another over the same bb. */
function openWindow({ compact = false } = {}) {
  setWindowMatchMedia((query) => compact && query === COMPACT_VIEWPORT_QUERY);
  let setHidden!: (hidden: boolean) => void;
  const slot = renderSlot(
    {
      component: (props: ExperimentalSidebarNavigationProps) => {
        const [hidden, hide] = useState(false);
        setHidden = hide;
        return hidden ? null : createElement(app.LinearRail, props);
      },
    },
    { isCompactViewport: compact, placement: "rail", experimental_Original: () => null },
    {
      sdk: {
        subscribe: () => () => {},
        plugins: {
          list: async () => ({ plugins: [] }),
          getSettings: (async () => ({ values: { railVisibility: bb.saved } })) as never,
          updateSettings: (async ({ values }: { values: { railVisibility: string } }) => {
            await bb.gate();
            bb.saved = values.railVisibility;
          }) as never,
        },
      },
    },
  );
  const tile = (id: string) =>
    slot.container.querySelector<HTMLElement>(`[data-sidebar-navigation-item="${id}"]`)!;
  const rail = () =>
    [...slot.container.querySelectorAll("[data-sidebar-navigation-item]")].map((element) =>
      element.getAttribute("data-sidebar-navigation-item"),
    );
  const at = (id: string) => {
    const { x, y } = tile(id).getBoundingClientRect();
    return { clientX: x + 16, clientY: y + 16 };
  };
  const mouse = { button: 0, isPrimary: true, pointerId: 1, pointerType: "mouse" };
  return {
    slot,
    hide: (hidden: boolean) => act(() => setHidden(hidden)),
    tile,
    rail,
    at,
    dragging: () => slot.container.querySelector("[data-gtd-rail-dragging]") !== null,
    status: () => slot.container.querySelector("output")!.textContent,
    press: (id: string, keys: object = { ctrlKey: true }) =>
      fireEvent.pointerDown(tile(id), { ...mouse, ...at(id), ...keys }),
    async to(point: { clientX: number; clientY: number }, keys: object = { ctrlKey: true }) {
      fireEvent.pointerMove(document, { ...mouse, ...point, ...keys });
      await pause();
    },
    /** Releases the mouse. The browser then clicks what both ends of the press share. */
    async release(clicked: HTMLElement, keys: object = { ctrlKey: true }) {
      fireEvent.pointerUp(document, { ...mouse, ...keys });
      fireEvent.click(clicked, keys);
      await pause();
    },
    async drag(id: string, over: string) {
      this.press(id);
      const { clientX, clientY } = this.at(id);
      const end = this.at(over);
      await this.to({ clientX, clientY: clientY + Math.sign(end.clientY - clientY) * 9 });
      await this.to(end);
      await this.release(tile(id));
      // dnd-kit drops clicks for another 50ms.
      await pause(60);
    },
    key: (id: string, key: string, keys: object = { altKey: true }) => {
      act(() => tile(id).focus());
      return fireEvent.keyDown(tile(id), { key, ...keys });
    },
  };
}

const originalRect = Element.prototype.getBoundingClientRect;
const originalMatchMedia = window.matchMedia;
const originalScrollIntoView = Element.prototype.scrollIntoView;
const originalPlatform = Object.getOwnPropertyDescriptor(navigator, "platform");
const setPlatform = (value: string) =>
  Object.defineProperty(navigator, "platform", { value, configurable: true });

beforeEach(() => {
  localStorage.clear();
  bb = makeBb();
  setPlatform("Linux x86_64");
  Element.prototype.scrollIntoView = () => {};
  // Tiles of 32px stand 4px apart in a rail 48px wide.
  Element.prototype.getBoundingClientRect = function () {
    if (this.tagName === "NAV") return new DOMRect(0, 0, 48, 600);
    if (!this.matches(".gtd-tile")) return new DOMRect();
    // The lifted copy starts where its icon stands.
    if (this.matches(".gtd-rail-lifted"))
      return new DOMRect(8, Number.parseFloat(this.parentElement!.style.top) || 0, 32, 32);
    return new DOMRect(8, [...this.parentElement!.children].indexOf(this) * 36, 32, 32);
  };
});
afterEach(() => {
  cleanup();
  app.disposeCaptainAvailability();
  Element.prototype.getBoundingClientRect = originalRect;
  Element.prototype.scrollIntoView = originalScrollIntoView;
  window.matchMedia = originalMatchMedia;
  if (originalPlatform) Object.defineProperty(navigator, "platform", originalPlatform);
  else Reflect.deleteProperty(navigator, "platform");
});

describe("moving the rail's icons", () => {
  for (const [name, setting, before] of [
    ["the live pins", LIVE, [SOURCE_CONTROL, SEARCH, SLOPCOP, INSTRUCTIONS]],
    ["no saved pins", "", [SOURCE_CONTROL, SEARCH]],
  ] satisfies [string, string, string[]][]) {
    it(`looks as it did until the first move, which moves only that icon, with ${name}`, async () => {
      bb.settings = { railVisibility: setting };
      bb.saved = setting;
      const t = openWindow();
      assert.deepEqual(t.rail(), before);
      const hidden = bb.items.map(({ id }, index) => (before.includes(id) ? "" : id + index));
      await t.drag(SEARCH, setting ? INSTRUCTIONS : SOURCE_CONTROL);
      const after = setting
        ? [SOURCE_CONTROL, SLOPCOP, INSTRUCTIONS, SEARCH]
        : [SEARCH, SOURCE_CONTROL];
      assert.deepEqual(t.rail(), after);
      await waitFor(() => assert.equal(bb.saved, (setting + MOVED).replace(/^,/, "")));
      await pause();
      assert.deepEqual(t.rail(), after);
      assert.deepEqual(
        bb.items.map(({ id }, index) => (before.includes(id) ? "" : id + index)),
        hidden,
      );
      assert.deepEqual(bb.opened, []);
      assert.deepEqual(bb.splits, []);
    });
  }

  it("moves any pinned icon to any place between Home and More", async () => {
    const start = [SOURCE_CONTROL, SEARCH, SLOPCOP, INSTRUCTIONS];
    for (const id of start)
      for (const over of start) {
        if (id === over) continue;
        bb = makeBb();
        const t = openWindow();
        await t.drag(id, over);
        const expected = start.filter((other) => other !== id);
        expected.splice(start.indexOf(over), 0, id);
        assert.deepEqual(t.rail(), expected);
        const names = t.slot.getAllByRole("button").map((button) => button.ariaLabel);
        assert.equal(names[0], "Home");
        assert.equal(names.at(-1), "More");
        await waitFor(() => assert.equal(bb.orders.length, 1));
        cleanup();
      }
  });

  it("reaches other windows and a reload, even when only bb's order stays the same", async () => {
    const t = openWindow();
    const other = openWindow();
    // The rail then shows bb's own order, so bb has nothing new to save.
    await t.drag(SEARCH, SOURCE_CONTROL);
    const order = [SEARCH, SOURCE_CONTROL, SLOPCOP, INSTRUCTIONS];
    assert.deepEqual(t.rail(), order);
    await waitFor(() => assert.equal(bb.saved, LIVE + MOVED));
    act(() => bb.change({ settings: { railVisibility: bb.saved } }));
    assert.deepEqual(t.rail(), order);
    assert.deepEqual(other.rail(), order);
    // Later moves need no more settings writes and show everywhere at once.
    bb.gate = async () => assert.fail("wrote the settings again");
    await other.drag(SLOPCOP, SEARCH);
    const next = [SLOPCOP, SEARCH, SOURCE_CONTROL, INSTRUCTIONS];
    assert.deepEqual(other.rail(), next);
    assert.deepEqual(t.rail(), next);
    cleanup();
    assert.deepEqual(openWindow().rail(), next);
  });

  it("keeps two quick moves made while the first is saving", async () => {
    const held = deferred();
    bb.gate = () => held.promise;
    const t = openWindow();
    await t.drag(SEARCH, INSTRUCTIONS);
    await t.drag(SOURCE_CONTROL, INSTRUCTIONS);
    const order = [SLOPCOP, SOURCE_CONTROL, INSTRUCTIONS, SEARCH];
    // The second drag dropped on the third place, where Agent Instructions now stood.
    assert.deepEqual(t.rail(), [SLOPCOP, INSTRUCTIONS, SOURCE_CONTROL, SEARCH]);
    t.key(SOURCE_CONTROL, "ArrowUp");
    assert.deepEqual(t.rail(), order);
    held.resolve();
    await waitFor(() => assert.equal(bb.saved, LIVE + MOVED));
    await pause();
    assert.deepEqual(t.rail(), order);
    bb.settings = { railVisibility: bb.saved };
    await reload();
    assert.deepEqual(openWindow().rail(), order);
  });

  it("keeps the first move through a reload once its save is on the way", async () => {
    const before = [SOURCE_CONTROL, SEARCH, SLOPCOP, INSTRUCTIONS];
    const order = [SOURCE_CONTROL, SLOPCOP, INSTRUCTIONS, SEARCH];
    const held = deferred();
    let ordersAtSave = -1;
    bb.gate = () => {
      ordersAtSave = bb.orders.length;
      return held.promise;
    };
    const t = openWindow();
    t.press(SEARCH);
    await t.to({ ...t.at(SEARCH), clientY: t.at(SEARCH).clientY + 9 });
    await t.to(t.at(INSTRUCTIONS));
    // Before the drop there is nothing to keep.
    await reload();
    fireEvent.pointerUp(document);
    let next = openWindow();
    assert.deepEqual(next.rail(), before);
    assert.deepEqual(bb.orders, []);

    // bb has the order, and the record of the move is still on its way.
    const other = openWindow();
    await next.drag(SEARCH, INSTRUCTIONS);
    await waitFor(() => assert.equal(ordersAtSave, 1));
    assert.deepEqual(next.rail(), order);
    assert.deepEqual(other.rail(), before);
    await reload();
    next = openWindow();
    assert.deepEqual(next.rail(), before);

    held.resolve();
    await waitFor(() => assert.equal(bb.saved, LIVE + MOVED));
    act(() => bb.change({ settings: { railVisibility: bb.saved } }));
    assert.deepEqual(next.rail(), order);
    await reload();
    assert.deepEqual(openWindow().rail(), order);
    assert.equal(bb.orders.length, 1);
  });

  it("takes nothing back when a reload cuts off a save that still lands", async () => {
    const held = deferred();
    const gate = vi.fn(() => held.promise);
    bb.gate = gate;
    const t = openWindow();
    await t.drag(SEARCH, INSTRUCTIONS);
    await waitFor(() => assert.equal(gate.mock.calls.length, 1));
    // The page's request fails, and the page runs no more timers.
    const timers = vi.spyOn(globalThis, "setTimeout").mockImplementation((() => 0) as never);
    held.reject(new Error("aborted"));
    for (let step = 0; step < 20; step++) await Promise.resolve();
    timers.mockRestore();
    await reload();
    bb.settings = { railVisibility: (bb.saved = LIVE + MOVED) };
    assert.equal(bb.orders.length, 1);
    assert.deepEqual(openWindow().rail(), [SOURCE_CONTROL, SLOPCOP, INSTRUCTIONS, SEARCH]);
  });

  it("finishes the first move when the rail goes away while it saves", async () => {
    const held = deferred();
    bb.gate = () => held.promise;
    const t = openWindow();
    await t.drag(SEARCH, INSTRUCTIONS);
    t.hide(true);
    held.resolve();
    await waitFor(() => assert.equal(bb.saved, LIVE + MOVED));
    act(() => bb.change({ settings: { railVisibility: bb.saved } }));
    t.hide(false);
    assert.deepEqual(t.rail(), [SOURCE_CONTROL, SLOPCOP, INSTRUCTIONS, SEARCH]);
  });

  it("redraws only the icon whose badge changes", () => {
    openWindow();
    const items = bb.items.map((entry) =>
      entry.id === SLOPCOP ? { ...entry, badge: { count: 3 } as never } : entry,
    );
    bb.drawn = [];
    act(() => bb.change({ items }));
    assert.deepEqual([...new Set(bb.drawn)], [SLOPCOP]);
  });

  it("puts the icon back and says so when the save fails, and saves a retry", async () => {
    const held = deferred();
    bb.gate = () => held.promise;
    const t = openWindow();
    const before = t.rail();
    const order = bb.items.map(({ id }) => id);
    await t.drag(SEARCH, INSTRUCTIONS);
    await t.drag(SLOPCOP, SOURCE_CONTROL);
    const moved = [SLOPCOP, SOURCE_CONTROL, INSTRUCTIONS, SEARCH];
    assert.deepEqual(t.rail(), moved);
    const seen = new Set<string>();
    const watch = new MutationObserver(() => seen.add(String(t.rail())));
    watch.observe(t.slot.container, { childList: true, subtree: true, attributes: true });
    held.reject(new Error("offline"));
    await waitFor(() => assert.deepEqual(t.rail(), before));
    await pause();
    watch.disconnect();
    // Neither in between nor after does the rail show a third order.
    assert.deepEqual([...seen], [String(before)]);
    assert.deepEqual(
      bb.items.map(({ id }) => id),
      order,
    );
    const more = t.slot.getByRole("button", { name: /^More/ });
    assert.equal(more.ariaLabel, "More · Could not save settings. Try again.");
    assert.equal(bb.saved, LIVE);
    bb.gate = async () => {};
    await t.drag(SEARCH, INSTRUCTIONS);
    await waitFor(() => assert.equal(more.ariaLabel, "More"));
    assert.deepEqual(t.rail(), [SOURCE_CONTROL, SLOPCOP, INSTRUCTIONS, SEARCH]);
  });

  it("does nothing while settings load, even over the copy this browser saved", async () => {
    openWindow();
    cleanup();
    bb.settings = undefined;
    const t = openWindow();
    const before = [SOURCE_CONTROL, SEARCH, SLOPCOP, INSTRUCTIONS];
    assert.deepEqual(t.rail(), before);
    t.key(SEARCH, "ArrowDown");
    t.press(SEARCH);
    await t.to(t.at(INSTRUCTIONS));
    await t.to(t.at(INSTRUCTIONS));
    assert.equal(t.dragging(), false);
    await t.release(t.slot.container);
    assert.deepEqual(t.rail(), before);
    assert.deepEqual(bb.orders, []);
    assert.equal(bb.saved, LIVE);
    assert.deepEqual(bb.splits, []);
  });

  it("does nothing in the phone layout or by touch", async () => {
    for (const compact of [true, false]) {
      const t = openWindow({ compact });
      const before = t.rail();
      const touch = compact ? {} : { pointerType: "touch" };
      t.press(SEARCH, { ctrlKey: true, ...touch });
      // dnd-kit takes the first move past its distance only as the start.
      await t.to(t.at(INSTRUCTIONS), { ctrlKey: true, ...touch });
      await t.to(t.at(INSTRUCTIONS), { ctrlKey: true, ...touch });
      assert.equal(t.dragging(), false);
      await t.release(t.tile(SEARCH));
      if (compact) {
        t.key(SEARCH, "ArrowDown");
        assert.equal(t.tile(SOURCE_CONTROL).getAttribute("aria-keyshortcuts"), null);
      }
      assert.deepEqual(t.rail(), before);
      cleanup();
    }
    assert.deepEqual(bb.orders, []);
    assert.equal(bb.saved, LIVE);
  });
});

describe("the rail's other gestures", () => {
  it("opens on a click, and in a tab on a modifier or middle click", () => {
    const t = openWindow();
    fireEvent.click(t.tile(SEARCH));
    fireEvent.click(t.tile(SEARCH), { metaKey: true });
    fireEvent.click(t.tile(SEARCH), { ctrlKey: true });
    fireEvent(t.tile(SEARCH), new MouseEvent("auxclick", { bubbles: true, button: 1 }));
    assert.deepEqual(
      bb.opened,
      ["current", "tab", "tab", "tab"].map((to) => to + " " + SEARCH),
    );
  });

  it("hands a plain drag to bb's split and moves nothing", async () => {
    const t = openWindow();
    const before = t.rail();
    t.press(SLOPCOP, {});
    await t.to(t.at(SOURCE_CONTROL), {});
    await t.to(t.at(SOURCE_CONTROL), {});
    assert.equal(t.dragging(), false);
    fireEvent.pointerUp(document);
    assert.deepEqual(bb.splits, [SLOPCOP]);
    assert.deepEqual(t.rail(), before);
    assert.equal(bb.saved, LIVE);
  });

  it("keeps a modifier press that barely moves a click", async () => {
    const t = openWindow();
    t.press(SEARCH);
    const { clientX, clientY } = t.at(SEARCH);
    await t.to({ clientX: clientX + 4, clientY: clientY + 5 });
    assert.equal(t.dragging(), false);
    await t.release(t.tile(SEARCH));
    assert.deepEqual(bb.opened, ["tab " + SEARCH]);
    assert.deepEqual(bb.splits, []);
  });

  it("reads Cmd on a Mac, where a Ctrl press is a right-click", async () => {
    setPlatform("MacIntel");
    const t = openWindow();
    const before = t.rail();
    t.press(SEARCH, { ctrlKey: true });
    await t.to(t.at(INSTRUCTIONS));
    await t.to(t.at(INSTRUCTIONS));
    assert.equal(t.dragging(), false);
    fireEvent.pointerUp(document);
    assert.deepEqual(t.rail(), before);
    t.press(SEARCH, { metaKey: true });
    await t.to(t.at(INSTRUCTIONS), { metaKey: true });
    await t.to(t.at(INSTRUCTIONS), { metaKey: true });
    await t.release(t.tile(SEARCH), { metaKey: true });
    assert.equal(t.rail().at(-1), SEARCH);
  });
});

describe("ending a move", () => {
  const lift = async (t: ReturnType<typeof openWindow>) => {
    t.press(SEARCH);
    const { clientX, clientY } = t.at(SEARCH);
    await t.to({ clientX, clientY: clientY + 9 });
    await t.to(t.at(INSTRUCTIONS));
    assert.equal(t.dragging(), true);
    assert.equal(t.tile(SEARCH).hasAttribute("data-gtd-lifted"), true);
  };

  it("cancels on Escape and opens nothing, however long the button stays down", async () => {
    const t = openWindow();
    const before = t.rail();
    await lift(t);
    assert.equal(fireEvent.keyDown(document.body, { key: "Escape", code: "Escape" }), false);
    await pause(120);
    assert.equal(t.dragging(), false);
    await t.release(t.tile(SEARCH));
    assert.deepEqual(t.rail(), before);
    assert.deepEqual(bb.opened, []);
    assert.equal(bb.saved, LIVE);
    // The next press is a click again, however soon it comes.
    t.press(SEARCH);
    await t.release(t.tile(SEARCH));
    assert.deepEqual(bb.opened, ["tab " + SEARCH]);
  });

  it("ends the drag and lets clicks and Escape through when the release may go unseen", async () => {
    const ends: Record<string, (t: ReturnType<typeof openWindow>) => Promise<void> | void> = {
      hidden: () => void fireEvent(document, new Event("visibilitychange", { bubbles: true })),
      blurred: () => void fireEvent(window, new Event("blur")),
      "blurred after Escape": () => {
        fireEvent.keyDown(document.body, { key: "Escape", code: "Escape" });
        fireEvent(window, new Event("blur"));
      },
      unmounted: (t) => t.hide(true),
    };
    for (const [name, end] of Object.entries(ends)) {
      const t = openWindow();
      const before = t.rail();
      await lift(t);
      await end(t);
      // dnd-kit drops clicks for another 50ms.
      await pause(60);
      if (name === "unmounted") t.hide(false);
      assert.equal(t.dragging(), false, name);
      // The button never came up. Enter on an icon is a click.
      fireEvent.click(t.tile(SEARCH));
      assert.deepEqual(bb.opened, ["current " + SEARCH], name);
      assert.equal(fireEvent.keyDown(document.body, { key: "Escape" }), true, name);
      assert.deepEqual(t.rail(), before);
      cleanup();
      bb.opened = [];
    }
  });

  it("takes Escape only while the drag is on, and keeps clicks held past an element's blur", async () => {
    const t = openWindow();
    await lift(t);
    assert.equal(fireEvent.keyDown(document.body, { key: "Escape", code: "Escape" }), false);
    assert.equal(fireEvent.keyDown(document.body, { key: "Escape", code: "Escape" }), true);
    await pause(60);
    fireEvent.blur(t.tile(SEARCH));
    await pause();
    await t.release(t.tile(SEARCH));
    assert.deepEqual(bb.opened, []);
  });

  it("cancels when dropped beside the rail", async () => {
    const t = openWindow();
    const before = t.rail();
    await lift(t);
    await t.to({ ...t.at(INSTRUCTIONS), clientX: 80 });
    await t.release(t.slot.container);
    assert.deepEqual(t.rail(), before);
    assert.deepEqual(bb.opened, []);
    assert.equal(bb.saved, LIVE);
  });

  it("goes on when the modifier is let go", async () => {
    const t = openWindow();
    await lift(t);
    fireEvent.keyUp(document.body, { key: "Control" });
    await t.to(t.at(SLOPCOP), {});
    await t.release(t.tile(SEARCH), {});
    assert.deepEqual(t.rail(), [SOURCE_CONTROL, SLOPCOP, SEARCH, INSTRUCTIONS]);
    assert.deepEqual(bb.opened, []);
  });
});

describe("tooltips and a move", () => {
  const tooltips = () =>
    [...document.querySelectorAll('[role="tooltip"]')].map((tip) => tip.textContent);
  const mouse = { pointerId: 1, pointerType: "mouse" };

  it("opens none for a hover that began before the press", async () => {
    const t = openWindow();
    const tiles = [t.slot.getByRole("button", { name: "Threads" }), t.tile(SEARCH)];
    for (const tile of tiles) fireEvent.pointerMove(tile, mouse);
    await pause(200);
    t.press(SEARCH);
    await t.to({ ...t.at(SEARCH), clientY: t.at(SEARCH).clientY + 10 });
    assert.equal(t.dragging(), true);
    await pause(600);
    assert.deepEqual(tooltips(), []);
    await t.release(t.tile(SEARCH));
    await pause(60);
    assert.deepEqual(tooltips(), []);
  });

  it("closes the next icon's, opened on the way to the drag's 8px", async () => {
    const t = openWindow();
    fireEvent.pointerMove(t.tile(SEARCH), mouse);
    await pause(750);
    assert.deepEqual(tooltips(), ["Search threads · ⌘K"]);
    t.press(SEARCH);
    const near = { ...t.at(SEARCH), clientY: t.at(SEARCH).clientY + 6 };
    fireEvent.pointerMove(t.tile(SLOPCOP), { ...mouse, ...near });
    assert.equal(t.dragging(), false);
    assert.deepEqual(tooltips(), ["SlopCop"]);
    await t.to({ ...t.at(SEARCH), clientY: t.at(SEARCH).clientY + 10 });
    assert.equal(t.dragging(), true);
    assert.deepEqual(tooltips(), []);
    await t.release(t.tile(SEARCH));
    await pause(60);
    assert.deepEqual(tooltips(), []);
  });
});

describe("moving with the keyboard", () => {
  it("moves the focused icon a place at a time, keeps its focus and says where it is", async () => {
    const t = openWindow();
    assert.equal(
      t.tile(SEARCH).getAttribute("aria-keyshortcuts"),
      "Meta+K Alt+ArrowUp Alt+ArrowDown",
    );
    assert.equal(t.key(SEARCH, "ArrowDown"), false);
    assert.equal(t.status(), "Search threads moved to 3 of 4");
    // Each further press goes to whatever kept the focus.
    const again = (key: string) =>
      fireEvent.keyDown(document.activeElement!, { key, altKey: true });
    again("ArrowDown");
    again("ArrowDown");
    assert.deepEqual(t.rail(), [SOURCE_CONTROL, SLOPCOP, INSTRUCTIONS, SEARCH]);
    assert.equal(t.status(), "Search threads moved to 4 of 4");
    assert.equal(document.activeElement === t.tile(SEARCH), true);
    for (let step = 0; step < 4; step++) again("ArrowUp");
    assert.deepEqual(t.rail(), [SEARCH, SOURCE_CONTROL, SLOPCOP, INSTRUCTIONS]);
    assert.deepEqual(bb.opened, []);
  });

  it("leaves the arrows alone with any other modifier", () => {
    const t = openWindow();
    const before = t.rail();
    for (const keys of [
      {},
      { altKey: true, metaKey: true },
      { altKey: true, ctrlKey: true },
      { altKey: true, shiftKey: true },
    ])
      assert.equal(t.key(SEARCH, "ArrowDown", keys), true);
    assert.deepEqual(t.rail(), before);
  });
});

describe("pins and a moved rail", () => {
  const togglePin = async (t: ReturnType<typeof openWindow>, label: string) => {
    fireEvent.keyDown(t.slot.getByRole("button", { name: /^More/ }), { key: "Enter" });
    fireEvent.click(t.slot.getByRole("menuitemcheckbox", { name: `Pin ${label} to rail` }));
    fireEvent.keyDown(t.slot.getByRole("menu"), { key: "Escape" });
    await waitFor(() => assert.equal(t.slot.queryByRole("menu") === null, true));
  };

  it("returns an unpinned icon to its place, and gives a new pin its place in bb's order", async () => {
    const t = openWindow();
    await t.drag(SEARCH, INSTRUCTIONS);
    await waitFor(() => assert.equal(bb.orders.length, 1));
    const moved = [SOURCE_CONTROL, SLOPCOP, INSTRUCTIONS, SEARCH];
    await togglePin(t, "SlopCop");
    assert.deepEqual(t.rail(), [SOURCE_CONTROL, INSTRUCTIONS, SEARCH]);
    await togglePin(t, "SlopCop");
    assert.deepEqual(t.rail(), moved);
    await togglePin(t, "Search threads");
    await togglePin(t, "Search threads");
    assert.deepEqual(t.rail(), moved);
    await togglePin(t, "Docs");
    const ids = bb.items.map(({ id }) => id);
    assert.deepEqual(
      t.rail(),
      ids.filter((id) => [...moved, DOCS].includes(id)),
    );
    assert.equal(bb.orders.length, 1);
  });

  it("keeps the place of an icon that is loading, disabled or gone for a while", async () => {
    const t = openWindow();
    await t.drag(SEARCH, INSTRUCTIONS);
    await waitFor(() => assert.equal(bb.orders.length, 1));
    const all = bb.items;
    const as = (over: Partial<ExperimentalSidebarNavigationItem>) =>
      all.map((entry) => (entry.id === SLOPCOP ? { ...entry, ...over } : entry));
    for (const over of [{ isLoading: true }, { isDisabled: true }]) {
      act(() => bb.change({ items: as(over) }));
      assert.deepEqual(t.rail(), [SOURCE_CONTROL, SLOPCOP, INSTRUCTIONS, SEARCH]);
    }
    act(() => bb.change({ items: all.filter(({ id }) => id !== SLOPCOP) }));
    assert.deepEqual(t.rail(), [SOURCE_CONTROL, INSTRUCTIONS, SEARCH]);
    act(() => bb.change({ items: all }));
    assert.deepEqual(t.rail(), [SOURCE_CONTROL, SLOPCOP, INSTRUCTIONS, SEARCH]);
  });
});
