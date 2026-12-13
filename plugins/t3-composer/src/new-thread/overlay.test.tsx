// @vitest-environment jsdom
import { createContext, useContext, useEffect, useMemo, useState, type ComponentType } from "react";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import type {
  ComposerSelection,
  NewThreadComposerProps,
  PluginCommandContext,
  NewThreadRequest,
} from "@get-bb/plugin-sdk/app";
import { afterEach, expect, it, vi, onTestFinished } from "vitest";
import plugin from "../../server";
import { stubMatchMedia } from "../../test-setup";
import { measureSheet } from "./popup";
import { draftKey, readSelection } from "./selection";

const { mutate, toThread } = vi.hoisted(() => ({ mutate: vi.fn(), toThread: vi.fn() }));
const options = {
  projectId: "proj_b",
  providerId: "codex",
  model: "chosen",
  reasoningLevel: "high",
  permissionMode: "auto",
  serviceTier: "fast",
  environment: { type: "project-default" },
} as const;

// Mount the app's registered T3 renderer inside the SDK composer. Only stub
// the editor view and unrelated settings, leaving the picker wiring intact.
let Renderer: ComponentType;
const TestHandle = createContext<{ selection: ComposerSelection; isEmpty: boolean } | null>(null);
vi.mock("../PromptBoxInternal", () => ({ PromptBoxInternal: () => null }));
vi.mock("../composer-settings/useSettingKeywords", () => ({ useSettingKeywords: () => {} }));
vi.mock("../captain-projects/useCaptainProjectGuard", () => ({ useCaptainProjectGuard: () => {} }));

// Like bb, only the prompt persists by draft key. Every picker loses its
// local state on unmount and must be seeded again by the popup.
function TestComposer(props: NewThreadComposerProps) {
  const [selection, setSelection] = useState(() => ({
    projectId: props.defaultProjectId ?? "",
    providerId: props.defaultProviderId ?? "",
    model: props.defaultModel ?? "",
    reasoningLevel: props.defaultReasoningLevel ?? "",
    permissionMode: props.defaultPermissionMode ?? "full",
    serviceTier: props.defaultServiceTier,
    environment: props.defaultEnvironment,
  }));
  const key = props.draftKey;
  if (!key) throw new Error("No draft key");
  const [text, setText] = useState(() => localStorage.getItem(key) ?? "");
  useEffect(() => {
    function sync(event: StorageEvent) {
      if (event.key === key) setText(event.newValue ?? "");
    }
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, [key]);
  const handle = useMemo(() => ({ selection, isEmpty: !text }), [selection, text]);
  const send = async () => {
    if (!selection.environment) throw new Error("Missing environment");
    const request: NewThreadRequest = {
      ...selection,
      environment: selection.environment,
      input: [{ type: "text", text, mentions: [] }],
      executionInputSources: { providerId: "explicit" },
    };
    try {
      await props.onSubmit(request);
      localStorage.removeItem(key);
    } catch {
      /* bb keeps failed drafts */
    }
  };
  return (
    <>
      <TestHandle.Provider value={handle}>
        <Renderer />
      </TestHandle.Provider>
      <button onClick={() => setSelection({ ...options })}>{selection.projectId}</button>
      <textarea
        aria-label="Prompt"
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          localStorage.setItem(key, e.target.value);
        }}
      />
      <button onClick={send}>Send</button>
    </>
  );
}
vi.mock("@get-bb/plugin-sdk/app", async (original) => ({
  ...(await original<typeof import("@get-bb/plugin-sdk/app")>()),
  useComposer: () => useContext(TestHandle),
  experimental_useComposerRenderer: () => ({ input: {} }),
  useBbNavigate: () => ({ toThread }),
  experimental_useRpcMutation: ({ method }: { method: string }) => ({
    mutate: (request: NewThreadRequest) => mutate(method, request),
  }),
  experimental_NewThreadComposer: TestComposer,
}));
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function mount() {
  const app = await loadPluginApp(() => import("../../app"));
  Renderer = app.composers[0]!.component;
  const command = app.commands.find((c) => c.id === "new-thread")!;
  expect(command.defaultShortcut).toMatchObject({ key: "n", mod: true });
  const slot = renderSlot(
    app.appOverlays.find((s) => s.id === "new-thread")!,
    {},
  );
  onTestFinished(() => slot.unmount());
  return async () => {
    await act(async () => {
      await command.run({ projectId: "proj_a" } as PluginCommandContext);
    });
  };
}

it("restores the typed draft and destination after unmount and forwards the request to spawn", async () => {
  const spawn = vi
    .fn()
    .mockRejectedValueOnce(new Error("Machine offline"))
    .mockResolvedValueOnce({ id: "thr_new" });
  const { bb, harness } = createFakePluginHost({
    pluginId: "t3-composer",
    sdk: { threads: { spawn } },
  });
  onTestFinished(() => harness.lifecycle.dispose());
  await plugin(bb);
  mutate.mockImplementation((method, request) => harness.behavior.callRpc(method, request));
  const open = await mount();
  await open();
  fireEvent.click(await screen.findByText("proj_a"));
  const prompt = screen.getByLabelText("Prompt");
  fireEvent.change(prompt, { target: { value: "Review onboarding" } });
  fireEvent.keyDown(prompt, { key: "Escape" });
  await waitFor(() => expect(prompt.isConnected).toBe(false));
  await open();
  expect(await screen.findByDisplayValue("Review onboarding")).toBeTruthy();
  expect(screen.getByText("proj_b")).toBeTruthy();
  fireEvent.click(screen.getByText("Send"));
  await screen.findByRole("alert");
  expect(toThread).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Send"));
  await waitFor(() => expect(toThread).toHaveBeenCalledWith("thr_new"));
  expect(spawn).toHaveBeenLastCalledWith({
    ...options,
    input: [{ type: "text", text: "Review onboarding", mentions: [] }],
    executionInputSources: { providerId: "explicit" },
    visibility: "visible",
    origin: "plugin",
    originPluginId: "t3-composer",
  });
  expect(readSelection()).toBeNull();
});

it("keeps the picked destination when an idle second popup receives the draft", async () => {
  const open = await mount();
  await mount();
  await open();
  const [a, b] = await screen.findAllByLabelText("Prompt");
  const [pick] = screen.getAllByText("proj_a");
  fireEvent.click(pick!);
  expect(readSelection()?.projectId).toBe("proj_b");
  fireEvent.change(a!, { target: { value: "Project 417 only" } });
  fireEvent(
    window,
    new StorageEvent("storage", { key: draftKey, newValue: localStorage.getItem(draftKey) }),
  );
  expect((b as HTMLTextAreaElement).value).toBe("Project 417 only");
  expect(readSelection()?.projectId).toBe("proj_b");
  const [closeA, closeB] = screen.getAllByLabelText("Close");
  fireEvent.click(closeB!);
  fireEvent.click(closeA!);
  await waitFor(() => expect(screen.queryByLabelText("Prompt")).toBeNull());
  await open();
  expect(screen.getAllByDisplayValue("Project 417 only")).toHaveLength(2);
  expect(screen.getAllByText("proj_b")).toHaveLength(2);
});

it("focuses the full-page draft for the command and sidebar without mounting another editor", async () => {
  const open = await mount();
  const page = document.body.appendChild(document.createElement("main"));
  onTestFinished(() => page.remove());
  page.id = "root-compose-main-panel";
  page.innerHTML =
    '<form data-promptbox><div contenteditable="true" tabindex="0">Page draft</div></form>';
  const editor = page.querySelector("div")!;
  await open();
  expect(document.activeElement).toBe(editor);
  editor.blur();
  expect(
    window.dispatchEvent(
      new CustomEvent("t3-composer:new-thread", { cancelable: true, detail: { projectId: null } }),
    ),
  ).toBe(false);
  expect(document.activeElement).toBe(editor);
  expect(editor.textContent).toBe("Page draft");
  expect(screen.queryByRole("dialog")).toBeNull();
});
it("labels the phone sheet with its single visible heading", async () => {
  stubMatchMedia((query) => query.includes("pointer: coarse"));
  const open = await mount();
  await open();
  const sheet = await screen.findByRole("dialog", { name: "New thread" });
  const heading = screen.getByRole("heading", { name: "New thread" });
  expect(sheet.getAttribute("aria-labelledby")).toBe(heading.id);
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
