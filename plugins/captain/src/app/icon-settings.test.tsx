// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { CaptainIcon } from "../contract/icon.ts";
import { captainContract } from "../contract/rpc.ts";
import { CAPTAIN, loadCaptainSlots } from "../../test/app-fixtures.ts";

// The upload's decode, held open so a test can finish it after a newer edit.
const decode = vi.hoisted(() => ({ finish: (_src: string) => {} }));
vi.mock("./icon-image.ts", () => ({
  iconImage: () =>
    new Promise<string>((resolve) => {
      decode.finish = resolve;
    }),
}));

const { captainIcons: section } = await loadCaptainSlots();
const PNG_URL = "data:image/png;base64,AAAA";
afterEach(cleanup);

function render(
  setIcon: (input: { icon: unknown }) => unknown = () => undefined,
  saved: unknown[] = [],
) {
  let icon: CaptainIcon = { kind: "icon", name: "Star" };
  const slot = renderSlot(section, {} as never, {
    experimental_rpcContract: captainContract,
    rpc: {
      captainIcons: () => ({ captains: [{ threadId: CAPTAIN, name: "Plugins", icon }] }),
      setIcon: (input: { icon: unknown }) => {
        saved.push(input.icon);
        const result = setIcon(input);
        icon = (input.icon ?? { kind: "default" }) as CaptainIcon;
        return result ?? icon;
      },
    } as never,
  });
  const setName = async (value: string) => {
    const field = (await slot.findByLabelText("Icon name for Plugins")) as HTMLInputElement;
    const initial = field.value;
    fireEvent.change(field, { target: { value } });
    fireEvent.click(slot.getByRole("button", { name: "Set icon" }));
    return { field, initial };
  };
  const upload = async () =>
    fireEvent.change(await slot.findByLabelText("Image for Plugins"), {
      target: { files: [new File(["png"], "crest.png", { type: "image/png" })] },
    });
  return { slot, saved, setName, upload };
}

async function expectBrainDropsStaleDecode(target: ReturnType<typeof render>) {
  await target.setName("Brain");
  await waitFor(() => expect(target.saved).toEqual([{ kind: "icon", name: "Brain" }]));
  await act(async () => decode.finish(PNG_URL));
  await new Promise((settle) => setTimeout(settle, 20));
  expect(target.saved).toEqual([{ kind: "icon", name: "Brain" }]);
}

test("a failed save keeps the name the user typed, with the reason", async () => {
  const { slot, setName } = render(() => {
    throw new Error("bb is offline");
  });
  const { field, initial } = await setName("Target");
  expect(initial).toBe("Star");
  await slot.findByText(/Not saved: .*bb is offline/u);
  expect(field.value).toBe("Target");
});

test("a save that lands clears the draft back to the stored name", async () => {
  const { saved, setName } = render();
  const { field } = await setName("target");
  await waitFor(() => expect(saved).toEqual([{ kind: "icon", name: "Target" }]));
  await waitFor(() => expect(field.value).toBe("Target"));
});

test("an upload that finishes after a newer edit is dropped", async () => {
  const view = render();
  await view.upload();
  await expectBrainDropsStaleDecode(view);
});

test("an upload from an unmounted row cannot save after Settings is reopened", async () => {
  const saved: unknown[] = [];
  const first = render(undefined, saved);
  await first.upload();
  first.slot.lifecycle.unmount();
  await expectBrainDropsStaleDecode(render(undefined, saved));
});
