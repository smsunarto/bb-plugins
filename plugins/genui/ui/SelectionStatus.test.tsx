// @vitest-environment jsdom
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { fireEvent, waitFor } from "@testing-library/react";
import { expect, it, onTestFinished } from "vitest";
import { SelectionStatus } from "./SelectionStatus";
import { selectionInput, Selections } from "../selections";

function mount(threadId: string, enabled = true) {
  const store = new Selections();
  const block = "window";
  const props = { threadId, block, edited: false, values: { days: 7 } };
  const slot = renderSlot({ component: SelectionStatus }, props, {
    pluginId: "genui",
    settings: { shareSelections: enabled },
    rpc: {
      read_selections: () => store.read(threadId),
      share_selection: (input) => store.update(selectionInput.parse(input)),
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
