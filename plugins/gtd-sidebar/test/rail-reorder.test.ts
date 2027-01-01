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

describe("ending a move", () => {
  const lift = async (t: ReturnType<typeof openWindow>) => {
    t.press(SEARCH);
    const { clientX, clientY } = t.at(SEARCH);
    await t.to({ clientX, clientY: clientY + 9 });
    await t.to(t.at(INSTRUCTIONS));
    assert.equal(t.dragging(), true);
    assert.equal(t.tile(SEARCH).hasAttribute("data-gtd-lifted"), true);
  };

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
});
