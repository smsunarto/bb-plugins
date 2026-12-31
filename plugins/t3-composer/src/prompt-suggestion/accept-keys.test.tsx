// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type {
  ExperimentalComposerEditor,
  ExperimentalComposerRootProps,
} from "@get-bb/plugin-sdk/app";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { editorIn, input as typeKey } from "../../test/typing";
import { PROMPT_SUGGESTIONS_SETTING_KEY } from "./contract";
import { resetDismissedPromptSuggestionsForTest } from "./usePromptSuggestion";

const TEXT = "Run the checks";
const POPUP = {
  key: "notes:pick",
  pluginId: "notes",
  popup: { id: "pick", title: "Notes" },
};
const bbEditor = vi.hoisted(() => ({ current: null as ExperimentalComposerEditor | null }));
vi.mock("@get-bb/plugin-sdk/app", async (original) => {
  const sdk = await original<typeof import("@get-bb/plugin-sdk/app")>();
  return {
    ...sdk,
    experimental_ComposerRoot: (props: ExperimentalComposerRootProps) => {
      bbEditor.current = props.editor;
      return <sdk.experimental_ComposerRoot {...props} />;
    },
    experimental_useComposerContributions: () => ({
      popups: [POPUP],
      plusMenuItems: [],
      sendMenuItems: [],
      Actions: () => null,
      Popup: () => <button type="button">A note</button>,
      MenuEntry: () => null,
    }),
  };
});

afterEach(() => {
  cleanup();
  resetDismissedPromptSuggestionsForTest();
});

/** A thread's composer with a suggested prompt, and what its draft holds after a key. */
async function mount(suggestion: string | null = TEXT, draft = "") {
  const app = await loadPluginApp(() => import("../../app"));
  const run = vi.fn();
  const slot = renderSlot(
    { component: app.composers[0]!.component },
    {},
    {
      settings: { [PROMPT_SUGGESTIONS_SETTING_KEY]: true },
      composer: {
        scope: { kind: "thread", threadId: "t1", projectId: "p1", environmentId: null },
        text: draft,
      },
      composerRenderer: {
        input: {
          autoFocus: false,
          executionControls: null,
          mentionTriggers: ["@"],
          commandTriggers: ["/"],
          resolveMentionLink: () => null,
          mentionMenuPlacement: "bottom",
          attachments: {},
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
          surface: "thread",
        },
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
      },
      sdk: { subscribe: () => () => {} },
      rpc: {
        starredModels: () => ({ models: [] }),
        changeStarredModels: () => ({ models: [] }),
        inlinePrompts: () => ({ names: [] }),
        promptSuggestion: () => ({
          suggestion: suggestion && { threadId: "t1", turnKey: "1", text: suggestion },
        }),
      },
    },
  );
  onTestFinished(() => slot.lifecycle.unmount());
  await waitFor(() => expect(slot.container.querySelector(".ProseMirror")).not.toBeNull());
  const editor = editorIn(slot.container);
  act(() => void editor.commands.focus("end"));
  // Its focus comes a frame later, and would close a popup opened before it.
  await waitFor(() => expect(editor.view.hasFocus()).toBe(true));
  const ghost = () => slot.container.querySelector("[data-prompt-suggestion]");
  if (suggestion && !draft) await waitFor(() => expect(ghost()?.textContent).toBe(TEXT));
  /** Whether the composer took the key, and the draft after it. */
  const press = async (key: string, held: KeyboardEventInit = {}) => {
    let taken = false;
    await act(async () => {
      taken = !fireEvent.keyDown(editor.view.dom, { key, ...held });
    });
    return [taken, slot.composer.draft.text];
  };
  return { slot, editor, ghost, press, run };
}

describe("a suggested prompt", () => {
  it.each(["Tab", "ArrowRight"])("is accepted by %s, and not sent", async (key) => {
    const { ghost, press, run } = await mount();
    expect(await press(key)).toEqual([true, TEXT]);
    expect(ghost()).toBeNull();
    expect(run).not.toHaveBeenCalled();
    // The next press moves the caret, as in any text.
    expect(await press("ArrowRight")).toEqual([false, TEXT]);
  });

  it.each<[string, KeyboardEventInit]>([
    ["Shift", { shiftKey: true }],
    ["Ctrl", { ctrlKey: true }],
    ["Alt", { altKey: true }],
    ["Command", { metaKey: true }],
    ["an input method composing", { isComposing: true }],
    ["an input method's own key", { keyCode: 229 }],
  ])("is left alone by Right Arrow with %s", async (_, held) => {
    const { ghost, press } = await mount();
    expect(await press("ArrowRight", held)).toEqual([false, ""]);
    expect(ghost()?.textContent).toBe(TEXT);
  });

  it("is left alone while a draft is written, even before the ghost text goes", async () => {
    const written = await mount(TEXT, "My draft");
    expect(await written.press("ArrowRight")).toEqual([false, "My draft"]);
    written.slot.lifecycle.unmount();
    const typing = await mount();
    // One event loop turn holds the letter and the arrow, so React has not drawn the draft yet.
    act(() => {
      typeKey(typing.editor, "h");
      expect(fireEvent.keyDown(typing.editor.view.dom, { key: "ArrowRight" })).toBe(true);
    });
    expect(typing.slot.composer.draft.text).toBe("h");
  });

  it("is left alone while the / menu or a plugin's popup is open", async () => {
    const { editor, ghost, press, slot } = await mount();
    act(() => void bbEditor.current!.openPopup("notes", "pick"));
    await waitFor(() => slot.getByRole("button", { name: "A note" }));
    expect(ghost()?.textContent).toBe(TEXT);
    expect(await press("ArrowRight")).toEqual([false, ""]);
    expect(await press("Escape")).toEqual([true, ""]);
    expect(await press("ArrowRight")).toEqual([true, TEXT]);

    act(() => void editor.commands.clearContent(true));
    await act(async () => typeKey(editor, "/"));
    await waitFor(() =>
      expect(slot.container.querySelector("[data-t3-typeahead-list]")).not.toBeNull(),
    );
    expect(await press("ArrowRight")).toEqual([false, "/"]);
  });

  it("leaves Right Arrow to the editor when there is none", async () => {
    const { press } = await mount(null);
    expect(await press("ArrowRight")).toEqual([false, ""]);
  });

  it.each(["Tab", "Escape"])("describes the editor to a screen reader until %s", async (key) => {
    const { editor, press, slot } = await mount();
    const described = () =>
      slot.queryByRole("textbox", {
        description: `Press Tab to accept the suggested prompt: ${TEXT}`,
      });
    expect(described()).toBe(editor.view.dom);
    await press(key);
    expect(described()).toBeNull();
    expect(editor.view.dom.hasAttribute("aria-describedby")).toBe(false);
  });
});
