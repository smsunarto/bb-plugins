// @vitest-environment jsdom
import { useContext, useLayoutEffect, useMemo } from "react";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type {
  ExperimentalComposerCommandSearch,
  ExperimentalComposerEditor,
  ExperimentalComposerInput,
  ExperimentalComposerRootProps,
  PluginComposerApi,
  PluginComposerScope,
} from "@get-bb/plugin-sdk/app";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { stubMatchMedia } from "../../test-setup";
import { editorIn, input as typeKey } from "../../test/typing";
import { NewThreadPopupDispatchContext } from "../background-fire/context";
import { clearAllDispatchToasts, getDispatchToastsSnapshot } from "../background-fire/toast-store";
import { clearAllFanoutTargets, setFanoutTargets } from "../multi-model-fanout/store";
import { PopupEditor } from "./overlay";

const commands = vi.hoisted(() => ({ search: null as ExperimentalComposerCommandSearch | null }));
/** The key bb gives the composer, where the harness's own does not say what it edits. */
const bbKey = vi.hoisted(() => ({ value: undefined as string | undefined }));
const bbComposer = vi.hoisted(() => ({ current: null as PluginComposerApi | null }));
/** The editor the composer hands bb. */
const bbEditor = vi.hoisted(() => ({ current: null as ExperimentalComposerEditor | null }));
vi.mock("@get-bb/plugin-sdk/app", async (original) => {
  const sdk = await original<typeof import("@get-bb/plugin-sdk/app")>();
  return {
    ...sdk,
    experimental_ComposerRoot: (props: ExperimentalComposerRootProps) => {
      bbEditor.current = props.editor;
      return <sdk.experimental_ComposerRoot {...props} />;
    },
    useComposer: () => {
      const composer = sdk.useComposer();
      const key = bbKey.value;
      useLayoutEffect(() => {
        bbComposer.current = composer;
      }, [composer]);
      return useMemo(
        () => (key ? Object.create(composer, { key: { value: key } }) : composer),
        [composer, key],
      );
    },
    /** The popup's composer, as far as it takes focus and keeps what is typed. */
    experimental_NewThreadComposer: () => {
      const editor = useContext(PopupEditor);
      return (
        <textarea
          aria-label="Popup prompt"
          ref={(node) => {
            if (editor && editor !== "passive") editor.current = node;
            node?.focus();
          }}
        />
      );
    },
    experimental_useComposerCommandSearch: () =>
      commands.search ?? sdk.experimental_useComposerCommandSearch(),
  };
});

const thread = { kind: "thread", threadId: "t1", projectId: "p1", environmentId: null } as const;
const newThread = { kind: "new-thread", projectId: "p1" } as const;
type Place = { scope: PluginComposerScope; key?: string } & Pick<
  ExperimentalComposerInput,
  "surface" | "id"
>;
const page: Place = { surface: "new-thread", id: "root-compose-prompt", scope: newThread };
const sideChat = { ...newThread, projectId: "side-chat-composer-t1" };
const others: Record<string, Place> = {
  "a thread": { surface: "thread", scope: thread },
  "an edited message": { surface: "thread", scope: thread, key: "sent-message:t1:op1" },
  "a side chat": { surface: "new-thread", scope: sideChat, id: "root-compose-prompt" },
  "a queued message": {
    surface: "thread",
    scope: { ...thread, kind: "queued-message", queuedMessageId: "q1" },
  },
  "another plugin's new-thread composer": { surface: "new-thread", scope: newThread },
};
const popup: Place = { surface: "new-thread", scope: newThread };
const pageKey = "test-composer:new-thread:p1";

/** What the popup's composer asked for, in order. */
let calls: string[] = [];
const dispatch = {
  fanoutScopeKey: "popup",
  armSend: (after: string) => void calls.push(after),
};
const threadLinks = { parse: () => null, cached: () => null, resolve: async () => {} };
const clipboard = {
  readMessage: () => null,
  readMessageImage: async () => new File([], "message.png"),
};

afterEach(() => {
  cleanup();
  clearAllDispatchToasts();
  clearAllFanoutTargets();
  commands.search = null;
  localStorage.clear();
  vi.unstubAllGlobals();
});

async function mount(
  place: Place,
  { text = "Fix the build", attachments = {}, autoFocus = false } = {},
) {
  calls = [];
  bbKey.value = place.key;
  const run = vi.fn(() => void calls.push("submit"));
  const startThread = vi.fn(async () => ({ threadId: "thr_new" }));
  const startThreads = vi.fn();
  const input: ExperimentalComposerInput = {
    // Its own focus comes a frame later and would move the caret.
    autoFocus,
    executionControls: null,
    mentionTriggers: ["@"],
    commandTriggers: ["/"],
    resolveMentionLink: () => null,
    mentionMenuPlacement: "bottom",
    attachments,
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
    surface: place.surface,
    id: place.id,
  };
  const app = await loadPluginApp(() => import("../../app"));
  const Composer = app.composers[0]!.component;
  const component = () =>
    place === popup ? (
      <NewThreadPopupDispatchContext.Provider value={dispatch}>
        <Composer />
      </NewThreadPopupDispatchContext.Provider>
    ) : (
      <Composer />
    );
  const slot = renderSlot(
    { component },
    {},
    {
      composer: {
        scope: place.scope,
        text,
        selection: {
          projectId: "p1",
          providerId: "claude-code",
          model: "opus",
          reasoningLevel: "high",
          permissionMode: "auto",
          environment: { type: "project-default" },
        },
      },
      composerRenderer: {
        input,
        inputLocked: false,
        focusComposerShortcut: null,
        decorationSources: [],
        threadLinks,
        clipboard,
        dispatchAppCommandKey: () => false,
        showError: vi.fn(),
        attachmentSrc: (path) => path,
      },
      sdk: { subscribe: () => () => {} },
      rpc: {
        starredModels: () => ({ models: [] }),
        changeStarredModels: () => ({ models: [] }),
        inlinePrompts: () => ({ names: [] }),
        startThread,
        startThreads,
      },
    },
  );
  onTestFinished(() => slot.lifecycle.unmount());
  await waitFor(() => expect(slot.container.querySelector(".ProseMirror")).not.toBeNull());
  const editor = editorIn(slot.container);
  if (!autoFocus) act(() => void editor.commands.focus("end"));
  const press = (keys: KeyboardEventInit = {}) =>
    act(async () => void fireEvent.keyDown(editor.view.dom, { key: "Enter", ...keys }));
  const focusEnd = () => {
    bbEditor.current!.focusEnd();
    bbEditor.current!.focus();
  };
  return { slot, editor, focusEnd, press, run, startThread, startThreads, input, component };
}
const shift = { shiftKey: true };
const alt = { altKey: true };

describe("the send keys of the New thread popup", () => {
  it.each([
    { name: "Enter shows the thread", keys: {}, calls: ["submit"] },
    { name: "Shift+Enter shows the page", keys: shift, calls: ["page", "submit"] },
    { name: "Ctrl+Enter keeps the popup", keys: { ctrlKey: true }, calls: ["popup", "submit"] },
  ])("$name", async ({ keys, calls: expected }) => {
    const { press } = await mount(popup);
    await press(keys);
    expect(calls).toEqual(expected);
  });

  it("still leaves the page as it is when Shift+Enter waited for an upload", async () => {
    const file = new File(["a"], "a.txt");
    const uploading = { pendingUploads: [{ id: "a", file }], isAttaching: true };
    const {
      slot,
      press,
      input,
      component: Component,
    } = await mount(popup, {
      attachments: uploading,
    });
    await press(shift);
    expect(calls).toEqual([]);
    const items = [{ type: "localFile", path: "/a.txt", name: "a.txt" }];
    await act(async () => {
      Object.assign(input, { attachments: { items } });
      slot.rerender(<Component />);
    });
    await waitFor(() => expect(calls).toEqual(["page", "submit"]));
  });
});

describe("the send keys of the New thread page", () => {
  it("leaves Enter to bb, which opens the thread", async () => {
    const { press, run, startThread } = await mount(page);
    await press();
    expect(run).toHaveBeenCalledOnce();
    expect(startThread).not.toHaveBeenCalled();
  });

  it("starts the thread on Shift+Enter and stays, with an empty composer and a toast", async () => {
    const { slot, press, run, startThread } = await mount(page);
    await press(shift);
    await waitFor(() => expect(startThread).toHaveBeenCalledOnce());
    expect(run).not.toHaveBeenCalled();
    expect(slot.composer.draft.text).toBe("");
    expect(slot.inspection.navigateCalls).toEqual([]);
    expect(getDispatchToastsSnapshot()).toMatchObject([
      { kind: "single-success", threadId: "thr_new" },
    ]);
  });

  it.each([
    { name: "opens the first on Enter", keys: {}, opens: ["thr_1"] },
    { name: "opens none on Shift+Enter", keys: shift, opens: [] },
    { name: "opens none for someone who left", keys: {}, leaves: true, opens: [] },
  ])("with several models, $name", async ({ keys, leaves, opens }) => {
    setFanoutTargets(
      pageKey,
      ["opus", "sonnet"].map((model) => ({
        providerId: "claude-code",
        model,
        reasoningLevel: "high",
        label: model,
      })),
    );
    const { slot, press, startThreads } = await mount(page);
    let settle!: (result: unknown) => void;
    startThreads.mockReturnValue(new Promise((resolve) => (settle = resolve)));
    await press(keys);
    await waitFor(() => expect(startThreads).toHaveBeenCalledOnce());
    if (leaves) {
      const { href } = location;
      onTestFinished(() => history.replaceState(null, "", href));
      history.pushState(null, "", "/settings/appearance");
    }
    const results = [
      { providerId: "claude-code", model: "opus", error: "No quota" },
      { providerId: "claude-code", model: "sonnet", threadId: "thr_1" },
    ];
    await act(async () => settle({ results }));
    await waitFor(() =>
      expect(getDispatchToastsSnapshot()).toMatchObject([
        { kind: "batch-result", launched: [{ threadId: "thr_1" }], failed: [{ model: "opus" }] },
      ]),
    );
    expect(
      slot.inspection.navigateCalls.map((call) => "threadId" in call && call.threadId),
    ).toEqual(opens);
  });
});

describe("a send from the New thread page that starts no thread", () => {
  const draft = {
    text: "@notes Fix the build",
    mentions: [{ kind: "thread", threadId: "t9", label: "notes", from: 0, to: 6 }],
    attachments: [{ type: "localFile", path: "/up/spec.pdf", name: "spec.pdf" }],
  } as const;
  const sends = [
    { name: "Shift+Enter", keys: shift, models: 1 },
    { name: "Ctrl+Enter", keys: { ctrlKey: true }, models: 1 },
    { name: "Shift+Enter with several models", keys: shift, models: 2 },
    { name: "Enter with several models", keys: {}, models: 2 },
  ];

  /** Sends `draft` and leaves the send open. */
  async function send({ keys, models }: (typeof sends)[number]) {
    const mounted = await mount(page, { text: "" });
    const { slot, press, startThread, startThreads } = mounted;
    await act(async () => bbComposer.current!.replace(structuredClone(draft)));
    setFanoutTargets(
      pageKey,
      ["opus", "sonnet"].slice(2 - models).map((model) => ({
        providerId: "claude-code",
        model,
        reasoningLevel: "high",
        label: model,
      })),
    );
    let fail!: (cause: Error) => void;
    const started = new Promise<never>((_, reject) => (fail = reject));
    startThread.mockReturnValue(started);
    startThreads.mockReturnValue(started);
    await press(keys);
    await waitFor(() => expect(slot.composer.draft.text).toBe(""));
    return { ...mounted, fail: () => act(async () => fail(new Error("Machine offline"))) };
  }

  it.each(sends)("comes back to a composer still empty ($name)", async (row) => {
    const { slot, fail } = await send(row);
    await fail();
    await waitFor(() => expect(slot.composer.draft).toMatchObject(draft));
    const [toast, ...rest] = getDispatchToastsSnapshot();
    expect(rest).toEqual([]);
    expect(toast).toMatchObject({ kind: "error" });
    expect(toast && "message" in toast && toast.message).toContain("Machine offline");
    expect(toast && "reopen" in toast && toast.reopen).toBeFalsy();
  });

  it.each(sends)(
    "is offered beside the next prompt, which it leaves alone ($name)",
    async (row) => {
      const { slot, editor, fail } = await send(row);
      const offered = vi.fn();
      const stop = new AbortController();
      window.addEventListener(
        "t3-composer:failed-send",
        (event) => offered((event as CustomEvent).detail),
        stop,
      );
      onTestFinished(() => stop.abort());
      await act(async () => typeKey(editor, "Next prompt"));
      await fail();
      await waitFor(() => expect(offered).toHaveBeenCalledOnce());
      expect(slot.composer.draft).toMatchObject({ text: "Next prompt", attachments: [] });
      expect(offered.mock.calls[0]![0]).toMatchObject({
        prompt: draft,
        selection: { projectId: "p1", model: "opus" },
        targets: row.models === 2 ? [{ model: "opus" }, { model: "sonnet" }] : [],
        error: expect.stringContaining("Machine offline"),
      });
    },
  );
});

describe("a new line in the New thread composers", () => {
  const paragraph = (text: string) => ({
    type: "paragraph",
    content: [{ type: "text", text }],
  });
  const quote = { type: "blockquote", content: [paragraph("quoted")] };
  const cases: [string, object[], number, number][] = [
    ["in a paragraph", [paragraph("one two")], 4, 1],
    ["over a selection", [paragraph("one two")], -3, 1],
    ["inside a quote", [quote], 5, 1],
    ["out of the end of a quote", [quote], 8, 2],
    ["above a quote", [quote], 2, 1],
  ];

  /** The document after `keys`, pressed `times` with the caret (or, below 0, a selection) there. */
  async function after(
    place: Place,
    keys: KeyboardEventInit,
    [, content, at, times]: (typeof cases)[number],
  ) {
    const { editor, press, run, startThread } = await mount(place, { text: "" });
    act(() => {
      editor.commands.setContent({ type: "doc", content });
      editor.commands.setTextSelection(at < 0 ? { from: 2, to: 2 - at } : at);
    });
    const before = editor.state.doc.toString();
    // oxlint-disable-next-line no-await-in-loop -- one key press after another.
    for (let count = 0; count < times; count++) await press(keys);
    expect(run).not.toHaveBeenCalled();
    expect(startThread).not.toHaveBeenCalled();
    const { doc, selection } = editor.state;
    expect(doc.toString()).not.toBe(before);
    return { doc: doc.toString(), caret: selection.from };
  }

  it.each(cases)(
    "comes from Alt+Enter as it does from a thread's Shift+Enter: %s",
    async (...row) => {
      const expected = await after(others["a thread"]!, shift, row);
      expect(await after(page, alt, row)).toEqual(expected);
      expect(await after(popup, alt, row)).toEqual(expected);
    },
  );

  it.each([
    ["Enter", {}],
    ["Shift+Enter", shift],
    ["Alt+Enter", alt],
  ])("comes from %s on a touch keyboard, which never sends", async (_, keys) => {
    stubMatchMedia((query) => query.includes("pointer: coarse"));
    const { editor, press, startThread } = await mount(page);
    await press(keys);
    expect(editor.state.doc.childCount).toBe(2);
    expect(editor.state.doc.textContent).toBe("Fix the build");
    expect([calls, startThread.mock.calls]).toEqual([[], []]);
  });

  it.each(Object.entries(others))("still comes from Shift+Enter in %s", async (_, place) => {
    const { editor, press, run, startThread } = await mount(place);
    await press(shift);
    expect(editor.state.doc.childCount).toBe(2);
    expect(run).not.toHaveBeenCalled();
    // Alt+Enter sends there, as it did.
    await press(alt);
    expect(run).toHaveBeenCalledOnce();
    expect(startThread).not.toHaveBeenCalled();
  });
});

describe.each([
  ["Enter", {}],
  ["Shift+Enter", shift],
])("%s in a New thread composer", (_, keys) => {
  const suggestion = {
    kind: "command",
    name: "deploy",
    source: "skill",
    origin: "user",
    description: null,
    argumentHint: null,
  } as const;
  const search = (status: "ready" | "loading") =>
    ({
      status,
      refreshing: false,
      groups:
        status === "ready" ? [{ key: "skill", label: "Skills", suggestions: [suggestion] }] : [],
      search: vi.fn(),
    }) as unknown as ExperimentalComposerCommandSearch;

  it.each(["ready", "loading"] as const)("answers an open / menu first (%s)", async (status) => {
    commands.search = search(status);
    const { slot, editor, press } = await mount(popup, { text: "" });
    await act(async () => typeKey(editor, "/dep"));
    await waitFor(() =>
      expect(slot.container.querySelector("[data-t3-typeahead-list]")).not.toBeNull(),
    );
    if (status === "ready") await waitFor(() => slot.getByTitle("deploy"));
    await press(keys);
    expect(calls).toEqual([]);
    expect(editor.state.doc.childCount).toBe(1);
    expect(slot.composer.draft.text.trim()).toBe(status === "ready" ? "/deploy" : "/dep");
  });

  it("leaves an input method's composition and an empty prompt alone", async () => {
    const composing = await mount(popup);
    await composing.press({ ...keys, keyCode: 229 });
    expect(calls).toEqual([]);
    composing.slot.lifecycle.unmount();
    const empty = await mount(popup, { text: "" });
    await empty.press(keys);
    expect(calls).toEqual([]);
    expect(empty.editor.state.doc.childCount).toBe(1);
  });

  it("waits for a pasted secret to be stored or let go", async () => {
    const { slot, editor, press } = await mount(popup);
    const key = ["sk", "ant", "api03", "abcdefghijklmnopqrstuvwxyz1234"].join("-");
    const paste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(paste, "clipboardData", {
      value: { items: [], getData: (type: string) => (type === "text/plain" ? key : "") },
    });
    act(() => void editor.view.dom.dispatchEvent(paste));
    const before = slot.composer.draft.text;
    await press(keys);
    expect(calls).toEqual([]);
    expect(slot.composer.draft.text).toBe(before);
    expect(editor.state.doc.childCount).toBe(1);
  });

  it("sends a # word as text and changes no setting", async () => {
    const { slot, editor, press } = await mount(popup, { text: "" });
    await act(async () => typeKey(editor, "Fix it #max"));
    await press(keys);
    expect(calls).toContain("submit");
    expect(slot.composer.draft.text).toBe("Fix it #max");
    expect(slot.composer.selections).toEqual([]);
  });
});

it("names both keys on the Send button, in New thread composers only", async () => {
  const keys = "Enter opens the thread, Shift+Enter stays here";
  for (const place of [page, popup]) {
    // oxlint-disable-next-line no-await-in-loop -- one composer at a time.
    const { slot } = await mount(place);
    const send = slot.getByRole("button", { name: "Submit (Enter)" });
    fireEvent.pointerMove(send, { pointerType: "mouse" });
    // oxlint-disable-next-line no-await-in-loop -- as above.
    expect((await screen.findByRole("tooltip")).textContent).toBe(keys);
    slot.lifecycle.unmount();
  }
  const { slot } = await mount(others["a thread"]!);
  expect(slot.container.querySelector("[data-promptbox-submit-tooltip]")).toBeNull();
});

it.each([
  { closing: "focuses the element it was opened from", leaves: false },
  { closing: "focuses the thread, once that element has left with its page", leaves: true },
])("keeps focus from a thread that is just opening, and closing $closing", async ({ leaves }) => {
  const opener = document.body.appendChild(document.createElement("button"));
  onTestFinished(() => opener.remove());
  opener.focus();
  const app = await loadPluginApp(() => import("../../app"));
  const overlay = renderSlot(
    app.appOverlays.find(({ id }) => id === "new-thread")!,
    {},
  );
  onTestFinished(() => overlay.lifecycle.unmount());
  await act(async () => {
    const context = { projectId: "p1", navigate: { toCompose: vi.fn() } };
    await app.commands.find(({ id }) => id === "new-thread")!.run(context as never);
  });
  const prompt = await screen.findByLabelText<HTMLTextAreaElement>("Popup prompt");
  expect(document.activeElement).toBe(prompt);
  fireEvent.change(prompt, { target: { value: "Next prompt" } });

  if (leaves) opener.remove();
  // The thread's composer asks for focus itself, and bb asks for it too.
  const { editor, focusEnd } = await mount(others["a thread"]!, { text: "", autoFocus: true });
  await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
  act(focusEnd);
  expect(document.activeElement).toBe(prompt);
  expect(prompt.value).toBe("Next prompt");

  fireEvent.click(screen.getByLabelText("Close"));
  await waitFor(() => expect(prompt.isConnected).toBe(false));
  expect(document.activeElement).toBe(leaves ? editor.view.dom : opener);
  act(focusEnd);
  expect(document.activeElement).toBe(editor.view.dom);
});
