// @vitest-environment jsdom
import { COMPACT_VIEWPORT_QUERY } from "@bb-plugins/ui/hooks/use-compact-viewport";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useMemo,
  useState,
  type ComponentType,
} from "react";
import { act, cleanup, fireEvent, screen, waitFor, within, render } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type {
  ComposerDraftReplacement,
  ComposerDraftSnapshot,
  ComposerSelection,
  NewThreadComposerProps,
  PluginCommandContext,
  NewThreadRequest,
} from "@get-bb/plugin-sdk/app";
import { afterEach, beforeAll, beforeEach, expect, it, vi, onTestFinished } from "vite-plus/test";
import { stubMatchMedia } from "../../../test-setup";
import { savedPicks } from "../bb/saved-picks";
import type { AfterSend } from "../../core/submission";
import { NewThreadPopupDispatchContext } from "../submission/context";
import { PopupEditor } from "./context";
import { fakePlaces } from "../../../test/fake-places";
import { defaults } from "../../core/presets";
import { ComposerModelControls } from "../model-picker/ComposerModelControls";
import { measureSheet } from "./popup";
import { resetWindow } from "../../../test/reset-window";
import type { Places } from "../machine-picker/place-store";
import { shared } from "../window";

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
} as unknown as Places;
let ready = true;
const apply = vi.fn(async (s: ComposerSelection) => s);
beforeEach(() =>
  resetWindow({
    places: fakePlaces(
      () => (ready ? places : null),
      () => new Promise(() => {}),
    ),
  }),
);
const TestHandle = createContext<{
  selection: ComposerSelection;
  isEmpty: boolean;
  draft: ComposerDraftSnapshot;
  focus: () => void;
  replace: (next: ComposerDraftReplacement) => void;
  setSelection: (change: ComposerSelection) => Promise<ComposerSelection>;
} | null>(null);
const extras: Pick<ComposerDraftSnapshot, "mentions" | "attachments"> = {
  mentions: [{ from: 0, to: 6, label: "notes", kind: "thread", threadId: "thr_notes" }],
  attachments: [{ type: "localFile", path: "/up/spec.pdf", name: "spec.pdf" }],
} as never;
const storedExtras = new Map<string, typeof extras>();
const noExtras: typeof extras = { mentions: [], attachments: [] };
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
vi.mock("../composer/PromptBox", () => ({
  PromptBox: () => (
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
vi.mock("../keywords/useSettingKeywords", () => ({ useSettingKeywords: () => {} }));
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
  const [added, showAdded] = useState(() => storedExtras.get(key) ?? noExtras);
  const setAdded = useCallback(
    (next: typeof extras) => {
      storedExtras.set(key, next);
      showAdded(next);
    },
    [key],
  );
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
          : async (change: ComposerSelection) => {
              if (!Object.keys(change).length) return selection;
              const next = { ...selection, ...(await apply(change)) };
              setSelection(next);
              return next;
            },
        isEmpty: !text,
        draft: { text, ...added },
        focus: () => {},
        replace: (next: ComposerDraftReplacement) => {
          setText(next.text);
          setAdded({ mentions: next.mentions, attachments: next.attachments ?? added.attachments });
          localStorage.setItem(key, next.text);
        },
      }),
    [stableHandle, selection, text, added, setAdded, key],
  );
  // bb puts it in after its composer has mounted.
  const { initialPrompt } = props;
  const putIn = useEffectEvent((prompt: string) => handle.replace({ text: prompt, mentions: [] }));
  useEffect(() => {
    if (typeof initialPrompt === "string") putIn(initialPrompt);
  }, [initialPrompt]);
  const popup = useContext(NewThreadPopupDispatchContext);
  const handleSubmit = async (after?: AfterSend) => {
    if (after) popup?.armSend(after);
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
    setAdded(noExtras);
    try {
      await props.onSubmit(request);
    } catch {
      localStorage.setItem(key, text);
      setText(text);
      setAdded(added);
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
      <button onClick={() => setAdded(extras)}>Add file and mention</button>
      <span data-testid="extras">
        {[...added.mentions, ...added.attachments]
          .map((item) => ("label" in item ? item.label : item.name))
          .join()}
      </span>
      <button disabled={busy} onClick={() => handleSubmit()}>
        Send
      </button>
      <button disabled={busy} onClick={() => handleSubmit("page")}>
        Send and stay here
      </button>
      <button disabled={busy} onClick={() => handleSubmit("popup")}>
        Send and stay open
      </button>
    </>
  );
}
let isComposerLate = false;
const lateComposer = { mount() {} };
/** bb may still be loading its composer when the popup opens. */
function LateComposer(props: NewThreadComposerProps) {
  const [isMounted, setIsMounted] = useState(!isComposerLate);
  useEffect(() => {
    lateComposer.mount = () => setIsMounted(true);
  }, []);
  return isMounted && <TestComposer {...props} />;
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
  useSdk: () => ({}),
  useBbNavigate: () => ({ toThread, toPluginPanel }),
  experimental_useRpcMutation: ({ method }: { method: string }) => ({
    mutate: (request: NewThreadRequest) => mutate(method, request),
  }),
  experimental_NewThreadComposer: LateComposer,
}));
afterEach(() => {
  isComposerLate = false;
  voiceState = "idle";
  ready = true;
  withPicker = false;
  loadingCatalog = false;
  stockCode = false;
  resolvingEnvironment = false;
  restoreFailure.mockReset();
  cleanup();
  resetWindow();
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function closePopup() {
  const popup = screen.getByRole("dialog");
  fireEvent.click(screen.getByLabelText("Close"));
  await waitFor(() => expect(popup.isConnected).toBe(false));
}

let loadedApp: Awaited<ReturnType<typeof loadPluginApp>>;
beforeAll(async () => {
  loadedApp = await loadPluginApp(() => import("../app"));
});

async function mount(toCompose = vi.fn()) {
  const app = loadedApp;
  Renderer = app.composers[0]!.component;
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

/** A page with a half-written message, holding focus and its caret. */
function halfWrittenReply() {
  const reply = document.body.appendChild(document.createElement("textarea"));
  onTestFinished(() => reply.remove());
  reply.value = "half written reply";
  reply.focus();
  reply.setSelectionRange(4, 4);
  return reply;
}
const models = ["Opus", "GPT"].map((label) => ({
  providerId: label,
  model: label + "-1",
  reasoningLevel: "high",
  label,
}));
function started() {
  return models.map(({ providerId, model }, index) => ({
    providerId,
    model,
    threadId: "thr_" + index,
  }));
}
function deferred() {
  let settle!: (result: unknown) => void;
  let fail!: (message: string) => void;
  mutate.mockReturnValueOnce(
    new Promise((resolve, reject) => {
      settle = resolve;
      fail = (message) => reject(new Error(message));
    }),
  );
  return {
    settle: (result: unknown) => act(async () => settle(result)),
    fail: (message: string) => act(async () => fail(message)),
  };
}
async function write(text: string) {
  const prompt = await screen.findByLabelText<HTMLTextAreaElement>("Prompt");
  fireEvent.change(prompt, { target: { value: text } });
  return prompt;
}

it("opens the first of several threads that started, and reports the rest", async () => {
  const open = await mount();
  await open();
  fireEvent.click(await screen.findByText("proj_a"));
  const prompt = await write("Both ways");
  act(() => shared.fanout.set(prompt.dataset.draftKey!, models));
  const start = deferred();
  fireEvent.click(screen.getByText("Send"));
  const [failed, second] = started();
  await start.settle({
    results: [{ ...failed, threadId: undefined, error: "No quota" }, second],
  });
  expect(toThread.mock.calls).toEqual([["thr_1"]]);
  expect(await screen.findByText("Started 1 of 2 threads")).toBeTruthy();
  expect(screen.getByText("No quota")).toBeTruthy();
});

it("returns to the half-written message when a button press opened the popup", async () => {
  const reply = halfWrittenReply();
  const button = document.body.appendChild(document.createElement("button"));
  onTestFinished(() => button.remove());
  await mount();
  // The browser focuses a pressed button before its click handler runs, without a focus ring.
  // jsdom shows one for every focus.
  const matches = button.matches.bind(button);
  vi.spyOn(button, "matches").mockImplementation(
    (selector: string) => selector !== ":focus-visible" && matches(selector),
  );
  button.focus();
  await act(async () => {
    window.dispatchEvent(
      new CustomEvent("t3-composer:new-thread", {
        cancelable: true,
        detail: { projectId: "proj_a", opener: button },
      }),
    );
  });
  fireEvent.click(await screen.findByText("proj_a"));
  await write("From the sidebar");
  mutate.mockResolvedValueOnce({ threadId: "thr_new" });
  fireEvent.click(screen.getByText("Send and stay here"));
  expect(document.activeElement).toBe(reply);
  await screen.findByText("Thread started");
});

it("does not repeat a held Enter into the half-written message", async () => {
  const reply = halfWrittenReply();
  const keydown = vi.fn();
  reply.addEventListener("keydown", keydown);
  const open = await mount();
  await open();
  fireEvent.click(await screen.findByText("proj_a"));
  await write("Held");
  mutate.mockResolvedValueOnce({ threadId: "thr_new" });
  fireEvent.click(screen.getByText("Send and stay here"));
  expect(fireEvent.keyDown(reply, { key: "Enter", shiftKey: true, repeat: true })).toBe(false);
  // Shift is often let go of first.
  fireEvent.keyUp(reply, { key: "Shift" });
  expect(fireEvent.keyDown(reply, { key: "Enter", repeat: true })).toBe(false);
  expect(keydown).not.toHaveBeenCalled();
  fireEvent.keyUp(reply, { key: "Enter" });
  fireEvent.keyDown(reply, { key: "Enter" });
  expect(keydown).toHaveBeenCalledOnce();
  await screen.findByText("Thread started");
});

it("reopens each of two failed sends with everything typed, from another page", async () => {
  const open = await mount();
  await open();
  fireEvent.click(await screen.findByText("proj_a"));
  await write("@notes First");
  fireEvent.click(screen.getByText("Add file and mention"));
  const first = deferred();
  fireEvent.click(screen.getByText("Send"));

  await open("proj_second");
  const prompt = await write("Second");
  expect(screen.getByTestId("extras").textContent).toBe("");
  act(() => shared.fanout.set(prompt.dataset.draftKey!, models));
  const second = deferred();
  fireEvent.click(screen.getByText("proj_second"));
  fireEvent.click(screen.getByText("Send"));

  const page = { href: location.href, state: history.state };
  onTestFinished(() => history.replaceState(page.state, "", page.href));
  history.pushState(null, "", "/settings/appearance");
  await second.settle({
    results: models.map(({ providerId, model }) => ({ providerId, model, error: "No quota" })),
  });
  await first.fail("Machine offline");
  const [secondToast, firstToast] = await screen.findAllByRole("alert");
  expect(secondToast!.textContent).toContain("Opus: No quota; GPT: No quota");
  expect(firstToast!.textContent).toContain("Machine offline");
  expect(screen.queryByRole("dialog")).toBeNull();

  fireEvent.click(within(firstToast!).getByText("Reopen"));
  const restored = await screen.findByDisplayValue("@notes First");
  expect(restored.dataset.model).toBe("codex/chosen");
  expect(screen.getByText("proj_b")).toBeTruthy();
  expect(screen.getByTestId("extras").textContent).toBe("notes,spec.pdf");
  // The reason moves from the toast into the popup.
  expect(within(screen.getByRole("dialog")).getByRole("alert").textContent).toBe("Machine offline");
  expect(screen.getAllByText("Reopen")).toHaveLength(1);

  // Reopening the other one keeps the first for the next open.
  fireEvent.click(screen.getByText("Reopen"));
  const other = await screen.findByDisplayValue("Second");
  expect(shared.fanout.get(other.dataset.draftKey!)).toEqual(models);
  mutate.mockResolvedValueOnce({ results: started() });
  fireEvent.click(screen.getByText("Send"));
  await screen.findByText("Started 2 threads");
  await open();
  expect(await screen.findByDisplayValue("@notes First")).toBeTruthy();
  expect(screen.getByTestId("extras").textContent).toBe("notes,spec.pdf");
  expect(location.pathname).toBe("/settings/appearance");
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
  // Rounding in the middle of the editor's height transition.
  resize(721);
  resize(719);
  expect(body.style.getPropertyValue("--t3-sheet-controls")).toBe("300px");
  stop();
  expect(disconnect).toHaveBeenCalled();
});

function phone() {
  vi.stubGlobal("innerWidth", 390);
  stubMatchMedia((query) => query === COMPACT_VIEWPORT_QUERY);
}

it.each<{
  bound: string;
  shortcuts: Record<string, { label: string; ariaKeyshortcuts: string }>;
  answer: { label: string; ariaKeyShortcuts: string } | null;
}>([
  {
    bound: "a rebound",
    shortcuts: { "new-thread": { label: "⌥ ⌘ J", ariaKeyshortcuts: "Alt+Meta+J" } },
    answer: { label: "⌥ ⌘ J", ariaKeyShortcuts: "Alt+Meta+J" },
  },
  { bound: "an unbound", shortcuts: {}, answer: null },
])("answers other plugins with $bound popup shortcut while mounted", async (row) => {
  const app = loadedApp;
  const ask = () => {
    const detail: { shortcut?: unknown } = {};
    window.dispatchEvent(new CustomEvent("t3-composer:new-thread-shortcut", { detail }));
    return detail.shortcut;
  };
  const heard: unknown[] = [];
  const listen = () => heard.push(ask());
  window.addEventListener("t3-composer:new-thread-shortcut-changed", listen);
  onTestFinished(() =>
    window.removeEventListener("t3-composer:new-thread-shortcut-changed", listen),
  );
  expect(ask()).toBeUndefined();
  const slot = renderSlot(
    app.appOverlays.find((s) => s.id === "new-thread")!,
    {},
    { experimental_commandShortcuts: row.shortcuts },
  );
  expect(ask()).toEqual(row.answer);
  expect(ask()).toBe(ask());
  slot.unmount();
  expect(ask()).toBeUndefined();
  expect(heard).toEqual([row.answer, undefined]);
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

/** Opens the popup as the command does, or for a link whose end it counts. */
function openPopup(projectId: string, text?: string, replaces?: ComposerDraftSnapshot) {
  const ended = { shown: vi.fn(), failed: vi.fn(), controller: new AbortController() };
  const promptLink =
    text === undefined
      ? undefined
      : {
          text,
          projectId,
          replaces,
          providerId: "codex",
          model: "linked",
          signal: ended.controller.signal,
          onShown: ended.shown,
          onFailed: ended.failed,
        };
  shared.popup.host.current!.open({ projectId, isCommand: true, promptLink });
  return ended;
}

it("says a link is shown once its prompt is in the popup, over a draft too", async () => {
  await mount();
  await act(async () => {
    openPopup("proj_b");
    await import("./popup");
  });
  const prompt = await screen.findByLabelText<HTMLTextAreaElement>("Prompt");
  fireEvent.change(prompt, { target: { value: "My draft" } });
  let link!: ReturnType<typeof openPopup>;
  const replaces = { text: "My draft", ...noExtras };
  await act(async () => void (link = openPopup("proj_a", "From the link", replaces)));
  expect(prompt.value).toBe("From the link");
  expect(link.shown).toHaveBeenCalledOnce();
  expect(link.failed).not.toHaveBeenCalled();
});

it.each(["phone", "new thread page", "Escape", "cancel", "unmount"])(
  "gives a link back that cannot be shown: %s",
  async (reason) => {
    const rotate = rotatingViewport();
    await mount();
    if (reason === "phone") rotate(true);
    if (reason === "new thread page") {
      const page = document.createElement("div");
      page.id = "root-compose-main-panel";
      page.innerHTML = '<div data-promptbox><div contenteditable="true"></div></div>';
      document.body.append(page);
      onTestFinished(() => page.remove());
    }
    let link!: ReturnType<typeof openPopup>;
    await act(async () => {
      link = openPopup("proj_a", "From the link");
      if (reason === "Escape") fireEvent.keyDown(window, { key: "Escape" });
      if (reason === "cancel") link.controller.abort();
      if (reason === "unmount") cleanup();
      await import("./popup");
    });
    expect(link.failed).toHaveBeenCalledOnce();
    expect(link.shown).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  },
);

it("closes a popup opened only for a link that is cancelled, and forgets its text", async () => {
  await mount();
  await act(() => import("./popup"));
  isComposerLate = true;
  let link!: ReturnType<typeof openPopup>;
  await act(async () => void (link = openPopup("proj_a", "From the link")));
  screen.getByRole("dialog");
  act(() => link.controller.abort());
  expect(screen.queryByRole("dialog")).toBeNull();
  isComposerLate = false;
  await act(async () => void openPopup("proj_b"));
  expect((await screen.findByLabelText<HTMLTextAreaElement>("Prompt")).value).toBe("");
  expect(link.shown).not.toHaveBeenCalled();
});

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

it("remembers the fallback picker selection after it replaces the popup default", async () => {
  withPicker = true;
  loadingCatalog = true;
  localStorage.setItem("bb.promptbox.provider", "codex");
  const open = await mount();
  await open();
  expect(savedPicks()).toEqual({ providerId: "codex" });
  fireEvent.click(await screen.findByText("Host model"));
  await waitFor(() => expect(savedPicks().model).toBe("host-choice"));
  await closePopup();
  withPicker = false;
  await open();
  expect((await screen.findByLabelText("Prompt")).getAttribute("data-model")).toBe(
    "codex/host-choice",
  );
});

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
