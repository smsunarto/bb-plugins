// @vitest-environment jsdom
import { useContext, useLayoutEffect, useMemo, useRef } from "react";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type {
  ExperimentalComposerCommandSearch,
  ExperimentalComposerMentionSearch,
  ExperimentalComposerEditor,
  ExperimentalComposerInput,
  ExperimentalComposerRootProps,
  NewThreadComposerProps,
  NewThreadRequest,
  PluginComposerApi,
  PluginComposerScope,
} from "@get-bb/plugin-sdk/app";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { stubMatchMedia } from "../../test-setup";
import { editorIn, input as typeKey } from "../../test/typing";
import { NewThreadPopupDispatchContext } from "../background-fire/context";
import { clearAllDispatchToasts, getDispatchToastsSnapshot } from "../background-fire/toast-store";
import {
  clearAllFanoutTargets,
  getFanoutTargets,
  setFanoutTargets,
} from "../multi-model-fanout/store";
import { PopupEditor } from "./overlay";
import { PopupDraftContext, type PopupDraft } from "./popup-draft";

const commands = vi.hoisted(() => ({ search: null as ExperimentalComposerCommandSearch | null }));
const mentions = vi.hoisted(() => ({ search: null as ExperimentalComposerMentionSearch | null }));
/** The key bb gives the composer, where the harness's own does not say what it edits. */
const bbKey = vi.hoisted(() => ({ value: undefined as string | undefined }));
const bbComposer = vi.hoisted(() => ({ current: null as PluginComposerApi | null }));
/** What the popup on screen opened with. */
const popupDraft = vi.hoisted(() => ({ current: null as PopupDraft | null }));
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
    /** The popup's composer, as far as it takes focus, keeps what is typed and sends. */
    experimental_NewThreadComposer: ({ onSubmit }: NewThreadComposerProps) => {
      const editor = useContext(PopupEditor);
      const popup = useContext(NewThreadPopupDispatchContext);
      popupDraft.current = useContext(PopupDraftContext);
      const prompt = useRef<HTMLTextAreaElement>(null);
      useLayoutEffect(() => {
        if (editor && editor !== "passive") editor.current = prompt.current;
        prompt.current!.focus();
      }, [editor]);
      return (
        <textarea
          aria-label="Popup prompt"
          defaultValue={popupDraft.current?.restore?.text}
          ref={prompt}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || !event.ctrlKey) return;
            popup!.armSend("popup");
            void onSubmit(popupRequest);
          }}
        />
      );
    },
    experimental_useComposerMentionSearch: () =>
      mentions.search ?? sdk.experimental_useComposerMentionSearch(),
    experimental_useComposerCommandSearch: () =>
      commands.search ?? sdk.experimental_useComposerCommandSearch(),
  };
});

const popupRequest: NewThreadRequest = {
  projectId: "p1",
  providerId: "claude-code",
  model: "opus",
  reasoningLevel: "high",
  permissionMode: "auto",
  environment: { type: "project-default" },
  input: [{ type: "text", text: "Fix the build", mentions: [] }],
  executionInputSources: { providerId: "explicit" },
};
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
  mentions.search = null;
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

/** Mounts what draws the popup and the toasts. */
async function mountOverlay() {
  const app = await loadPluginApp(() => import("../../app"));
  const overlay = renderSlot(
    app.appOverlays.find(({ id }) => id === "new-thread")!,
    {},
    { rpc: { startThread: () => ({ threadId: "thr_new" }) } },
  );
  onTestFinished(() => overlay.lifecycle.unmount());
  const open = () =>
    act(async () => {
      const context = { projectId: "p1", navigate: { toCompose: vi.fn() } };
      await app.commands.find(({ id }) => id === "new-thread")!.run(context as never);
    });
  return { overlay, open };
}

function goElsewhere() {
  const { href } = location;
  onTestFinished(() => history.replaceState(null, "", href));
  history.pushState(null, "", "/settings/appearance");
}
type Mounted = Awaited<ReturnType<typeof mount>>;
/** Every way to have moved on from a prompt sent on the New thread page, but typing the next. */
const moves: { name: string; move: (mounted: Mounted) => unknown }[] = [
  { name: "went to another page", move: goElsewhere },
  { name: "left the page and came back", move: ({ slot }) => slot.lifecycle.unmount() },
  {
    name: "switched the project",
    move: () => bbComposer.current!.setSelection!({ projectId: "p2" }),
  },
];
const writesNext = {
  name: "started the next prompt",
  move: ({ editor }: Mounted) => typeKey(editor, "Next prompt"),
};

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
    { name: "opens the first on Enter", keys: {}, move: null, opens: ["thr_1"] },
    { name: "opens none on Shift+Enter", keys: shift, move: null, opens: [] },
    ...[...moves, writesNext].map(({ name, move }) => ({
      name: `opens none for someone who ${name}`,
      keys: {},
      move,
      opens: [],
    })),
  ])("with several models, $name", async ({ keys, move, opens }) => {
    setFanoutTargets(
      pageKey,
      ["opus", "sonnet"].map((model) => ({
        providerId: "claude-code",
        model,
        reasoningLevel: "high",
        label: model,
      })),
    );
    const mounted = await mount(page);
    const { slot, press, startThreads } = mounted;
    let settle!: (result: unknown) => void;
    startThreads.mockReturnValue(new Promise((resolve) => (settle = resolve)));
    await press(keys);
    await waitFor(() => expect(startThreads).toHaveBeenCalledOnce());
    if (move) await act(async () => void (await move(mounted)));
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
    // Shift+Enter and a next prompt keep the models; a prompt that is done with them does not.
    const isKept = keys === shift || move === writesNext.move;
    expect(getFanoutTargets(pageKey)).toHaveLength(isKept ? 2 : 0);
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

  /** Fails the send, and reopens its prompt from the toast. */
  async function reopen(fail: () => Promise<void>, models: number) {
    await mountOverlay();
    await fail();
    const toast = await screen.findByRole("alert");
    expect(toast.textContent).toContain("Could not start thread");
    expect(toast.textContent).toContain(draft.text);
    expect(toast.textContent).toContain("Machine offline");
    fireEvent.click(within(toast).getByRole("button", { name: "Reopen" }));
    expect((await screen.findByLabelText<HTMLTextAreaElement>("Popup prompt")).value).toBe(
      draft.text,
    );
    const reopened = popupDraft.current!;
    expect(reopened.restore).toMatchObject(draft);
    expect(reopened.selection).toMatchObject({ projectId: "p1", model: "opus" });
    expect(getFanoutTargets(reopened.key).map(({ model }) => model)).toEqual(
      models === 2 ? ["opus", "sonnet"] : [],
    );
    expect(screen.queryByRole("button", { name: "Reopen" })).toBeNull();
  }

  it.each(sends)(
    "is offered beside the next prompt, which it leaves alone ($name)",
    async (row) => {
      const mounted = await send(row);
      await act(async () => writesNext.move(mounted));
      await reopen(mounted.fail, row.models);
      expect(mounted.slot.composer.draft).toMatchObject({ text: "Next prompt", attachments: [] });
    },
  );

  it.each(moves.flatMap(({ name, move }) => sends.slice(0, 2).map((row) => ({ name, move, row }))))(
    "is offered to someone who $name, not put in the composer ($row.name)",
    async ({ move, row }) => {
      const mounted = await send(row);
      await act(async () => void (await move(mounted)));
      await reopen(mounted.fail, row.models);
      expect(mounted.slot.composer.draft).toMatchObject({ text: "", attachments: [] });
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

  it("sends on Ctrl+Enter and leaves Ctrl+Tab alone while the / menu is open", async () => {
    commands.search = search("ready");
    const { slot, editor, press, run } = await mount(others["a thread"]!, { text: "" });
    await act(async () => typeKey(editor, "/dep"));
    await waitFor(() => slot.getByTitle("deploy"));
    // True: nothing took the key from the browser.
    expect(fireEvent.keyDown(editor.view.dom, { key: "Tab", ctrlKey: true })).toBe(true);
    await press({ ctrlKey: true });
    expect(slot.composer.draft.text.trim()).toBe("/dep");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("picks from an open @ menu first", async () => {
    const mention = { kind: "path", source: "workspace", entryKind: "file", path: "src/a.ts" };
    mentions.search = {
      status: "ready",
      refreshing: false,
      groups: [
        {
          key: "files",
          label: "Files",
          suggestions: [
            { kind: "path", key: "a", text: "src/a.ts", mention: { ...mention, label: "a.ts" } },
          ],
        },
      ],
      search: vi.fn(),
    } as unknown as ExperimentalComposerMentionSearch;
    const { slot, editor, press } = await mount(popup, { text: "" });
    await act(async () => typeKey(editor, "See @a"));
    await waitFor(() => slot.getByRole("option"));
    await press(keys);
    expect(calls).toEqual([]);
    expect(editor.state.doc.childCount).toBe(1);
    expect(slot.composer.draft.mentions).toMatchObject([{ path: "src/a.ts" }]);
    await press(keys);
    expect(calls).toContain("submit");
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
    await act(async () => typeKey(editor, "Fix it #full"));
    await press(keys);
    expect(calls).toContain("submit");
    expect(slot.composer.draft.text).toBe("Fix it #full");
    expect(slot.composer.selections).toEqual([]);
    // The same word does act once a space ends it.
    await act(async () => typeKey(editor, " "));
    await waitFor(() =>
      expect(slot.composer.selections).toMatchObject([{ permissionMode: "full" }]),
    );
    expect(slot.composer.draft.text).not.toContain("#full");
  });
});

it("says all of why Send is disabled, over as many lines as it takes", async () => {
  const { slot, input, component: Component } = await mount(page);
  const disabledReason = "Pick a project first";
  await act(async () => {
    Object.assign(input.submission, { disabled: true, disabledReason });
    slot.rerender(<Component />);
  });
  const wrapper = slot.container.querySelector("[data-promptbox-submit-tooltip]")!;
  fireEvent.pointerMove(wrapper, { pointerType: "mouse" });
  expect((await screen.findByRole("tooltip")).textContent).toBe(disabledReason);
  expect(screen.queryByText(disabledReason, { selector: ".truncate" })).toBeNull();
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
    // On one line, whatever the window's width.
    expect(screen.getByText(keys, { selector: ".truncate" })).toBeTruthy();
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
  const { open } = await mountOverlay();
  await open();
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

it("gives focus to the thread that Open on a toast shows", async () => {
  const { overlay, open } = await mountOverlay();
  await open();
  const prompt = await screen.findByLabelText<HTMLTextAreaElement>("Popup prompt");
  fireEvent.keyDown(prompt, { key: "Enter", ctrlKey: true });
  const link = await screen.findByRole("button", { name: "Open" });
  expect(prompt.isConnected).toBe(true);
  // bb may draw the thread before the popup is off the screen.
  const { editor, focusEnd } = await mount(others["a thread"]!, { text: "" });
  act(() => prompt.focus());
  act(() => {
    link.click();
    focusEnd();
  });
  expect(overlay.inspection.navigateCalls).toMatchObject([{ threadId: "thr_new" }]);
  expect(prompt.isConnected).toBe(false);
  expect(document.activeElement).toBe(editor.view.dom);
});

it("gives focus to a thread that opens while the popup slides out, and leaves it there", async () => {
  vi.stubGlobal("CSS", { ...window.CSS, supports: () => true });
  const opener = document.body.appendChild(document.createElement("button"));
  onTestFinished(() => opener.remove());
  opener.focus();
  const { open } = await mountOverlay();
  await open();
  const prompt = await screen.findByLabelText("Popup prompt");
  const { editor, focusEnd } = await mount(others["a thread"]!, { text: "" });
  act(() => prompt.focus());
  fireEvent.click(screen.getByLabelText("Close"));
  expect(prompt.isConnected).toBe(true);
  act(focusEnd);
  expect(document.activeElement).toBe(editor.view.dom);
  await waitFor(() => expect(prompt.isConnected).toBe(false));
  expect(document.activeElement).toBe(editor.view.dom);
});
