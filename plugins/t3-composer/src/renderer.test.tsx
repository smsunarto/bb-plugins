// @vitest-environment jsdom
import { useState } from "react";
import { createPortal } from "react-dom";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type {
  ComposerDraftSnapshot,
  ComposerSelection,
  ExperimentalComposerHistory,
  ExperimentalComposerInput,
  ExperimentalComposerRendererApi,
  ExperimentalFailedVoiceRecordingsProps,
  PluginComposerScope,
} from "@get-bb/plugin-sdk/app";
import { ComposerHandleProvider } from "./composer-handle";
import { SaveDraftAction } from "./SaveDraftAction";
import {
  changeStarredModels,
  starKey,
  type StarredModel,
  type StarredModelsChange,
} from "./starred-models/contract";
import { resetStarredModelsForTest } from "./starred-models/useStarredModels";
import * as catalogStore from "./model-picker/catalog";
import { PHONE_MEDIA, TABLET_MEDIA, stubMatchMedia } from "../test-setup";
import { drawerHeader, drawerRows, openDrawer, touchHold, touchTap } from "./test-touch";

// The SDK harness draws other plugins' actions as nothing; mark where BB's group mounts.
// Its failed-recordings list has no buttons; draw BB's Discard so a press can reach one.
vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => {
  const sdk = await importOriginal<typeof import("@get-bb/plugin-sdk/app")>();
  return {
    ...sdk,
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

// The catalog is one store per page; each test starts from a page that has read nothing.
beforeEach(() => catalogStore.forgetCatalogs());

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

/** The save action as the composer mounts it: under the one reader of bb's composer. */
function SaveDraft({ available }: { available: boolean }) {
  return (
    <ComposerHandleProvider>
      <SaveDraftAction available={available} />
    </ComposerHandleProvider>
  );
}

/** Starts a test from a device that has never starred a model. */
function freshDevice() {
  localStorage.clear();
  resetStarredModelsForTest();
}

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
  return { slot, run, app, renderer, scope };
}

describe("T3 composer SDK integration", () => {
  it("places Save draft beside Submit, outside the model controls", async () => {
    const { slot } = await mountComposer();
    try {
      expect(slot.queryByRole("button", { name: "Send options" })).toBeNull();
      const actions = slot.container.querySelector("[data-t3-composer-save-action]");
      const rightCluster = actions?.closest(
        "[data-promptbox-standard-actions]:not([data-promptbox-expanded-only])",
      );
      expect(rightCluster?.querySelector("[data-promptbox-submit-group]")).toBeTruthy();
      expect(actions?.closest("[data-t3-composer-controls]")).toBeNull();
    } finally {
      slot.lifecycle.unmount();
    }
  }, 15000);

  it("shows plugin actions after the model controls", async () => {
    const expanded = await mountComposer();
    try {
      const actions = await expanded.slot.findByTestId("plugin-actions");
      const modelControls = expanded.slot.container.querySelector("[data-t3-composer-controls]");
      expect(modelControls?.nextElementSibling).toBe(actions);
      expect(
        actions
          .closest("[data-promptbox-standard-actions]")
          ?.querySelector("[data-promptbox-submit-group]"),
      ).toBeNull();
    } finally {
      expanded.slot.lifecycle.unmount();
    }
  });

  it("submits the draft through the host action", async () => {
    const { slot, run } = await mountComposer();
    try {
      const submit = slot.getByRole("button", { name: "Submit (Enter)" });
      await waitFor(() => expect(submit.hasAttribute("disabled")).toBe(false));
      fireEvent.click(submit);
      expect(run).toHaveBeenCalledOnce();
    } finally {
      slot.lifecycle.unmount();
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
        handoff: <button type="button" aria-label="Exit handoff" onClick={exitHandoff} />,
        voice: {
          state: "idle",
          delivery: "insert",
          microphoneWarning: null,
          isSupported: true,
          unsupportedMessage: "",
          stream: null,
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
      { kind: "thread", threadId: "t1" },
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

  it("recalls the newest entry on ArrowUp and restores the original draft on ArrowDown past it", async () => {
    const draft = (text: string): ComposerDraftSnapshot => ({
      text,
      mentions: [],
      attachments: [],
    });
    const selected: string[] = [];
    // BB applies a selected entry to the composer and republishes it as the current draft.
    const history: ExperimentalComposerHistory = {
      currentDraft: draft(""),
      entries: [draft("Newest prompt"), draft("Older prompt")],
      onSelectEntry: (entry) => {
        selected.push(entry.text);
        history.currentDraft = entry;
      },
    };
    const { slot } = await mountComposer({ history }, undefined, { text: "" });
    try {
      await waitFor(() =>
        expect(document.activeElement?.getAttribute("contenteditable")).toBe("true"),
      );
      const editor = document.activeElement as HTMLElement;
      fireEvent.keyDown(editor, { key: "ArrowUp" });
      fireEvent.keyDown(editor, { key: "ArrowUp" });
      fireEvent.keyDown(editor, { key: "ArrowDown" });
      fireEvent.keyDown(editor, { key: "ArrowDown" });
      expect(selected).toEqual(["Newest prompt", "Older prompt", "Newest prompt", ""]);
      // Past the original draft there is no session left to step through.
      fireEvent.keyDown(editor, { key: "ArrowDown" });
      expect(selected).toHaveLength(4);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("stays expanded without a collapse button when BB asks for the compact form", async () => {
    const { slot } = await mountComposer({
      compact: { when: "always", placeholder: "Follow up" },
      onCollapse: () => {},
    });
    try {
      expect(await slot.findByText("Host model picker")).toBeTruthy();
      expect(slot.container.querySelector("[data-promptbox-compact]")).toBeNull();
      expect(slot.container.querySelector("[data-promptbox-collapsed]")).toBeNull();
      expect(slot.queryByRole("button", { name: "Collapse prompt box" })).toBeNull();
    } finally {
      slot.lifecycle.unmount();
    }
  });
});

/** BB's picker as the driver sees it: a dialog trigger and a popover with a Daybreak switch. */
function FakeBbPicker(props: { withSwitch?: boolean }) {
  const [open, setOpen] = useState(false);
  const [on, setOn] = useState(false);
  return (
    <>
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? "fake-bb-popover" : undefined}
        onClick={() => setOpen(!open)}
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

/** Opens the picker once the composer's mount-time editor autofocus has run, so it cannot dismiss it. */
async function openModelPicker(slot: Awaited<ReturnType<typeof mountComposer>>["slot"]) {
  await waitFor(() => expect(document.activeElement?.getAttribute("contenteditable")).toBe("true"));
  fireEvent.click(await slot.findByRole("button", { name: "Opus 5.5" }));
  return slot.findByPlaceholderText("Search models...");
}

const OPUS_HIGH = { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high" };

describe("T3 Code model picker", () => {
  it("shows the model with its effort and switches models through the composer selection", async () => {
    const { slot } = await mountComposer({}, undefined, pickerOptions(OPUS_HIGH));
    try {
      expect(await slot.findByRole("button", { name: "Effort: High" })).toBeTruthy();
      expect(slot.queryByText("Host model picker")).toBeNull();
      await openModelPicker(slot);
      fireEvent.click(await slot.findByText("Sonnet 5.5"));
      await waitFor(() =>
        expect(slot.composer.selections.at(-1)).toMatchObject({ model: "claude-sonnet-5-5" }),
      );
      expect(slot.queryByPlaceholderText("Search models...")).toBeNull();
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("cycles the model, provider and effort with BB's shortcuts from the new-thread editor", async () => {
    const { slot } = await mountComposer({}, undefined, pickerOptions(OPUS_HIGH));
    try {
      await slot.findByRole("button", { name: "Effort: High" });
      await waitFor(() =>
        expect(document.activeElement?.getAttribute("contenteditable")).toBe("true"),
      );
      const editor = document.activeElement as HTMLElement;
      // jsdom reports no platform, so Mod is Control, as on Linux.
      await waitFor(() => {
        fireEvent.keyDown(editor, { key: "ArrowUp", ctrlKey: true, altKey: true });
        expect(slot.composer.selections.at(-1)).toMatchObject({ reasoningLevel: "max" });
      });
      fireEvent.keyDown(editor, { key: "ArrowDown", ctrlKey: true, altKey: true });
      await waitFor(() =>
        expect(slot.composer.selections.at(-1)).toMatchObject({ reasoningLevel: "high" }),
      );
      fireEvent.keyDown(editor, { key: "µ", code: "KeyM", altKey: true });
      await waitFor(() =>
        expect(slot.composer.selections.at(-1)).toMatchObject({
          providerId: "claude-code",
          model: "claude-sonnet-5-5",
        }),
      );
      fireEvent.keyDown(editor, { key: "ArrowRight", ctrlKey: true, altKey: true });
      await waitFor(() =>
        expect(slot.composer.selections.at(-1)).toMatchObject({ providerId: "codex" }),
      );
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("searches every provider's models and picks the highlighted one with Enter", async () => {
    const { slot } = await mountComposer({}, undefined, pickerOptions(OPUS_HIGH));
    try {
      const search = await openModelPicker(slot);
      fireEvent.change(search, { target: { value: "luna" } });
      expect(await slot.findByText("GPT-6-Luna")).toBeTruthy();
      expect(slot.queryByText("Sonnet 5.5")).toBeNull();
      fireEvent.keyDown(search, { key: "Enter" });
      await waitFor(() =>
        expect(slot.composer.selections.at(-1)).toMatchObject({
          providerId: "codex",
          model: "gpt-6-luna",
        }),
      );
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("leaves Enter to an input method composing in the search box", async () => {
    const { slot } = await mountComposer({}, undefined, pickerOptions(OPUS_HIGH));
    try {
      const search = await openModelPicker(slot);
      fireEvent.change(search, { target: { value: "luna" } });
      expect(await slot.findByText("GPT-6-Luna")).toBeTruthy();
      expect(fireEvent.keyDown(search, { key: "Enter", keyCode: 229 })).toBe(true);
      expect(fireEvent.keyDown(search, { key: "Enter", isComposing: true })).toBe(true);
      expect(slot.composer.selections).toHaveLength(0);
      fireEvent.keyDown(search, { key: "Enter" });
      await waitFor(() =>
        expect(slot.composer.selections.at(-1)).toMatchObject({ model: "gpt-6-luna" }),
      );
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("does not cycle the model while an input method composes", async () => {
    const { slot } = await mountComposer({}, undefined, pickerOptions(OPUS_HIGH));
    try {
      await slot.findByRole("button", { name: "Effort: High" });
      await waitFor(() =>
        expect(document.activeElement?.getAttribute("contenteditable")).toBe("true"),
      );
      const editor = document.activeElement as HTMLElement;
      // BB's bindings load asynchronously; a working shortcut proves they have.
      await waitFor(() => {
        fireEvent.keyDown(editor, { key: "ArrowUp", ctrlKey: true, altKey: true });
        expect(slot.composer.selections.at(-1)).toMatchObject({ reasoningLevel: "max" });
      });
      const picks = slot.composer.selections.length;
      const cycleDown = { key: "ArrowDown", ctrlKey: true, altKey: true };
      fireEvent.keyDown(editor, { ...cycleDown, keyCode: 229 });
      fireEvent.keyDown(editor, { ...cycleDown, isComposing: true });
      expect(slot.composer.selections).toHaveLength(picks);
      fireEvent.keyDown(editor, cycleDown);
      await waitFor(() =>
        expect(slot.composer.selections.at(-1)).toMatchObject({ reasoningLevel: "high" }),
      );
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("exposes the list as a combobox whose highlight screen readers follow", async () => {
    const { slot } = await mountComposer({}, undefined, pickerOptions(OPUS_HIGH));
    try {
      const search = await openModelPicker(slot);
      await slot.findByRole("option", { name: /Sonnet 5\.5/ });
      expect(search.getAttribute("role")).toBe("combobox");
      const listbox = slot.getByRole("listbox", { name: "Models" });
      expect(search.getAttribute("aria-controls")).toBe(listbox.id);
      expect(slot.getByRole("option", { name: /Opus 5\.5/ }).getAttribute("aria-selected")).toBe(
        "true",
      );
      fireEvent.keyDown(search, { key: "ArrowDown" });
      const active = document.getElementById(search.getAttribute("aria-activedescendant") ?? "");
      expect(active?.textContent).toContain("Sonnet 5.5");
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("favorites the highlighted model from the keyboard and keeps favorites in their own tab", async () => {
    freshDevice();
    const server = starServer();
    const { slot } = await mountComposer({}, undefined, {
      ...pickerOptions(OPUS_HIGH),
      rpc: server.rpc,
    });
    try {
      const search = await openModelPicker(slot);
      await slot.findByRole("option", { name: /Sonnet 5\.5/ });
      fireEvent.keyDown(search, { key: "ArrowDown" });
      fireEvent.keyDown(search, { key: "d", ctrlKey: true, metaKey: true });
      expect(await slot.findByRole("option", { name: /Sonnet 5\.5.*favorite/ })).toBeTruthy();
      // Favorites move to the top; the highlight stays on Sonnet, so a second press removes it.
      fireEvent.keyDown(search, { key: "d", ctrlKey: true, metaKey: true });
      await waitFor(() => expect(slot.queryByRole("option", { name: /favorite/ })).toBeNull());
      fireEvent.keyDown(search, { key: "d", ctrlKey: true, metaKey: true });
      expect(await slot.findByRole("option", { name: /Sonnet 5\.5.*favorite/ })).toBeTruthy();
      fireEvent.click(slot.getByRole("button", { name: "Favorites" }));
      await waitFor(() => expect(slot.getAllByRole("option")).toHaveLength(1));
      expect(slot.getByRole("option").textContent).toContain("Sonnet 5.5");
      // The star is the server's, so another device sees it.
      await waitFor(() =>
        expect(server.state.models).toEqual([
          { providerId: "claude-code", model: "claude-sonnet-5-5" },
        ]),
      );
    } finally {
      slot.lifecycle.unmount();
      freshDevice();
    }
  });

  it("shows the server's stars on a device that has starred nothing", async () => {
    freshDevice();
    const server = starServer([{ providerId: "claude-code", model: "claude-sonnet-5-5" }]);
    const { slot } = await mountComposer({}, undefined, {
      ...pickerOptions(OPUS_HIGH),
      rpc: server.rpc,
    });
    try {
      await openModelPicker(slot);
      expect(await slot.findByRole("option", { name: /Sonnet 5\.5.*favorite/ })).toBeTruthy();
      expect(server.state.changes).toEqual([]);
    } finally {
      slot.lifecycle.unmount();
      freshDevice();
    }
  });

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

  it("closes and takes no picks while BB hides the composer for a pending question", async () => {
    const { slot } = await mountComposer({}, undefined, pickerOptions(OPUS_HIGH));
    try {
      await openModelPicker(slot);
      await slot.findByRole("option", { name: /Sonnet 5\.5/ });
      // BB hides the composer while the agent waits on a question or approval.
      slot.container.firstElementChild?.setAttribute("hidden", "");
      await waitFor(() => expect(slot.queryByRole("listbox")).toBeNull());
      expect(slot.composer.selections).toHaveLength(0);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("opens as a bottom sheet without a search box on a phone", async () => {
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query === "(max-width: 767px)",
      media: query,
      addEventListener() {},
      removeEventListener() {},
    })) as unknown as typeof window.matchMedia;
    const { slot } = await mountComposer({}, undefined, pickerOptions(OPUS_HIGH));
    try {
      // After the composer's mount-time editor autofocus, which would take focus from the sheet.
      await waitFor(() =>
        expect(document.activeElement?.getAttribute("contenteditable")).toBe("true"),
      );
      fireEvent.click(await slot.findByRole("button", { name: "Opus 5.5" }));
      const sheet = await slot.findByRole("dialog", { name: "Model" });
      await slot.findByRole("option", { name: /Sonnet 5\.5/ });
      expect(slot.queryByPlaceholderText("Search models...")).toBeNull();
      expect(sheet.querySelector("kbd")).toBeNull();
      // Rows take focus, since no search box drives them.
      fireEvent.click(slot.getByRole("button", { name: "Claude Code" }));
      await slot.findByRole("option", { name: /Opus 5\.5/ });
      // One Tab stop in the list, on the chosen model.
      const stops = sheet.querySelectorAll('[role="option"][tabindex="0"]');
      expect([...stops].map((row) => row.getAttribute("aria-selected"))).toEqual(["true"]);
      const first = slot.getAllByRole("option")[0]!;
      first.focus();
      fireEvent.keyDown(first, { key: "ArrowDown" });
      expect(document.activeElement).toBe(slot.getAllByRole("option")[1]);
      // Another provider's tab does not outlive the sheet.
      fireEvent.click(slot.getByRole("button", { name: "Codex" }));
      expect(await slot.findByRole("option", { name: /GPT-6-Luna/ })).toBeTruthy();
      fireEvent.keyDown(sheet, { key: "Escape" });
      await waitFor(() => expect(sheet.getAttribute("data-state")).toBe("closed"));
      // The closed sheet stays mounted, but its jump keys do not pick models.
      fireEvent.keyDown(window, { key: "1", ctrlKey: true, metaKey: true });
      expect(slot.composer.selections).toHaveLength(0);
      fireEvent.click(slot.getByRole("button", { name: "Opus 5.5" }));
      fireEvent.click(await slot.findByRole("option", { name: /Sonnet 5\.5/ }));
      await waitFor(() =>
        expect(slot.composer.selections.at(-1)).toMatchObject({ model: "claude-sonnet-5-5" }),
      );
      await waitFor(() => expect(sheet.dataset.state).toBe("closed"));
    } finally {
      slot.lifecycle.unmount();
      window.matchMedia = original;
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
  it("sets effort from the effort panel", async () => {
    // jsdom has no PointerEvent, and Radix opens menus on a primary-button pointerdown.
    window.PointerEvent ??= class extends MouseEvent {} as typeof PointerEvent;
    const { slot } = await mountComposer({}, undefined, pickerOptions(OPUS_HIGH));
    try {
      const traits = await slot.findByRole("button", { name: "Effort: High" });
      await waitFor(() =>
        expect(document.activeElement?.getAttribute("contenteditable")).toBe("true"),
      );
      fireEvent.pointerDown(traits, { button: 0, ctrlKey: false, pointerType: "mouse" });
      const slider = await slot.findByRole("slider", { name: "Effort" });
      // After a pointer open the menu has focus; Right reaches the slider, and Up from the
      // slider reaches the header's last button, reset.
      await waitFor(() => expect(document.activeElement?.getAttribute("role")).toBe("menu"));
      fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
      expect(document.activeElement).toBe(slider);
      fireEvent.keyDown(document.activeElement!, { key: "End" });
      await waitFor(() =>
        expect(slot.composer.selections.at(-1)).toMatchObject({ reasoningLevel: "max" }),
      );
      fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
      const reset = await slot.findByRole("menuitem", { name: "Reset effort to High" });
      expect(document.activeElement).toBe(reset);
      // Reset hides once the default applies, so it hands focus back to the slider first.
      fireEvent.click(reset);
      await waitFor(() =>
        expect(slot.composer.selections.at(-1)).toMatchObject({ reasoningLevel: "high" }),
      );
      expect(document.activeElement).toBe(slider);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("shows no effort description under the slider on a phone", async () => {
    window.PointerEvent ??= class extends MouseEvent {} as typeof PointerEvent;
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query === "(max-width: 767px)",
      media: query,
      addEventListener() {},
      removeEventListener() {},
    })) as unknown as typeof window.matchMedia;
    const { slot } = await mountComposer(
      {},
      undefined,
      pickerOptions({ providerId: "codex", model: "gpt-6-astra", reasoningLevel: "high" }),
    );
    try {
      const traits = await slot.findByRole("button", { name: "Effort: high" });
      await waitFor(() =>
        expect(document.activeElement?.getAttribute("contenteditable")).toBe("true"),
      );
      fireEvent.pointerDown(traits, { button: 0, ctrlKey: false, pointerType: "touch" });
      fireEvent.click(traits);
      const sheet = await slot.findByRole("dialog", { name: "Effort" });
      await slot.findByRole("slider", { name: "Effort" });
      expect(sheet.textContent).not.toContain("Greater reasoning depth");
    } finally {
      slot.lifecycle.unmount();
      window.matchMedia = original;
    }
  });

  it("cycles the speed from the bolt in the effort panel", async () => {
    window.PointerEvent ??= class extends MouseEvent {} as typeof PointerEvent;
    const { slot } = await mountComposer({}, undefined, pickerOptions(OPUS_HIGH));
    try {
      const traits = await slot.findByRole("button", { name: "Effort: High" });
      await waitFor(() =>
        expect(document.activeElement?.getAttribute("contenteditable")).toBe("true"),
      );
      fireEvent.pointerDown(traits, { button: 0, ctrlKey: false, pointerType: "mouse" });
      fireEvent.click(await slot.findByRole("menuitem", { name: /^Speed: Normal/ }));
      await waitFor(() =>
        expect(slot.composer.selections.at(-1)).toMatchObject({ serviceTier: "fast" }),
      );
      // The panel stays open, the bolt now reads Fast, and the effort pill names the speed.
      expect(await slot.findByRole("button", { name: "Effort: High · Fast" })).toBeTruthy();
      fireEvent.click(await slot.findByRole("menuitem", { name: /^Speed: Fast/ }));
      await waitFor(() =>
        expect(slot.composer.selections.at(-1)).toMatchObject({ serviceTier: "default" }),
      );
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("switches Daybreak through BB's hidden picker", async () => {
    window.PointerEvent ??= class extends MouseEvent {} as typeof PointerEvent;
    const { slot } = await mountComposer(
      { executionControls: <FakeBbPicker /> },
      undefined,
      pickerOptions({ providerId: "codex", model: "gpt-6-luna", reasoningLevel: "high" }),
    );
    try {
      const traits = await slot.findByRole("button", { name: "Effort: high" });
      await waitFor(() =>
        expect(document.activeElement?.getAttribute("contenteditable")).toBe("true"),
      );
      fireEvent.pointerDown(traits, { button: 0, ctrlKey: false, pointerType: "mouse" });
      // The switch under the slider waits for BB's picker, reads it, then sets it there.
      const daybreak = await slot.findByRole("switch", { name: /^Daybreak/ });
      await waitFor(() => expect(daybreak.getAttribute("aria-checked")).toBe("false"));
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
      expect(await slot.findByRole("button", { name: "Effort: high · Daybreak" })).toBeTruthy();
      // BB's popover closed again, and only the panel is open.
      expect(document.getElementById("fake-bb-popover")).toBeNull();
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("hides Daybreak where BB's picker does not offer it", async () => {
    window.PointerEvent ??= class extends MouseEvent {} as typeof PointerEvent;
    const { slot } = await mountComposer(
      { executionControls: <FakeBbPicker withSwitch={false} /> },
      undefined,
      pickerOptions({ providerId: "codex", model: "gpt-5.6-luna", reasoningLevel: "low" }),
    );
    try {
      const traits = await slot.findByRole("button", { name: "Effort: low" });
      await waitFor(() =>
        expect(document.activeElement?.getAttribute("contenteditable")).toBe("true"),
      );
      fireEvent.pointerDown(traits, { button: 0, ctrlKey: false, pointerType: "mouse" });
      // Unknown at first: the row shows it is checking and its switch cannot be pressed.
      const checking = await slot.findByRole("switch", { name: /^Daybreak/ });
      expect(checking.hasAttribute("disabled")).toBe(true);
      expect(checking.getAttribute("aria-busy")).toBe("true");
      expect(checking.closest("label")?.textContent).toContain("Checking…");
      await waitFor(() => expect(slot.queryByRole("switch", { name: /^Daybreak/ })).toBeNull(), {
        timeout: 4000,
      });
      expect(slot.queryByRole("alert")).toBeNull();
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("shows Daybreak fixed by the model as a disabled switch", async () => {
    window.PointerEvent ??= class extends MouseEvent {} as typeof PointerEvent;
    const { slot } = await mountComposer(
      { executionControls: <FakeBbPicker /> },
      undefined,
      pickerOptions({ providerId: "codex", model: "gpt-6.1-sol", reasoningLevel: "high" }),
    );
    try {
      const traits = await slot.findByRole("button", { name: "Effort: high" });
      await waitFor(() =>
        expect(document.activeElement?.getAttribute("contenteditable")).toBe("true"),
      );
      fireEvent.pointerDown(traits, { button: 0, ctrlKey: false, pointerType: "mouse" });
      const daybreak = await slot.findByRole("switch", { name: /^Daybreak/ });
      expect(daybreak.getAttribute("aria-checked")).toBe("false");
      expect(daybreak.hasAttribute("disabled")).toBe(true);
      expect(daybreak.closest("label")?.textContent).toContain("Set by this model");
      // Nothing to read, so BB's picker is never opened.
      expect(document.getElementById("fake-bb-popover")).toBeNull();
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("moves down from the slider past a Daybreak switch the model fixes", async () => {
    window.PointerEvent ??= class extends MouseEvent {} as typeof PointerEvent;
    const { slot } = await mountComposer(
      { executionControls: <FakeBbPicker /> },
      undefined,
      pickerOptions({ providerId: "codex", model: "gpt-6.1-sol", reasoningLevel: "low" }),
    );
    try {
      const traits = await slot.findByRole("button", { name: "Effort: low" });
      await waitFor(() =>
        expect(document.activeElement?.getAttribute("contenteditable")).toBe("true"),
      );
      fireEvent.pointerDown(traits, { button: 0, ctrlKey: false, pointerType: "mouse" });
      const daybreak = await slot.findByRole("switch", { name: /^Daybreak/ });
      expect(daybreak.hasAttribute("disabled")).toBe(true);
      const slider = slot.getByRole("slider", { name: "Effort" });
      slider.focus();
      fireEvent.keyDown(slider, { key: "ArrowDown" });
      // The disabled switch cannot take focus, so Down goes on to the header, as without one.
      expect(document.activeElement).toBe(
        slot.getByRole("menuitem", { name: "Reset effort to high" }),
      );
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("shows no Daybreak switch for a model without the option", async () => {
    window.PointerEvent ??= class extends MouseEvent {} as typeof PointerEvent;
    const { slot } = await mountComposer({}, undefined, pickerOptions(OPUS_HIGH));
    try {
      const traits = await slot.findByRole("button", { name: "Effort: High" });
      await waitFor(() =>
        expect(document.activeElement?.getAttribute("contenteditable")).toBe("true"),
      );
      fireEvent.pointerDown(traits, { button: 0, ctrlKey: false, pointerType: "mouse" });
      expect(await slot.findByRole("slider", { name: "Effort" })).toBeTruthy();
      expect(slot.queryByRole("switch")).toBeNull();
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("keeps BB's read-only control in a queued-message editor", async () => {
    const { slot } = await mountComposer(
      {},
      { kind: "queued-message", threadId: "t-queued", queuedMessageId: "q1" },
      pickerOptions(OPUS_HIGH),
    );
    try {
      expect(await slot.findByText("Host model picker")).toBeTruthy();
      expect(slot.queryByRole("button", { name: "Opus 5.5" })).toBeNull();
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("reads a thread's models from its environment", async () => {
    const requested: unknown[] = [];
    const options = pickerOptions(OPUS_HIGH, {
      threads: { get: async () => ({ id: "t-env", environmentId: "env-remote" }) },
    });
    const models = (options.sdk as { providers: { models: (args: unknown) => unknown } }).providers
      .models;
    (options.sdk as { providers: { models: (args: unknown) => unknown } }).providers.models = (
      args,
    ) => {
      requested.push(args);
      return models(args);
    };
    const { slot } = await mountComposer({}, { kind: "thread", threadId: "t-env" }, options);
    try {
      expect(await slot.findByRole("button", { name: "Opus 5.5" })).toBeTruthy();
      expect(requested[0]).toMatchObject({
        environmentId: "env-remote",
        providerId: "claude-code",
      });
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("keeps these pickers while a new thread's machine is still being read", async () => {
    const draft = await mountComposer({}, undefined, pickerOptions(OPUS_HIGH));
    expect(await draft.slot.findByRole("button", { name: "Opus 5.5" })).toBeTruthy();
    draft.slot.lifecycle.unmount();
    const { slot } = await mountComposer(
      {},
      { kind: "thread", threadId: "t-just-sent" },
      pickerOptions(OPUS_HIGH, { threads: { get: () => new Promise(() => {}) } }),
    );
    try {
      const model = await slot.findByRole("button", { name: "Opus 5.5" });
      expect(slot.queryByText("Host model picker")).toBeNull();
      // The list is the new-thread page's machine's, which this thread's may not run, so
      // neither picker offers it until this machine answers.
      expect((model as HTMLButtonElement).disabled).toBe(true);
      const traits = slot.container.querySelector<HTMLButtonElement>("[data-t3-traits-trigger]");
      expect(traits?.disabled).toBe(true);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  /**
   * A thread whose machine lists Claude Code but has not answered for Codex, after the
   * new-thread page's machine listed Codex with a default model.
   */
  async function mountWithCodexPending(threadId: string) {
    type Models = { models(args: { providerId?: string }): Promise<{ models: object[] }> };
    const draftOptions = pickerOptions(OPUS_HIGH);
    const draftProviders = (draftOptions.sdk as { providers: Models }).providers;
    const draftModels = draftProviders.models;
    draftProviders.models = async (args) => {
      const listed = await draftModels(args);
      if (args.providerId !== "codex") return listed;
      const [first, ...rest] = listed.models;
      return { ...listed, models: [{ ...first, isDefault: true }, ...rest] };
    };
    const draft = await mountComposer({}, undefined, draftOptions);
    const draftSearch = await openModelPicker(draft.slot);
    fireEvent.change(draftSearch, { target: { value: "luna" } });
    expect(await draft.slot.findByText("GPT-6-Luna")).toBeTruthy();
    draft.slot.lifecycle.unmount();

    const options = pickerOptions(OPUS_HIGH, {
      threads: { get: async () => ({ id: threadId, environmentId: `env-${threadId}` }) },
    });
    const listed = (options.sdk as { providers: Models }).providers;
    const models = listed.models;
    let answerCodex = () => {};
    listed.models = (args) =>
      args.providerId === "codex"
        ? new Promise((resolve) => {
            answerCodex = () => resolve(models(args));
          })
        : models(args);
    const { slot } = await mountComposer({}, { kind: "thread", threadId }, options);
    return { slot, answerCodex: () => answerCodex() };
  }

  it("shows another machine's models for a provider disabled until this machine lists it", async () => {
    const { slot, answerCodex } = await mountWithCodexPending("t-codex-pending-rows");
    try {
      const search = await openModelPicker(slot);
      fireEvent.change(search, { target: { value: "luna" } });
      const row = (await slot.findByText("GPT-6-Luna")).closest('[role="option"]')!;
      expect(row.getAttribute("aria-disabled")).toBe("true");
      fireEvent.click(row);
      fireEvent.keyDown(search, { key: "Enter" });
      fireEvent.keyDown(window, { key: "1", ctrlKey: true });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(slot.composer.selections).toHaveLength(0);

      // Once this machine answers, the open list takes picks.
      answerCodex();
      await waitFor(() =>
        expect(
          slot.getByText("GPT-6-Luna").closest('[role="option"]')!.hasAttribute("aria-disabled"),
        ).toBe(false),
      );
      fireEvent.click(slot.getByText("GPT-6-Luna"));
      await waitFor(() =>
        expect(slot.composer.selections.at(-1)).toMatchObject({
          providerId: "codex",
          model: "gpt-6-luna",
        }),
      );
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("cycles to a provider this machine has not listed without naming another machine's model", async () => {
    const { slot } = await mountWithCodexPending("t-codex-pending-cycle");
    try {
      await slot.findByRole("button", { name: "Effort: High" });
      await waitFor(() =>
        expect(document.activeElement?.getAttribute("contenteditable")).toBe("true"),
      );
      const editor = document.activeElement as HTMLElement;
      await waitFor(() => {
        fireEvent.keyDown(editor, { key: "ArrowRight", ctrlKey: true, altKey: true });
        expect(slot.composer.selections.at(-1)).toMatchObject({ providerId: "codex" });
      });
      // BB picks the provider's default on this machine.
      expect(slot.composer.selections.at(-1)).not.toHaveProperty("model");
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("falls back to BB's picker rather than another machine when a thread lookup fails", async () => {
    const { slot } = await mountComposer(
      {},
      { kind: "thread", threadId: "t-offline" },
      pickerOptions(OPUS_HIGH, {
        threads: {
          get: async () => {
            throw new Error("offline");
          },
        },
      }),
    );
    try {
      expect(await slot.findByText("Host model picker")).toBeTruthy();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(slot.queryByRole("button", { name: "Opus 5.5" })).toBeNull();
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("brings these pickers back once a failed thread lookup succeeds on retry", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let attempts = 0;
    const { slot } = await mountComposer(
      {},
      { kind: "thread", threadId: "t-flaky-lookup" },
      pickerOptions(OPUS_HIGH, {
        threads: {
          get: async () => {
            attempts += 1;
            if (attempts === 1) throw new Error("offline");
            return { id: "t-flaky-lookup", environmentId: "env-flaky-lookup" };
          },
        },
      }),
    );
    try {
      expect(await slot.findByText("Host model picker")).toBeTruthy();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await slot.findByRole("button", { name: "Opus 5.5" })).toBeTruthy();
      expect(slot.queryByText("Host model picker")).toBeNull();
    } finally {
      slot.lifecycle.unmount();
      vi.useRealTimers();
    }
  });

  it("brings these pickers back once a failed model list loads on retry", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const options = pickerOptions(OPUS_HIGH, {
      threads: { get: async () => ({ id: "t-flaky-models", environmentId: "env-flaky-models" }) },
    });
    const sdk = options.sdk as { providers: { models: (args: unknown) => Promise<unknown> } };
    const models = sdk.providers.models;
    let attempts = 0;
    sdk.providers.models = async (args) => {
      attempts += 1;
      if (attempts === 1) throw new Error("Host is not connected");
      return models(args);
    };
    const { slot } = await mountComposer(
      {},
      { kind: "thread", threadId: "t-flaky-models" },
      options,
    );
    try {
      expect(await slot.findByText("Host model picker")).toBeTruthy();
      await waitFor(() => expect(attempts).toBe(1));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await slot.findByRole("button", { name: "Opus 5.5" })).toBeTruthy();
      expect(attempts).toBe(2);
    } finally {
      slot.lifecycle.unmount();
      vi.useRealTimers();
    }
  });

  it("shows these pickers for a model whose agent options are only on/off, as in a new Codex thread", async () => {
    const { slot } = await mountComposer(
      {},
      undefined,
      pickerOptions({ providerId: "codex", model: "gpt-6-luna", reasoningLevel: "high" }),
    );
    try {
      expect(await slot.findByRole("button", { name: "GPT-6-Luna" })).toBeTruthy();
      expect(slot.queryByText("Host model picker")).toBeNull();
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("shows these pickers for an ACP model whose list option has category mode", async () => {
    const { slot } = await mountComposer(
      {},
      undefined,
      pickerOptions({ providerId: "devin", model: "acp-mode", reasoningLevel: "high" }),
    );
    try {
      expect(await slot.findByRole("button", { name: "ACP Mode" })).toBeTruthy();
      expect(await slot.findByRole("button", { name: "Effort: high" })).toBeTruthy();
      expect(slot.queryByText("Host model picker")).toBeNull();
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("keeps BB's picker for a model with a non-mode list agent option", async () => {
    const { slot } = await mountComposer(
      {},
      undefined,
      pickerOptions({ providerId: "devin", model: "acp-default", reasoningLevel: "high" }),
    );
    try {
      expect(await slot.findByText("Host model picker")).toBeTruthy();
    } finally {
      slot.lifecycle.unmount();
    }
  });
});

describe("setting keywords", () => {
  it("sets a starred model once its keyword is followed by a space, and removes the keyword", async () => {
    // A device with no stars of its own: the keyword applies once the server's list arrives.
    freshDevice();
    const server = starServer([{ providerId: "codex", model: "gpt-6.1-sol" }]);
    const { slot } = await mountComposer({}, undefined, {
      ...pickerOptions(OPUS_HIGH),
      text: "Fix #sol the bug",
      rpc: server.rpc,
    });
    try {
      await waitFor(() =>
        expect(slot.composer.selections.at(-1)).toMatchObject({
          providerId: "codex",
          model: "gpt-6.1-sol",
        }),
      );
      expect(slot.composer.draft.text).toBe("Fix the bug");
    } finally {
      slot.lifecycle.unmount();
      freshDevice();
    }
  });

  it("applies several keywords in the order typed", async () => {
    const { slot } = await mountComposer(
      {},
      { kind: "thread", threadId: "t1" },
      { ...pickerOptions(OPUS_HIGH), text: "#max #full fix it" },
    );
    try {
      await waitFor(() => expect(slot.composer.selections).toHaveLength(2));
      expect(slot.composer.selections).toMatchObject([
        { reasoningLevel: "max" },
        { permissionMode: "full" },
      ]);
      expect(slot.composer.draft.text).toBe("fix it");
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("leaves other # words and a keyword still being typed", async () => {
    const { slot } = await mountComposer({}, undefined, {
      ...pickerOptions(OPUS_HIGH),
      text: "Fix #5 and #foo then #high",
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(slot.composer.selections).toEqual([]);
      expect(slot.composer.draft.text).toBe("Fix #5 and #foo then #high");
    } finally {
      slot.lifecycle.unmount();
    }
  });
});

// The SDK harness does not resolve other plugins' inline/menu contributions.
// Mount this direct action with the availability supplied by that host-filtered metadata.
describe("Save draft SDK action", () => {
  it.each(["expanded", "compact"] as const)(
    "saves without sending in %s layout",
    async (layout) => {
      const { slot: editor, run, renderer, scope } = await mountComposer();
      const slot = renderSlot(
        { component: () => <SaveDraft available /> },
        {},
        {
          composer: { scope, text: "A draft", layout },
          composerRenderer: renderer,
        },
      );
      try {
        fireEvent.click(await slot.findByRole("button", { name: "Save draft" }));
        await waitFor(() =>
          expect(slot.inspection.composer.submits).toEqual([
            {
              experimental_mode: "queue-if-active",
              experimental_data: { kind: "draft" },
            },
          ]),
        );
        expect(run).not.toHaveBeenCalled();
      } finally {
        slot.lifecycle.unmount();
        editor.lifecycle.unmount();
      }
    },
  );

  it("hides Save draft in queued-message editors even when mounted directly", async () => {
    const {
      slot: editor,
      renderer,
      scope,
    } = await mountComposer(
      { surface: "thread" },
      {
        kind: "queued-message",
        threadId: "thread-1",
        queuedMessageId: "queued-1",
      },
    );
    const slot = renderSlot(
      { component: () => <SaveDraft available /> },
      {},
      {
        composer: { scope, text: "A draft" },
        composerRenderer: renderer,
      },
    );
    try {
      expect(slot.queryByRole("button", { name: "Save draft" })).toBeNull();
    } finally {
      slot.lifecycle.unmount();
      editor.lifecycle.unmount();
    }
  });

  it("does not register a global action group or render without the Drafts contribution", async () => {
    const { slot: editor, app, renderer, scope } = await mountComposer();
    const slot = renderSlot(
      { component: () => <SaveDraft available={false} /> },
      {},
      {
        composer: { scope, text: "A draft" },
        composerRenderer: renderer,
      },
    );
    try {
      expect(app.composerCustomizations).toHaveLength(0);
      expect(slot.queryByRole("button", { name: "Save draft" })).toBeNull();
    } finally {
      slot.lifecycle.unmount();
      editor.lifecycle.unmount();
    }
  });

  it("hides Save draft in hostless thread-surface story editors", async () => {
    const {
      slot: editor,
      renderer,
      scope,
    } = await mountComposer(
      { surface: "thread" },
      {
        kind: "new-thread",
        projectId: null,
      },
    );
    const slot = renderSlot(
      { component: () => <SaveDraft available /> },
      {},
      {
        composer: { scope, text: "A draft" },
        composerRenderer: renderer,
      },
    );
    try {
      expect(slot.queryByRole("button", { name: "Save draft" })).toBeNull();
    } finally {
      slot.lifecycle.unmount();
      editor.lifecycle.unmount();
    }
  });
});

// On a touch screen a hold on these controls opens bb's long-press drawer instead of a tooltip.
describe("long-press drawers in the composer", () => {
  afterEach(() => {
    vi.useRealTimers();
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
      vi.useRealTimers();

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

  it("keeps focus in the sheet when a favorite's drawer removes its row", async () => {
    stubMatchMedia(PHONE_MEDIA);
    freshDevice();
    const server = starServer([{ providerId: "claude-code", model: "claude-sonnet-5-5" }]);
    const { slot } = await mountComposer({}, undefined, {
      ...pickerOptions(OPUS_HIGH),
      rpc: server.rpc,
    });
    try {
      fireEvent.click(await slot.findByRole("button", { name: "Opus 5.5" }));
      const sheet = await slot.findByRole("dialog", { name: "Model" });
      await slot.findByRole("option", { name: /Sonnet 5\.5.*favorite/ });
      fireEvent.click(slot.getByRole("button", { name: "Favorites" }));
      await waitFor(() => expect(slot.getAllByRole("option")).toHaveLength(1));
      const favorite = slot.getByRole("option");
      vi.useFakeTimers();

      touchHold(favorite.querySelector("[data-t3-favorite-toggle]")!);
      const [row] = drawerRows(openDrawer()!);
      expect(row?.textContent).toBe("Remove from favorites");
      touchTap(row!);
      vi.useRealTimers();

      await waitFor(() => expect(slot.queryByRole("option")).toBeNull());
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(sheet.contains(document.activeElement)).toBe(true);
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
        const found = slot.container.querySelector("[data-promptbox-submit-disabled-reason]");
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

  it("names a rail tab from its drawer", async () => {
    stubMatchMedia(PHONE_MEDIA);
    const { slot } = await mountComposer({}, undefined, pickerOptions(OPUS_HIGH));
    try {
      fireEvent.click(await slot.findByRole("button", { name: "Opus 5.5" }));
      const codex = await slot.findByRole("button", { name: "Codex" });
      vi.useFakeTimers();

      touchHold(codex);
      const drawer = openDrawer()!;
      expect(drawerHeader(drawer)?.textContent).toBe("Codex");
      expect(drawerRows(drawer)).toEqual([]);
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
      vi.useRealTimers();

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

  // A tablet with a hardware keyboard.
  it("keeps a drawer's keys out of a tablet's effort panel, and one Escape closes only the drawer", async () => {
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
      const panel = speed.closest<HTMLElement>("[data-t3-composer-menu]")!;
      const slider = panel.querySelector<HTMLElement>('[role="slider"]')!;
      vi.useFakeTimers();

      touchHold(speed);
      const drawer = openDrawer()!;
      const [row] = drawerRows(drawer);
      row!.focus();
      for (const key of ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"]) {
        fireEvent.keyDown(row!, { key });
      }
      expect(document.activeElement).toBe(row);
      expect(slider.getAttribute("aria-valuetext")).toBe("Max");
      expect(slot.composer.selections).toHaveLength(0);

      fireEvent.keyDown(row!, { key: "Escape" });
      act(() => {
        vi.advanceTimersByTime(400);
      });
      expect(openDrawer()).toBeNull();
      expect(panel.isConnected && panel.getAttribute("data-state")).toBe("open");
      // Focus is back on the toggle, whose tooltip is now the top layer, then the panel.
      expect(document.activeElement).toBe(speed);
      const escape = () => {
        fireEvent.keyDown(document.activeElement!, { key: "Escape" });
        act(() => {
          vi.advanceTimersByTime(400);
        });
      };
      const openTooltip = () => document.querySelector('[role="tooltip"]');
      expect(openTooltip()).not.toBeNull();
      escape();
      expect(openTooltip()).toBeNull();
      expect(panel.getAttribute("data-state")).toBe("open");
      escape();
      expect(document.querySelector('[data-t3-composer-menu][data-state="open"]')).toBeNull();
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("closes only the star's drawer on a tablet's first Escape, then the model picker", async () => {
    stubMatchMedia(TABLET_MEDIA);
    freshDevice();
    const server = starServer();
    const { slot } = await mountComposer({}, undefined, {
      ...pickerOptions(OPUS_HIGH),
      rpc: server.rpc,
    });
    try {
      fireEvent.click(await slot.findByRole("button", { name: "Opus 5.5" }));
      const sonnet = await slot.findByRole("option", { name: /Sonnet 5\.5/ });
      const picker = document.querySelector<HTMLElement>("[data-t3-model-picker-popover]")!;
      vi.useFakeTimers();

      touchHold(sonnet.querySelector("[data-t3-favorite-toggle]")!);
      const [row] = drawerRows(openDrawer()!);
      fireEvent.keyDown(row!, { key: "Escape" });
      act(() => {
        vi.advanceTimersByTime(400);
      });
      expect(openDrawer()).toBeNull();
      expect(picker.getAttribute("data-state")).toBe("open");

      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
      act(() => {
        vi.advanceTimersByTime(400);
      });
      expect(
        document.querySelector('[data-t3-model-picker-popover][data-state="open"]'),
      ).toBeNull();
    } finally {
      slot.lifecycle.unmount();
      freshDevice();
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
      /** BB's notice that a checkout host connected again, as after it was away. */
      hostConnected: () =>
        act(() => emit("host:changed", { id: undefined, changes: ["host-connected"] })),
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

  it("leaves out a provider disabled in bb Settings, and its models", async () => {
    const { options } = machine(OPUS_HIGH, () => [{ id: "claude-code" }, { id: "devin" }]);
    const { slot } = await mountComposer({}, undefined, options);
    try {
      const search = await openModelPicker(slot);
      await waitFor(() => expect(railTabs()).toEqual(["claude-code", "devin"]));
      fireEvent.change(search, { target: { value: "luna" } });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(slot.queryByText("GPT-6-Luna")).toBeNull();
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("orders providers as bb Settings does", async () => {
    const { options } = machine(OPUS_HIGH, () => [
      { id: "devin" },
      { id: "claude-code" },
      { id: "codex" },
    ]);
    const { slot } = await mountComposer({}, undefined, options);
    try {
      await openModelPicker(slot);
      await waitFor(() => expect(railTabs()).toEqual(["devin", "claude-code", "codex"]));
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("follows a provider disabled, reordered, and enabled again while the picker is open", async () => {
    let listed: Listed = [{ id: "claude-code" }, { id: "codex" }, { id: "devin" }];
    const { options, configChanged } = machine(OPUS_HIGH, () => listed);
    const { slot } = await mountComposer({}, undefined, options);
    try {
      await openModelPicker(slot);
      await waitFor(() => expect(railTabs()).toEqual(["claude-code", "codex", "devin"]));
      listed = [{ id: "devin" }, { id: "claude-code" }];
      configChanged();
      await waitFor(() => expect(railTabs()).toEqual(["devin", "claude-code"]));
      listed = [{ id: "codex" }, { id: "devin" }, { id: "claude-code" }];
      configChanged();
      await waitFor(() => expect(railTabs()).toEqual(["codex", "devin", "claude-code"]));
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("moves an open picker off the tab of a provider just disabled", async () => {
    let listed: Listed = [{ id: "claude-code" }, { id: "codex" }];
    const { options, configChanged } = machine(OPUS_HIGH, () => listed);
    const { slot } = await mountComposer({}, undefined, options);
    try {
      await openModelPicker(slot);
      fireEvent.click(await slot.findByRole("button", { name: "Codex" }));
      expect(await slot.findByText("GPT-6-Luna")).toBeTruthy();
      listed = [{ id: "claude-code" }];
      configChanged();
      // The selected provider's tab shows instead of an empty one.
      expect(await slot.findByText("Sonnet 5.5")).toBeTruthy();
      expect(slot.queryByText("GPT-6-Luna")).toBeNull();
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("enables a provider's tab once bb reports it ready", async () => {
    let listed: Listed = [{ id: "claude-code" }, { id: "devin", available: false }];
    const { options, configChanged } = machine(OPUS_HIGH, () => listed);
    const { slot } = await mountComposer({}, undefined, options);
    try {
      await openModelPicker(slot);
      const notReady = await slot.findByRole("button", { name: "Devin: Not ready." });
      expect((notReady as HTMLButtonElement).disabled).toBe(true);
      listed = [{ id: "claude-code" }, { id: "devin", available: true }];
      configChanged();
      const ready = await slot.findByRole("button", { name: "Devin" });
      expect((ready as HTMLButtonElement).disabled).toBe(false);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("shows core's selection for an existing thread whose provider is disabled, as bb's picker does", async () => {
    const { options } = machine(OPUS_HIGH, () => [{ id: "claude-code" }, { id: "devin" }], {
      threads: {
        get: async () => ({ id: "t-on-codex", environmentId: "env-on-codex", providerId: "codex" }),
      },
    });
    // BB's composer hands the thread its first enabled provider instead: OPUS_HIGH.
    const { slot } = await mountComposer({}, { kind: "thread", threadId: "t-on-codex" }, options);
    try {
      expect(await slot.findByRole("button", { name: "Opus 5.5" })).toBeTruthy();
      expect(await slot.findByRole("button", { name: "Effort: High" })).toBeTruthy();
      expect(slot.queryByRole("button", { name: "gpt-6-luna" })).toBeNull();
      await openModelPicker(slot);
      await waitFor(() => expect(railTabs()).toEqual(["claude-code", "devin"]));
    } finally {
      slot.lifecycle.unmount();
    }
  });

  /** Opens the picker on Codex's tab and waits for its models. */
  async function openOnCodex(slot: Awaited<ReturnType<typeof mountComposer>>["slot"]) {
    await openModelPicker(slot);
    fireEvent.click(await slot.findByRole("button", { name: "Codex" }));
    return slot.findByText("GPT-6-Luna");
  }

  /** Whether Codex, or any of its models, shows or can be picked. */
  async function expectCodexGone(slot: Awaited<ReturnType<typeof mountComposer>>["slot"]) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(railTabs()).not.toContain("codex");
    expect(slot.queryByText("GPT-6-Luna")).toBeNull();
    fireEvent.keyDown(window, { key: "1", ctrlKey: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(slot.composer.selections.filter((pick) => pick.providerId === "codex")).toEqual([]);
  }

  it("hides a provider on the settings event itself, before its refresh answers", async () => {
    let listed: Listed = [{ id: "claude-code" }, { id: "codex" }];
    const { options, control, configChanged } = machine(OPUS_HIGH, () => listed);
    const { slot } = await mountComposer({}, undefined, options);
    try {
      await openOnCodex(slot);
      control.hold = () => true;
      listed = [{ id: "claude-code" }];
      configChanged();
      await expectCodexGone(slot);
      control.hold = () => false;
      await act(async () => control.release());
      await waitFor(() => expect(railTabs()).toEqual(["claude-code"]));
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("hides a just-disabled provider while its refresh fails, until a retry answers", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let listed: Listed = [{ id: "claude-code" }, { id: "codex" }, { id: "devin" }];
    const { options, control, configChanged } = machine(OPUS_HIGH, () => listed);
    const { slot } = await mountComposer({}, undefined, options);
    try {
      await openOnCodex(slot);
      control.reject = true;
      listed = [{ id: "devin" }, { id: "claude-code" }];
      configChanged();
      await expectCodexGone(slot);
      control.reject = false;
      await vi.advanceTimersByTimeAsync(5_000);
      await waitFor(() => expect(railTabs()).toEqual(["devin", "claude-code"]));
    } finally {
      slot.lifecycle.unmount();
      vi.useRealTimers();
    }
  });

  it("clears a kept failure once a later refresh succeeds, before the retry is due", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let listed: Listed = [{ id: "claude-code" }, { id: "codex" }];
    const { options, control, configChanged } = machine(OPUS_HIGH, () => listed);
    const { slot } = await mountComposer({}, undefined, options);
    try {
      await openOnCodex(slot);
      control.reject = true;
      listed = [{ id: "claude-code" }];
      configChanged();
      expect(await slot.findByRole("button", { name: "Retry" })).toBeTruthy();
      control.reject = false;
      configChanged();
      await waitFor(() => expect(railTabs()).toEqual(["claude-code"]));
      await waitFor(() => expect(slot.queryByRole("button", { name: "Retry" })).toBeNull());
    } finally {
      slot.lifecycle.unmount();
      vi.useRealTimers();
    }
  });

  it("re-reads a machine before offering anything once no composer watched it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let listed: Listed = [{ id: "claude-code" }, { id: "codex" }];
    const first = machine(OPUS_HIGH, () => listed);
    const a = await mountComposer({}, undefined, first.options);
    try {
      await openOnCodex(a.slot);
    } finally {
      a.slot.lifecycle.unmount();
    }
    // Disabled in Settings while no composer was mounted to hear it, then the refresh fails.
    listed = [{ id: "claude-code" }];
    const second = machine(OPUS_HIGH, () => listed);
    second.control.reject = true;
    const b = await mountComposer({}, undefined, second.options);
    try {
      await openModelPicker(b.slot);
      await expectCodexGone(b.slot);
      expect(b.slot.getByRole("button", { name: "Retry" })).toBeTruthy();
      second.control.reject = false;
      // Opening the picker asked once more, which spaced the next retry out to 10s.
      await vi.advanceTimersByTimeAsync(10_000);
      await waitFor(() => expect(railTabs()).toEqual(["claude-code"]));
    } finally {
      b.slot.lifecycle.unmount();
      vi.useRealTimers();
    }
  });

  it("applies no keyword for a provider disabled while no composer was mounted", async () => {
    freshDevice();
    const server = starServer([{ providerId: "codex", model: "gpt-6-luna" }]);
    let listed: Listed = [{ id: "claude-code" }, { id: "codex" }];
    const first = machine(OPUS_HIGH, () => listed);
    const a = await mountComposer({}, undefined, { ...first.options, rpc: server.rpc });
    try {
      await openOnCodex(a.slot);
    } finally {
      a.slot.lifecycle.unmount();
    }
    await act(async () => {});
    // Disabled in Settings while no composer was mounted; the next read is slow to answer.
    listed = [{ id: "claude-code" }];
    const second = machine(OPUS_HIGH, () => listed);
    second.control.hold = () => true;
    const b = await mountComposer({}, undefined, {
      ...second.options,
      text: "Try #luna please",
      rpc: server.rpc,
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(b.slot.composer.selections.filter((pick) => pick.providerId === "codex")).toEqual([]);
      second.control.hold = () => false;
      await act(async () => second.control.release());
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(b.slot.composer.selections.filter((pick) => pick.providerId === "codex")).toEqual([]);
    } finally {
      b.slot.lifecycle.unmount();
      freshDevice();
    }
  });

  it("drops a provider's old confirmation when its checkout host connects again", async () => {
    // Codex starts out listed by every read, then becomes request-only while the host is away.
    let requestOnly = false;
    const listed = (providerId?: string): Listed =>
      !requestOnly || providerId === "codex"
        ? [{ id: "claude-code" }, { id: "codex" }]
        : [{ id: "claude-code" }];
    const onClaude = machine(OPUS_HIGH, listed);
    const a = await mountComposer({}, undefined, onClaude.options);
    const onCodex = machine({ providerId: "codex", model: "gpt-6-luna" }, listed);
    const b = await mountComposer({}, undefined, onCodex.options);
    try {
      await b.slot.findByRole("button", { name: "GPT-6-Luna" });
      await openModelPicker(a.slot);
      await waitFor(() => expect(railTabs()).toEqual(["claude-code", "codex"]));
      requestOnly = true;
      // Claude's re-read answers first; Codex's, which lists Codex as requested, after it.
      const holdCodex = (args: { providerId?: string }) => args.providerId === "codex";
      onClaude.control.hold = holdCodex;
      onCodex.control.hold = holdCodex;
      onClaude.hostConnected();
      await waitFor(() => expect(railTabs()).toEqual(["claude-code"]));
      onClaude.control.hold = () => false;
      onCodex.control.hold = () => false;
      await act(async () => {
        onClaude.control.release();
        onCodex.control.release();
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(railTabs()).toEqual(["claude-code"]);
    } finally {
      a.slot.lifecycle.unmount();
      b.slot.lifecycle.unmount();
    }
  });

  it("re-reads a machine before offering anything after a realtime reconnect", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let listed: Listed = [{ id: "claude-code" }, { id: "codex" }];
    const { options, control, reconnect } = machine(OPUS_HIGH, () => listed);
    const { slot } = await mountComposer({}, undefined, options);
    try {
      await openOnCodex(slot);
      // Disabled while the connection was down, so no settings event arrives; the re-read fails.
      control.reject = true;
      listed = [{ id: "claude-code" }];
      reconnect();
      await expectCodexGone(slot);
      control.reject = false;
      await vi.advanceTimersByTimeAsync(5_000);
      await waitFor(() => expect(railTabs()).toEqual(["claude-code"]));
    } finally {
      slot.lifecycle.unmount();
      vi.useRealTimers();
    }
  });

  it("keeps a provider the server lists for one composer's read off another composer's rail", async () => {
    // Codex is enabled but hidden: the server adds it only to a read that asks for it.
    const listed = (providerId?: string): Listed =>
      providerId === "codex" ? [{ id: "claude-code" }, { id: "codex" }] : [{ id: "claude-code" }];
    const onClaude = machine(OPUS_HIGH, listed);
    const a = await mountComposer({}, undefined, onClaude.options);
    const onCodex = machine({ providerId: "codex", model: "gpt-6-luna" }, listed);
    const b = await mountComposer({}, undefined, onCodex.options);
    try {
      // Codex's own read has answered: its trigger names the model.
      await b.slot.findByRole("button", { name: "GPT-6-Luna" });
      await openModelPicker(a.slot);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(railTabs()).toEqual(["claude-code"]);
    } finally {
      a.slot.lifecycle.unmount();
      b.slot.lifecycle.unmount();
    }
  });

  it("shares a provider every read lists, though the latest read was that provider's own", async () => {
    const listed = (): Listed => [{ id: "claude-code" }, { id: "codex" }];
    const onClaude = machine(OPUS_HIGH, listed);
    const a = await mountComposer({}, undefined, onClaude.options);
    const onCodex = machine({ providerId: "codex", model: "gpt-6-luna" }, listed);
    const b = await mountComposer({}, undefined, onCodex.options);
    try {
      await b.slot.findByRole("button", { name: "GPT-6-Luna" });
      await openModelPicker(a.slot);
      await waitFor(() => expect(railTabs()).toEqual(["claude-code", "codex"]));
    } finally {
      a.slot.lifecycle.unmount();
      b.slot.lifecycle.unmount();
    }
  });

  it("keeps a provider disabled on one tab's read off every tab of that machine", async () => {
    let listed: Listed = [{ id: "claude-code" }, { id: "codex" }, { id: "devin" }];
    const first = machine(OPUS_HIGH, () => listed);
    const a = await mountComposer({}, undefined, first.options);
    try {
      await openModelPicker(a.slot);
      fireEvent.click(await a.slot.findByRole("button", { name: "Codex" }));
      expect(await a.slot.findByText("GPT-6-Luna")).toBeTruthy();
      listed = [{ id: "claude-code" }, { id: "codex" }];
      first.configChanged();
      await waitFor(() => expect(railTabs()).toEqual(["claude-code", "codex"]));
    } finally {
      a.slot.lifecycle.unmount();
    }
    // A composer on Codex, on the same machine, whose own read has not answered yet.
    const second = machine({ providerId: "codex", model: "gpt-6-luna" }, () => listed);
    second.control.hold = (args) => args.providerId === "codex";
    const b = await mountComposer({}, undefined, second.options);
    try {
      await waitFor(() =>
        expect(document.activeElement?.getAttribute("contenteditable")).toBe("true"),
      );
      fireEvent.click(await b.slot.findByRole("button", { name: "GPT-6-Luna" }));
      await b.slot.findByPlaceholderText("Search models...");
      await new Promise((resolve) => setTimeout(resolve, 50));
      // No composer watched the machine meanwhile, so nothing is offered until it answers.
      expect(railTabs()).toEqual([]);
      second.control.hold = () => false;
      await act(async () => second.control.release());
      await waitFor(() => expect(railTabs()).toEqual(["claude-code", "codex"]));
    } finally {
      b.slot.lifecycle.unmount();
    }
  });

  it("offers no model of a just-disabled provider while the refresh fails, and retries it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let listed: Listed = [{ id: "claude-code" }, { id: "codex" }];
    const { options, control, configChanged } = machine(OPUS_HIGH, () => listed);
    const { slot } = await mountComposer({}, undefined, options);
    try {
      await openModelPicker(slot);
      fireEvent.click(await slot.findByRole("button", { name: "Codex" }));
      const luna = await slot.findByText("GPT-6-Luna");
      control.reject = true;
      listed = [{ id: "claude-code" }];
      configChanged();
      await new Promise((resolve) => setTimeout(resolve, 50));
      fireEvent.click(luna);
      fireEvent.keyDown(window, { key: "1", ctrlKey: true });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(slot.composer.selections).toEqual([]);
      // The failed refresh is tried again, without a reconnect.
      control.reject = false;
      await vi.advanceTimersByTimeAsync(5_000);
      await waitFor(() => expect(railTabs()).toEqual(["claude-code"]));
    } finally {
      slot.lifecycle.unmount();
      vi.useRealTimers();
    }
  });

  it("keeps a bounded number of machines' provider lists", async () => {
    const sdk = pickerOptions(OPUS_HIGH).sdk as Parameters<typeof catalogStore.readForTest>[0];
    for (let index = 0; index < 100; index += 1) {
      await catalogStore.readForTest(sdk, { kind: "host", hostId: `host-${index}` }, "claude-code");
    }
    expect(catalogStore.catalogSizesForTest().routes).toBeLessThanOrEqual(32);
  });
});
