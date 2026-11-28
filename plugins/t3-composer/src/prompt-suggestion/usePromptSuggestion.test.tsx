// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type {
  ExperimentalComposerInput,
  ExperimentalComposerRendererApi,
  PluginComposerScope,
} from "@get-bb/plugin-sdk/app";
import {
  PROMPT_SUGGESTION_CHANNEL,
  PROMPT_SUGGESTIONS_SETTING_KEY,
  type PromptSuggestion,
} from "./contract";
import {
  offeredPromptSuggestion,
  promptSuggestionKey,
  promptSuggestionToAccept,
  resetDismissedPromptSuggestionsForTest,
  type PromptSuggestionGate,
} from "./usePromptSuggestion";

function baseGate(overrides: Partial<PromptSuggestionGate> = {}): PromptSuggestionGate {
  return {
    enabled: true,
    threadId: "thr-1",
    isRunning: false,
    isSubmitting: false,
    inputLocked: false,
    isDraftEmpty: true,
    hasAttachments: false,
    hasPendingUploads: false,
    isCompactLayout: false,
    isVoiceActive: false,
    isDisabled: false,
    dismissed: new Set(),
    ...overrides,
  };
}

const sampleSuggestion: PromptSuggestion = {
  threadId: "thr-1",
  turnKey: "6",
  text: "run the tests",
};

describe("offeredPromptSuggestion and promptSuggestionToAccept", () => {
  it("offers the suggestion only when enabled, idle, empty, matching thread, and not dismissed", () => {
    expect(offeredPromptSuggestion(sampleSuggestion, baseGate())).toBe(sampleSuggestion);
    expect(offeredPromptSuggestion(sampleSuggestion, baseGate({ enabled: false }))).toBeNull();
    expect(offeredPromptSuggestion(sampleSuggestion, baseGate({ threadId: "thr-2" }))).toBeNull();
    expect(offeredPromptSuggestion(sampleSuggestion, baseGate({ isRunning: true }))).toBeNull();
    expect(offeredPromptSuggestion(sampleSuggestion, baseGate({ isSubmitting: true }))).toBeNull();
    expect(offeredPromptSuggestion(sampleSuggestion, baseGate({ inputLocked: true }))).toBeNull();
    expect(offeredPromptSuggestion(sampleSuggestion, baseGate({ isDraftEmpty: false }))).toBeNull();
    expect(
      offeredPromptSuggestion(sampleSuggestion, baseGate({ hasAttachments: true })),
    ).toBeNull();
    expect(
      offeredPromptSuggestion(sampleSuggestion, baseGate({ hasPendingUploads: true })),
    ).toBeNull();
    expect(offeredPromptSuggestion(sampleSuggestion, baseGate({ isVoiceActive: true }))).toBeNull();
    expect(offeredPromptSuggestion(sampleSuggestion, baseGate({ isDisabled: true }))).toBeNull();
    expect(
      offeredPromptSuggestion(
        sampleSuggestion,
        baseGate({ dismissed: new Set([promptSuggestionKey("thr-1", "6")]) }),
      ),
    ).toBeNull();
  });

  it("refuses a late accept once the draft has text", () => {
    expect(promptSuggestionToAccept("run the tests", "")).toBe("run the tests");
    expect(promptSuggestionToAccept("run the tests", "a")).toBeNull();
    expect(promptSuggestionToAccept(null, "")).toBeNull();
  });
});

function setPointerCoarse(coarse: boolean) {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: (query: string) => ({
      matches: query === "(pointer: coarse)" ? coarse : false,
      media: query,
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
    }),
  });
}

async function mountThreadComposer(options: {
  enabled: boolean;
  suggestion?: PromptSuggestion | null;
  scope?: PluginComposerScope;
  inputOverrides?: Partial<ExperimentalComposerInput>;
  pointerCoarse?: boolean;
  initialText?: string;
}) {
  setPointerCoarse(options.pointerCoarse ?? false);
  const rpcSpy = vi.fn(() => ({ suggestion: options.suggestion ?? null }));
  const app = await loadPluginApp(() => import("../../app"));
  const slot = app.composers[0];
  if (!slot) throw new Error("t3-composer did not register experimental_composer");

  const scope: PluginComposerScope = options.scope ?? { kind: "thread", threadId: "thr-1" };
  const input: ExperimentalComposerInput = {
    surface: scope.kind === "new-thread" ? "new-thread" : "thread",
    mentionTriggers: ["@"],
    commandTriggers: ["/"],
    resolveMentionLink: () => null,
    mentionMenuPlacement: "top",
    submission: {
      isRunning: false,
      isSubmitting: false,
      disabled: false,
      enter: {
        kind: "send",
        requiresInput: true,
        shortcut: { label: "Enter", ariaKeyshortcuts: "Enter" },
        run: vi.fn(),
      },
      modifier: null,
      showModifierInMenu: false,
    },
    ...options.inputOverrides,
  };
  const composerRenderer: ExperimentalComposerRendererApi = {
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

  const rendered = renderSlot(
    slot,
    {},
    {
      settings: { [PROMPT_SUGGESTIONS_SETTING_KEY]: options.enabled },
      composer: { scope, text: options.initialText ?? "" },
      composerRenderer,
      rpc: {
        starredModels: () => ({ models: [] }),
        inlinePrompts: () => ({ names: [] }),
        promptSuggestion: rpcSpy,
      },
    },
  );

  return { rendered, rpcSpy };
}

describe("t3-composer prompt suggestion UI", () => {
  beforeEach(() => {
    resetDismissedPromptSuggestionsForTest();
  });

  afterEach(() => {
    cleanup();
  });

  it("makes no suggestion RPC request when the setting is off", async () => {
    const { rendered, rpcSpy } = await mountThreadComposer({
      enabled: false,
      suggestion: sampleSuggestion,
    });
    await waitFor(() => {
      expect(rendered.container.querySelector(".ProseMirror")).not.toBeNull();
    });
    expect(rpcSpy).not.toHaveBeenCalled();
    expect(rendered.container.querySelector("[data-prompt-suggestion]")).toBeNull();
  });

  it("shows ghost text and accepts it on Tab, ignoring IME composition and modifier keys", async () => {
    const { rendered } = await mountThreadComposer({
      enabled: true,
      suggestion: sampleSuggestion,
    });

    await waitFor(() => {
      expect(rendered.container.querySelector("[data-prompt-suggestion]")?.textContent).toContain(
        "run the tests",
      );
    });

    const editorEl = rendered.container.querySelector(".ProseMirror") as HTMLElement;

    // IME composition must never accept Tab.
    fireEvent.keyDown(editorEl, { key: "Tab", isComposing: true });
    fireEvent.keyDown(editorEl, { key: "Tab", keyCode: 229 });
    // Modified Tab must not accept.
    fireEvent.keyDown(editorEl, { key: "Tab", shiftKey: true });
    expect(rendered.container.querySelector("[data-prompt-suggestion]")).not.toBeNull();

    // Plain Tab accepts the suggestion and hides the overlay.
    fireEvent.keyDown(editorEl, { key: "Tab" });
    await waitFor(() => {
      expect(rendered.container.querySelector("[data-prompt-suggestion]")).toBeNull();
      expect(editorEl.textContent).toContain("run the tests");
    });
  });

  it("dismisses on Escape (not during IME) and keeps dismissal across remounts", async () => {
    const onEscape = vi.fn();
    const { rendered } = await mountThreadComposer({
      enabled: true,
      suggestion: sampleSuggestion,
      inputOverrides: { onEscape },
    });

    await waitFor(() => {
      expect(rendered.container.querySelector("[data-prompt-suggestion]")).not.toBeNull();
    });

    const editorEl = rendered.container.querySelector(".ProseMirror") as HTMLElement;
    fireEvent.keyDown(editorEl, { key: "Escape", isComposing: true });
    expect(rendered.container.querySelector("[data-prompt-suggestion]")).not.toBeNull();

    fireEvent.keyDown(editorEl, { key: "Escape" });
    await waitFor(() => {
      expect(rendered.container.querySelector("[data-prompt-suggestion]")).toBeNull();
    });
    expect(onEscape).not.toHaveBeenCalled();

    // Remounting for the same thread & turn keeps it dismissed.
    rendered.unmount();
    const second = await mountThreadComposer({
      enabled: true,
      suggestion: sampleSuggestion,
    });
    await waitFor(() => {
      expect(second.rendered.container.querySelector(".ProseMirror")).not.toBeNull();
    });
    expect(second.rendered.container.querySelector("[data-prompt-suggestion]")).toBeNull();
  });

  it("hides ghost text when the draft becomes non-empty", async () => {
    const { rendered } = await mountThreadComposer({
      enabled: true,
      suggestion: sampleSuggestion,
      initialText: "already typing",
    });

    await waitFor(() => {
      expect(rendered.container.querySelector(".ProseMirror")).not.toBeNull();
    });
    expect(rendered.container.querySelector("[data-prompt-suggestion]")).toBeNull();
  });

  it("renders a 44x44 tap-to-accept control on touch-only devices", async () => {
    const { rendered } = await mountThreadComposer({
      enabled: true,
      suggestion: sampleSuggestion,
      pointerCoarse: true,
    });

    const tapButton = await waitFor(() => {
      const btn = rendered.container.querySelector(
        '[data-prompt-suggestion-accept="tap"]',
      ) as HTMLButtonElement | null;
      expect(btn).not.toBeNull();
      return btn!;
    });

    expect(tapButton.className).toContain("min-h-11");
    expect(tapButton.className).toContain("min-w-11");

    fireEvent.click(tapButton);
    await waitFor(() => {
      expect(rendered.container.querySelector("[data-prompt-suggestion]")).toBeNull();
      expect(rendered.container.querySelector(".ProseMirror")?.textContent).toContain(
        "run the tests",
      );
    });
  });

  it("updates live on realtime signals and hides when cleared", async () => {
    const { rendered } = await mountThreadComposer({
      enabled: true,
      suggestion: null,
    });

    await waitFor(() => {
      expect(rendered.container.querySelector(".ProseMirror")).not.toBeNull();
    });
    expect(rendered.container.querySelector("[data-prompt-suggestion]")).toBeNull();

    rendered.emitRealtime(PROMPT_SUGGESTION_CHANNEL, {
      kind: "updated",
      suggestion: sampleSuggestion,
    });
    await waitFor(() => {
      expect(rendered.container.querySelector("[data-prompt-suggestion]")?.textContent).toContain(
        "run the tests",
      );
    });

    rendered.emitRealtime(PROMPT_SUGGESTION_CHANNEL, {
      kind: "cleared",
      threadId: "thr-1",
    });
    await waitFor(() => {
      expect(rendered.container.querySelector("[data-prompt-suggestion]")).toBeNull();
    });
  });
});
