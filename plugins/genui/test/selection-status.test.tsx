// @vitest-environment jsdom
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type * as PluginSdkApp from "@get-bb/plugin-sdk/app";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { failedRead } from "@bb-plugins/testing/unanswered";
import { SelectionStatus } from "../src/app/block/SelectionStatus";
import { selectionInputSchema } from "../src/contract/selections";
import { Selections } from "../src/server/selections";

// The test slot answers settings at once; a test may hold them back.
const settings = vi.hoisted(() => ({ held: false }));
vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => {
  const sdk = await importOriginal<typeof PluginSdkApp>();
  const useSettings = () => {
    const state = sdk.useSettings();
    return settings.held ? { ...state, values: undefined, isLoading: true } : state;
  };
  return { ...sdk, useSettings };
});

function mount(threadId: string, enabled = true) {
  const store = new Selections();
  const block = "window";
  const props = { threadId, block, edited: false, values: { days: 7 } };
  const slot = renderSlot({ component: SelectionStatus }, props, {
    pluginId: "genui",
    settings: { shareSelections: enabled },
    rpc: {
      read_selections: () => store.read(threadId),
      share_selection: (input) => store.update(selectionInputSchema.parse(input)),
    },
  });
  onTestFinished(() => slot.lifecycle.unmount());
  return {
    slot,
    edit(days: number) {
      slot.lifecycle.rerender(<SelectionStatus {...props} edited values={{ days }} />);
    },
    writes: () => slot.inspection.rpcCalls.filter((call) => call.method === "share_selection"),
  };
}

it("sends just the latest edit when the client reconnects", async () => {
  const { slot, edit, writes } = mount("reconnected");
  await slot.behavior.setRealtimeConnectionState("reconnecting");
  edit(30);
  edit(60);
  await slot.findByText("Selection offline");
  expect(writes()).toHaveLength(0);
  await slot.behavior.setRealtimeConnectionState("connected");
  await slot.findByText(/days = 60/);
  expect(writes()).toHaveLength(1);
});

const waiting = (container: Element) =>
  container.querySelector('[aria-label="Loading the shared selection"]');

it("says a list failed, and shimmers again once Retry is pressed", async () => {
  const { read, retry } = failedRead();
  const props = { threadId: "broken", block: "window", edited: false, values: { days: 7 } };
  const slot = renderSlot({ component: SelectionStatus }, props, {
    pluginId: "genui",
    settings: { shareSelections: true },
    rpc: { read_selections: read },
  });
  onTestFinished(() => slot.lifecycle.unmount());
  await retry(slot.container);
  expect(waiting(slot.container)).not.toBeNull();
});
