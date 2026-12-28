import assert from "node:assert/strict";
import { afterEach, describe, it } from "bun:test";
import type { ExperimentalSidebarNavigationItem } from "@get-bb/plugin-sdk/app";
import { installReactDom, makeNavItem as item, setWindowMatchMedia } from "./helpers.ts";

installReactDom();
const { act, cleanup, fireEvent, waitFor } = await import("@testing-library/react");
const { installTestPluginRuntime, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
installTestPluginRuntime();
const { LinearRail } = await import("../components/nav/linear-rail.tsx");
const { COMPACT_VIEWPORT_QUERY } = await import("@bb-plugins/ui/hooks/use-compact-viewport");
const { disposeCaptainAvailability } = await import("../hooks/use-captain.ts");

const originalMatchMedia = window.matchMedia;
const SOURCE_CONTROL = "source-control/source-control";
const SEARCH = "__bb__/search-threads";
const LIVE =
  "inbox/inbox=Always show,agent-instructions/agent-instructions=Always show,slopcop/slopcop=Always show";

const panel = (
  pluginId: string,
  label: string,
  overrides: Partial<ExperimentalSidebarNavigationItem> = {},
) =>
  item(
    pluginId + "/" + pluginId,
    label,
    { kind: "open-plugin-panel", pluginId, panelId: pluginId },
    "extensions",
    overrides,
  );

const items = (docs: Partial<ExperimentalSidebarNavigationItem> = {}) => [
  item("__bb__/new-thread", "New thread", { kind: "new-thread" }, "new-thread"),
  item(SEARCH, "Search threads", { kind: "search-threads" }, "search"),
  panel("source-control", "Source Control"),
  panel("slopcop", "SlopCop"),
  panel("agent-instructions", "Agent Instructions"),
  panel("docs", "Docs", docs),
  panel("skills", "Skills"),
  panel("inbox", "Inbox"),
];

/** A rail over a fake server that holds the setting and answers when `gate` lets it. */
function mount({
  setting = "",
  compact = false,
  list = items(),
  gate = async () => {},
}: {
  setting?: string;
  compact?: boolean;
  list?: ExperimentalSidebarNavigationItem[];
  /** Runs before the nth write (from 1) lands. Throw to fail it. */
  gate?: (write: number) => Promise<void>;
} = {}) {
  let narrow = compact;
  setWindowMatchMedia((query) => narrow && query === COMPACT_VIEWPORT_QUERY);
  const resized = new Set<() => void>();
  const stub = window.matchMedia;
  window.matchMedia = (query) =>
    Object.defineProperty(
      Object.assign(stub(query), {
        addEventListener: (_: string, listener: () => void) => resized.add(listener),
        removeEventListener: (_: string, listener: () => void) => resized.delete(listener),
      }),
      "matches",
      { get: () => narrow && query === COMPACT_VIEWPORT_QUERY },
    ) as unknown as MediaQueryList;
  const server = { value: setting, writes: 0, display: undefined as boolean | undefined };
  const slot = renderSlot(
    { component: LinearRail },
    { isCompactViewport: compact, placement: "rail", experimental_Original: () => null },
    {
      settings: { railVisibility: setting },
      sidebarNavigation: { items: list, activeItemId: null },
      sdk: {
        subscribe: () => () => {},
        plugins: {
          list: (async () => ({ plugins: [] })) as never,
          getSettings: (async () => ({ values: { railVisibility: server.value } })) as never,
          updateSettings: (async ({
            values,
          }: {
            values: { railVisibility?: string; groupThreadsByProject?: boolean };
          }) => {
            await gate(++server.writes);
            server.value = values.railVisibility ?? server.value;
            server.display = values.groupThreadsByProject;
          }) as never,
        },
      },
    },
  );
  const more = () => slot.getByRole("button", { name: /^More/, hidden: true });
  return {
    slot,
    server,
    more,
    open: () => (compact ? fireEvent.click(more()) : fireEvent.keyDown(more(), { key: "Enter" })),
    rail: () =>
      [...slot.container.querySelectorAll("[data-sidebar-navigation-item]")].map((tile) =>
        tile.getAttribute("data-sidebar-navigation-item"),
      ),
    pin: (label: string) =>
      slot.getByRole("menuitemcheckbox", { name: "Pin " + label + " to rail" }),
    row: (label: string | RegExp) => slot.getByRole("menuitem", { name: label }),
    resize: (compact: boolean) =>
      act(() => {
        narrow = compact;
        for (const listener of resized) listener();
      }),
  };
}

const checked = (element: HTMLElement) => element.getAttribute("aria-checked");
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

afterEach(() => {
  cleanup();
  disposeCaptainAvailability();
  window.matchMedia = originalMatchMedia;
});

describe("rail pins", () => {
  for (const compact of [false, true]) {
    describe(compact ? "in the compact sheet" : "in the desktop menu", () => {
      it("pins and unpins at once and keeps the menu open", async () => {
        const t = mount({ compact });
        t.open();
        assert.equal(t.slot.queryByText("Customize rail"), null);
        assert.equal(checked(t.pin("Docs")), "false");
        assert.equal(checked(t.pin("Source Control")), "true");
        fireEvent.pointerDown(t.pin("Docs"));
        fireEvent.pointerUp(t.pin("Docs"));
        fireEvent.click(t.pin("Docs"));
        assert.deepEqual(t.rail(), [SOURCE_CONTROL, SEARCH, "docs/docs"]);
        assert.equal(checked(t.pin("Docs")), "true");
        fireEvent.click(t.pin("Source Control"));
        assert.deepEqual(t.rail(), [SEARCH, "docs/docs"]);
        assert.equal(checked(t.pin("Source Control")), "false");
        await waitFor(() =>
          assert.equal(t.server.value, "docs/docs=Always show," + SOURCE_CONTROL + "=More"),
        );
        await settle();
        // The saved setting read by the rail has not caught up, and the pins hold.
        assert.deepEqual(t.rail(), [SEARCH, "docs/docs"]);
        assert.deepEqual(t.slot.inspection.sidebarNavigationCalls, []);
      });

      it("opens the item from the rest of its row", () => {
        const t = mount({ compact });
        t.open();
        fireEvent.click(t.row("Source Control"));
        assert.deepEqual(t.slot.inspection.sidebarNavigationCalls, [
          { method: "activate", itemId: SOURCE_CONTROL, target: "current" },
        ]);
        assert.equal(t.server.writes, 0);
      });

      it("puts a pin back and says so when saving fails, then saves a retry", async () => {
        const t = mount({
          compact,
          gate: async (write) => {
            if (write === 1) throw new Error("offline");
          },
        });
        t.open();
        fireEvent.click(t.pin("Docs"));
        assert.equal(checked(t.pin("Docs")), "true");
        const failure = await t.slot.findByText(/Could not save/);
        // The last line of the menu, after Server.
        assert.equal(failure.nextElementSibling === null, true);
        assert.equal(failure.previousElementSibling === t.row("Server"), true);
        assert.equal(checked(t.pin("Docs")), "false");
        assert.deepEqual(t.rail(), [SOURCE_CONTROL, SEARCH]);
        assert.equal(t.more().textContent, "!");
        assert.match(t.more().ariaLabel!, /Could not save/);
        fireEvent.click(t.pin("Docs"));
        await waitFor(() => assert.equal(t.server.value, "docs/docs=Always show"));
        await settle();
        assert.equal(checked(t.pin("Docs")), "true");
        assert.equal(t.slot.queryByText(/Could not save/), null);
      });
    });
  }

  it("loses no pin pressed while an earlier one is saving", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const t = mount({
      setting: "inbox/inbox=Always show",
      gate: (n) => (n === 1 ? held : settle()),
    });
    t.open();
    for (const label of ["Docs", "Skills", "Inbox", "SlopCop", "SlopCop"])
      fireEvent.click(t.pin(label));
    const rail = [SOURCE_CONTROL, SEARCH, "docs/docs", "skills/skills"];
    assert.deepEqual(t.rail(), rail);
    release();
    await waitFor(() => assert.equal(t.server.writes, 5));
    await settle();
    assert.equal(
      t.server.value,
      "docs/docs=Always show,skills/skills=Always show,inbox/inbox=More,slopcop/slopcop=More",
    );
    assert.deepEqual(t.rail(), rail);
  });

  it("drops only the pin whose save failed", async () => {
    const t = mount({
      gate: async (write) => {
        await settle();
        if (write === 1) throw new Error("offline");
      },
    });
    t.open();
    fireEvent.click(t.pin("Docs"));
    fireEvent.click(t.pin("Skills"));
    await waitFor(() => assert.equal(t.server.value, "skills/skills=Always show"));
    await settle();
    assert.equal(checked(t.pin("Docs")), "false");
    assert.equal(checked(t.pin("Skills")), "true");
    assert.ok(t.slot.getByText(/Could not save/));
  });

  it("clears a pin's failure once a later save of that pin works, and keeps another's", async () => {
    for (const [second, cleared] of [
      ["Docs", true],
      ["Skills", false],
    ] as const) {
      const t = mount({
        gate: async (write) => {
          await settle();
          if (write === 1) throw new Error("offline");
        },
      });
      t.open();
      fireEvent.click(t.pin("Docs"));
      fireEvent.click(t.pin(second));
      await waitFor(() => assert.notEqual(t.server.value, ""));
      await settle();
      assert.equal(t.slot.queryByText(/Could not save/) === null, cleared);
      assert.equal(t.more().textContent === "!", !cleared);
      cleanup();
    }
  });

  it("measures More only when it opens or a tile moves it, and never in the compact sheet", async () => {
    const menuAt = () =>
      document.querySelector<HTMLElement>("[data-radix-popper-content-wrapper]")!.style.transform;
    const { documentElement } = document;
    for (const side of ["clientWidth", "clientHeight"])
      Object.defineProperty(documentElement, side, { value: 900, configurable: true });
    for (const compact of [false, true]) {
      const t = mount({ compact });
      let reads = 0;
      // More sits below the rail's tiles. Reads by the menu's own positioning don't count.
      t.more().getBoundingClientRect = () => {
        if (/linear-rail/.test(new Error().stack!.split("\n")[2]!)) reads++;
        return new DOMRect(0, t.rail().length * 32, 28, 28);
      };
      t.open();
      assert.equal(reads, compact ? 0 : 1);
      fireEvent.click(t.pin("Docs"));
      assert.equal(reads, compact ? 0 : 2);
      // The save landing renders the rail again and moves nothing.
      await waitFor(() => assert.notEqual(t.server.value, ""));
      await settle();
      assert.equal(reads, compact ? 0 : 2);
      if (!compact) {
        assert.equal(menuAt(), "translate(32px, 64px)");
        fireEvent.keyDown(document.activeElement!, { key: "Escape" });
        await waitFor(() => assert.equal(t.slot.queryByRole("menu"), null));
        t.open();
        assert.equal(reads, 3);
        // Placed once, beside the button, not first where it stood last time.
        await settle();
        assert.equal(menuAt(), "translate(32px, 96px)");
      }
      cleanup();
    }
    Reflect.deleteProperty(documentElement, "clientWidth");
    Reflect.deleteProperty(documentElement, "clientHeight");
  });

  it("holds More where it stood when a phone-width window widened under it", async () => {
    const menuAt = () =>
      document.querySelector<HTMLElement>("[data-radix-popper-content-wrapper]")!.style.transform;
    const { documentElement } = document;
    for (const side of ["clientWidth", "clientHeight"])
      Object.defineProperty(documentElement, side, { value: 900, configurable: true });
    const { getBoundingClientRect } = HTMLElement.prototype;
    try {
      const t = mount({ compact: true });
      // Widening mounts another More button, so every one of them measures.
      HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
        return this.matches("button.gtd-tile[aria-haspopup]")
          ? new DOMRect(0, t.rail().length * 32, 28, 28)
          : getBoundingClientRect.call(this);
      };
      t.open();
      fireEvent.click(t.pin("Skills"));
      t.resize(false);
      await settle();
      assert.equal(menuAt(), "translate(32px, 96px)");
      fireEvent.click(t.pin("Docs"));
      await settle();
      assert.equal(t.rail().length, 4);
      assert.equal(menuAt(), "translate(32px, 96px)");
      // Back to the sheet and out again, it stands beside the button once more.
      t.resize(true);
      fireEvent.click(t.pin("Inbox"));
      t.resize(false);
      await settle();
      assert.equal(menuAt(), "translate(32px, 160px)");
    } finally {
      HTMLElement.prototype.getBoundingClientRect = getBoundingClientRect;
      Reflect.deleteProperty(documentElement, "clientWidth");
      Reflect.deleteProperty(documentElement, "clientHeight");
    }
  });

  it("draws the live setting's rail in the same order", () => {
    assert.deepEqual(mount({ setting: LIVE }).rail(), [
      SOURCE_CONTROL,
      SEARCH,
      "slopcop/slopcop",
      "agent-instructions/agent-instructions",
      "inbox/inbox",
    ]);
  });

  it("keeps a saved When badged item in More with its dot", () => {
    const t = mount({
      setting: "docs/docs=When badged," + SEARCH + "=When badged",
      list: items({ badge: { label: "2 updates", count: 2 } }),
    });
    assert.deepEqual(t.rail(), [SOURCE_CONTROL]);
    assert.equal(t.more().ariaLabel, "More, Docs: 2 updates");
    t.open();
    assert.equal(checked(t.pin("Docs")), "false");
    assert.ok(t.row("Docs · 2 updates").querySelector(".gtd-menu-dot"));
    // The button describes only what the rail does not show.
    fireEvent.click(t.pin("Docs"));
    assert.equal(t.more().ariaLabel, "More");
  });

  it("reaches a pin from its row and moves on from there with the keyboard", async () => {
    const t = mount();
    t.open();
    const press = (key: string) => fireEvent.keyDown(document.activeElement!, { key });
    const focused = () => document.activeElement?.getAttribute("aria-label");
    act(() => t.row("Docs").focus());
    press("ArrowRight");
    assert.equal(focused(), "Pin Docs to rail");
    press("ArrowRight");
    assert.equal(focused(), "Pin Docs to rail");
    assert.ok((await t.slot.findAllByText("Pin to rail")).length);
    assert.deepEqual(t.slot.inspection.sidebarNavigationCalls, []);
    press("ArrowLeft");
    assert.equal(focused(), "Docs");
    press("ArrowRight");
    press("ArrowDown");
    await waitFor(() => assert.equal(focused(), "Skills"));
    press("ArrowRight");
    press("ArrowUp");
    await waitFor(() => assert.equal(focused(), "Docs"));
    press("ArrowRight");
    press("Escape");
    await waitFor(() => assert.equal(t.slot.queryByRole("menu"), null));
  });

  it("unlights the hovered row when an arrow key leaves a pin", () => {
    const t = mount();
    t.open();
    const lit = () =>
      [...document.querySelectorAll("[data-last-hovered]")].map((row) => row.ariaLabel);
    for (const [hovered, name] of [
      [t.row("Search threads"), "Search threads"],
      [t.pin("Docs"), "Pin Docs to rail"],
    ] as const) {
      for (const key of ["ArrowLeft", "ArrowUp", "ArrowDown"]) {
        fireEvent.pointerEnter(hovered);
        act(() => t.pin("Docs").focus());
        assert.deepEqual(lit(), [name]);
        fireEvent.keyDown(t.pin("Docs"), { key });
        assert.deepEqual(lit(), [], key);
      }
    }
  });

  it("leaves Space on a pin to press it, even just after typing an item's name", async () => {
    const t = mount();
    t.open();
    const press = (key: string) => fireEvent.keyDown(document.activeElement!, { key });
    for (const key of "search") {
      press(key);
      await settle();
    }
    press("ArrowRight");
    assert.equal(press(" "), true);
    await settle();
    assert.equal(document.activeElement?.getAttribute("aria-label"), "Pin Search threads to rail");
  });

  it("moves from a disabled item's pin to its neighbors", () => {
    const t = mount({ list: items({ isDisabled: true }) });
    t.open();
    for (const [key, target] of [
      ["ArrowLeft", "Pin Docs to rail"],
      ["ArrowRight", "Pin Docs to rail"],
      ["ArrowUp", "Agent Instructions"],
      ["ArrowDown", "Skills"],
    ] as const) {
      act(() => t.pin("Docs").focus());
      fireEvent.keyDown(t.pin("Docs"), { key });
      assert.equal(document.activeElement?.getAttribute("aria-label"), target, key);
    }
  });

  it("keeps Display and Server in More, and saves Display's choice", async () => {
    const t = mount({ compact: true });
    t.open();
    assert.ok(t.row("Server"));
    fireEvent.click(t.row("Display"));
    fireEvent.click(t.slot.getByRole("menuitemradio", { name: "Flat list" }));
    await waitFor(() => assert.equal(t.server.display, false));
    await settle();
  });
});
