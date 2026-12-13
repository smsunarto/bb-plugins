// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { NewThreadComposerProps, PluginCommandContext } from "@get-bb/plugin-sdk/app";
import { afterEach, expect, it, vi } from "vitest";
import { measureSheet } from "./popup";

const { mutate, toThread } = vi.hoisted(() => ({ mutate: vi.fn(), toThread: vi.fn() }));
vi.mock("@get-bb/plugin-sdk/app", async (original) => ({
  ...(await original<typeof import("@get-bb/plugin-sdk/app")>()),
  useBbNavigate: () => ({ toThread }),
  experimental_useRpcMutation: () => ({ mutate }),
  experimental_NewThreadComposer: ({
    draftKey,
    defaultProjectId,
    onSubmit,
  }: NewThreadComposerProps) => (
    <button
      data-key={draftKey}
      onClick={() =>
        void Promise.resolve(
          onSubmit({ projectId: defaultProjectId } as Parameters<typeof onSubmit>[0]),
        ).catch(() => {})
      }
    >
      Send
    </button>
  ),
}));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("opens by command, reuses the draft after Escape and navigates only after successful submission", async () => {
  const app = await loadPluginApp(() => import("../../app"));
  const command = app.commands.find((c) => c.id === "new-thread")!;
  expect(command.defaultShortcut).toMatchObject({ key: "n", mod: true });
  const slot = renderSlot(
    app.appOverlays.find((s) => s.id === "new-thread")!,
    {},
  );
  const open = async () => {
    await act(async () => {
      await command.run({ projectId: "proj_a" } as PluginCommandContext);
    });
    return screen.findByText("Send");
  };
  const send = await open();
  const key = send.dataset.key;
  expect(key).toBeTruthy();
  fireEvent.keyDown(send, { key: "Escape" });
  await waitFor(() => expect(screen.queryByText("Send")).toBeNull());
  const again = await open();
  expect(again.dataset.key).toBe(key);
  mutate
    .mockRejectedValueOnce(new Error("Machine offline"))
    .mockResolvedValueOnce({ threadId: "thr_new" });
  fireEvent.click(again);
  await screen.findByText("Machine offline");
  expect(toThread).not.toHaveBeenCalled();
  fireEvent.click(again);
  await waitFor(() => expect(toThread).toHaveBeenCalledWith("thr_new"));
  expect(mutate).toHaveBeenCalledWith({ projectId: "proj_a" });
  expect(screen.queryByText("Send")).toBeNull();
  slot.unmount();
});

it("reserves the phone toolbar and context rows independently of draft height", () => {
  let resize!: (height: number) => void;
  const disconnect = vi.fn();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: ResizeObserverCallback) {
        resize = (height) =>
          callback(
            [{ contentRect: { height } } as ResizeObserverEntry],
            this as unknown as ResizeObserver,
          );
      }
      observe() {}
      disconnect = disconnect;
    },
  );
  const body = document.createElement("div");
  const editor = body.appendChild(document.createElement("div"));
  editor.dataset.promptboxEditorScroll = "";
  let height = 48;
  Object.defineProperty(editor, "offsetHeight", { get: () => height });
  const stop = measureSheet(body);
  resize(304);
  expect(body.style.getPropertyValue("--t3-sheet-controls")).toBe("256px");
  height = 420;
  resize(676);
  expect(body.style.getPropertyValue("--t3-sheet-controls")).toBe("256px");
  resize(720);
  expect(body.style.getPropertyValue("--t3-sheet-controls")).toBe("300px");
  stop();
  expect(disconnect).toHaveBeenCalled();
});
