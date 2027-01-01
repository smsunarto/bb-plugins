// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { editorIn, input } from "../../../test/typing";
import type {
  ExperimentalComposerInput,
  ExperimentalComposerRendererApi,
  ExperimentalComposerVoice,
  ExperimentalVoiceLevels,
  ExperimentalVoiceRecordingBarProps,
  PluginComposerScope,
} from "@get-bb/plugin-sdk/app";
import {
  PROMPT_SUGGESTIONS_SETTING_KEY,
  PROMPT_SUGGESTIONS_TAG,
  promptSuggestionTag,
  type PromptSuggestion,
} from "../../contract/prompt-suggestion";
import {
  offeredPromptSuggestion,
  promptSuggestionToAccept,
  shouldQueryPromptSuggestion,
  useAwaitingFreshSuggestion,
  type PromptSuggestionGate,
} from "./usePromptSuggestion";
import { promptSuggestionKey } from "./dismissed-suggestions";
import { resetWindow } from "../../../test/reset-window";

/** Every props object bb's recording bar received, so a test can check what the box passes it. */
const recordingBarProps = vi.hoisted((): ExperimentalVoiceRecordingBarProps[] => []);
vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@get-bb/plugin-sdk/app")>();
  const RecordingBar = actual.experimental_VoiceRecordingBar;
  return {
    ...actual,
    experimental_VoiceRecordingBar: (props: ExperimentalVoiceRecordingBarProps) => {
      recordingBarProps.push(props);
      return createElement(RecordingBar, props);
    },
  };
});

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

  it("gates RPC queries on enabled, idle, non-disabled, and non-voice states", () => {
    const active = {
      threadId: "thr-1",
      isRunning: false,
      isDisabled: false,
      isVoiceActive: false,
    };
    expect(shouldQueryPromptSuggestion(true, active)).toBe(true);
    expect(shouldQueryPromptSuggestion(false, active)).toBe(false);
    expect(shouldQueryPromptSuggestion(true, { ...active, threadId: null })).toBe(false);
    expect(shouldQueryPromptSuggestion(true, { ...active, isRunning: true })).toBe(false);
    expect(shouldQueryPromptSuggestion(true, { ...active, isDisabled: true })).toBe(false);
    expect(shouldQueryPromptSuggestion(true, { ...active, isVoiceActive: true })).toBe(false);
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

function makeComposerRenderer(
  scope: PluginComposerScope,
  inputOverrides?: Partial<ExperimentalComposerInput>,
): ExperimentalComposerRendererApi {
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
    ...inputOverrides,
  };
  return {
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
}

async function mountThreadComposer(options: {
  enabled: boolean;
  suggestion?: PromptSuggestion | null;
  getSuggestion?: (input: {
    threadId: string;
  }) => PromptSuggestion | null | Promise<PromptSuggestion | null>;
  scope?: PluginComposerScope;
  inputOverrides?: Partial<ExperimentalComposerInput>;
  pointerCoarse?: boolean;
  initialText?: string;
}) {
  setPointerCoarse(options.pointerCoarse ?? false);
  const rpcSpy = vi.fn(async (rawInput: unknown) => ({
    suggestion: options.getSuggestion
      ? await options.getSuggestion(rawInput as { threadId: string })
      : (options.suggestion ?? null),
  }));
  const app = await loadPluginApp(() => import("../app"));
  const slot = app.composers[0];
  if (!slot) throw new Error("t3-composer did not register experimental_composer");

  const scope: PluginComposerScope = options.scope ?? {
    kind: "thread",
    threadId: "thr-1",
    projectId: "p1",
    environmentId: null,
  };
  const composerRenderer = makeComposerRenderer(scope, options.inputOverrides);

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

  const setRunning = async (isRunning: boolean) => {
    (composerRenderer as { input: ExperimentalComposerInput }).input = {
      ...composerRenderer.input,
      submission: { ...composerRenderer.input.submission, isRunning },
    };
    await act(async () => {
      rendered.rerender(createElement(slot.component, {}));
    });
  };

  return { rendered, rpcSpy, setRunning };
}

async function waitMacrotask() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 40));
  });
}

describe("t3-composer prompt suggestion UI", () => {
  beforeEach(() => {
    resetWindow();
  });

  afterEach(() => {
    cleanup();
  });

  it("makes no suggestion RPC request when setting is off, disabled, or voice-active", async () => {
    const off = await mountThreadComposer({ enabled: false, suggestion: sampleSuggestion });
    await waitFor(() => {
      expect(off.rendered.container.querySelector(".ProseMirror")).not.toBeNull();
    });
    expect(off.rpcSpy).not.toHaveBeenCalled();
    expect(off.rendered.container.querySelector("[data-prompt-suggestion]")).toBeNull();
    off.rendered.unmount();

    const disabled = await mountThreadComposer({
      enabled: true,
      suggestion: sampleSuggestion,
      inputOverrides: {
        submission: {
          isRunning: false,
          isSubmitting: false,
          disabled: true,
          enter: {
            kind: "send",
            requiresInput: true,
            shortcut: { label: "Enter", ariaKeyshortcuts: "Enter" },
            run: vi.fn(),
          },
          modifier: null,
          showModifierInMenu: false,
        },
      },
    });
    await waitFor(() => {
      expect(disabled.rendered.container.querySelector(".ProseMirror")).not.toBeNull();
    });
    await waitMacrotask();
    expect(disabled.rpcSpy).not.toHaveBeenCalled();
    disabled.rendered.unmount();

    // The iOS app records natively, so bb gives no MediaStream: only levels.
    const levels: ExperimentalVoiceLevels = { read: () => 0.4 };
    const recording: ExperimentalComposerVoice = {
      state: "recording",
      delivery: "insert",
      microphoneWarning: null,
      isSupported: true,
      unsupportedMessage: "",
      levels,
      failedRecordings: [],
      start: vi.fn(),
      stop: vi.fn(),
      send: vi.fn(),
      retry: vi.fn(),
      discard: vi.fn(),
      download: vi.fn(),
      cancel: vi.fn(),
    };
    recordingBarProps.length = 0;
    const voiceActive = await mountThreadComposer({
      enabled: true,
      suggestion: sampleSuggestion,
      inputOverrides: { voice: recording },
    });
    await waitFor(() => {
      expect(voiceActive.rendered.container.querySelector(".ProseMirror")).not.toBeNull();
      expect(recordingBarProps.at(-1)).toMatchObject({ state: "recording" });
    });
    expect(recordingBarProps.at(-1)?.levels).toBe(levels);
    await waitMacrotask();
    expect(voiceActive.rpcSpy).not.toHaveBeenCalled();
    voiceActive.rendered.unmount();
  });

  it("shows ghost text, accepts on Tab, dismisses on accept, and ignores IME/Shift+Tab", async () => {
    const { rendered } = await mountThreadComposer({
      enabled: true,
      suggestion: sampleSuggestion,
    });

    await waitFor(() => {
      const node = rendered.container.querySelector("[data-prompt-suggestion]");
      expect(node?.textContent).toContain("run the tests");
    });

    const editorEl = rendered.container.querySelector(".ProseMirror") as HTMLElement;

    // IME composition and modified Tab must leave both the overlay and an empty editor untouched.
    fireEvent.keyDown(editorEl, { key: "Tab", isComposing: true });
    fireEvent.keyDown(editorEl, { key: "Tab", keyCode: 229 });
    fireEvent.keyDown(editorEl, { key: "Tab", shiftKey: true });
    expect(rendered.container.querySelector("[data-prompt-suggestion]")).not.toBeNull();
    expect(editorEl.textContent).toBe("");

    // Plain Tab accepts the suggestion, inserts text, hides overlay, and dismisses the turnKey.
    fireEvent.keyDown(editorEl, { key: "Tab" });
    await waitFor(() => {
      expect(rendered.container.querySelector("[data-prompt-suggestion]")).toBeNull();
      expect(editorEl.textContent).toBe("run the tests");
    });

    // Clearing the draft must not re-show the already-accepted turnKey.
    await rendered.setComposerText("");
    await waitMacrotask();
    expect(rendered.container.querySelector("[data-prompt-suggestion]")).toBeNull();
  });

  it("sets nothing from a # word in an accepted suggestion", async () => {
    const { rendered } = await mountThreadComposer({
      enabled: true,
      suggestion: { threadId: "thr-1", turnKey: "6", text: "Fix it #full" },
    });
    await waitFor(() =>
      expect(rendered.container.querySelector("[data-prompt-suggestion]")).not.toBeNull(),
    );
    fireEvent.keyDown(rendered.container.querySelector(".ProseMirror")!, { key: "Tab" });
    await waitFor(() => expect(rendered.composer.draft.text).toBe("Fix it #full"));
    const editor = editorIn(rendered.container);
    act(() => void editor.commands.focus("end"));
    await act(async () => input(editor, " "));
    await waitMacrotask();
    expect(rendered.composer.draft.text).toBe("Fix it #full ");
    expect(rendered.composer.selections).toEqual([]);

    await act(async () => input(editor, "#full "));
    await waitFor(() =>
      expect(rendered.composer.selections).toMatchObject([{ permissionMode: "full" }]),
    );
    rendered.unmount();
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

  it("dismisses on Escape (not during IME), stays hidden across remount past a macrotask, and shows a new turnKey", async () => {
    const onEscape = vi.fn();
    let currentSuggestion: PromptSuggestion | null = sampleSuggestion;
    const { rendered } = await mountThreadComposer({
      enabled: true,
      getSuggestion: () => currentSuggestion,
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

    // Remounting for the same dismissed turnKey must stay hidden even after RPC + macrotask settle.
    rendered.unmount();
    const second = await mountThreadComposer({
      enabled: true,
      getSuggestion: () => currentSuggestion,
    });
    await waitFor(() => {
      expect(second.rpcSpy).toHaveBeenCalledTimes(1);
    });
    await waitMacrotask();
    expect(second.rendered.container.querySelector("[data-prompt-suggestion]")).toBeNull();

    // Positive control: a suggestion for a newer turnKey DOES render on the same remounted composer.
    currentSuggestion = { threadId: "thr-1", turnKey: "7", text: "check the build" };
    await second.rendered.experimental_invalidateRpc([promptSuggestionTag("thr-1")]);
    await waitFor(() => {
      expect(
        second.rendered.container.querySelector("[data-prompt-suggestion]")?.textContent,
      ).toContain("check the build");
    });
  });

  it("makes one RPC per transition without flashing stale data, and does not blink on unrelated refetches", async () => {
    let pendingResolve: ((value: PromptSuggestion | null) => void) | null = null;
    let calls = 0;

    const { rendered, rpcSpy, setRunning } = await mountThreadComposer({
      enabled: true,
      getSuggestion: ({ threadId }) => {
        calls += 1;
        if (calls === 1 && threadId === "thr-1") return sampleSuggestion;
        if (threadId === "thr-2") return { threadId: "thr-2", turnKey: "2", text: "thread two" };
        return new Promise((resolve) => {
          pendingResolve = resolve;
        });
      },
    });

    await waitFor(() => {
      expect(rendered.container.querySelector("[data-prompt-suggestion]")?.textContent).toContain(
        "run the tests",
      );
    });
    expect(rpcSpy).toHaveBeenCalledTimes(1);

    // Unrelated background refetch (e.g. realtime reconnect) must NOT blink the visible suggestion.
    const invalidation = rendered.experimental_invalidateRpc([promptSuggestionTag("thr-1")]);
    await waitFor(() => {
      expect(pendingResolve).not.toBeNull();
    });
    expect(rendered.container.querySelector("[data-prompt-suggestion]")?.textContent).toContain(
      "run the tests",
    );
    await act(async () => {
      pendingResolve?.(sampleSuggestion);
    });
    await invalidation;

    // Turn starts running -> overlay hides.
    await setRunning(true);
    expect(rendered.container.querySelector("[data-prompt-suggestion]")).toBeNull();

    // Turn finishes (running → idle): exactly ONE RPC fires and stale data never flashes.
    const callsBeforeIdle = rpcSpy.mock.calls.length;
    pendingResolve = null;
    await setRunning(false);
    expect(rendered.container.querySelector("[data-prompt-suggestion]")).toBeNull();
    await waitMacrotask();
    expect(rpcSpy.mock.calls.length - callsBeforeIdle).toBe(1);
    expect(rendered.container.querySelector("[data-prompt-suggestion]")).toBeNull();

    await act(async () => {
      pendingResolve?.({ threadId: "thr-1", turnKey: "12", text: "commit the change" });
    });
    await waitFor(() => {
      expect(rendered.container.querySelector("[data-prompt-suggestion]")?.textContent).toContain(
        "commit the change",
      );
    });

    // Switch away to thr-2 and back to thr-1: exactly ONE RPC on return and no stale flash.
    await rendered.setComposerScope({
      kind: "thread",
      threadId: "thr-2",
      projectId: "p1",
      environmentId: null,
    });
    await waitFor(() => {
      expect(rendered.container.querySelector("[data-prompt-suggestion]")?.textContent).toContain(
        "thread two",
      );
    });

    const callsBeforeReturn = rpcSpy.mock.calls.length;
    pendingResolve = null;
    await rendered.setComposerScope({
      kind: "thread",
      threadId: "thr-1",
      projectId: "p1",
      environmentId: null,
    });
    expect(rendered.container.querySelector("[data-prompt-suggestion]")).toBeNull();
    await waitMacrotask();
    expect(rpcSpy.mock.calls.length - callsBeforeReturn).toBe(1);
    expect(rendered.container.querySelector("[data-prompt-suggestion]")).toBeNull();

    await act(async () => {
      pendingResolve?.({ threadId: "thr-1", turnKey: "15", text: "after return" });
    });
    await waitFor(() => {
      expect(rendered.container.querySelector("[data-prompt-suggestion]")?.textContent).toContain(
        "after return",
      );
    });
  });

  it("hides both the ghost text and action-row accept button as soon as the user types", async () => {
    const { rendered } = await mountThreadComposer({
      enabled: true,
      suggestion: sampleSuggestion,
    });

    const overlay = await waitFor(() => {
      const node = rendered.container.querySelector("[data-prompt-suggestion]");
      expect(node?.textContent).toContain("run the tests");
      return node as HTMLElement;
    });
    // The accept control lives in the action row, never inside the editor ghost overlay.
    expect(overlay.querySelector("button")).toBeNull();
    const actionRow = rendered.container.querySelector("[data-promptbox-action-row]");
    const tabButton = actionRow?.querySelector('[data-prompt-suggestion-accept="tab"]');
    expect(tabButton?.textContent).toBe("⇥ Tab");
    expect(tabButton?.getAttribute("aria-label")).toContain("Tab");
    expect(tabButton?.nextElementSibling?.hasAttribute("data-promptbox-submit-group")).toBe(true);
    // app.css keys the fine-pointer one-line row on this attribute.
    expect(actionRow?.getAttribute("data-prompt-suggestion-offered")).toBe("tab");

    await rendered.setComposerText("h");

    await waitFor(() => {
      expect(rendered.container.querySelector("[data-prompt-suggestion]")).toBeNull();
      expect(rendered.container.querySelector("[data-prompt-suggestion-accept]")).toBeNull();
      expect(actionRow?.hasAttribute("data-prompt-suggestion-offered")).toBe(false);
    });
  });

  it("puts the Tab hint between an idle microphone and Send", async () => {
    const { rendered } = await mountThreadComposer({
      enabled: true,
      suggestion: sampleSuggestion,
      inputOverrides: {
        voice: {
          state: "idle",
          delivery: "insert",
          microphoneWarning: null,
          isSupported: true,
          unsupportedMessage: "",
          levels: null,
          failedRecordings: [],
          start: vi.fn(),
          stop: vi.fn(),
          send: vi.fn(),
          retry: vi.fn(),
          discard: vi.fn(),
          download: vi.fn(),
          cancel: vi.fn(),
        },
      },
    });

    const actionRow = rendered.container.querySelector("[data-promptbox-action-row]");
    const tabButton = await waitFor(() => {
      const btn = actionRow?.querySelector('[data-prompt-suggestion-accept="tab"]');
      expect(btn).not.toBeNull();
      return btn!;
    });
    const mic = actionRow?.querySelector("[data-t3-composer-voice]");
    expect(mic).not.toBeNull();
    expect(tabButton.previousElementSibling).toBe(mic);
    expect(tabButton.nextElementSibling?.hasAttribute("data-promptbox-submit-group")).toBe(true);
  });

  it("renders the Use button in the action row beside Send on coarse pointers and accepts on tap", async () => {
    const { rendered } = await mountThreadComposer({
      enabled: true,
      suggestion: sampleSuggestion,
      pointerCoarse: true,
    });

    const actionRow = rendered.container.querySelector("[data-promptbox-action-row]");
    const tapButton = await waitFor(() => {
      const btn = actionRow?.querySelector(
        '[data-prompt-suggestion-accept="tap"]',
      ) as HTMLButtonElement | null;
      expect(btn).not.toBeNull();
      return btn!;
    });

    expect(rendered.container.querySelector("[data-prompt-suggestion] button")).toBeNull();
    expect(tapButton.textContent).toBe("Use");
    expect(tapButton.getAttribute("aria-label")).toContain("Use");
    expect(tapButton.nextElementSibling?.hasAttribute("data-promptbox-submit-group")).toBe(true);
    // Touch keeps its own row rules; only the fine-pointer hint makes the row one line.
    expect(actionRow?.getAttribute("data-prompt-suggestion-offered")).toBe("tap");

    fireEvent.click(tapButton);
    await waitFor(() => {
      expect(rendered.container.querySelector("[data-prompt-suggestion]")).toBeNull();
      expect(rendered.container.querySelector("[data-prompt-suggestion-accept]")).toBeNull();
      expect(rendered.container.querySelector(".ProseMirror")?.textContent).toBe("run the tests");
    });
  });

  it("does not flash cached suggestion data after a keyed remount (with or without prior invalidation)", async () => {
    for (const variant of ["no-invalidate", "invalidate-while-unmounted"] as const) {
      resetWindow();
      let respond: () => Promise<PromptSuggestion | null> = async () => sampleSuggestion;
      const app = await loadPluginApp(() => import("../app"));
      const slot = app.composers[0]!;
      const scope: PluginComposerScope = {
        kind: "thread",
        threadId: "thr-1",
        projectId: "p1",
        environmentId: null,
      };
      const composerRenderer = makeComposerRenderer(scope);
      const rpcSpy = vi.fn(async () => ({ suggestion: await respond() }));

      const rendered = renderSlot(
        slot,
        {},
        {
          settings: { [PROMPT_SUGGESTIONS_SETTING_KEY]: true },
          composer: { scope, text: "" },
          composerRenderer,
          rpc: {
            starredModels: () => ({ models: [] }),
            inlinePrompts: () => ({ names: [] }),
            promptSuggestion: rpcSpy,
          },
        },
      );

      await waitFor(() => {
        expect(rendered.container.querySelector("[data-prompt-suggestion]")?.textContent).toContain(
          "run the tests",
        );
      });

      // Turn starts running, then user switches away so the composer subtree unmounts.
      (composerRenderer as { input: ExperimentalComposerInput }).input = {
        ...composerRenderer.input,
        submission: { ...composerRenderer.input.submission, isRunning: true },
      };
      await act(async () => {
        rendered.rerender(createElement(slot.component, {}));
      });
      await act(async () => {
        rendered.rerender(createElement("div", {}));
      });

      // Turn finishes while unmounted; next read resolves slowly with null.
      let release!: () => void;
      respond = () =>
        new Promise((resolve) => {
          release = () => resolve(null);
        });
      if (variant === "invalidate-while-unmounted") {
        await rendered.experimental_invalidateRpc([promptSuggestionTag("thr-1")]);
      }
      (composerRenderer as { input: ExperimentalComposerInput }).input = {
        ...composerRenderer.input,
        submission: { ...composerRenderer.input.submission, isRunning: false },
      };

      const callsBefore = rpcSpy.mock.calls.length;
      await act(async () => {
        rendered.rerender(createElement(slot.component, { key: `remount-${variant}` }));
      });
      await waitMacrotask();

      expect(rpcSpy.mock.calls.length - callsBefore).toBe(1);
      expect(rendered.container.querySelector("[data-prompt-suggestion]")).toBeNull();
      expect(rendered.container.querySelector("[data-prompt-suggestion-accept]")).toBeNull();

      await act(async () => {
        release();
      });
      await waitFor(() => {
        expect(rendered.container.querySelector("[data-prompt-suggestion]")).toBeNull();
      });
      rendered.unmount();
    }
  });

  it("forces a fresh read via explicit refetch when TanStack Query staleTime keeps cached data fresh", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 2_000 } },
    });
    let callIndex = 0;
    let releaseFetch: ((value: PromptSuggestion | null) => void) | null = null;
    const queryFn = vi.fn(async () => {
      callIndex += 1;
      if (callIndex === 1) return sampleSuggestion;
      return await new Promise<PromptSuggestion | null>((resolve) => {
        releaseFetch = resolve;
      });
    });

    function Probe({ threadId, isRunning }: { threadId: string; isRunning: boolean }) {
      const enabled = !isRunning;
      const query = useQuery({
        queryKey: ["promptSuggestion", threadId],
        queryFn,
        enabled,
      });
      const awaiting = useAwaitingFreshSuggestion(
        threadId,
        isRunning,
        enabled,
        query.isFetching,
        async () => {
          await query.refetch();
        },
      );
      const visible = !awaiting && !isRunning ? (query.data?.text ?? "") : "";
      return createElement("div", { "data-probe": "" }, visible);
    }

    const rendered = render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(Probe, { key: "m1", threadId: "thr-1", isRunning: false }),
      ),
    );
    const text = () => rendered.container.querySelector("[data-probe]")?.textContent ?? "";

    await waitFor(() => {
      expect(text()).toBe("run the tests");
    });
    expect(queryFn).toHaveBeenCalledTimes(1);

    // 1. Quick running -> idle transition within staleTime: TanStack considers the cached entry
    // fresh (isFetching stays false), so the explicit refetch() branch must fire once and keep
    // stale data hidden until it lands.
    rendered.rerender(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(Probe, { key: "m1", threadId: "thr-1", isRunning: true }),
      ),
    );
    rendered.rerender(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(Probe, { key: "m1", threadId: "thr-1", isRunning: false }),
      ),
    );
    await waitMacrotask();

    expect(queryFn).toHaveBeenCalledTimes(2);
    expect(text()).toBe("");

    await act(async () => {
      releaseFetch?.({ threadId: "thr-1", turnKey: "14", text: "fresh after staleTime" });
    });
    await waitFor(() => {
      expect(text()).toBe("fresh after staleTime");
    });

    // 2. Keyed remount within staleTime: warm cache is fresh on mount, so the explicit refetch()
    // branch must fire once and prevent any flash of the previous turn's cached text.
    releaseFetch = null;
    rendered.rerender(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(Probe, { key: "m2", threadId: "thr-1", isRunning: false }),
      ),
    );
    await waitMacrotask();

    expect(queryFn).toHaveBeenCalledTimes(3);
    expect(text()).toBe("");

    await act(async () => {
      releaseFetch?.({ threadId: "thr-1", turnKey: "15", text: "fresh after keyed remount" });
    });
    await waitFor(() => {
      expect(text()).toBe("fresh after keyed remount");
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
