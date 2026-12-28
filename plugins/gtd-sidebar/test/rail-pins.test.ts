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
  setWindowMatchMedia((query) => compact && query === COMPACT_VIEWPORT_QUERY);
  const server = { value: setting, writes: 0 };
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
          updateSettings: (async ({ values }: { values: { railVisibility: string } }) => {
            await gate(++server.writes);
            server.value = values.railVisibility;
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
        await t.slot.findByText(/Could not save/);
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
    press(" ");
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
});
