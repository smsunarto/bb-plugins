// @vitest-environment jsdom
import type { experimental_copyToClipboard } from "@get-bb/plugin-sdk/app";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { act, fireEvent } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, expect, it, onTestFinished, vi } from "vite-plus/test";
import { compile } from "../../core/language";
import { LiveUi } from "./LiveUi";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const source = 'Button("Continue", [Copy("sample"), OpenUrl("https://example.org/")])';

function gallery(write: typeof experimental_copyToClipboard) {
  class Observer {
    observe() {}
    disconnect() {}
  }
  vi.stubGlobal("ResizeObserver", Observer);
  const { program, diagnostics } = compile(source);
  if (!program) throw new Error(JSON.stringify(diagnostics));
  const slot = renderSlot(
    { component: LiveUi },
    {
      source,
      program,
      compileDiagnostics: diagnostics,
      stateKey: "test:clipboard",
      data: new Map(),
      answers: { kind: "gallery" },
      gallery: { file: "Button-copy.ui", component: "Button", variant: "copy", open: null },
      openFile: null,
      loadImage: null,
      readText: null,
      loadVideo: null,
      threadId: null,
      blockKey: null,
    },
    {
      settings: { animations: false },
      experimental_copyToClipboard: write,
      openUrl: () => true,
    },
  );
  onTestFinished(slot.lifecycle.unmount);
  const copy = slot.getByRole("button", { name: "Copy" });
  const button = slot.getByRole("button", { name: "Continue" });
  return { copy, button, ...slot.inspection };
}

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it("writes the source during the click and clears the check on a failed retry", async () => {
  const write = vi
    .fn<typeof experimental_copyToClipboard>()
    .mockResolvedValueOnce(true)
    .mockResolvedValueOnce(false);
  const { copy, experimental_clipboardWrites: writes } = gallery(write);
  expect(writes).toEqual([]);
  await act(async () => {
    fireEvent.click(copy);
    expect(writes).toEqual([{ text: source }]);
  });
  expect(copy.querySelector('[data-icon="Check"]')).toBeTruthy();
  expect(toast.success).toHaveBeenCalledExactlyOnceWith("Source copied");

  await act(async () => {
    fireEvent.click(copy);
  });
  expect(writes).toEqual([{ text: source }, { text: source }]);
  expect(copy.querySelector('[data-icon="Copy"]')).toBeTruthy();
  expect(toast.success).toHaveBeenCalledTimes(1);
  expect(toast.error).toHaveBeenCalledExactlyOnceWith("Couldn't copy the source");
});

it("keeps a late success from overwriting a newer failure", async () => {
  let finish!: (result: boolean) => void;
  const pending = new Promise<boolean>((resolve) => {
    finish = resolve;
  });
  const write = vi
    .fn<typeof experimental_copyToClipboard>()
    .mockReturnValueOnce(pending)
    .mockRejectedValueOnce(new Error("raw clipboard error"));
  const { copy } = gallery(write);
  fireEvent.click(copy);
  await act(async () => {
    fireEvent.click(copy);
  });
  await act(async () => finish(true));
  expect(copy.querySelector('[data-icon="Copy"]')).toBeTruthy();
  expect(toast.success).not.toHaveBeenCalled();
  expect(toast.error).toHaveBeenCalledExactlyOnceWith("Couldn't copy the source");
});

it("runs the next action after a successful Copy", async () => {
  const { button, experimental_clipboardWrites: writes, navigateCalls } = gallery(async () => true);
  await act(async () => {
    fireEvent.click(button);
    expect(writes).toEqual([{ text: "sample" }]);
    expect(navigateCalls).toEqual([]);
  });
  expect(navigateCalls).toEqual([{ method: "openUrl", url: "https://example.org/" }]);
  expect(toast.success).toHaveBeenCalledExactlyOnceWith("Copied");
  expect(toast.error).not.toHaveBeenCalled();
});

it.each<[string, typeof experimental_copyToClipboard]>([
  ["declined", async () => false],
  [
    "rejected",
    async () => {
      throw new Error("raw clipboard error");
    },
  ],
  [
    "unavailable",
    () => {
      throw new Error("missing runtime");
    },
  ],
])("stops the sequence and reports one friendly error when Copy is %s", async (_, write) => {
  const { button, navigateCalls } = gallery(write);
  const writeText = vi.fn(async () => {});
  vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
  await act(async () => {
    fireEvent.click(button);
  });
  expect(writeText).not.toHaveBeenCalled();
  expect(navigateCalls).toEqual([]);
  expect(toast.success).not.toHaveBeenCalled();
  expect(toast.error).toHaveBeenCalledExactlyOnceWith("Couldn't copy to the clipboard");
});
