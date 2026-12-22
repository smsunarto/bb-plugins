// @vitest-environment jsdom
import { pushDispatchToast } from "../background-fire/toast-store";
import { COMPACT_VIEWPORT_QUERY } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { createContext, useContext, useEffect, useMemo, useState, type ComponentType } from "react";
import { act, cleanup, fireEvent, screen, waitFor, render } from "@testing-library/react";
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
import { popupModel, rememberModel } from "./model";
import { PopupEditor } from "./overlay";
import { defaults } from "./presets";
import { ComposerModelControls } from "../model-picker/ComposerModelControls";
import { measureSheet } from "./popup";

const { mutate, toThread, toPluginPanel } = vi.hoisted(() => ({
  mutate: vi.fn(),
  toThread: vi.fn(),
  toPluginPanel: vi.fn(),
}));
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
const code = defaults[0]!,
  chat = defaults[1]!;
const places = {
  projects: defaults.map(({ projectId: id }) => ({ id })),
  hosts: [{ id: chat.hostId }],
};
let ready = true;
let publishPlaces: (value: boolean) => void;
const apply = vi.fn(async (s: ComposerSelection) => s);
vi.mock("../machine-picker/machine-data", () => ({
  useCurrentPlaces: () => {
    const [loaded, publish] = useState(ready);
    publishPlaces = publish;
    return loaded ? places : {};
  },
}));
const TestHandle = createContext<{
  selection: ComposerSelection;
  isEmpty: boolean;
  setSelection: (change: ComposerSelection) => Promise<ComposerSelection>;
} | null>(null);
let voiceState = "idle";
let withPicker = false;
let loadingCatalog = false;
let stockCode = false;
let resolvingEnvironment = false;
const restoreFailure =
  vi.fn<() => "refused" | "rejected" | Promise<"partial" | "success"> | undefined>();
function TestHostPicker() {
  const handle = useContext(TestHandle);
  return (
    <>
      <button onClick={() => void handle?.setSelection({ reasoningLevel: "high" })}>
        Host effort
      </button>
      <button
        onClick={() => void handle?.setSelection({ providerId: "codex", model: "host-choice" })}
      >
        Host model
      </button>
    </>
  );
}
vi.mock("../PromptBoxInternal", () => ({
  PromptBoxInternal: () => (
    <div data-promptbox="">
      <span data-testid="editor-mount" />
      {withPicker && <ComposerModelControls fallback={<TestHostPicker />} />}
    </div>
  ),
}));
vi.mock("../model-picker/catalog", async (original) => ({
  ...(await original<typeof import("../model-picker/catalog")>()),
  useModelCatalog: () => ({
    describe: () => ({
      id: "codex",
      reasoningLevels: [
        { id: "low", label: "Low" },
        { id: "high", label: "High" },
      ],
    }),
    catalogFor: () =>
      loadingCatalog
        ? { status: "loading", models: [] }
        : {
            status: "ready",
            models: [
              {
                model: "chosen",
                displayName: "Chosen",
                defaultReasoningEffort: "low",
                supportedReasoningEfforts: [
                  { reasoningEffort: "low" },
                  { reasoningEffort: "high" },
                ],
              },
            ],
          },
  }),
}));
vi.mock("../model-picker/model-shortcuts", async (original) => ({
  ...(await original<typeof import("../model-picker/model-shortcuts")>()),
  useKeybindings: () => [],
}));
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
    ...(withPicker ? { ...options, reasoningLevel: "low" } : {}),
  }));
  const editorRef = useContext(PopupEditor);
  const key = props.draftKey;
  if (!key) throw new Error("No draft key");
  const [busy, setBusy] = useState(false);
  const [text, setText] = useState(() => localStorage.getItem(key) ?? "");
  useEffect(() => {
    function sync(event: StorageEvent) {
      if (event.key === key) setText(event.newValue ?? "");
    }
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, [key]);
  // BB keeps the composer handle stable while publishing new selections.
  const stableHandle = useMemo(() => ({}), []);
  const handle = useMemo(
    () =>
      Object.assign(withPicker ? stableHandle : {}, {
        selection: resolvingEnvironment
          ? { ...selection, environment: undefined }
          : { ...selection },
        scope: { kind: "new-thread" },
        key,
        setSelection: withPicker
          ? async (change: ComposerSelection) => {
              const failure = change.reasoningLevel === "high" && restoreFailure();
              if (failure) {
                if (failure === "rejected") throw new Error("Restore failed");
                if (failure === "refused") return selection;
                if ((await failure) === "partial") {
                  const partial = {
                    ...selection,
                    permissionMode: change.permissionMode ?? selection.permissionMode,
                  };
                  setSelection(partial);
                  return partial;
                }
              }
              const next = { ...selection, ...change };
              setSelection(next);
              return next;
            }
          : apply,
        isEmpty: !text,
      }),
    [stableHandle, selection, text, key],
  );
  const handleSubmit = async () => {
    if (!selection.environment) throw new Error("Missing environment");
    const request: NewThreadRequest = {
      ...selection,
      environment: selection.environment,
      input: [{ type: "text", text, mentions: [] }],
      executionInputSources: { providerId: "explicit" },
    };
    // bb clears the submitted draft before dispatch and restores it on failure.
    setBusy(true);
    localStorage.removeItem(key);
    setText("");
    try {
      await props.onSubmit(request);
    } catch {
      localStorage.setItem(key, text);
      setText(text);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <TestHandle.Provider value={handle}>
        <Renderer />
      </TestHandle.Provider>
      <button
        onClick={() =>
          setSelection({ ...selection, permissionMode: "auto", reasoningLevel: "low" })
        }
      >
        Manual
      </button>
      <output>
        {selection.permissionMode}/{selection.reasoningLevel}
      </output>
      <button onClick={() => setSelection({ ...options })}>{selection.projectId}</button>
      <textarea
        ref={(node) => {
          if (editorRef && editorRef !== "passive") editorRef.current = node;
        }}
        data-draft-key={key}
        data-model={selection.providerId + "/" + selection.model}
        aria-label="Prompt"
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          localStorage.setItem(key, e.target.value);
        }}
      />
      <button disabled={busy} onClick={handleSubmit}>
        Send
      </button>
    </>
  );
}
vi.mock("@get-bb/plugin-sdk/app", async (original) => ({
  ...(await original<typeof import("@get-bb/plugin-sdk/app")>()),
  useSettings: () => ({
    values: {
      newThreadPresets: JSON.stringify([
        stockCode ? code : { ...code, reasoningLevel: "high" },
        { ...chat, permissionMode: "full", reasoningLevel: "high" },
        defaults[2],
      ]),
    },
  }),
  useComposer: () => useContext(TestHandle),
  experimental_useComposerRenderer: () => ({
    input: {
      surface: "new-thread",
      id: useContext(PopupEditor) ? "popup" : "root-compose-prompt",
      submission: {},
      voice: { state: voiceState },
    },
  }),
  useBbNavigate: () => ({ toThread, toPluginPanel }),
  experimental_useRpcMutation: ({ method }: { method: string }) => ({
    mutate: (request: NewThreadRequest) => mutate(method, request),
  }),
  experimental_NewThreadComposer: TestComposer,
}));
afterEach(() => {
  voiceState = "idle";
  ready = true;
  withPicker = false;
  loadingCatalog = false;
  stockCode = false;
  resolvingEnvironment = false;
  restoreFailure.mockReset();
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function mount(toCompose = vi.fn()) {
  const app = await loadPluginApp(() => import("../../app"));
  Renderer = app.composers[0]!.component;
  const Pending = app.navPanels.find((p) => p.path === "starting")!.component;
  toPluginPanel.mockImplementation((_path: string, { subPath }: { subPath: string }) => {
    render(<Pending subPath={subPath} />);
  });
  const command = app.commands.find((c) => c.id === "new-thread")!;
  expect(command.defaultShortcut).toMatchObject({ key: "n", mod: true });
  const slot = renderSlot(
    app.appOverlays.find((s) => s.id === "new-thread")!,
    {},
  );
  onTestFinished(() => slot.unmount());
  return async (projectId = "proj_a") => {
    await act(async () => {
      await command.run({ projectId, navigate: { toCompose } } as unknown as PluginCommandContext);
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
  expect(screen.queryByRole("radio", { checked: true })).toBeNull();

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
  await open();
  expect(await screen.findByText("proj_a")).toBeTruthy();
  expect((screen.getByLabelText("Prompt") as HTMLTextAreaElement).value).toBe("");
});

it("seeds a fresh popup with the explicit model, but preserves an unfinished draft's model", async () => {
  const open = await mount();
  rememberModel(options);
  await open();
  const editor = await screen.findByLabelText("Prompt");
  expect(editor.getAttribute("data-model")).toBe("codex/chosen");
  fireEvent.change(editor, { target: { value: "in progress" } });
  fireEvent.click(screen.getByLabelText("Close"));
  rememberModel({ providerId: "second", model: "other" });
  await open();
  const restored = await screen.findByDisplayValue("in progress");
  expect(restored.getAttribute("data-model")).toBe("codex/chosen");
  fireEvent.change(restored, { target: { value: "" } });
  fireEvent.click(screen.getByLabelText("Close"));
  await open();
  expect((await screen.findByLabelText("Prompt")).getAttribute("data-model")).toBe("second/other");
});

it("retains an inherited project when reopening from another thread until the draft is emptied", async () => {
  const open = await mount();
  await open("proj_inherited");
  const prompt = await screen.findByLabelText("Prompt");
  fireEvent.change(prompt, { target: { value: "Inherited project only" } });
  fireEvent.keyDown(prompt, { key: "Escape" });
  await waitFor(() => expect(prompt.isConnected).toBe(false));
  await open("proj_personal");
  const restored = await screen.findByDisplayValue("Inherited project only");
  expect(screen.getByText("proj_inherited")).toBeTruthy();
  fireEvent.change(restored, { target: { value: "" } });
  fireEvent.click(screen.getByLabelText("Close"));
  await open("proj_personal");
  expect(await screen.findByText("proj_personal")).toBeTruthy();
});

it("isolates both text and picker state across two tab overlays", async () => {
  const open = await mount();
  await mount();
  await open();
  const [a, b] = await screen.findAllByLabelText("Prompt");
  const key = a!.dataset.draftKey!;
  expect(key).not.toBe(b!.dataset.draftKey);
  fireEvent.click(screen.getAllByText("proj_a")[0]!);
  fireEvent.change(a!, { target: { value: "Project 417 only" } });
  fireEvent(window, new StorageEvent("storage", { key, newValue: localStorage.getItem(key) }));
  expect((b as HTMLTextAreaElement).value).toBe("");
  fireEvent.change(b!, { target: { value: "Personal only" } });
  const [closeA, closeB] = screen.getAllByLabelText("Close");
  fireEvent.click(closeB!);
  fireEvent.click(closeA!);
  await waitFor(() => expect(screen.queryByLabelText("Prompt")).toBeNull());
  await open("proj_personal");
  const first = await screen.findByDisplayValue("Project 417 only");
  const second = screen.getByDisplayValue("Personal only");
  expect(first.closest('[role="dialog"]')?.textContent).toContain("proj_b");
  expect(second.closest('[role="dialog"]')?.textContent).toContain("proj_a");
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

it("focuses the prompt for a keyboard command on a coarse pointer", async () => {
  stubMatchMedia((query) => query.includes("pointer: coarse"));
  const open = await mount();
  await open();
  const prompt = await screen.findByLabelText("Prompt");
  expect(document.activeElement).toBe(prompt);
});

it("moves focus from a touch-opened sheet to the prompt when the keyboard reverses dismissal", async () => {
  stubMatchMedia((query) => query.includes("pointer: coarse"));
  vi.stubGlobal("CSS", { supports: () => true });
  const open = await mount();
  act(() => {
    window.dispatchEvent(
      new CustomEvent("t3-composer:new-thread", { detail: { projectId: null } }),
    );
  });
  const prompt = (await screen.findByLabelText("Prompt")) as HTMLTextAreaElement;
  const sheet = screen.getByRole("dialog");
  expect(document.activeElement).toBe(sheet);
  prompt.focus();
  fireEvent.change(prompt, { target: { value: "acx" } });
  fireEvent.click(screen.getByLabelText("Close"));
  expect(sheet.dataset.state).toBe("closed");
  await open();
  expect(sheet.dataset.state).toBe("open");
  expect(document.activeElement).toBe(prompt);
  expect(prompt.value).toBe("acx");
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

it("leaves typing alone and cancels a pending open on Escape", async () => {
  const open = await mount();
  await act(async () => {
    window.dispatchEvent(
      new CustomEvent("t3-composer:new-thread", { detail: { projectId: null } }),
    );
    for (const key of ["a", "Backspace", "c"])
      expect(fireEvent.keyDown(window, { key })).toBe(true);
    expect(fireEvent.keyDown(window, { key: "Escape" })).toBe(false);
    await import("./popup");
  });
  expect(screen.queryByRole("dialog")).toBeNull();
  await open();
  const prompt = (await screen.findByLabelText("Prompt")) as HTMLTextAreaElement;
  expect(prompt.value).toBe("");
  fireEvent.change(prompt, { target: { value: "ab" } });
  fireEvent.click(screen.getByLabelText("Close"));
  await waitFor(() => expect(prompt.isConnected).toBe(false));
  act(() => {
    window.dispatchEvent(
      new CustomEvent("t3-composer:new-thread", { detail: { projectId: null } }),
    );
  });
  const restored = screen.getByLabelText("Prompt") as HTMLTextAreaElement;
  expect(restored).not.toBe(prompt);
  expect(restored.value).toBe("ab");
});

function phone() {
  vi.stubGlobal("innerWidth", 390);
  stubMatchMedia((query) => query === COMPACT_VIEWPORT_QUERY);
}

// gtd-sidebar runs each caller's page action only when dispatch returns true.
it.each([
  ["rail", "proj_a", document.createElement("button")],
  ["inbox FAB", null, undefined],
  ["thread header menu", "proj_b", null],
] as const)("leaves the %s page action intact at 390px", async (_, projectId, opener) => {
  phone();
  await mount();
  const request = new CustomEvent("t3-composer:new-thread", {
    cancelable: true,
    detail: { projectId, opener },
  });
  expect(window.dispatchEvent(request)).toBe(true);
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("routes the New thread command bound to Mod+N to compose at 390px", async () => {
  phone();
  const page = vi.fn();
  const open = await mount(page);
  await open();
  expect(page).toHaveBeenCalledWith({ projectId: "proj_a", focusPrompt: true });
  expect(screen.queryByRole("dialog")).toBeNull();
});

function rotatingViewport() {
  const viewport = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal("matchMedia", (query: string) =>
    query.includes(COMPACT_VIEWPORT_QUERY)
      ? viewport
      : Object.assign(new EventTarget(), { matches: false }),
  );
  return (compact: boolean) =>
    act(() => {
      viewport.matches = compact;
      viewport.dispatchEvent(new Event("change"));
    });
}

it.each(["rotate", "supersede", "escape"])(
  "settles a pending desktop open after %s",
  async (action) => {
    const rotate = rotatingViewport();
    await mount();
    const request = (projectId: string) =>
      window.dispatchEvent(
        new CustomEvent("t3-composer:new-thread", { cancelable: true, detail: { projectId } }),
      );
    // Keep both invocations in one turn, before the dynamic import can settle.
    await act(async () => {
      expect(request("proj_a")).toBe(false);
      rotate(true);
      if (action === "supersede") {
        expect(request("proj_b")).toBe(true);
      }
      if (action === "escape") fireEvent.keyDown(window, { key: "Escape" });
      await import("./popup");
    });
    if (action === "rotate") expect(await screen.findByText("proj_a")).toBeTruthy();
    else expect(screen.queryByRole("dialog")).toBeNull();
  },
);

it.each([
  { outcome: "resolve", roundTrip: true },
  { outcome: "reject", roundTrip: true },
  { outcome: "resolve", roundTrip: false },
  { outcome: "reject", roundTrip: false },
])(
  "retains the sending editor on rotation ($outcome, round trip $roundTrip)",
  async ({ outcome, roundTrip }) => {
    const rotate = rotatingViewport();
    const open = await mount();
    await open();
    fireEvent.click(await screen.findByText("proj_a"));
    const editor = screen.getByLabelText("Prompt");
    const dialog = screen.getByRole("dialog");
    function sameEditor() {
      expect(screen.getByRole("dialog", { hidden: true })).toBe(dialog);
      expect(screen.getByLabelText("Prompt")).toBe(editor);
      expect(screen.getByText("proj_b")).toBeTruthy();
    }
    fireEvent.change(editor, { target: { value: "First draft" } });
    let settle!: () => void;
    mutate.mockReturnValueOnce(
      new Promise((resolve, reject) => {
        settle = () =>
          outcome === "resolve"
            ? resolve({ threadId: "thr_done" })
            : reject(new Error("Machine offline"));
      }),
    );
    fireEvent.click(screen.getByText("Send"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(toPluginPanel).toHaveBeenCalledWith("starting", {
      subPath: expect.any(String),
    });
    expect(screen.getByText("First draft")).toBeTruthy();
    expect(screen.getByDisplayValue("")).toBe(editor);
    rotate(true);
    sameEditor();
    expect(screen.getByLabelText("Close").hasAttribute("disabled")).toBe(true);
    fireEvent.keyDown(editor, { key: "Escape" });
    sameEditor();
    if (roundTrip) {
      rotate(false);
      sameEditor();
      await open();
      sameEditor();
      fireEvent.click(screen.getByText("Send"));
    }
    expect(mutate).toHaveBeenCalledOnce();
    await act(async () => {
      settle();
    });
    if (outcome === "reject") {
      expect(screen.queryByText("Starting thread")).toBeNull();
      expect(screen.getByRole("dialog")).toBe(dialog);
      sameEditor();
      expect(screen.getByRole("alert").textContent).toContain("Machine offline");
      expect(screen.getByDisplayValue("First draft")).toBe(editor);
      expect(toThread).not.toHaveBeenCalled();
      rotate(false);
      sameEditor();
      fireEvent.change(editor, { target: { value: "Second draft" } });
      mutate
        .mockRejectedValueOnce(new Error("New draft rejected"))
        .mockResolvedValueOnce({ threadId: "thr_done" });
      fireEvent.click(screen.getByText("Send"));
      await waitFor(() =>
        expect(screen.getByRole("alert").textContent).toContain("New draft rejected"),
      );
      sameEditor();
      expect(screen.getByDisplayValue("Second draft")).toBe(editor);
      fireEvent.click(screen.getByText("Send"));
    }
    await waitFor(() => expect(toThread).toHaveBeenCalledWith("thr_done"));
    expect(screen.queryByRole("dialog")).toBeNull();
    rotate(false);
    await open();
    expect(((await screen.findByLabelText("Prompt")) as HTMLTextAreaElement).value).toBe("");
  },
);

it("keeps the same popup across rotation through a failed send and a successful retry", async () => {
  const rotate = rotatingViewport();
  const open = await mount();
  await open();
  fireEvent.click(await screen.findByText("proj_a"));
  const prompt = screen.getByLabelText("Prompt");
  fireEvent.change(prompt, { target: { value: "Keep through rotation" } });
  rotate(true);
  expect(screen.getByDisplayValue("Keep through rotation")).toBe(prompt);

  mutate
    .mockRejectedValueOnce(new Error("Machine offline"))
    .mockResolvedValueOnce({ threadId: "thr_done" });
  fireEvent.click(screen.getByText("Send"));
  expect((await screen.findByRole("alert")).textContent).toContain("Machine offline");
  expect(screen.getByDisplayValue("Keep through rotation")).toBe(prompt);
  expect(screen.getByText("proj_b")).toBeTruthy();
  expect(toThread).not.toHaveBeenCalled();

  fireEvent.click(screen.getByText("Send"));
  await waitFor(() => expect(toThread).toHaveBeenCalledWith("thr_done"));
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("applies only on click, clears on manual edit and reopens on the current project", async () => {
  ready = false;
  const open = await mount();
  await open();
  const button = (await screen.findByText("Chat")).closest("button")!;
  expect(button.disabled).toBe(true);
  act(() => publishPlaces(true));
  expect(apply).not.toHaveBeenCalled();
  expect(screen.queryByRole("radio", { checked: true })).toBeNull();
  fireEvent.click(button);
  await screen.findByRole("radio", { name: "Chat", checked: true });
  expect(apply).toHaveBeenCalledWith(
    expect.objectContaining({
      projectId: chat.projectId,
      permissionMode: "full",
      reasoningLevel: "high",
    }),
  );
  fireEvent.click(screen.getByText("Manual"));
  expect(screen.getByText("auto/low")).toBeTruthy();
  expect(button.getAttribute("aria-checked")).toBe("false");
  fireEvent.click(button);
  await screen.findByRole("radio", { name: "Chat", checked: true });
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  await waitFor(() => expect(screen.queryByLabelText("Prompt")).toBeNull());
  await open("proj_other");
  expect(await screen.findByText("proj_other")).toBeTruthy();
  expect(screen.queryByRole("radio", { checked: true })).toBeNull();
  expect(apply).toHaveBeenCalledTimes(2);
});
it.each(["high", "low", "machine", "environment"])(
  "checks preset result for %s",
  async (result) => {
    const open = await mount();
    await open();
    apply.mockImplementationOnce(async (s) => {
      if (result === "machine" && s.environment?.type === "provider")
        return {
          ...s,
          environment: { ...s.environment, machine: { type: "existing", hostId: "other" } },
        };
      if (result === "environment") return { ...s, environment: undefined };
      return { ...s, reasoningLevel: result };
    });
    fireEvent.click(await screen.findByText("Code"));
    if (result !== "high")
      expect((await screen.findByRole("alert")).textContent).toContain(
        result === "low" ? "effort" : result,
      );
    await screen.findByRole("radio", { name: "Code", checked: result === "high" });
  },
);

it("submits a real effort pick and restores it after the submitted popup unmounts", async () => {
  withPicker = true;
  mutate.mockResolvedValueOnce({ threadId: "thr_effort" });
  const open = await mount();
  await open();
  const trigger = await screen.findByRole("button", { name: "Effort: Low" });
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" });
  const slider = await screen.findByRole("slider", { name: "Effort" });
  fireEvent.keyDown(slider, { key: "End" });
  await screen.findByText("auto/high");
  fireEvent.keyDown(slider, { key: "Escape" });
  fireEvent.change(screen.getByLabelText("Prompt"), { target: { value: "Check effort" } });
  fireEvent.click(screen.getByText("Send"));
  await waitFor(() => expect(toThread).toHaveBeenCalledWith("thr_effort"));
  expect(mutate).toHaveBeenCalledWith(
    "startThread",
    expect.objectContaining({ reasoningLevel: "high" }),
  );
  expect(trigger.isConnected).toBe(false);
  await open();
  await screen.findByRole("button", { name: "Effort: High" });
});

it.each(["early", "late", "untouched"])(
  "keeps a saved effort across a destination-only preset (%s)",
  async (timing) => {
    withPicker = true;
    stockCode = true;
    loadingCatalog = timing !== "late";
    const key = 't3-composer:popup-effort:["codex","chosen"]';
    localStorage.setItem(key, "high");
    const open = await mount();
    await open();
    await screen.findByText(loadingCatalog ? "auto/low" : "auto/high");
    if (timing !== "untouched") {
      fireEvent.click(screen.getByText("Code"));
      await screen.findByText(code.projectId!);
    }
    loadingCatalog = false;
    fireEvent.change(screen.getByLabelText("Prompt"), { target: { value: "Check effort" } });
    await screen.findByRole("button", { name: "Effort: High" });
    expect(screen.getByText("auto/high")).toBeTruthy();
    expect(localStorage.getItem(key)).toBe("high");
    if (timing === "untouched") return;
    await screen.findByRole("radio", { name: "Code", checked: true });
    for (const resolving of [true, false]) {
      resolvingEnvironment = resolving;
      fireEvent.change(screen.getByLabelText("Prompt"), {
        target: { value: resolving ? "Resolving" : "Resolved" },
      });
      expect(screen.getByRole("radio", { name: "Code", checked: true })).toBeTruthy();
    }
    const effort = screen.getByRole("button", { name: "Effort: High" });
    fireEvent.pointerDown(effort, { button: 0, ctrlKey: false, pointerType: "mouse" });
    fireEvent.keyDown(await screen.findByRole("slider", { name: "Effort" }), { key: "Home" });
    await screen.findByText("auto/low");
    await screen.findByRole("radio", { name: "Code", checked: false });
    expect(localStorage.getItem(key)).toBe("low");
  },
);

it.each(["refused", "rejected"] as const)(
  "unchecks Code when a manual pick retries a %s effort restore",
  async (failure) => {
    withPicker = true;
    stockCode = true;
    loadingCatalog = true;
    localStorage.setItem('t3-composer:popup-effort:["codex","chosen"]', "high");
    const open = await mount();
    await open();
    fireEvent.click(await screen.findByText("Code"));
    await screen.findByRole("radio", { name: "Code", checked: true });

    restoreFailure.mockReturnValueOnce(failure);
    loadingCatalog = false;
    fireEvent.change(screen.getByLabelText("Prompt"), { target: { value: "Check effort" } });
    const effort = await screen.findByRole("button", { name: "Effort: Low" });
    expect(restoreFailure).toHaveBeenCalledOnce();
    expect(screen.getByRole("radio", { name: "Code", checked: true })).toBeTruthy();

    fireEvent.pointerDown(effort, { button: 0, ctrlKey: false, pointerType: "mouse" });
    fireEvent.keyDown(await screen.findByRole("slider", { name: "Effort" }), { key: "End" });
    await screen.findByText("auto/high");
    await screen.findByRole("radio", { name: "Code", checked: false });
  },
);
it("restores failed foreground draft after opening prior success", async () => {
  const open = await mount();
  await open();
  fireEvent.click(await screen.findByText("proj_a"));
  const editor = await screen.findByLabelText("Prompt");
  fireEvent.change(editor, { target: { value: "First draft" } });
  let fail!: () => void;
  mutate.mockReturnValueOnce(
    new Promise((_, reject) => {
      fail = () => reject(new Error("Machine offline"));
    }),
  );
  act(() => {
    pushDispatchToast({ kind: "single-success", threadId: "thr_prior" });
  });
  const prior = await screen.findByText("Open");
  fireEvent.click(screen.getByText("Send"));
  expect(screen.getByText("Starting thread")).toBeTruthy();
  fireEvent.click(prior);
  await act(async () => fail());
  expect(screen.queryByText(/Machine offline/)).toBeTruthy();
  expect(screen.getByDisplayValue("First draft")).toBeTruthy();
});

it("remembers the fallback picker selection after it replaces the popup default", async () => {
  withPicker = true;
  loadingCatalog = true;
  const open = await mount();
  await open();
  expect(popupModel()).toEqual({});
  fireEvent.click(await screen.findByText("Host model"));
  await waitFor(() => expect(popupModel()).toEqual({ providerId: "codex", model: "host-choice" }));
  fireEvent.click(screen.getByLabelText("Close"));
  withPicker = false;
  await open();
  expect((await screen.findByLabelText("Prompt")).getAttribute("data-model")).toBe(
    "codex/host-choice",
  );
});

it("keeps pending content until uncached thread navigation commits", async () => {
  const open = await mount();
  await open();
  fireEvent.click(await screen.findByText("proj_a"));
  const editor = await screen.findByLabelText("Prompt");
  fireEvent.change(editor, { target: { value: "Preview until bootstrap" } });
  let succeed!: () => void;
  mutate.mockReturnValueOnce(
    new Promise((resolve) => {
      succeed = () => resolve({ threadId: "thr_cold" });
    }),
  );
  // toThread returns void; the pending route remains mounted until the host finishes lookup.
  fireEvent.click(screen.getByText("Send"));
  expect(screen.getByText("Preview until bootstrap")).toBeTruthy();
  await act(async () => succeed());
  expect(toThread).toHaveBeenCalledWith("thr_cold");
  expect(screen.queryByRole("button", { name: "New thread" })).toBeNull();
  expect(screen.getByText("Preview until bootstrap")).toBeTruthy();
});

it("keeps the previous history entry when a cached thread opens synchronously", async () => {
  const open = await mount();
  const original = { href: location.href, state: history.state };
  const state = { idx: 7, key: "prior" };
  history.replaceState(state, "", "/projects/proj_a/threads/thr_prior?pane=2#msg");
  const before = location.href;
  const app = await loadPluginApp(() => import("../../app"));
  const Panel = app.navPanels.find((p) => p.path === "starting")!.component;
  let unmount: () => void;
  toPluginPanel.mockImplementationOnce(
    (path: string, { subPath, replace }: { subPath: string; replace: boolean }) => {
      expect(replace).toBeFalsy();
      history.replaceState(
        { key: "temporary" },
        "",
        "/plugins/t3-composer/" + path + "/" + subPath,
      );
      unmount = render(<Panel subPath={subPath} />).unmount;
    },
  );
  const prior = vi.fn();
  toThread.mockImplementationOnce(() => {
    prior(location.href, history.state);
    unmount();
  });
  try {
    await open();
    fireEvent.click(await screen.findByText("proj_a"));
    fireEvent.change(screen.getByLabelText("Prompt"), { target: { value: "Cached preview" } });
    mutate.mockResolvedValueOnce({ threadId: "thr_cached" });
    fireEvent.click(screen.getByText("Send"));
    await waitFor(() => expect(prior).toHaveBeenCalledWith(before, state));
    expect(screen.queryByText("Cached preview")).toBeNull();
    expect(screen.queryByText("Starting thread")).toBeNull();
  } finally {
    history.replaceState(original.state, "", original.href);
  }
});

it.each([
  ["/", "Escape"],
  ["/", "Close"],
  ["/projects/proj_a/threads/thr_prior?pane=2#msg", "Escape"],
  ["/projects/proj_a/threads/thr_prior?pane=2#msg", "Close"],
] as const)(
  "restores the rendered route at %s and preserves the draft after rejection and %s",
  async (path, dismiss) => {
    const open = await mount();
    const original = { href: location.href, state: history.state };
    const state = { idx: 7, key: "origin" };
    history.replaceState(state, "", path);
    const before = location.href;
    const app = await loadPluginApp(() => import("../../app"));
    const Panel = app.navPanels.find((p) => p.path === "starting")!.component;
    const restored = vi.fn();
    const route = () => {
      restored(location.href, history.state);
      panel?.unmount();
    };
    let panel: ReturnType<typeof render> | undefined;
    window.addEventListener("popstate", route);
    toPluginPanel.mockImplementationOnce((path, { subPath }) => {
      history.pushState(
        { idx: 8, key: "temporary" },
        "",
        "/plugins/t3-composer/" + path + "/" + subPath,
      );
      panel = render(<Panel subPath={subPath} />);
    });
    try {
      await open();
      fireEvent.click(await screen.findByText("proj_a"));
      fireEvent.change(screen.getByLabelText("Prompt"), { target: { value: "Failed preview" } });
      mutate.mockRejectedValueOnce(new Error("Machine offline"));
      fireEvent.click(screen.getByText("Send"));
      await screen.findByText(/Machine offline/);
      expect(screen.getByDisplayValue("Failed preview")).toBeTruthy();
      if (dismiss === "Close") fireEvent.click(screen.getByLabelText("Close"));
      else fireEvent.keyDown(screen.getByLabelText("Prompt"), { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await waitFor(() => expect(restored).toHaveBeenCalledWith(before, state));
      expect(location.href).toBe(before);
      expect(screen.queryByRole("button", { name: "New thread" })).toBeNull();
      await open();
      expect(await screen.findByDisplayValue("Failed preview")).toBeTruthy();
    } finally {
      window.removeEventListener("popstate", route);
      history.replaceState(original.state, "", original.href);
    }
  },
);

// Resolve on the first real destination, after any intermediate preview.
// This catches an extra skip even when both ends have the same pathname.
function destination() {
  return new Promise<number>((resolve) => {
    function visited() {
      if (history.state?.t3Preview) return;
      window.removeEventListener("popstate", visited);
      resolve(history.state.idx);
    }
    window.addEventListener("popstate", visited);
  });
}
async function traverse(delta: number, expected: number) {
  const landed = destination();
  history.go(delta);
  expect(await landed).toBe(expected);
  expect(location.pathname).not.toContain("/starting/");
}

async function dismissFailure(
  rollback: Promise<number> | null,
  outcome: string,
  stayed: boolean,
  expectedPath: string,
) {
  if (rollback) expect(await rollback).toBe(1);
  expect(screen.getByDisplayValue("History draft")).toBeTruthy();
  if (outcome === "Escape") fireEvent.keyDown(screen.getByLabelText("Prompt"), { key: "Escape" });
  else fireEvent.click(screen.getByLabelText("Close"));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(history.state.idx).toBe(stayed ? 1 : 3);
  expect(location.pathname).toBe(expectedPath);
}

// Physical slots: 0 before, 1 origin, 2 preview, 3 side trip or new thread,
// 4 new thread after a side trip. Check both jumps over and jumps onto 2.
async function checkTraversal(success: boolean, stayed: boolean) {
  if (success && !stayed) await traverse(-1, 3);
  if (success || !stayed) await traverse(-1, 1);
  await traverse(-1, 0);
  await traverse(1, 1);
  if (!success && stayed) {
    await traverse(1, 1);
    await traverse(-1, 0);
    await traverse(2, 1);
    return;
  }
  await traverse(1, 3);
  await traverse(-2, 1);
  await traverse(1, 3);
  await traverse(-2, 1);
  await traverse(2, 3);
  if (success && !stayed) {
    await traverse(1, 4);
    await traverse(-2, 1);
    await traverse(1, 3);
  }
}
const paths = ["/", "/threads/a"];
// Alternate growing and capped history on browsers without the Navigation API.
function simulateHistoryLength(origin: string) {
  if (origin !== "/threads/a") return;
  const capped = vi.spyOn(history, "length", "get").mockReturnValue(50);
  onTestFinished(() => capped.mockRestore());
}
const scenarios = paths.flatMap((origin) =>
  ["stay", "/threads/b", "/"].flatMap((side) =>
    ["cached", "cold", "Escape", "Close"].map((outcome) => ({ origin, side, outcome })),
  ),
);
it.each(scenarios)(
  "preview history from $origin via $side on $outcome",
  async ({ origin, side, outcome }) => {
    const open = await mount();
    const original = { href: location.href, state: history.state };
    history.replaceState({ idx: 0 }, "", "/before");
    history.pushState({ idx: 1 }, "", origin);
    const app = await loadPluginApp(() => import("../../app"));
    const Panel = app.navPanels.find((p) => p.path === "starting")!.component;
    let panel: ReturnType<typeof render>;
    toPluginPanel.mockImplementationOnce((path, { subPath }) => {
      history.pushState({ idx: 2 }, "", "/plugins/t3-composer/" + path + "/" + subPath);
      panel = render(<Panel subPath={subPath} />);
    });
    const stayed = side === "stay";
    const success = outcome === "cached" || outcome === "cold";
    simulateHistoryLength(origin);
    const last = stayed ? 3 : 4;
    function land() {
      history.pushState({ idx: last }, "", "/threads/new");
      if (stayed) panel.unmount();
    }
    try {
      await open();
      fireEvent.click(await screen.findByText("proj_a"));
      fireEvent.change(screen.getByLabelText("Prompt"), { target: { value: "History draft" } });
      let settle!: () => void;
      mutate.mockReturnValueOnce(
        new Promise((resolve, reject) => {
          settle = () =>
            success ? resolve({ threadId: "thr_new" }) : reject(new Error("offline"));
        }),
      );
      fireEvent.click(screen.getByText("Send"));
      expect(history.state.t3Preview).toBeTruthy();
      if (!stayed) {
        history.pushState({ idx: 3 }, "", side);
        panel!.unmount();
      }
      if (outcome === "cached") toThread.mockImplementationOnce(land);
      const rollback = stayed && !success ? destination() : null;
      await act(async () => settle());
      if (success) {
        expect(toThread).toHaveBeenCalledWith("thr_new");
        if (outcome === "cold") {
          if (stayed) expect(screen.getByText("History draft")).toBeTruthy();
          land();
        }
      } else {
        await dismissFailure(rollback, outcome, stayed, stayed ? origin : side);
      }
      await checkTraversal(success, stayed);
    } finally {
      history.replaceState(original.state, "", original.href);
    }
  },
);

it("keeps a phone preset checked across drawer opens and clears it on a manual edit", async () => {
  phone();
  withPicker = true;
  await mount();
  render(<TestComposer draftKey="page" onSubmit={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "Preset" }));
  restoreFailure.mockReturnValueOnce("refused");
  fireEvent.click(await screen.findByRole("radio", { name: "Chat" }));
  await screen.findByRole("alert");
  expect(screen.queryByRole("radio", { checked: true })).toBeNull();
  fireEvent.click(screen.getByRole("radio", { name: "Chat" }));
  fireEvent.click(await screen.findByRole("button", { name: "Preset: Chat" }));
  await screen.findByRole("radio", { name: "Chat", checked: true });
  expect(screen.getByText("full/high")).toBeTruthy();
  fireEvent.click(screen.getByText("Manual"));
  expect(screen.queryByRole("radio", { checked: true })).toBeNull();
});
it("leaves the desktop page without a preset trigger", async () => {
  await mount();
  render(<TestComposer draftKey="page" onSubmit={vi.fn()} />);
  expect(screen.queryByRole("button", { name: "Preset" })).toBeNull();
});

function swipeDrawer() {
  const panel = screen.getByRole("dialog");
  const handle = panel.querySelector<HTMLElement>("[data-persistent-drawer-handle]")!;
  Object.defineProperty(panel, "clientHeight", { configurable: true, value: 240 });
  handle.setPointerCapture = vi.fn();
  for (const [type, clientY] of [
    ["pointerdown", 600],
    ["pointermove", 730],
    ["pointerup", 730],
  ] as const) {
    fireEvent(handle, new MouseEvent(type, { bubbles: true, button: 0, clientY }));
  }
}

for (const dismissal of ["backdrop", "swipe", "rotate", "Escape"]) {
  it.each(["partial", "success"] as const)(
    "keeps a delayed %s result after " + dismissal,
    async (result) => {
      const rotate = rotatingViewport();
      rotate(true);
      withPicker = true;
      await mount();
      render(<TestComposer draftKey="page" onSubmit={vi.fn()} />);
      const prompt = screen.getByTestId("editor-mount");
      fireEvent.click(screen.getByRole("button", { name: "Preset" }));
      fireEvent.click(await screen.findByRole("radio", { name: "Code" }));
      fireEvent.click(await screen.findByRole("button", { name: "Preset: Code" }));
      let release!: () => void;
      restoreFailure.mockReturnValueOnce(
        new Promise<"partial" | "success">((resolve) => {
          release = () => resolve(result);
        }),
      );
      fireEvent.click(await screen.findByRole("radio", { name: "Chat" }));
      const backdrop = document.querySelector<HTMLElement>("[data-persistent-drawer-backdrop]")!;
      if (dismissal === "rotate") rotate(false);
      else if (dismissal === "swipe") swipeDrawer();
      else if (dismissal === "Escape") fireEvent.keyDown(document, { key: "Escape" });
      else fireEvent.click(backdrop);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(backdrop.isConnected && backdrop.style.pointerEvents !== "none").toBe(false);
      await act(async () => release());
      expect(screen.queryByRole("dialog")).toBeNull();
      if (result === "partial") {
        const alert = await screen.findByRole("alert");
        expect(alert.textContent).toContain("current project");
        expect(alert.closest("[data-persistent-drawer-content]")).toBeNull();
      } else {
        expect(screen.queryByRole("alert")).toBeNull();
        expect(screen.getByText(chat.projectId!)).toBeTruthy();
      }
      if (dismissal === "rotate") rotate(true);
      expect(screen.getByTestId("editor-mount")).toBe(prompt);
      expect(screen.getByText("full/high")).toBeTruthy();
      if (result === "partial") {
        fireEvent.click(screen.getByRole("button", { name: "Dismiss preset error" }));
        expect(screen.queryByRole("alert")).toBeNull();
      }
      fireEvent.click(
        screen.getByRole("button", { name: result === "partial" ? "Preset" : "Preset: Chat" }),
      );
      expect(await screen.findByRole("radio", { name: "Code", checked: false })).toBeTruthy();
      expect(
        screen.getByRole("radio", { name: "Chat", checked: result === "success" }),
      ).toBeTruthy();
    },
  );
}

it.each([
  { order: "compact only" },
  { order: "compact with a ready catalog", ready: true },
  { order: "explicit effort", explicit: true },
  { order: "wide mount", startWide: true },
  { order: "wide mount with a ready catalog", startWide: true, ready: true },
  { order: "resolve while wide", resolveWide: true },
  { order: "rotate twice before resolving", roundTrip: true },
  { order: "two round trips", roundTrip: true, resolveWide: true },
  { order: "explicit effort across rotation", explicit: true, resolveWide: true },
])(
  "restores a remembered effort on a fresh phone page with Code ($order)",
  async ({ startWide, ready, explicit, roundTrip, resolveWide }) => {
    const rotate = rotatingViewport();
    rotate(!startWide);
    withPicker = true;
    stockCode = !explicit;
    loadingCatalog = !ready;
    const key = 't3-composer:popup-effort:["codex","chosen"]';
    const saved = stockCode ? "high" : "low";
    localStorage.setItem(key, saved);
    await mount();
    render(<TestComposer draftKey="page" onSubmit={vi.fn()} />);
    if (startWide) rotate(true);
    fireEvent.click(screen.getByRole("button", { name: "Preset" }));
    fireEvent.click(await screen.findByRole("radio", { name: "Code" }));
    await screen.findByRole("button", { name: "Preset: Code" });
    if (roundTrip) {
      rotate(false);
      rotate(true);
    }
    if (resolveWide) rotate(false);
    loadingCatalog = false;
    fireEvent.change(screen.getByLabelText("Prompt"), { target: { value: "Check effort" } });
    if (resolveWide) rotate(true);
    await screen.findByRole("button", { name: "Effort: High" });
    expect(localStorage.getItem(key)).toBe(saved);
    fireEvent.click(screen.getByRole("button", { name: "Preset: Code" }));
    await screen.findByRole("radio", { name: "Code", checked: true });
  },
);

it("does not apply a saved phone effort on a wide-only page", async () => {
  withPicker = true;
  localStorage.setItem('t3-composer:popup-effort:["codex","chosen"]', "high");
  await mount();
  render(<TestComposer draftKey="page" onSubmit={vi.fn()} />);
  expect(screen.getByRole("button", { name: "Effort: Low" })).toBeTruthy();
});

it("keeps an explicit wide effort when the mobile picker becomes visible", async () => {
  const rotate = rotatingViewport();
  withPicker = true;
  const key = 't3-composer:popup-effort:["codex","chosen"]';
  localStorage.setItem(key, "low");
  await mount();
  render(<TestComposer draftKey="page" onSubmit={vi.fn()} />);
  const effort = screen.getByRole("button", { name: "Effort: Low" });
  fireEvent.pointerDown(effort, { button: 0, ctrlKey: false, pointerType: "mouse" });
  fireEvent.keyDown(await screen.findByRole("slider", { name: "Effort" }), { key: "End" });
  await screen.findByText("auto/high");
  rotate(true);
  expect(screen.getByText("auto/high")).toBeTruthy();
  expect(localStorage.getItem(key)).toBe("low");
});

it("leaves the effort of a resumed phone draft alone", async () => {
  phone();
  withPicker = true;
  localStorage.setItem("page", "Existing draft");
  localStorage.setItem('t3-composer:popup-effort:["codex","chosen"]', "high");
  await mount();
  render(<TestComposer draftKey="page" onSubmit={vi.fn()} />);
  expect(screen.getByRole("button", { name: "Effort: Low" })).toBeTruthy();
});

it.each([true, false])(
  "preserves the cold fallback effort after rotation (compact start: %s)",
  async (compact) => {
    const rotate = rotatingViewport();
    rotate(compact);
    withPicker = true;
    loadingCatalog = true;
    localStorage.setItem('t3-composer:popup-effort:["codex","chosen"]', "low");
    await mount();
    render(<TestComposer draftKey="page" onSubmit={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Host effort" }));
    await screen.findByText("auto/high");
    rotate(!compact);
    loadingCatalog = false;
    fireEvent.change(screen.getByLabelText("Prompt"), { target: { value: "Check effort" } });
    rotate(true);
    expect(screen.getByRole("button", { name: "Effort: High" })).toBeTruthy();
  },
);

it("places direct preset choices before the phone form and preserves its editor", async () => {
  phone();
  withPicker = true;
  await mount();
  render(<TestComposer draftKey="page" onSubmit={vi.fn()} />);
  const editor = screen.getByTestId("editor-mount");
  const chip = await screen.findByRole("radio", { name: "Chat" });
  expect(chip.closest("[data-promptbox]")).toBeNull();
  expect(
    chip.compareDocumentPosition(editor.closest("[data-promptbox]")!) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  fireEvent.click(chip);
  await screen.findByRole("radio", { name: "Chat", checked: true });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByTestId("editor-mount")).toBe(editor);
});

it.each(["recording", "transcribing"])(
  "locks chips and drawer while %s and unlocks at idle",
  async (state) => {
    phone();
    withPicker = true;
    voiceState = state;
    await mount();
    const page = () => <TestComposer draftKey="page" onSubmit={vi.fn()} />;
    const view = render(page());
    const chip = await screen.findByRole("radio", { name: "Chat" });
    const more = screen.getByRole("button", { name: "Preset" });
    for (const control of [chip, more]) {
      expect(control.hasAttribute("disabled")).toBe(true);
      fireEvent.click(control);
    }
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText("full/high")).toBeNull();
    voiceState = "idle";
    view.rerender(page());
    expect(more.hasAttribute("disabled")).toBe(false);
    fireEvent.click(chip);
    await screen.findByText("full/high");
  },
);

it("replaces the loading shimmer with visible retry text until retry succeeds", async () => {
  vi.doMock("./preset-picker", () => {
    throw Error("offline");
  });
  onTestFinished(() => {
    vi.doUnmock("./preset-picker");
  });
  phone();
  await mount();
  render(<TestComposer draftKey="page" onSubmit={vi.fn()} />);
  const retry = await screen.findByRole("button", { name: "Retry presets" });
  expect(retry.textContent).toContain("Retry presets");
  expect(retry.parentElement?.querySelector(".animate-pulse")).toBeNull();
  vi.doUnmock("./preset-picker");
  fireEvent.click(retry);
  await screen.findByRole("dialog");
});
