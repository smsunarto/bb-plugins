// @vitest-environment jsdom
import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { experimental_useComposerRenderer } from "@get-bb/plugin-sdk/app";
import type {
  ComposerAttachment,
  ComposerDraftSnapshot,
  ComposerSelection,
  ExperimentalComposerEditor,
  ExperimentalComposerInput,
  ExperimentalComposerRootProps,
  ExperimentalComposerRendererApi,
  ExperimentalFailedVoiceRecordingsProps,
  PluginComposerScope,
} from "@get-bb/plugin-sdk/app";
import { editorIn, input, typeDraft } from "../../../test/typing";
import * as composerHandle from "./composer-handle";
import { SaveDraftAction } from "./SaveDraftAction";
import { useSendPlace, useSubmission } from "../submission/useSubmission";
import {
  changeStarredModels,
  starKey,
  type StarredModel,
  type StarredModelsChange,
} from "../../contract/starred-models";
import { PHONE_MEDIA, TABLET_MEDIA, stubMatchMedia } from "../../../test-setup";
import { drawerHeader, drawerRows, openDrawer, touchHold, touchTap } from "../../../test/touch";
import { resetWindow } from "../../../test/reset-window";

/** Each editor the composer hands bb's ComposerRoot, newest last. */
const editorReports = vi.hoisted(() => [] as ExperimentalComposerEditor[]);

// The SDK harness draws other plugins' actions as nothing; mark where BB's group mounts.
// Its failed-recordings list has no buttons; draw BB's Discard so a press can reach one.
vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => {
  const sdk = await importOriginal<typeof import("@get-bb/plugin-sdk/app")>();
  const ComposerRoot = sdk.experimental_ComposerRoot;
  return {
    ...sdk,
    experimental_ComposerRoot: (props: ExperimentalComposerRootProps) => {
      editorReports.push(props.editor);
      return <ComposerRoot {...props} />;
    },
    experimental_FailedVoiceRecordings: (props: ExperimentalFailedVoiceRecordingsProps) => (
      <ul>
        {props.recordings.map((recording) => (
          <li key={recording.id}>
            <button type="button" onClick={() => props.onDiscard(recording)}>
              Discard
            </button>
          </li>
        ))}
      </ul>
    ),
    experimental_useComposerContributions: () => ({
      ...sdk.experimental_useComposerContributions(),
      Actions: () => <span data-testid="plugin-actions" />,
    }),
  };
});

type SlotOptions = NonNullable<Parameters<typeof renderSlot>[2]>;

// The catalog and the project and machine lists are one store per page; each test starts
// from a page that has read nothing.
beforeEach(() => {
  autofocused.clear();
  resetWindow();
});

// jsdom uses a timer to schedule the next rendering opportunity. Give the
// focus and layout work queued during a gesture two frames before teardown.
function restoreTimers() {
  if (!vi.isFakeTimers()) return;
  act(() => {
    vi.advanceTimersByTime(34);
  });
  vi.useRealTimers();
}

const STAR_CACHE_KEY = "bb-plugin:t3-composer:model-favorites";

/** BB's server side of the starred models, as the plugin's RPC serves it. */
function starServer(initial: readonly StarredModel[] = []) {
  const state = { models: initial, failWrites: false, changes: [] as StarredModelsChange[] };
  return {
    state,
    rpc: {
      starredModels: () => ({ models: [...state.models] }),
      changeStarredModels: (input: unknown) => {
        // The harness has already checked the input against the contract.
        const change = input as StarredModelsChange;
        if (state.failWrites) throw new Error("bb is offline");
        state.changes.push(change);
        state.models = changeStarredModels(state.models, change);
        return { models: [...state.models] };
      },
    },
  };
}

function Sends() {
  const { input } = experimental_useComposerRenderer();
  useSubmission({
    input: { ...input, attachments: input.attachments ?? {} },
    place: useSendPlace(input),
    formRef: useRef(null),
    inputLocked: false,
    isVoiceActive: false,
    secrets: { hasPendingSecrets: false, warnPendingSubmit: () => {} },
    showError: () => {},
  });
  return null;
}

/** The save action as the composer mounts it: beside what sends, under one reader of bb's composer. */
function SaveDraft({ available }: { available: boolean }) {
  return (
    <composerHandle.ComposerHandleProvider>
      <Sends />
      <SaveDraftAction available={available} />
    </composerHandle.ComposerHandleProvider>
  );
}

/** Starts a test from a device that has never starred a model. */
function freshDevice() {
  localStorage.clear();
  resetWindow();
}

/**
 * By composer container, resolves when its editor first takes focus. An editor focuses itself
 * in an animation frame after it mounts, which on a busy machine can come long after.
 */
const autofocused = new Map<HTMLElement, Promise<void>>();

async function mountComposer(
  inputOverrides: Partial<ExperimentalComposerInput> = {},
  scope: PluginComposerScope = { kind: "new-thread", projectId: "p1" },
  options: Pick<SlotOptions, "providers" | "sdk" | "rpc"> & {
    selection?: ComposerSelection;
    text?: string;
  } = {},
) {
  const run = vi.fn();
  const input: ExperimentalComposerInput = {
    surface: "new-thread",
    executionControls: <button type="button">Host model picker</button>,
    mentionTriggers: ["@"],
    commandTriggers: ["/"],
    resolveMentionLink: () => null,
    mentionMenuPlacement: "bottom",
    submission: {
      enter: {
        kind: "send",
        requiresInput: true,
        shortcut: { label: "Enter", ariaKeyshortcuts: "Enter" },
        run,
      },
      modifier: null,
      showModifierInMenu: false,
    },
    ...inputOverrides,
  };
  const renderer: ExperimentalComposerRendererApi = {
    input,
    inputLocked: false,
    focusComposerShortcut: null,
    decorationSources: [],
    threadLinks: { parse: () => null, cached: () => null, resolve: async () => {} },
    clipboard: {
      readMessage: () => null,
      readMessageImage: async () => new File([], "message.png"),
    },
    dispatchAppCommandKey: () => false,
    showError: vi.fn(),
    attachmentSrc: (path) => path,
  };
  const app = await loadPluginApp(() => import("../app"));
  const composer = app.composers[0];
  if (!composer) throw new Error("Composer replacement was not registered");
  const slot = renderSlot(
    composer,
    {},
    {
      composer: {
        scope,
        text: options.text ?? "A draft",
        ...(options.selection ? { selection: options.selection } : {}),
      },
      composerRenderer: renderer,
      ...(options.providers ? { providers: options.providers } : {}),
      ...(options.sdk ? { sdk: options.sdk } : {}),
      rpc: options.rpc ?? starServer().rpc,
    },
  );
  const { container } = slot;
  autofocused.set(
    container,
    new Promise((resolve) => {
      const onFocus = (event: FocusEvent) => {
        if (!(event.target as Element).matches("[contenteditable]")) return;
        container.removeEventListener("focusin", onFocus);
        resolve();
      };
      container.addEventListener("focusin", onFocus);
    }),
  );
  return { slot, run, app, renderer, scope };
}

describe("T3 composer SDK integration", () => {
  it("keeps tiles in pick order, and the open image, when overlapping uploads finish out of order", async () => {
    const preview = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:preview");
    const { slot, renderer, app } = await mountComposer({
      attachments: { onUpdate: vi.fn() },
    });
    const Component = app.composers[0]!.component;
    const show = (state: ExperimentalComposerInput["attachments"]) => {
      Object.assign(renderer.input, { attachments: { onUpdate: vi.fn(), ...state } });
      slot.rerender(<Component />);
    };
    const row = () => slot.container.querySelector("[data-t3-attachments]")!;
    const imageTile = (name: string) => row().querySelector(`button[aria-label="${name}"]`)!;
    /** Every tile from first to last; a pending one says "Uploading". */
    const tiles = () =>
      [
        ...row().querySelectorAll("output, [data-t3-attachment-file], button[aria-label$='.png']"),
      ].flatMap((element) =>
        element.parentElement!.closest("output") || element.matches("[data-t3-attachment-remove]")
          ? []
          : [element.getAttribute("aria-label") ?? element.getAttribute("title")],
      );
    const opened = () =>
      [...slot.container.ownerDocument.querySelectorAll("img")]
        .filter((img) => !row().contains(img))
        .map((img) => img.getAttribute("src"));
    const image = (name: string): ComposerAttachment => ({
      type: "localImage",
      path: `/up/${name}`,
      name,
    });
    const text = (name: string): ComposerAttachment => ({
      type: "localFile",
      path: `/up/${name}`,
      name,
    });
    const upload = (name: string, followingPaths?: string[]) => ({
      id: name,
      file: new File([], name, { type: name.endsWith("png") ? "image/png" : "text/plain" }),
      ...(followingPaths ? { followingPaths } : {}),
    });
    try {
      // The first batch is a.txt and a.png; b.txt, b.png and c.png are picked while it uploads.
      show({
        pendingUploads: ["a.txt", "a.png", "b.txt", "b.png", "c.png"].map((name) => upload(name)),
      });
      // The tiles' own chunk loads first.
      await waitFor(() =>
        expect(tiles()).toEqual(
          ["a.txt", "b.txt", "a.png", "b.png", "c.png"].map((name) => `Uploading ${name}`),
        ),
      );

      // The second batch lands first. bb names what finished ahead of each upload still pending.
      const later = ["/up/b.txt", "/up/b.png", "/up/c.png"];
      const second = [text("b.txt"), image("b.png"), image("c.png")];
      show({ items: second, pendingUploads: [upload("a.txt", later), upload("a.png", later)] });
      expect(tiles()).toEqual(["Uploading a.txt", "b.txt", "Uploading a.png", "b.png", "c.png"]);

      const b = imageTile("b.png");
      fireEvent.click(b);
      expect(opened()).toEqual(["/up/b.png"]);

      show({ items: [text("a.txt"), image("a.png"), ...second] });
      expect(tiles()).toEqual(["a.txt", "b.txt", "a.png", "b.png", "c.png"]);
      expect(imageTile("b.png") === b).toBe(true);
      expect(opened()).toEqual(["/up/b.png"]);

      // Taking the open image away closes it, rather than showing its neighbour.
      show({ items: [text("a.txt"), image("a.png"), text("b.txt"), image("c.png")] });
      expect(opened()).toEqual([]);
    } finally {
      slot.lifecycle.unmount();
      preview.mockRestore();
    }
  });

  it("keeps host stop behavior when a turn is running", async () => {
    const onStop = vi.fn();
    const { slot } = await mountComposer({
      submission: {
        disabled: true,
        isRunning: true,
        onStop,
        enter: {
          kind: "queue",
          requiresInput: true,
          shortcut: { label: "Enter", ariaKeyshortcuts: "Enter" },
          run: vi.fn(),
        },
        modifier: null,
        showModifierInMenu: false,
      },
    });
    try {
      const stop = await slot.findByRole("button", { name: "Stop run" });
      // A cancelled press leaves focus in the editor, so a phone's keyboard stays up.
      expect(fireEvent.pointerDown(stop)).toBe(false);
      expect(fireEvent.mouseDown(stop)).toBe(false);
      fireEvent.click(stop);
      expect(onStop).toHaveBeenCalledOnce();
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("keeps the editor focused when BB's handoff banner and failed recordings are pressed", async () => {
    const exitHandoff = vi.fn();
    const discard = vi.fn();
    const recording = {
      id: "r1",
      key: "r1",
      file: new File([], "voice.webm"),
      promptContext: undefined,
      delivery: "insert",
      createdAt: 0,
      errorMessage: "Transcription failed",
      retrying: false,
    } as const;
    const { slot } = await mountComposer(
      {
        destination: <button type="button" aria-label="Exit handoff" onClick={exitHandoff} />,
        voice: {
          state: "idle",
          delivery: "insert",
          microphoneWarning: null,
          isSupported: true,
          unsupportedMessage: "",
          levels: null,
          failedRecordings: [recording],
          start: vi.fn(),
          stop: vi.fn(),
          send: vi.fn(),
          retry: vi.fn(),
          discard,
          download: vi.fn(),
          cancel: vi.fn(),
        },
      },
      { kind: "thread", threadId: "t1", projectId: "p1", environmentId: null },
    );
    try {
      const exit = slot.getByRole("button", { name: "Exit handoff" });
      expect(fireEvent.mouseDown(exit)).toBe(false);
      fireEvent.click(exit);
      expect(exitHandoff).toHaveBeenCalledOnce();

      const discardButton = await slot.findByRole("button", { name: /discard/i });
      expect(fireEvent.mouseDown(discardButton)).toBe(false);
      fireEvent.click(discardButton);
      expect(discard).toHaveBeenCalledWith(recording);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("cancels queued sends on history recall and restore even with unchanged text", async () => {
    const draft: ComposerDraftSnapshot = { text: "", mentions: [], attachments: [] };
    const onSelectEntry = vi.fn();
    const { slot, run } = await mountComposer(
      {
        history: { currentDraft: draft, entries: [draft], onSelectEntry },
        attachments: {
          pendingUploads: [{ file: new File([], "slow.txt"), id: "slow" }],
          isAttaching: true,
        },
      },
      undefined,
      { text: "" },
    );
    try {
      const editor = slot.container.querySelector<HTMLElement>(".ProseMirror")!;
      act(() => editor.focus());
      for (const key of ["ArrowUp", "ArrowDown"]) {
        fireEvent.keyDown(editor, { key: "Enter" });
        expect(slot.queryByRole("button", { name: /Send queued/ })).toBeTruthy();
        fireEvent.keyDown(editor, { key });
        expect(slot.queryByRole("button", { name: /Send queued/ })).toBeNull();
      }
      expect(onSelectEntry).toHaveBeenCalledTimes(2);
      expect(run).not.toHaveBeenCalled();
    } finally {
      slot.lifecycle.unmount();
    }
  });
});

/** BB's picker as the driver sees it: a dialog trigger and a popover with a Daybreak switch. */
function FakeBbPicker(props: { withSwitch?: boolean; stuck?: { current: boolean } }) {
  const [open, setOpen] = useState(false);
  const [on, setOn] = useState(false);
  return (
    <>
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? "fake-bb-popover" : undefined}
        onClick={() => props.stuck?.current || setOpen(!open)}
      >
        BB picker
      </button>
      {open
        ? createPortal(
            <div id="fake-bb-popover">
              {/* Mirrors BB's picker DOM, which the driver finds by role. */}
              {/* oxlint-disable-next-line jsx-a11y/prefer-tag-over-role */}
              <div role="option" aria-selected="true">
                GPT-6-Luna
              </div>
              {props.withSwitch === false ? null : (
                <button
                  type="button"
                  role="switch"
                  aria-label="Daybreak"
                  aria-checked={on}
                  onClick={() => setOn(!on)}
                />
              )}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}

const PERMISSION_MODES = ["accept-edits", "auto", "full"];

const PROVIDERS = [
  {
    id: "claude-code",
    displayName: "Claude Code",
    available: true,
    logoUrl: null,
    reasoningLevels: [
      { id: "low", label: "Low" },
      { id: "high", label: "High" },
      { id: "max", label: "Max" },
    ],
    // As the live provider does: Fast declared for the provider, no per-model list.
    capabilities: { supportsServiceTier: true, permissionModes: PERMISSION_MODES },
    serviceTiers: [
      { id: "default", label: "Default" },
      { id: "fast", label: "Fast" },
    ],
  },
  {
    id: "codex",
    displayName: "Codex",
    available: true,
    logoUrl: null,
    capabilities: { permissionModes: PERMISSION_MODES },
  },
  {
    id: "devin",
    displayName: "Devin",
    available: true,
    logoUrl: null,
    capabilities: { permissionModes: PERMISSION_MODES },
  },
];

function catalogModel(model: string, displayName: string, extra: object = {}) {
  return {
    id: model,
    model,
    displayName,
    description: "",
    isDefault: false,
    defaultReasoningEffort: "high",
    supportedReasoningEfforts: [
      { reasoningEffort: "low", description: "" },
      { reasoningEffort: "high", description: "" },
      { reasoningEffort: "max", description: "" },
    ],
    ...extra,
  };
}

const MODELS: Record<string, object[]> = {
  "devin-cloud": [catalogModel("devin-default", "Devin Cloud")],
  "claude-code": [
    catalogModel("claude-opus-5-5", "Opus 5.5"),
    catalogModel("claude-sonnet-5-5", "Sonnet 5.5"),
  ],
  codex: [
    // As live: Daybreak is an on/off agent option, fixed on some models.
    catalogModel("gpt-6.1-sol", "GPT-6.1-Sol", {
      sessionOptions: [
        { id: "daybreak", label: "Daybreak", type: "boolean", value: false, fixed: true },
      ],
    }),
    catalogModel("gpt-6-luna", "GPT-6-Luna", {
      sessionOptions: [{ id: "daybreak", label: "Daybreak", type: "boolean", value: false }],
    }),
    catalogModel("gpt-5.6-luna", "GPT-5.6-Luna", {
      sessionOptions: [{ id: "daybreak", label: "Daybreak", type: "boolean", value: false }],
    }),
    // Described levels, as live, for the phone effort sheet.
    catalogModel("gpt-6-astra", "GPT-6-Astra", {
      supportedReasoningEfforts: [
        { reasoningEffort: "low", description: "Fast responses with lighter reasoning" },
        { reasoningEffort: "high", description: "Greater reasoning depth for complex problems" },
      ],
    }),
  ],
  devin: [
    catalogModel("acp-default", "Agent default", {
      sessionOptions: [
        { id: "approach", label: "Approach", type: "select", value: "a", values: [] },
      ],
    }),
    catalogModel("acp-mode", "ACP Mode", {
      sessionOptions: [
        {
          id: "mode",
          label: "Mode",
          category: "mode",
          type: "select",
          value: "default",
          values: [
            { id: "default", label: "Default" },
            { id: "accept-edits", label: "Accept edits" },
            { id: "auto", label: "Auto" },
            { id: "plan", label: "Plan" },
          ],
        },
      ],
    }),
  ],
};

const anyWhen = { all: ["mainSurface", "promptAvailable"], none: [] };
const keybinding = (command: string, key: string, mods: object) => ({
  command,
  desktopOnly: false,
  shortcut: { key, mod: false, meta: false, control: false, alt: false, shift: false, ...mods },
  when: anyWhen,
});
// BB's effective bindings, as `system.config()` lists them.
const KEYBINDINGS = [
  keybinding("modelPicker.cycleModel", "m", { alt: true }),
  keybinding("modelPicker.cycleProvider", "ArrowRight", { mod: true, alt: true }),
  keybinding("modelPicker.cycleReasoning", "ArrowUp", { mod: true, alt: true }),
  keybinding("modelPicker.cycleReasoningBackward", "ArrowDown", { mod: true, alt: true }),
];

function pickerOptions(selection: ComposerSelection, sdk: Record<string, unknown> = {}) {
  return {
    selection,
    providers: { status: "ready" as const, providers: PROVIDERS as never },
    sdk: {
      system: { config: async () => ({ keybindings: KEYBINDINGS }) },
      // BB's realtime feed, which the permission picker watches for a machine's changed limit.
      subscribe: () => () => {},
      ...sdk,
      providers: {
        models: async (args?: { providerId?: string }) => ({
          models: MODELS[args?.providerId ?? ""] ?? [],
          modelLoadError: null,
          // The machine's providers, as BB's own picker lists them.
          providers: PROVIDERS,
          permissionCeiling: "full",
          selectedOnlyModels: [],
        }),
      },
    } as never,
  };
}

/** Opens the picker once every composer's mount-time editor autofocus has run, so none can dismiss it. */
async function openModelPicker(
  slot: Awaited<ReturnType<typeof mountComposer>>["slot"],
  model = "Opus 5.5",
) {
  for (const [container, focused] of autofocused) {
    // An unmounted composer's frame was cancelled with it.
    if (container.querySelector("[contenteditable]")) await focused;
  }
  await waitFor(() => expect(document.activeElement?.getAttribute("contenteditable")).toBe("true"));
  fireEvent.click(await slot.findByRole("button", { name: model }));
  return slot.findByPlaceholderText("Search models...");
}

const OPUS_HIGH = { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high" };

describe("T3 Code model picker", () => {
  it("adds a device's own stars to the server's once, and keeps both", async () => {
    freshDevice();
    localStorage.setItem(
      STAR_CACHE_KEY,
      JSON.stringify([starKey("claude-code", "claude-sonnet-5-5")]),
    );
    const server = starServer([{ providerId: "codex", model: "gpt-6.1-sol" }]);
    const { slot } = await mountComposer({}, undefined, {
      ...pickerOptions(OPUS_HIGH),
      rpc: server.rpc,
    });
    try {
      await openModelPicker(slot);
      expect(await slot.findByRole("option", { name: /Sonnet 5\.5.*favorite/ })).toBeTruthy();
      await waitFor(() =>
        expect(server.state.models).toEqual([
          { providerId: "codex", model: "gpt-6.1-sol" },
          { providerId: "claude-code", model: "claude-sonnet-5-5" },
        ]),
      );
      await waitFor(() =>
        expect(JSON.parse(localStorage.getItem(STAR_CACHE_KEY) ?? "[]")).toEqual([
          starKey("codex", "gpt-6.1-sol"),
          starKey("claude-code", "claude-sonnet-5-5"),
        ]),
      );
      expect(server.state.changes).toHaveLength(1);
    } finally {
      slot.lifecycle.unmount();
      freshDevice();
    }
  });

  it("takes a star back and says so when the server does not save it", async () => {
    freshDevice();
    const server = starServer();
    server.state.failWrites = true;
    const { slot } = await mountComposer({}, undefined, {
      ...pickerOptions(OPUS_HIGH),
      rpc: server.rpc,
    });
    try {
      const search = await openModelPicker(slot);
      await slot.findByRole("option", { name: /Sonnet 5\.5/ });
      fireEvent.keyDown(search, { key: "ArrowDown" });
      fireEvent.keyDown(search, { key: "d", ctrlKey: true, metaKey: true });
      expect((await slot.findByRole("status")).textContent).toContain("Could not save that star");
      await waitFor(() => expect(slot.queryByRole("option", { name: /favorite/ })).toBeNull());
    } finally {
      slot.lifecycle.unmount();
      freshDevice();
    }
  });

  it("leaves Enter on a phone sheet's focused row to a composing input method", async () => {
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query === "(max-width: 767px)",
      media: query,
      addEventListener() {},
      removeEventListener() {},
    })) as unknown as typeof window.matchMedia;
    const { slot } = await mountComposer({}, undefined, pickerOptions(OPUS_HIGH));
    try {
      await waitFor(() =>
        expect(document.activeElement?.getAttribute("contenteditable")).toBe("true"),
      );
      fireEvent.click(await slot.findByRole("button", { name: "Opus 5.5" }));
      const row = await slot.findByRole("option", { name: /Sonnet 5\.5/ });
      row.focus();
      expect(fireEvent.keyDown(row, { key: "Enter", keyCode: 229 })).toBe(true);
      expect(fireEvent.keyDown(row, { key: "Enter", isComposing: true })).toBe(true);
      expect(slot.composer.selections).toHaveLength(0);
      fireEvent.keyDown(row, { key: "Enter" });
      await waitFor(() =>
        expect(slot.composer.selections.at(-1)).toMatchObject({ model: "claude-sonnet-5-5" }),
      );
    } finally {
      slot.lifecycle.unmount();
      window.matchMedia = original;
    }
  });
});

describe("T3 Code effort, Daybreak and fallback pickers", () => {
  it("switches Daybreak through BB's hidden picker", async () => {
    window.PointerEvent ??= class extends MouseEvent {} as typeof PointerEvent;
    const { slot } = await mountComposer(
      { executionControls: <FakeBbPicker /> },
      undefined,
      pickerOptions({ providerId: "codex", model: "gpt-6-luna", reasoningLevel: "high" }),
    );
    try {
      const traits = await slot.findByRole("button", { name: "Effort: High" });
      await waitFor(() =>
        expect(document.activeElement?.getAttribute("contenteditable")).toBe("true"),
      );
      fireEvent.pointerDown(traits, { button: 0, ctrlKey: false, pointerType: "mouse" });
      // The switch under the slider waits for BB's picker, reads it, then sets it there.
      const daybreak = await waitFor(() => {
        const found = document.querySelector<HTMLElement>("[data-t3-agent-switch]");
        if (!found) throw new Error("Daybreak has not been read yet");
        return found;
      });
      expect(daybreak.getAttribute("aria-checked")).toBe("false");
      await waitFor(() => expect(daybreak.hasAttribute("disabled")).toBe(false));
      // Down from the slider reaches the switch, and Up from the switch returns.
      const slider = slot.getByRole("slider", { name: "Effort" });
      slider.focus();
      fireEvent.keyDown(slider, { key: "ArrowDown" });
      expect(document.activeElement).toBe(daybreak);
      fireEvent.keyDown(daybreak, { key: "ArrowUp" });
      expect(document.activeElement).toBe(slider);
      fireEvent.click(daybreak);
      await waitFor(() => expect(daybreak.getAttribute("aria-checked")).toBe("true"));
      expect(await slot.findByRole("button", { name: "Effort: High · Daybreak" })).toBeTruthy();
      // BB's popover closed again, and only the panel is open.
      expect(document.getElementById("fake-bb-popover")).toBeNull();
    } finally {
      slot.lifecycle.unmount();
    }
  });
});

/** Lets the lists the composer reads on mount arrive, as they would before anyone types. */
const listsLoad = () => act(async () => new Promise((resolve) => setTimeout(resolve, 50)));

const hostList = [
  { id: "host_pc", name: "dev-pc", type: "persistent", status: "connected" },
  { id: "host_mac", name: "studio", type: "persistent", status: "disconnected" },
];
const listProviders = async () => [
  {
    id: "worktree",
    displayName: "Worktree",
    machineProviderId: null,
    machineAvailability: {},
    requires: {
      gitCheckout: false,
      gitRemote: false,
      projectCheckout: false,
      projectless: false,
    },
  },
];
/** BB's project and machine reads, each a spy, with the realtime events the test sends. */
function bb(
  overrides: {
    projects?: () => Promise<unknown>;
    hosts?: () => Promise<unknown>;
    listProviders?: () => Promise<unknown>;
  } = {},
) {
  const events = new Map<string, (event: unknown) => void>();
  const projects = vi.fn(
    overrides.projects ?? (async () => [{ id: "proj_web", name: "alpha-web", kind: "standard" }]),
  );
  const hosts = vi.fn(overrides.hosts ?? (async () => hostList));
  return {
    projects,
    hosts,
    emit: (name: string, event: unknown) => act(async () => events.get(name)?.(event)),
    sdk: {
      projects: {
        list: projects,
        get: async () => ({ kind: "standard", sources: [], gitRemoteUrl: null }),
      },
      hosts: { list: hosts },
      environments: { listProviders: overrides.listProviders ?? listProviders },
      subscribe: (input: { event: string; callback: (event: unknown) => void }) => {
        events.set(input.event, input.callback);
        return () => events.delete(input.event);
      },
    },
  };
}

/** Typing. `setComposerText` is text that code put in. */
const typeText = (slot: { container: Element }, text: string) => typeDraft(slot.container, text);

const typeIn = (slot: { container: Element }, text: string) =>
  act(async () => input(editorIn(slot.container), text));

describe("which words of a draft the person typed", () => {
  it.each([" ", "\n"])("keeps a link's last #full once %j is typed after it", async (space) => {
    const text = "Review this PR #full";
    const { slot } = await mountComposer({}, undefined, { ...pickerOptions(OPUS_HIGH), text });
    try {
      await listsLoad();
      act(() => void editorIn(slot.container).commands.focus("end"));
      if (space === " ") await typeIn(slot, space);
      else {
        const { dom } = editorIn(slot.container).view;
        await act(async () => void fireEvent.keyDown(dom, { key: "Enter", shiftKey: true }));
      }
      await listsLoad();
      expect(slot.composer.draft.text).toBe(text + space);
      expect(slot.composer.selections).toEqual([]);
      // The person's own word still counts beside it.
      await typeIn(slot, "#max ");
      await waitFor(() =>
        expect(slot.composer.selections).toMatchObject([{ reasoningLevel: "max" }]),
      );
    } finally {
      slot.lifecycle.unmount();
    }
  });
});

describe("setting keywords in a draft", () => {
  describe("projects and machines", () => {
    it("sets a project and then a machine in the order typed, reading nothing more", async () => {
      const server = bb();
      const { slot } = await mountComposer({}, undefined, pickerOptions(OPUS_HIGH, server.sdk));
      try {
        await listsLoad();
        await typeText(slot, "#web #dev-pc ship it");
        await waitFor(() => expect(slot.composer.selections).toHaveLength(2));
        expect(slot.composer.selections).toMatchObject([
          { projectId: "proj_web" },
          {
            environment: {
              type: "provider",
              environmentProviderId: "worktree",
              machine: { type: "existing", hostId: "host_pc" },
            },
          },
        ]);
        await waitFor(() => expect(slot.composer.draft.text).toBe("ship it"));
        expect(server.projects).toHaveBeenCalledOnce();
        expect(server.hosts).toHaveBeenCalledOnce();
      } finally {
        slot.lifecycle.unmount();
      }
    });
  });

  describe("project and machine lists kept current", () => {
    it("retries a failed first read of the stars on its own", async () => {
      freshDevice();
      vi.useFakeTimers({ shouldAdvanceTime: true });
      let fail = true;
      const starredModels = vi.fn(async () => {
        if (fail) throw new Error("read failed");
        return { models: [] };
      });
      const { slot } = await mountComposer({}, undefined, {
        ...pickerOptions(OPUS_HIGH, bb().sdk),
        rpc: { ...starServer().rpc, starredModels },
      });
      try {
        await waitFor(() => expect(starredModels).toHaveBeenCalled());
        fail = false;
        const before = starredModels.mock.calls.length;
        await act(async () => vi.advanceTimersByTimeAsync(6_000));
        await waitFor(() => expect(starredModels.mock.calls.length).toBeGreaterThan(before));
      } finally {
        slot.lifecycle.unmount();
        restoreTimers();
        freshDevice();
      }
    });
  });
});

// On a touch screen a hold on these controls opens bb's long-press drawer instead of a tooltip.
describe("long-press drawers in the composer", () => {
  afterEach(() => {
    restoreTimers();
    vi.unstubAllGlobals();
  });

  // A touch screen does not autofocus the editor, so nothing races the sheet for focus.
  it("stars a model from the star's drawer without picking it", async () => {
    stubMatchMedia(PHONE_MEDIA);
    freshDevice();
    const server = starServer();
    const { slot } = await mountComposer({}, undefined, {
      ...pickerOptions(OPUS_HIGH),
      rpc: server.rpc,
    });
    try {
      fireEvent.click(await slot.findByRole("button", { name: "Opus 5.5" }));
      const sonnet = await slot.findByRole("option", { name: /Sonnet 5\.5/ });
      const star = sonnet.querySelector("[data-t3-favorite-toggle]")!;
      vi.useFakeTimers();

      touchHold(star);
      const drawer = openDrawer()!;
      // The drawer covers the row, so it names the model, to sight and to a screen reader.
      expect(drawerHeader(drawer)?.textContent).toBe("Sonnet 5.5");
      expect(screen.getByRole("dialog", { name: "Sonnet 5.5" })).toBe(drawer);
      expect(drawerRows(drawer).map((row) => row.textContent)).toEqual(["Add to favorites"]);
      // Neither the header, Space or Enter on the row, nor the row's tap picks the model under it.
      touchTap(drawerHeader(drawer)!);
      fireEvent.keyDown(drawerRows(drawer)[0]!, { key: " " });
      fireEvent.keyDown(drawerRows(drawer)[0]!, { key: "Enter" });
      // Nor does an arrow move focus from the drawer to the next model, as the row's own would.
      drawerRows(drawer)[0]!.focus();
      fireEvent.keyDown(drawerRows(drawer)[0]!, { key: "ArrowDown" });
      fireEvent.keyDown(drawerRows(drawer)[0]!, { key: "ArrowUp" });
      expect(drawer.contains(document.activeElement)).toBe(true);
      touchTap(drawerRows(drawer)[0]!);
      restoreTimers();

      await waitFor(() =>
        expect(server.state.models).toEqual([
          { providerId: "claude-code", model: "claude-sonnet-5-5" },
        ]),
      );
      expect(slot.composer.selections).toHaveLength(0);
      expect(slot.getByRole("dialog", { name: "Model" }).getAttribute("data-state")).toBe("open");
    } finally {
      slot.lifecycle.unmount();
      freshDevice();
    }
  });

  it("says why Send is disabled when its button is held", async () => {
    stubMatchMedia(PHONE_MEDIA);
    const { slot } = await mountComposer({
      submission: {
        enter: {
          kind: "send",
          requiresInput: true,
          shortcut: { label: "Enter", ariaKeyshortcuts: "Enter" },
          run: vi.fn(),
        },
        modifier: null,
        showModifierInMenu: false,
        disabled: true,
        disabledReason: "Pick a project first",
      },
    });
    try {
      const wrapper = await waitFor(() => {
        const found = slot.container.querySelector("[data-promptbox-submit-tooltip]");
        expect(found).not.toBeNull();
        return found!;
      });
      const send = wrapper.querySelector("button")!;
      expect(send.disabled).toBe(true);
      vi.useFakeTimers();

      touchHold(send);
      expect(drawerHeader(openDrawer()!)?.textContent).toBe("Pick a project first");
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("saves a draft from Save draft's drawer", async () => {
    stubMatchMedia(PHONE_MEDIA);
    const { slot: editor, renderer, scope } = await mountComposer();
    const slot = renderSlot(
      { component: () => <SaveDraft available /> },
      {},
      { composer: { scope, text: "A draft" }, composerRenderer: renderer },
    );
    try {
      const button = await slot.findByRole("button", { name: "Save draft" });
      vi.useFakeTimers();

      touchHold(button);
      const drawer = openDrawer()!;
      // The row names the icon button, so the drawer has no header to repeat it.
      expect(drawerHeader(drawer)).toBeNull();
      const rows = drawerRows(drawer);
      expect(rows.map((row) => row.textContent)).toEqual(["Save draft"]);
      expect(slot.inspection.composer.submits).toEqual([]);
      touchTap(rows[0]!);
      restoreTimers();

      await waitFor(() =>
        expect(slot.inspection.composer.submits).toEqual([
          { experimental_mode: "queue-if-active", experimental_data: { kind: "draft" } },
        ]),
      );
    } finally {
      slot.lifecycle.unmount();
      editor.lifecycle.unmount();
    }
  });

  it("switches speed and resets effort from drawers in a tablet's effort panel", async () => {
    stubMatchMedia(TABLET_MEDIA);
    const { slot } = await mountComposer(
      {},
      undefined,
      pickerOptions({ ...OPUS_HIGH, reasoningLevel: "max" }),
    );
    try {
      const traits = await slot.findByRole("button", { name: "Effort: Max" });
      fireEvent.pointerDown(traits, { button: 0, ctrlKey: false, pointerType: "mouse" });
      const speed = await slot.findByRole("menuitem", { name: /^Speed: Normal/ });
      const reset = await slot.findByRole("menuitem", { name: /^Reset effort/ });
      vi.useFakeTimers();

      touchHold(speed);
      let drawer = openDrawer()!;
      // The header carries the state; the row, with the bolt, the action. No text repeats.
      expect(drawerHeader(drawer)?.textContent).toBe("Speed: Normal");
      expect(drawerRows(drawer).map((row) => row.textContent)).toEqual(["Switch to Fast"]);
      expect(drawerRows(drawer)[0]!.querySelector('[data-icon="Zap"]')).not.toBeNull();
      touchTap(drawerRows(drawer)[0]!);
      expect(slot.composer.selections.at(-1)).toMatchObject({ serviceTier: "fast" });

      touchHold(reset);
      drawer = openDrawer()!;
      expect(drawerHeader(drawer)).toBeNull();
      const [row] = drawerRows(drawer);
      expect(row?.textContent).toMatch(/^Reset effort/);
      touchTap(row!);
      expect(slot.composer.selections.at(-1)).toMatchObject({ reasoningLevel: "high" });
    } finally {
      slot.lifecycle.unmount();
    }
  });
});

// oxlint-disable-next-line complexity/complexity -- a describe block of independent cases; nesting is the test layout, not logic.
describe("providers the model picker offers", () => {
  type Listed = { id: string; available?: boolean }[];
  type Models = (args: { providerId?: string }) => Promise<Record<string, unknown>>;

  /**
   * A machine that lists `listed` as its providers, as BB's server answers `providers.models`:
   * disabled providers left out, the rest in Settings' order. The provider directory still
   * holds every provider, as `experimental_useProviders` does for a disabled one.
   */
  function machine(
    selection: ComposerSelection,
    listed: (providerId?: string) => Listed,
    sdk: Record<string, unknown> = {},
  ) {
    const emitters = new Map<string, (event: never) => void>();
    const options = pickerOptions(selection, {
      subscribe: (args: { event: string; callback: (event: never) => void }) => {
        emitters.set(args.event, args.callback);
        return () => {
          if (emitters.get(args.event) === args.callback) emitters.delete(args.event);
        };
      },
      ...sdk,
    });
    const emit = (event: string, payload: unknown) => emitters.get(event)?.(payload as never);
    /**
     * `reject`: the machine's reads fail, as with HTTP down; `hold`: reads that wait for
     * `release` (or never answer, if never released).
     */
    const control = {
      reject: false,
      hold: (_args: { providerId?: string }) => false,
      held: [] as (() => void)[],
      release() {
        for (const answerHeld of control.held.splice(0)) answerHeld();
      },
    };
    const providers = (options.sdk as { providers: { models: Models } }).providers;
    const models = providers.models;
    providers.models = async (args) => {
      if (control.reject) throw new Error("Failed to fetch");
      if (control.hold(args)) {
        return new Promise((resolve) => control.held.push(() => resolve(answer(args))));
      }
      return answer(args);
    };
    const answer = async (args: { providerId?: string }) => ({
      ...(await models(args)),
      providers: listed(args.providerId).map((entry) =>
        Object.assign(
          {},
          PROVIDERS.find((provider) => provider.id === entry.id),
          entry,
        ),
      ),
    });
    return {
      options,
      control,
      /** BB's realtime notice after Settings → Providers changed. */
      configChanged: () => act(() => emit("system:changed", { changes: ["config-changed"] })),
      /** BB's notice that a checkout host, `id` or one unnamed, connected again, as after it was away. */
      hostConnected: (id?: string) =>
        act(() => emit("host:changed", { id, changes: ["host-connected"] })),
      catalogChanged: (id: string) =>
        act(() => emit("host:changed", { id, changes: ["provider-model-catalog-changed"] })),
      /** BB's realtime connection dropping and coming back, with no notice of what changed meanwhile. */
      reconnect: () =>
        act(() => {
          emit("realtime:connection", { state: "disconnected" });
          emit("realtime:connection", { state: "connected" });
        }),
    };
  }

  /** The provider tabs down the picker's rail, which BB portals out of the composer. */
  function railTabs() {
    return [...document.querySelectorAll<HTMLElement>("[data-t3-rail-tab]")]
      .map((tab) => tab.dataset.t3RailTab)
      .filter((tab) => tab !== "favorites");
  }

  function devinMachine(selection: ComposerSelection, local = true, native = true) {
    const cloud = {
      ...PROVIDERS[2]!,
      id: "devin-cloud",
      ...(native ? { pickerParentId: "devin" } : {}),
      placement: "server",
    };
    const host = machine(selection, () => [
      { id: "claude-code" },
      { id: "devin", available: local },
      { id: "codex" },
      cloud,
    ]);
    const providers = (host.options.sdk as { providers: { models: Models } }).providers;
    const readModels = providers.models;
    const reads = vi.spyOn(providers, "models");
    return { ...host, readModels, reads };
  }

  it("cycles from Cloud to the provider after Devin without switching to its host counterpart", async () => {
    const host = devinMachine({ providerId: "devin-cloud", model: "devin-default" });
    const { slot } = await mountComposer({}, undefined, host.options);
    try {
      await slot.findByRole("button", { name: "Devin Cloud" });
      await autofocused.get(slot.container);
      fireEvent.keyDown(document.activeElement!, {
        key: "ArrowRight",
        ctrlKey: true,
        altKey: true,
      });
      await waitFor(() =>
        expect(slot.composer.selections.at(-1)).toMatchObject({ providerId: "codex" }),
      );
    } finally {
      slot.lifecycle.unmount();
    }
  });

  function openCodeMachine(selection: ComposerSelection = OPUS_HIGH, withDevin = false) {
    const host = machine(
      {
        ...selection,
        environment: { type: "host", hostId: "dev", workspace: { type: "unmanaged", path: null } },
      },
      () => [
        { id: "claude-code" },
        ...(withDevin ? [{ id: "devin" }] : []),
        {
          id: "acp-opencode",
          displayName: "OpenCode",
          available: true,
          capabilities: { permissionModes: PERMISSION_MODES, modelCatalogScope: "workspace" },
        },
      ],
    );
    const providers = (host.options.sdk as { providers: { models: Models } }).providers;
    const models = providers.models;
    const reads: { providerId?: string; preferCached?: boolean; signal?: AbortSignal }[] = [];
    const state = { fail: false, name: "Big Pickle" };
    providers.models = async (args) => {
      reads.push(args);
      const { fail, name } = state;
      const result = await models(args);
      if (args.providerId === "devin") throw new Error("Sign in required");
      if (args.providerId !== "acp-opencode") return result;
      if (fail) throw new Error("Catalog unavailable");
      return { ...result, models: [catalogModel("opencode/big-pickle", name)] };
    };
    return { ...host, reads, state };
  }

  it("coalesces OpenCode catalog changes that arrive during an older read", async () => {
    const host = openCodeMachine();
    host.control.hold = (args) => args.providerId === "acp-opencode";
    host.state.fail = true;
    const { slot } = await mountComposer({}, undefined, host.options);
    try {
      const search = await openModelPicker(slot);
      fireEvent.change(search, { target: { value: "pickle" } });
      await waitFor(() => expect(host.control.held).toHaveLength(1));
      host.state.fail = false;
      host.catalogChanged("dev");
      host.catalogChanged("dev");
      host.control.hold = () => false;
      await act(async () => host.control.release());
      await slot.findByText("Big Pickle");
      expect(host.reads.filter((read) => read.providerId === "acp-opencode")).toHaveLength(2);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("offers eligible providers when a composer returns during a superseded read's limit lookup", async () => {
    // Host A's first read answers with fallback models and a load error after host A connected
    // again, while no composer watches it; its composer returns during the machine-limit lookup.
    const listed = () => [{ id: "claude-code" }];
    const onHost = (hostId: string) => ({
      type: "host" as const,
      hostId,
      workspace: { type: "unmanaged" as const, path: null },
    });
    const hostB = machine(
      { providerId: "codex", model: "gpt-6-luna", environment: onHost("host-b") },
      listed,
    );
    let releaseHost: (() => void) | undefined;
    const hostA = machine({ ...OPUS_HIGH, environment: onHost("host-a") }, listed, {
      hosts: {
        get: async () => {
          await new Promise<void>((resolve) => (releaseHost = resolve));
          return { maxPermissionMode: "full" };
        },
      },
    });
    const providers = (hostA.options.sdk as { providers: { models: Models } }).providers;
    const models = providers.models;
    let reads = 0;
    providers.models = async (args) => {
      const firstRead = ++reads === 1;
      const result = await models(args);
      return firstRead
        ? {
            ...result,
            modelLoadError: { providerId: "claude-code", code: "failed", detail: null },
          }
        : result;
    };
    const b = await mountComposer({}, undefined, hostB.options);
    hostA.control.hold = () => true;
    const first = await mountComposer({}, undefined, hostA.options);
    await waitFor(() => expect(hostA.control.held.length).toBeGreaterThan(0));
    first.slot.lifecycle.unmount();
    hostB.hostConnected("host-a");
    hostA.control.hold = () => false;
    await act(async () => hostA.control.release());
    await waitFor(() => expect(releaseHost).toBeDefined());
    const back = await mountComposer({}, undefined, hostA.options);
    try {
      await act(async () => releaseHost?.());
      await openModelPicker(back.slot);
      await waitFor(() => expect(railTabs()).toEqual(["claude-code"]));
    } finally {
      back.slot.lifecycle.unmount();
      b.slot.lifecycle.unmount();
    }
  });
});
