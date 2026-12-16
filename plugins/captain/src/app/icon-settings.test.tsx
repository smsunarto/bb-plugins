// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import type { CaptainIcon } from "../contract/icon.ts";
import * as A from "../../test/app-fixtures.ts";

// The upload's decode, held open so a test can finish it after a newer edit.
const decode = vi.hoisted(() => ({ finish: (_src: string) => {} }));
vi.mock("./icon-image.ts", () => ({
  iconImage: () =>
    new Promise<string>((resolve) => {
      decode.finish = resolve;
    }),
}));

const { CAPTAIN, ui: U } = A;
const { captainIcons: section } = await A.loadCaptainSlots();
const PNG_URL = "data:image/png;base64,AAAA";
afterEach(cleanup);

function render(
  setIcon: (input: { icon: unknown }) => unknown = () => undefined,
  saved: unknown[] = [],
) {
  let icon: CaptainIcon = { kind: "icon", name: "Star" };
  const slot = A.renderCaptainSlot(
    section,
    {},
    {
      rpc: {
        captainIcons: () => ({ captains: [{ threadId: CAPTAIN, name: "Plugins", icon }] }),
        setIcon: (input: { icon: unknown }) => {
          saved.push(input.icon);
          const result = setIcon(input);
          icon = (input.icon ?? { kind: "default" }) as CaptainIcon;
          return result ?? icon;
        },
      },
    },
  );
  const setName = async (value: string) => {
    const field = (await slot.findByLabelText("Icon name for Plugins")) as HTMLInputElement;
    const initial = field.value;
    U.change(field, value);
    U.clickBtn(slot, "Set icon");
    return { field, initial };
  };
  const upload = async () =>
    fireEvent.change(await slot.findByLabelText("Image for Plugins"), {
      target: { files: [new File(["png"], "crest.png", { type: "image/png" })] },
    });
  return { slot, saved, setName, upload };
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

test.each([
  ["an upload that finishes after a newer edit is dropped", false],
  ["an upload from an unmounted row cannot save after Settings is reopened", true],
] as const)("%s", async (_name, reopen) => {
  const saved: unknown[] = [];
  const first = render(undefined, saved);
  await first.upload();
  let target = first;
  if (reopen) {
    first.slot.lifecycle.unmount();
    target = render(undefined, saved);
  }
  await target.setName("Brain");
  await waitFor(() => expect(saved).toEqual([{ kind: "icon", name: "Brain" }]));
  await act(async () => decode.finish(PNG_URL));
  await U.settle(20);
  expect(saved).toEqual([{ kind: "icon", name: "Brain" }]);
});
