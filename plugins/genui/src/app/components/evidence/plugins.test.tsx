// @vitest-environment jsdom
import { act } from "react";
import { waitFor } from "@testing-library/react";
import type * as PluginSdkApp from "@get-bb/plugin-sdk/app";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { PluginInfo } from "../../../core/components/evidence/plugins";
import type { PluginsResult } from "../../../core/components/project/project";
import { UiRuntimeContext, type UiRuntime } from "../../block/runtime";
import type { Props } from "../../block/values";
import { Plugins } from "./plugins";

const project_plugins = vi.fn<(input: unknown) => Promise<PluginsResult>>();
let settle: (answer: PluginsResult) => void = () => {};

vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => ({
  ...(await importOriginal<typeof PluginSdkApp>()),
  experimental_Icon: ({ name }: { name: string }) => <i data-icon={name} />,
  experimental_PluginIcon: ({ pluginId }: { pluginId: string }) => (
    <i data-plugin-icon={pluginId} />
  ),
}));

function plugin(id: string, overrides: Partial<PluginInfo> = {}): PluginInfo {
  return {
    found: true,
    id,
    name: id,
    version: "0.1.0",
    icon: null,
    source: `path · ~/plugins/${id}`,
    sourceNotice: null,
    status: "running",
    statusDetail: null,
    ...overrides,
  };
}

/** No thread: Plugins reads BB itself, so it renders in the gallery too. */
function runtime(): UiRuntime {
  return {
    setValue() {},
    async run() {},
    openFile: null,
    loadImage: null,
    holdHeight: () => () => {},
    readText: null,
    loadVideo: null,
    superseded: false,
    threadId: null,
    blockKey: null,
  };
}

let slot: ReturnType<typeof renderSlot>;
beforeEach(() => {
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Object.defineProperty(Element.prototype, "animate", {
    configurable: true,
    value: () => ({ cancel() {} }),
  });
  project_plugins.mockReset();
  project_plugins.mockImplementation(() => new Promise((resolve) => (settle = resolve)));
});
afterEach(() => {
  slot.lifecycle.unmount();
  vi.unstubAllGlobals();
});

const Shown = ({ props }: { props: Props }) => (
  <UiRuntimeContext value={runtime()}>
    <Plugins props={props} />
  </UiRuntimeContext>
);

async function render(props: Props) {
  slot = renderSlot(
    { component: Shown } as never,
    { props } as never,
    { pluginId: "genui", rpc: { project_plugins } } as never,
  );
  await waitFor(() => expect(project_plugins).toHaveBeenCalledTimes(1));
}

const rows = () => [...slot.container.querySelectorAll("li")].map((row) => row.textContent);

describe("Plugins", () => {
  it("asks BB once for the ids named and shows each claim beside BB's state", async () => {
    await render({
      items: [
        { id: "genui", action: "reloaded" },
        { id: "source-control", action: "not-reloaded", note: "type-check fails" },
        { id: "old", action: "removed" },
        { id: "gone", action: "removed" },
      ],
    });
    expect(project_plugins.mock.calls).toEqual([
      [{ ids: ["genui", "source-control", "old", "gone"] }],
    ]);
    expect(
      slot.container.querySelector('output, [role="status"]')?.getAttribute("aria-label"),
    ).toBe("Loading plugins");
    await act(async () =>
      settle({
        ok: true,
        plugins: [
          plugin("genui", { name: "Generative UI", version: "0.3.2" }),
          plugin("source-control"),
          plugin("old"),
          { found: false, id: "gone" },
        ],
        fetchedAt: Date.now(),
      }),
    );
    await waitFor(() => expect(rows()).toHaveLength(4));
    expect(rows()).toEqual([
      "Generative UIgenuiv0.3.2ReloadedRunning·path · ~/plugins/genui",
      "source-controlv0.1.0Not reloadedRunning·path · ~/plugins/source-controltype-check fails",
      "oldv0.1.0RemovedRunning·path · ~/plugins/oldStill installed.",
      "goneRemovedNot installed",
    ]);
    expect(slot.container.querySelector("header")?.textContent).toContain("1 needs attention");
    expect(slot.container.querySelector('[data-plugin-icon="genui"]')).not.toBeNull();
    expect(project_plugins).toHaveBeenCalledTimes(1);
  });

  it("says why when BB can't list its plugins, and what is wrong with unreadable items", async () => {
    await render({ items: [{ id: "solo-fail", action: "reloaded" }] });
    await act(async () =>
      settle({
        ok: false,
        reason: "unavailable",
        message: "BB couldn't list its plugins: timeout",
      }),
    );
    await waitFor(() =>
      expect(slot.container.textContent).toContain("BB couldn't list its plugins: timeout"),
    );
    slot.lifecycle.rerender(<Shown props={{ items: [{ id: "genui", action: "restarted" }] }} />);
    expect(slot.container.textContent).toContain(
      '"genui" needs action installed, reloaded, removed or not-reloaded',
    );
  });
});
