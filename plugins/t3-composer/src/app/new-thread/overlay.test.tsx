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
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import type {
  ComposerDraftReplacement,
  ComposerDraftSnapshot,
  ComposerSelection,
  NewThreadComposerProps,
  PluginCommandContext,
  NewThreadRequest,
} from "@get-bb/plugin-sdk/app";
import { afterEach, beforeAll, beforeEach, expect, it, vi, onTestFinished } from "vite-plus/test";
import plugin from "../../server/server";
import { stubMatchMedia } from "../../../test-setup";
import { savedPicks, savePicks } from "../bb/saved-picks";
import type { AfterSend } from "../../core/submission";
import { NewThreadPopupDispatchContext } from "../submission/context";
import { PopupEditor } from "./context";
import { fakePlaces } from "../../../test/fake-places";
import type { FailedSend } from "../submission/useThreadLauncher";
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
let publishPlaces: () => void;
const apply = vi.fn(async (s: ComposerSelection) => s);
beforeEach(() =>
  resetWindow({
    places: fakePlaces(
      () => (ready ? places : null),
      () => new Promise((resolve) => (publishPlaces = () => resolve(places))),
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
  expect(screen.queryByRole("button", { pressed: true })).toBeNull();

  expect(await screen.findByDisplayValue("Review onboarding")).toBeTruthy();
  expect(screen.getByText("proj_b")).toBeTruthy();
  fireEvent.click(screen.getByText("Send"));
  await screen.findByText("Machine offline");
  fireEvent.click(screen.getByText("Reopen"));
  fireEvent.click(screen.getByText("Send"));
  await waitFor(() => expect(toThread).toHaveBeenCalledWith("thr_new"));
  expect(spawn).toHaveBeenLastCalledWith({
    ...options,
    input: [{ type: "text", text: "Review onboarding", mentions: [] }],
    executionInputSources: { providerId: "explicit", permissionMode: "explicit" },
    visibility: "visible",
    origin: "plugin",
    originPluginId: "t3-composer",
  });
  await open();
  expect(await screen.findByText("proj_a")).toBeTruthy();
  expect((screen.getByLabelText("Prompt") as HTMLTextAreaElement).value).toBe("");
});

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

it.each([
  { models: "one model", pointer: "fine" },
  { models: "several models", pointer: "fine" },
  { models: "one model", pointer: "coarse" },
])(
  "closes on Shift+Enter and stays where the user was ($models, $pointer pointer)",
  async ({ models: count, pointer }) => {
    if (pointer === "coarse") stubMatchMedia((query) => query.includes("pointer: coarse"));
    const several = count === "several models";
    const reply = halfWrittenReply();
    const page = { href: location.href, state: history.state, length: history.length };
    const open = await mount();
    await open();
    fireEvent.click(await screen.findByText("proj_a"));
    expect(Boolean(document.querySelector("[data-persistent-drawer-backdrop]"))).toBe(
      pointer === "coarse",
    );
    const prompt = await write("Draft the changelog");
    if (several) act(() => shared.fanout.set(prompt.dataset.draftKey!, models));
    const start = deferred();
    fireEvent.click(screen.getByText("Send and stay here"));
    // The thread is still being created.
    expect(screen.queryByRole("dialog", { hidden: true })).toBeNull();
    expect(document.querySelector("[data-t3-scrim],[data-persistent-drawer-backdrop]")).toBeNull();
    expect(document.querySelector("[inert]")).toBeNull();
    expect(document.body.style.overflow + document.documentElement.style.overflow).toBe("");
    expect(document.activeElement).toBe(reply);
    expect([reply.value, reply.selectionStart]).toEqual(["half written reply", 4]);

    await start.settle(several ? { results: started() } : { threadId: "thr_0" });
    await screen.findByText(several ? "Started 2 threads" : "Thread started");
    expect({ href: location.href, state: history.state, length: history.length }).toEqual(page);
    expect(toPluginPanel).not.toHaveBeenCalled();
    expect(toThread).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(reply);
    fireEvent.click(screen.getByRole("button", { name: several ? "Open Opus" : "Open" }));
    expect(toThread).toHaveBeenCalledWith("thr_0");
  },
);

it("closes on Enter and opens the thread as soon as it has started, without a toast", async () => {
  const reply = halfWrittenReply();
  const open = await mount();
  await open();
  fireEvent.click(await screen.findByText("proj_a"));
  await write("Draft the changelog");
  const start = deferred();
  fireEvent.click(screen.getByText("Send"));
  expect(screen.queryByRole("dialog", { hidden: true })).toBeNull();
  expect(document.activeElement).toBe(reply);
  expect(toThread).not.toHaveBeenCalled();
  await start.settle({ threadId: "thr_0" });
  expect(toThread.mock.calls).toEqual([["thr_0"]]);
  expect(shared.toasts.list()).toEqual([]);
});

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

it.each([
  { where: "another page", several: false },
  { where: "another page", several: true },
  { where: "the next prompt", several: false },
])("shows the toast to someone who went on to $where (several: $several)", async (row) => {
  const open = await mount();
  await open();
  fireEvent.click(await screen.findByText("proj_a"));
  const prompt = await write("Slow to start");
  if (row.several) act(() => shared.fanout.set(prompt.dataset.draftKey!, models));
  const start = deferred();
  fireEvent.click(screen.getByText("Send"));
  if (row.where === "another page") {
    const page = { href: location.href, state: history.state };
    onTestFinished(() => history.replaceState(page.state, "", page.href));
    history.pushState(null, "", "/settings/appearance");
  } else {
    await open();
    await write("Next");
  }
  await start.settle(row.several ? { results: started() } : { threadId: "thr_0" });
  await screen.findByText(row.several ? "Started 2 threads" : "Thread started");
  expect(toThread).not.toHaveBeenCalled();
});

it.each(["Send", "Send and stay here"])(
  "keeps the person where they are when no thread started (%s)",
  async (send) => {
    const open = await mount();
    await open();
    fireEvent.click(await screen.findByText("proj_a"));
    await write("Not sent");
    mutate.mockRejectedValueOnce(new Error("Machine offline"));
    fireEvent.click(screen.getByText(send));
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(await screen.findByText("Reopen"));
    expect(await screen.findByDisplayValue("Not sent")).toBeTruthy();
    expect(toThread).not.toHaveBeenCalled();
  },
);

it("reopens a failed Cloud request on Cloud but starts the next popup on the host", async () => {
  const open = await mount();
  savePicks({}, { providerId: "devin", model: "host-model" });
  const selection = { ...options, providerId: "devin-cloud", model: "devin-default" };
  act(
    () =>
      void shared.popup.host.current!.keepFailed({
        prompt: { text: "Retry me", ...noExtras },
        selection,
        targets: [],
        picked: {},
        error: "Disconnected",
      }),
  );
  fireEvent.click(await screen.findByText("Reopen", {}, { timeout: 5000 }));
  expect((await screen.findByDisplayValue("Retry me")).dataset.model).toBe(
    "devin-cloud/devin-default",
  );
  mutate.mockRejectedValueOnce(new Error("Disconnected again"));
  fireEvent.click(screen.getByText("Send"));
  await screen.findByText("Disconnected again");
  expect(mutate).toHaveBeenCalledWith(
    "startThread",
    expect.objectContaining({
      providerId: "devin-cloud",
      environment: { type: "project-default" },
    }),
  );
  await open();
  expect((await screen.findByLabelText("Prompt")).dataset.model).toBe("devin/host-model");
  fireEvent.click(screen.getByText("Reopen"));
  expect((await screen.findByDisplayValue("Retry me")).dataset.model).toBe(
    "devin-cloud/devin-default",
  );
});

it.each(["the New thread page", "a phone-sized window"])(
  "offers a prompt that %s could not send, with everything in it",
  async (where) => {
    await mount();
    const panel = document.body.appendChild(document.createElement("div"));
    onTestFinished(() => panel.remove());
    panel.id = "root-compose-main-panel";
    panel.innerHTML = '<div data-promptbox><div contenteditable="true" tabindex="0"></div></div>';
    if (where !== "the New thread page") stubMatchMedia((q) => q === COMPACT_VIEWPORT_QUERY);
    const failure: FailedSend = {
      prompt: { text: "@notes Lost\nand found", ...extras },
      selection: options,
      targets: models,
      picked: { reasoningLevel: "high" },
      error: "Machine offline",
    };
    act(() => void shared.popup.host.current!.keepFailed(failure));
    expect(screen.queryByRole("dialog")).toBeNull();
    const toast = await screen.findByRole("alert");
    expect(toast.textContent).toContain("@notes Lost");
    expect(toast.textContent).toContain("Machine offline");
    fireEvent.click(within(toast).getByText("Reopen"));
    const prompt = await waitFor(() => {
      const found = screen.getByLabelText<HTMLTextAreaElement>("Prompt");
      expect(found.value).toBe("@notes Lost\nand found");
      return found;
    });
    expect(prompt.dataset.model).toBe("codex/chosen");
    expect(screen.getByTestId("extras").textContent).toBe("notes,spec.pdf");
    expect(shared.fanout.get(prompt.dataset.draftKey!)).toEqual(models);
    expect(shared.toasts.list()).toEqual([]);
  },
);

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

it("keeps the popup open for back-to-back sends, opens from toast, and gives a failed one back beside the next prompt", async () => {
  const open = await mount();
  await open();
  fireEvent.click(await screen.findByText("proj_a"));
  const prompt = await write("Background");
  const first = deferred();
  fireEvent.click(screen.getByText("Send and stay open"));
  expect(screen.getByLabelText("Prompt")).toBe(prompt);
  expect(prompt.value).toBe("");
  await write("Next prompt");
  const second = deferred();
  fireEvent.click(screen.getByText("Send and stay open"));
  expect(prompt.value).toBe("");
  expect(screen.getByRole("dialog")).toBeTruthy();
  await write("Third prompt");
  await first.fail("Machine offline");
  expect(prompt.value).toBe("Third prompt");
  await second.settle({ threadId: "thr_bg_second" });
  fireEvent.click(await screen.findByRole("button", { name: "Open" }));
  expect(toThread).toHaveBeenCalledWith("thr_bg_second");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  fireEvent.click(await screen.findByText("Reopen"));
  await screen.findByDisplayValue("Background");
  await closePopup();
  await open();
  expect(await screen.findByDisplayValue("Background")).toBeTruthy();
});

it("reopens a failed send that another composer drew", async () => {
  const open = await mount();
  Renderer = () => null;
  await open();
  fireEvent.click(await screen.findByText("proj_a"));
  await write("Another composer");
  mutate.mockRejectedValueOnce(new Error("Machine offline"));
  fireEvent.click(screen.getByText("Send"));
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(await screen.findByText("Reopen"));
  const restored = await screen.findByDisplayValue("Another composer");
  expect(restored.dataset.model).toBe("codex/chosen");
  await closePopup();
  await open();
  expect(await screen.findByDisplayValue("Another composer")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("starts empty beside a failure toast and offers the failure once it is dismissed", async () => {
  const open = await mount();
  await open();
  fireEvent.click(await screen.findByText("proj_a"));
  await write("Not sent");
  mutate.mockRejectedValueOnce(new Error("Machine offline"));
  fireEvent.click(screen.getByText("Send"));
  await screen.findByText("Reopen");
  await open();
  expect((await screen.findByLabelText<HTMLTextAreaElement>("Prompt")).value).toBe("");
  await closePopup();
  fireEvent.click(screen.getByLabelText("Dismiss notification"));
  await open();
  expect(await screen.findByDisplayValue("Not sent")).toBeTruthy();
});

it("seeds a fresh popup with the explicit model, but preserves an unfinished draft's model", async () => {
  const open = await mount();
  savePicks({}, options);
  await open();
  const editor = await screen.findByLabelText("Prompt");
  expect(editor.getAttribute("data-model")).toBe("codex/chosen");
  fireEvent.change(editor, { target: { value: "in progress" } });
  await closePopup();
  savePicks(options, { providerId: "second", model: "other" });
  await open();
  const restored = await screen.findByDisplayValue("in progress");
  expect(restored.getAttribute("data-model")).toBe("codex/chosen");
  fireEvent.change(restored, { target: { value: "" } });
  await closePopup();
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
  await closePopup();
  await open("proj_personal");
  expect(await screen.findByText("proj_personal")).toBeTruthy();
});

it("isolates both text and picker state across two tab overlays", async () => {
  await mount();
  const here = shared.popup.host.current!;
  await mount();
  const there = shared.popup.host.current!;
  const open = (projectId: string) =>
    act(async () => {
      for (const tab of [here, there]) tab.open({ projectId, isCommand: true });
    });
  await open("proj_a");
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
  // Rounding in the middle of the editor's height transition.
  resize(721);
  resize(719);
  expect(body.style.getPropertyValue("--t3-sheet-controls")).toBe("300px");
  stop();
  expect(disconnect).toHaveBeenCalled();
});

it("expands and collapses the dialog without losing the prompt, and opens the next one small", async () => {
  const open = await mount();
  await open();
  const dialog = screen.getByRole("dialog");
  expect(dialog.dataset.expanded).toBe("false");
  fireEvent.change(await screen.findByLabelText("Prompt"), { target: { value: "Keep me" } });
  const expand = screen.getByRole("button", { name: "Expand" });
  // The press leaves focus in the prompt.
  expect(fireEvent.mouseDown(expand)).toBe(false);
  fireEvent.click(expand);
  expect(dialog.dataset.expanded).toBe("true");
  expect(screen.getByDisplayValue("Keep me")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Collapse" }));
  expect(dialog.dataset.expanded).toBe("false");
  fireEvent.click(screen.getByRole("button", { name: "Expand" }));
  await closePopup();
  await open();
  expect(screen.getByRole("dialog").dataset.expanded).toBe("false");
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

it("opens a manual New thread without the link it overtakes, now and later", async () => {
  await mount();
  let link!: ReturnType<typeof openPopup>;
  await act(async () => {
    link = openPopup("proj_a", "From the link");
    openPopup("proj_b");
    await import("./popup");
  });
  expect(link.failed).toHaveBeenCalledOnce();
  expect(link.shown).not.toHaveBeenCalled();
  for (let turn = 0; turn < 2; turn++) {
    const prompt = await screen.findByLabelText<HTMLTextAreaElement>("Prompt");
    expect(prompt.value).toBe("");
    expect(prompt.getAttribute("data-model")).not.toBe("codex/linked");
    screen.getByText("proj_b");
    await closePopup();
    await act(async () => void openPopup("proj_b"));
  }
});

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

async function composerArrives() {
  act(() => lateComposer.mount());
  await act(() => new Promise((resolve) => setTimeout(resolve, 110)));
}
/** The popup open again on a draft it was closed on, before bb has its composer there. */
async function resumeDraft() {
  await mount();
  await act(async () => {
    openPopup("proj_b");
    await import("./popup");
  });
  await write("My draft");
  await closePopup();
  isComposerLate = true;
  await act(async () => void openPopup("proj_b"));
}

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

it("leaves an open popup its draft and project when a link for it is cancelled", async () => {
  await resumeDraft();
  let link!: ReturnType<typeof openPopup>;
  await act(async () => void (link = openPopup("proj_a", "From the link")));
  act(() => link.controller.abort());
  await composerArrives();
  const prompt = screen.getByLabelText<HTMLTextAreaElement>("Prompt");
  expect(prompt.value).toBe("My draft");
  expect(prompt.getAttribute("data-model")).not.toBe("codex/linked");
  screen.getByText("proj_b");
  expect(link.shown).not.toHaveBeenCalled();
});

it("gives a link back at once when its popup closes before the prompt is in it", async () => {
  await mount();
  await act(() => import("./popup"));
  isComposerLate = true;
  let link!: ReturnType<typeof openPopup>;
  await act(async () => void (link = openPopup("proj_a", "From the link")));
  expect(link.failed).not.toHaveBeenCalled();
  await closePopup();
  expect(link.failed).toHaveBeenCalledOnce();
  expect(link.shown).not.toHaveBeenCalled();
});

it("lets go of Escape when the link it waited for is cancelled", async () => {
  await mount();
  await act(async () => {
    openPopup("proj_a", "From the link").controller.abort();
    expect(fireEvent.keyDown(window, { key: "Escape" })).toBe(true);
    await import("./popup");
  });
});

it.each([
  ["nobody was asked about", undefined, "My draft"],
  ["changed since", "An older draft", "My draft"],
  ["the person gave up", "My draft", "From the link"],
])("asks for a draft that shows late and %s", async (_, agreed, left) => {
  await resumeDraft();
  const replaces = agreed ? { text: agreed, ...noExtras } : undefined;
  let link!: ReturnType<typeof openPopup>;
  await act(async () => void (link = openPopup("proj_a", "From the link", replaces)));
  await composerArrives();
  expect(screen.getByLabelText<HTMLTextAreaElement>("Prompt").value).toBe(left);
  const isTaken = left === "From the link";
  expect(link.shown).toHaveBeenCalledTimes(isTaken ? 1 : 0);
  expect(link.failed).toHaveBeenCalledTimes(isTaken ? 0 : 1);
  if (isTaken) await waitFor(() => expect(apply).toHaveBeenCalled());
  else screen.getByText("proj_b");
});

it("applies only on click, stays chosen through a manual edit and reopens on the current project", async () => {
  ready = false;
  const open = await mount();
  await open();
  const button = (await screen.findByText("Chat")).closest("button")!;
  expect(apply).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { pressed: true })).toBeNull();
  // A click before the lists have loaded waits for them.
  fireEvent.click(button);
  await act(async () => {});
  expect(apply).not.toHaveBeenCalled();
  await act(async () => publishPlaces());
  ready = true;
  await screen.findByRole("button", { name: "Chat", pressed: true });
  expect(apply).toHaveBeenCalledWith(
    expect.objectContaining({
      projectId: chat.projectId,
      permissionMode: "full",
      reasoningLevel: "high",
    }),
  );
  fireEvent.click(screen.getByText("Manual"));
  expect(screen.getByText("auto/low")).toBeTruthy();
  expect(button.getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(button);
  await screen.findByRole("button", { name: "Chat", pressed: true });
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  await waitFor(() => expect(screen.queryByLabelText("Prompt")).toBeNull());
  await open("proj_other");
  expect(await screen.findByText("proj_other")).toBeTruthy();
  expect(screen.queryByRole("button", { pressed: true })).toBeNull();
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
    // The project is on either way.
    await screen.findByRole("button", { name: "Code", pressed: true });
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

it("keeps a phone preset checked across drawer opens and a manual edit", async () => {
  phone();
  withPicker = true;
  await mount();
  render(<TestComposer draftKey="page" onSubmit={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "Preset" }));
  restoreFailure.mockReturnValueOnce("refused");
  fireEvent.click(await screen.findByRole("button", { name: "Chat" }));
  await screen.findByRole("alert");
  expect(screen.queryByRole("button", { pressed: true })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Chat" }));
  fireEvent.click(await screen.findByRole("button", { name: "Preset: Chat" }));
  await screen.findByRole("button", { name: "Chat", pressed: true });
  expect(screen.getByText("full/high")).toBeTruthy();
  fireEvent.click(screen.getByText("Manual"));
  expect(screen.getByRole("button", { name: "Chat", pressed: true })).toBeTruthy();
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

for (const [dismissal, result] of [
  ["backdrop", "partial"],
  ["swipe", "success"],
  ["rotate", "partial"],
  ["Escape", "success"],
] as const) {
  it(`keeps a delayed ${result} result after ${dismissal}`, async () => {
    const rotate = rotatingViewport();
    rotate(true);
    withPicker = true;
    await mount();
    render(<TestComposer draftKey="page" onSubmit={vi.fn()} />);
    const prompt = screen.getByTestId("editor-mount");
    fireEvent.click(screen.getByRole("button", { name: "Preset" }));
    fireEvent.click(await screen.findByRole("button", { name: "Code" }));
    fireEvent.click(await screen.findByRole("button", { name: "Preset: Code" }));
    let release!: () => void;
    restoreFailure.mockReturnValueOnce(
      new Promise<"partial" | "success">((resolve) => {
        release = () => resolve(result);
      }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Chat" }));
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
    // A preset that can't be applied leaves what was on.
    expect(!!screen.queryByText("full/high")).toBe(result === "success");
    if (result === "partial") {
      fireEvent.click(screen.getByRole("button", { name: "Dismiss preset error" }));
      expect(screen.queryByRole("alert")).toBeNull();
    }
    fireEvent.click(
      screen.getByRole("button", {
        name: result === "partial" ? "Preset: Code" : "Preset: Chat",
      }),
    );
    expect(
      await screen.findByRole("button", { name: "Code", pressed: result === "partial" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Chat", pressed: result === "success" }),
    ).toBeTruthy();
  });
}

it("places direct preset choices before the phone form and preserves its editor", async () => {
  phone();
  withPicker = true;
  await mount();
  render(<TestComposer draftKey="page" onSubmit={vi.fn()} />);
  const editor = screen.getByTestId("editor-mount");
  const chip = await screen.findByRole("button", { name: "Chat" });
  expect(chip.closest("[data-promptbox]")).toBeNull();
  expect(
    chip.compareDocumentPosition(editor.closest("[data-promptbox]")!) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  fireEvent.click(chip);
  await screen.findByRole("button", { name: "Chat", pressed: true });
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
    const chip = await screen.findByRole("button", { name: "Chat" });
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
