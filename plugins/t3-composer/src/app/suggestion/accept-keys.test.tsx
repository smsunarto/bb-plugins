// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type {
  ExperimentalComposerEditor,
  ExperimentalComposerRootProps,
} from "@get-bb/plugin-sdk/app";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { editorIn, input as typeKey } from "../../../test/typing";
import { PROMPT_SUGGESTIONS_SETTING_KEY } from "../../contract/prompt-suggestion";
import { resetWindow } from "../../../test/reset-window";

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
  resetWindow();
});

/** A thread's composer with a suggested prompt, and what its draft holds after a key. */
async function mount(suggestion: string | null = TEXT, draft = "") {
  const app = await loadPluginApp(() => import("../app"));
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
