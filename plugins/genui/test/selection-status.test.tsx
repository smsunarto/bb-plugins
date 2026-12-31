// @vitest-environment jsdom
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { fireEvent, waitFor } from "@testing-library/react";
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

it("coalesces rapid edits, reads back the saved selection and clears without changing the draft", async () => {
  const { slot, edit, writes } = mount("saved");
  expect(writes()).toHaveLength(0);
  edit(15);
  edit(30);
  await slot.findByText(/days = 30/);
  expect(writes()).toHaveLength(1);
  fireEvent.click(slot.getByRole("button", { name: "Clear shared selection" }));
  await waitFor(() => expect(writes()).toHaveLength(2));
  await slot.findByText("Agent can read filter changes");
  expect(slot.inspection.composer.text).toBe("");
});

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

it("keeps local changes private when sharing is disabled", () => {
  const { slot, edit } = mount("disabled", false);
  edit(45);
  expect(slot.inspection.rpcCalls).toHaveLength(0);
  expect(slot.queryByRole("status")).toBeNull();
});

const waiting = (container: Element) =>
  container.querySelector('[aria-label="Loading the shared selection"]');

it("keeps its row and says nothing until the first list of a new connection is in", async () => {
  let answer!: (list: []) => void;
  const props = { threadId: "first", block: "window", edited: false, values: { days: 7 } };
  const slot = renderSlot({ component: SelectionStatus }, props, {
    pluginId: "genui",
    settings: { shareSelections: true },
    realtimeConnectionState: "connecting",
    rpc: { read_selections: () => new Promise<[]>((resolve) => (answer = resolve)) },
  });
  onTestFinished(() => slot.lifecycle.unmount());
  const row = slot.container.firstElementChild;
  expect(waiting(slot.container)).not.toBeNull();
  expect(slot.container.textContent).toBe("");
  // Nor while it reconnects, or once it has.
  for (const state of ["reconnecting", "connected"] as const) {
    await slot.behavior.setRealtimeConnectionState(state);
    expect(waiting(slot.container)).not.toBeNull();
    expect(slot.container.textContent).toBe("");
  }
  await waitFor(() => expect(answer).toBeDefined());
  answer([]);
  await slot.findByText("Agent can read filter changes");
  expect(waiting(slot.container)).toBeNull();
  expect(slot.container.firstElementChild).toBe(row);
});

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

it("keeps the last shared values, without the failure, while a refresh that failed runs again", async () => {
  const { read, retry } = failedRead();
  const shared = [{ block: "window", revision: 1, values: { days: 7 } }];
  let reads = 0;
  const props = { threadId: "refresh", block: "window", edited: false, values: { days: 7 } };
  const slot = renderSlot({ component: SelectionStatus }, props, {
    pluginId: "genui",
    settings: { shareSelections: true },
    rpc: {
      read_selections: () => (++reads === 1 ? shared : read()) as never,
      share_selection: () => true,
    },
  });
  onTestFinished(() => slot.lifecycle.unmount());
  await slot.findByText(/days = 7/);
  // Sharing an edit reads the list again, which fails.
  slot.lifecycle.rerender(<SelectionStatus {...props} edited values={{ days: 30 }} />);
  await slot.findByText("Couldn't sync selection");
  await retry(slot.container);
  expect(slot.container.textContent).toContain("days = 7");
  expect(slot.container.querySelector("button")?.disabled).toBe(true);
});

it("keeps its row while the setting that turns it on loads", () => {
  settings.held = true;
  onTestFinished(() => void (settings.held = false));
  const { slot } = mount("setting");
  expect(waiting(slot.container)).not.toBeNull();
  expect(slot.inspection.rpcCalls).toHaveLength(0);
});
