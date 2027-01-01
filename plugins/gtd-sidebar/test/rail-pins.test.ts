import assert from "node:assert/strict";
import { afterEach, describe, it } from "vite-plus/test";
import { type ComponentType } from "react";
import type {
  ExperimentalSidebarNavigationItem,
  ExperimentalSidebarNavigationProps,
} from "@get-bb/plugin-sdk/app";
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
  component = LinearRail,
}: {
  setting?: string;
  compact?: boolean;
  list?: ExperimentalSidebarNavigationItem[];
  /** Runs before the nth write (from 1) lands. Throw to fail it. */
  gate?: (write: number) => Promise<void>;
  component?: ComponentType<ExperimentalSidebarNavigationProps>;
} = {}) {
  setWindowMatchMedia((query) => compact && query === COMPACT_VIEWPORT_QUERY);
  const server = { value: setting, writes: 0, display: undefined as boolean | undefined };
  const slot = renderSlot(
    { component },
    { isCompactViewport: compact, placement: "rail", experimental_Original: () => null },
    {
      settings: { railVisibility: setting },
      sidebarNavigation: { items: list, activeItemId: null },
      sdk: {
        subscribe: () => () => {},
        plugins: {
          list: async () => ({ plugins: [] }),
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
