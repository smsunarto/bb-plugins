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
  PROMPT_SUGGESTIONS_SETTING_KEY,
  PROMPT_SUGGESTIONS_TAG,
  promptSuggestionTag,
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
  getSuggestion?: () => PromptSuggestion | null;
  scope?: PluginComposerScope;
  inputOverrides?: Partial<ExperimentalComposerInput>;
  pointerCoarse?: boolean;
  initialText?: string;
}) {
  setPointerCoarse(options.pointerCoarse ?? false);
  const rpcSpy = vi.fn(() => ({
    suggestion: options.getSuggestion ? options.getSuggestion() : (options.suggestion ?? null),
  }));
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

  it("makes no suggestion RPC request when the setting is off and keeps minmax(0,1fr) grid wrapping", async () => {
    const { rendered, rpcSpy } = await mountThreadComposer({
      enabled: false,
      suggestion: sampleSuggestion,
    });
    await waitFor(() => {
      expect(rendered.container.querySelector(".ProseMirror")).not.toBeNull();
    });
    expect(rpcSpy).not.toHaveBeenCalled();
    expect(rendered.container.querySelector("[data-prompt-suggestion]")).toBeNull();

    const gridWrapper = rendered.container.querySelector(
      "[data-promptbox-editor-content]",
    )?.parentElement;
    expect(gridWrapper?.className).toContain("grid-cols-[minmax(0,1fr)]");
  });

  it("shows ghost text with matching placeholder tokens, accepts on Tab, and leaves editor empty on IME or Shift+Tab", async () => {
    const { rendered } = await mountThreadComposer({
      enabled: true,
      suggestion: sampleSuggestion,
    });

    const overlay = await waitFor(() => {
      const node = rendered.container.querySelector("[data-prompt-suggestion]");
      expect(node?.textContent).toContain("run the tests");
      return node as HTMLElement;
    });

    expect(overlay.className).toContain("min-w-0");
    expect(overlay.className).toContain("break-words");
    expect(overlay.className).toContain("text-subtle-foreground");
    expect(overlay.className).toContain("font-light");
    expect(overlay.querySelector("span")?.className).toContain("opacity-70");

    const editorEl = rendered.container.querySelector(".ProseMirror") as HTMLElement;

    // IME composition and modified Tab must leave both the overlay and an empty editor untouched.
    fireEvent.keyDown(editorEl, { key: "Tab", isComposing: true });
    fireEvent.keyDown(editorEl, { key: "Tab", keyCode: 229 });
    fireEvent.keyDown(editorEl, { key: "Tab", shiftKey: true });
    expect(rendered.container.querySelector("[data-prompt-suggestion]")).not.toBeNull();
    expect(editorEl.textContent).toBe("");

    // Plain Tab accepts the suggestion and hides the overlay.
    fireEvent.keyDown(editorEl, { key: "Tab" });
    await waitFor(() => {
      expect(rendered.container.querySelector("[data-prompt-suggestion]")).toBeNull();
      expect(editorEl.textContent).toBe("run the tests");
    });
  });

  it("inserts an accepted suggestion as literal text rather than parsing HTML", async () => {
    const htmlLike = "<blockquote>quote</blockquote> it";
    const { rendered } = await mountThreadComposer({
      enabled: true,
      suggestion: { threadId: "thr-1", turnKey: "6", text: htmlLike },
    });

    await waitFor(() => {
      expect(rendered.container.querySelector("[data-prompt-suggestion]")?.textContent).toContain(
        htmlLike,
      );
    });

    const editorEl = rendered.container.querySelector(".ProseMirror") as HTMLElement;
    fireEvent.keyDown(editorEl, { key: "Tab" });

    await waitFor(() => {
      expect(rendered.container.querySelector("[data-prompt-suggestion]")).toBeNull();
      expect(editorEl.textContent).toBe(htmlLike);
    });
    expect(editorEl.querySelector("blockquote")).toBeNull();
  });

  it("dismisses on Escape (not during IME) and keeps dismissal after remount RPC settles", async () => {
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

    // Remounting for the same thread & turn must wait for the RPC to resolve before asserting null.
    rendered.unmount();
    const second = await mountThreadComposer({
      enabled: true,
      suggestion: sampleSuggestion,
    });
    await waitFor(() => {
      expect(second.rpcSpy).toHaveBeenCalledTimes(1);
    });
    await Promise.resolve();
    expect(second.rendered.container.querySelector("[data-prompt-suggestion]")).toBeNull();
  });

  it("hides the visible overlay as soon as the user types into the empty composer", async () => {
    const { rendered } = await mountThreadComposer({
      enabled: true,
      suggestion: sampleSuggestion,
    });

    await waitFor(() => {
      expect(rendered.container.querySelector("[data-prompt-suggestion]")?.textContent).toContain(
        "run the tests",
      );
    });

    await rendered.setComposerText("h");

    await waitFor(() => {
      expect(rendered.container.querySelector("[data-prompt-suggestion]")).toBeNull();
    });
  });

  it("renders a 44x44 tap-to-accept control on touch-only devices without negative clipping margins", async () => {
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
    expect(tapButton.className).not.toContain("-my-");

    fireEvent.click(tapButton);
    await waitFor(() => {
      expect(rendered.container.querySelector("[data-prompt-suggestion]")).toBeNull();
      expect(rendered.container.querySelector(".ProseMirror")?.textContent).toBe("run the tests");
    });
  });

  it("updates live when RPC tags invalidate and hides when cleared", async () => {
    let currentSuggestion: PromptSuggestion | null = null;
    const { rendered, rpcSpy } = await mountThreadComposer({
      enabled: true,
      getSuggestion: () => currentSuggestion,
    });

    await waitFor(() => {
      expect(rpcSpy).toHaveBeenCalledTimes(1);
    });
    expect(rendered.container.querySelector("[data-prompt-suggestion]")).toBeNull();

    currentSuggestion = sampleSuggestion;
    await rendered.experimental_invalidateRpc([promptSuggestionTag("thr-1")]);
    await waitFor(() => {
      expect(rendered.container.querySelector("[data-prompt-suggestion]")?.textContent).toContain(
        "run the tests",
      );
    });

    currentSuggestion = null;
    await rendered.experimental_invalidateRpc([PROMPT_SUGGESTIONS_TAG]);
    await waitFor(() => {
      expect(rendered.container.querySelector("[data-prompt-suggestion]")).toBeNull();
    });
  });
});
