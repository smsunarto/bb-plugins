// @vitest-environment jsdom
// The `@` and `/` menus in a mounted composer, with BB's mention and command search stubbed.
import { useEffect, useReducer } from "react";
import { act, fireEvent, waitFor } from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { mountUnanswered } from "@bb-plugins/testing/unanswered";
import { useComposer } from "@get-bb/plugin-sdk/app";
import type {
  ComposerAttachment,
  ComposerDraftReplacement,
  ComposerDraftSnapshot,
  ExperimentalComposerCommandSuggestion,
  ExperimentalComposerInput,
  ExperimentalComposerMentionSuggestion,
  ExperimentalComposerRendererApi,
} from "@get-bb/plugin-sdk/app";

interface SearchState<Group> {
  status: "idle" | "loading" | "ready" | "error";
  refreshing: boolean;
  groups: readonly Group[];
  search: () => void;
}

const search = vi.hoisted(() => ({
  mention: null as unknown,
  command: null as unknown,
  /** Draws the composer again with what the searches now say. */
  redraw: () => {},
}));

vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => {
  const sdk = await importOriginal<typeof import("@get-bb/plugin-sdk/app")>();
  return {
    ...sdk,
    experimental_useComposerMentionSearch: () => search.mention,
    experimental_useComposerCommandSearch: () => {
      const [, redraw] = useReducer((count: number) => count + 1, 0);
      search.redraw = redraw;
      return search.command;
    },
  };
});

const antigravityChunk = vi.hoisted(() => ({ loads: 0, arrives: Promise.resolve() }));
vi.mock("../mentions/antigravity-commands", async (original) => {
  antigravityChunk.loads += 1;
  await antigravityChunk.arrives;
  return original();
});

function searchState<Group>(groups: readonly Group[]): SearchState<Group> {
  return { status: "ready", refreshing: false, groups, search: () => {} };
}

const loading = { status: "loading", refreshing: true } as const;
const failed = { status: "error", refreshing: false } as const;

/** The searches answer while the menu is open. */
function answer(next: { mention?: unknown; command?: unknown }) {
  act(() => {
    Object.assign(search, next);
    search.redraw();
  });
}

function pathMention(path: string): ExperimentalComposerMentionSuggestion {
  return {
    kind: "path",
    key: path,
    text: path,
    mention: { kind: "path", source: "workspace", entryKind: "file", path, label: path },
  };
}

function command(
  name: string,
  origin: ExperimentalComposerCommandSuggestion["origin"],
  submitOnSelect = false,
): ExperimentalComposerCommandSuggestion {
  return {
    kind: "command",
    name,
    source: origin === "builtin" ? "command" : "skill",
    origin,
    description: null,
    argumentHint: null,
    submitOnSelect,
  };
}

type Surface = ExperimentalComposerInput["surface"];

/** The registered composer, and what `renderSlot` needs to mount it. */
async function composerSlot(
  surface: Surface,
  providerId?: string,
  items: readonly ComposerAttachment[] = [],
  inlinePrompts: () => unknown = () => ({ names: [] }),
) {
  const run = vi.fn();
  const input: ExperimentalComposerInput = {
    surface,
    autoFocus: false,
    executionControls: null,
    mentionTriggers: ["@"],
    commandTriggers: ["/"],
    resolveMentionLink: () => null,
    mentionMenuPlacement: "bottom",
    attachments: { items },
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
  const options = {
    composer: {
      scope:
        surface === "thread"
          ? { kind: "thread" as const, threadId: "t1", projectId: "p1", environmentId: null }
          : { kind: "new-thread" as const, projectId: "p1" },
      ...(providerId ? { selection: { providerId, model: "test" } } : {}),
      text: "",
    },
    composerRenderer: renderer,
    sdk: { subscribe: () => () => {} },
    rpc: {
      starredModels: () => ({ models: [] }),
      changeStarredModels: () => ({ models: [] }),
      inlinePrompts,
    },
  };
  return { Composer: composer.component, options, run };
}

async function mountComposer(
  surface: Surface = "new-thread",
  providerId?: string,
  items?: readonly ComposerAttachment[],
  inlinePrompts?: () => unknown,
) {
  const { Composer, options, run } = await composerSlot(surface, providerId, items, inlinePrompts);
  let replaceDraft: ((draft: ComposerDraftReplacement) => void) | undefined;
  function ComposerWithHostDraft() {
    const { replace } = useComposer();
    useEffect(() => {
      replaceDraft = replace;
    }, [replace]);
    return <Composer />;
  }
  const slot = renderSlot({ component: ComposerWithHostDraft }, {}, options);
  const element = await waitFor(() => {
    const found = slot.container.querySelector<HTMLElement>('[contenteditable="true"]');
    if (!found) throw new Error("editor not mounted");
    return found;
  });
  // Tiptap keeps its editor on the view's DOM node.
  const editor = (element as HTMLElement & { editor: Editor }).editor;
  const type = (text: string) => act(() => void editor.commands.insertContent(text));
  const moveCaret = (offset: number) =>
    act(() => void editor.commands.setTextSelection(offset + 1));
  const deleteBack = () =>
    act(() => {
      const { from } = editor.state.selection;
      editor.commands.deleteRange({ from: from - 1, to: from });
    });
  return { slot, run, type, moveCaret, deleteBack, element, replaceDraft, options };
}

beforeEach(() => {
  search.mention = searchState([]);
  search.command = searchState([]);
});

// These come first: once Antigravity's code has loaded, it stays loaded.
describe("the code behind Antigravity's / menu", () => {
  const menuOf = (slot: { container: Element }) =>
    slot.container.querySelector("[data-t3-typeahead-list]")!;

  it("is not loaded for another provider", async () => {
    search.command = searchState([
      { key: "skill", label: "Skills", suggestions: [command("example", "user")] },
    ]);
    const { slot, type } = await mountComposer("thread", "codex");
    type("/");
    await waitFor(() => slot.getByTitle("example"));
    expect(antigravityChunk.loads).toBe(0);
    slot.lifecycle.unmount();
  });

  it("still shimmers after it failed while the machine has not answered", async () => {
    const { loads } = antigravityChunk;
    let fail!: (error: Error) => void;
    antigravityChunk.arrives = new Promise((_resolve, reject) => (fail = reject));
    search.command = { ...searchState([]), status: "loading" };
    const { slot, type } = await mountComposer("thread", "acp-antigravity");
    type("/");
    await waitFor(() => expect(menuOf(slot).querySelector(".animate-pulse")).not.toBeNull());
    await waitFor(() => expect(antigravityChunk.loads).toBe(loads + 1));
    await act(async () => fail(new Error("offline")));
    expect(menuOf(slot).querySelector(".animate-pulse")).not.toBeNull();
    expect(slot.queryByText("Failed to load commands")).toBeNull();
    answer({ command: searchState([]) });
    await waitFor(() => expect(menuOf(slot).textContent).toContain("Failed to load commands"));
    slot.lifecycle.unmount();
  });

  it("shimmers until it is there, says when it failed, and loads again on Retry", async () => {
    const { loads } = antigravityChunk;
    let fail!: (error: Error) => void;
    antigravityChunk.arrives = new Promise((_resolve, reject) => (fail = reject));
    const { slot, type } = await mountComposer("thread", "acp-antigravity");
    type("/");
    await waitFor(() => expect(menuOf(slot).querySelector(".animate-pulse")).not.toBeNull());
    expect(slot.queryAllByRole("option")).toHaveLength(0);

    await act(async () => fail(new Error("offline")));
    await waitFor(() => expect(menuOf(slot).textContent).toContain("Failed to load commands"));
    expect(menuOf(slot).querySelector(".animate-pulse")).toBeNull();

    let arrive!: () => void;
    antigravityChunk.arrives = new Promise((resolve) => (arrive = resolve));
    act(() => slot.getByRole("button", { name: "Retry" }).click());
    await waitFor(() => expect(menuOf(slot).querySelector(".animate-pulse")).not.toBeNull());
    expect(slot.queryByText("Failed to load commands")).toBeNull();

    await act(async () => arrive());
    await waitFor(() => slot.getByText("goal"));
    expect(menuOf(slot).querySelector(".animate-pulse")).toBeNull();
    expect(antigravityChunk.loads).toBe(loads + 2);
    slot.lifecycle.unmount();
  });
});

describe("@ mention menu", () => {
  it("leaves Escape to the IME while composing and dismisses the menu afterwards", async () => {
    const { slot, type, element } = await mountComposer();
    try {
      type("@file");
      await waitFor(() => expect(slot.queryByText("No matching mentions")).not.toBeNull());
      const event = new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        key: "Escape",
        isComposing: true,
        keyCode: 229,
      });
      fireEvent(element, event);
      expect(event.defaultPrevented).toBe(false);
      expect(slot.queryByText("No matching mentions")).not.toBeNull();
      expect(element.textContent).toBe("@file");
      fireEvent.keyDown(element, { key: "Escape" });
      await waitFor(() => expect(slot.queryByText("No matching mentions")).toBeNull());
      expect(element.textContent).toBe("@file");
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it.each(["window", "keyboard"])(
    "positions New thread suggestions before and after a %s resize",
    async (source) => {
      const viewport = Object.assign(new EventTarget(), {
        height: window.innerHeight,
        offsetTop: 0,
      });
      vi.stubGlobal("visualViewport", viewport);
      const deliveries = new Map<Element, () => void>();
      vi.stubGlobal(
        "ResizeObserver",
        class extends ResizeObserver {
          constructor(private readonly deliver: ResizeObserverCallback) {
            super(deliver);
          }
          override observe(target: Element) {
            deliveries.set(target, () => this.deliver([{ target } as ResizeObserverEntry], this));
          }
        },
      );
      search.mention = searchState([]);
      search.command = searchState([]);
      const { slot, type, element } = await mountComposer();
      const show = vi.fn();
      const hide = vi.fn();
      // jsdom has no top layer or layout.
      const prototype = HTMLDivElement.prototype;
      Object.assign(prototype, { showPopover: show, hidePopover: hide });
      try {
        slot.container.setAttribute("data-t3-new-thread", "");
        const form = element.closest("form")!;
        const rect = vi.spyOn(form, "getBoundingClientRect");
        rect.mockReturnValue(new DOMRect(40, 20, 480, 100));
        type("@nothing");
        await waitFor(() => expect(show).toHaveBeenCalledOnce());
        const menu = slot.container.querySelector<HTMLElement>("[data-promptbox-typeahead-menu]")!;
        expect(menu.popover).toBe("manual");
        act(() => deliveries.get(slot.container)!());
        expect(menu.style.top).toBe("128px");
        expect(menu.style.width).toBe("480px");
        const popup = vi.spyOn(slot.container, "getBoundingClientRect");
        const moveSheet = (height: number) => {
          popup.mockReturnValue(new DOMRect(28, height - 170, 504, 170));
          rect.mockReturnValue(new DOMRect(40, height - 120, 480, 100));
        };
        if (source === "window") {
          moveSheet(window.innerHeight);
          fireEvent.resize(window);
          expect(menu.style.bottom).toBe("128px");
          expect(menu.style.top).toBe("auto");
        } else {
          // The drawer applies the inset in a frame, without resizing the form.
          viewport.height -= 300;
          window.requestAnimationFrame(() => moveSheet(viewport.height));
          viewport.dispatchEvent(new Event("resize"));
          await waitFor(() => expect(menu.style.bottom).toBe("428px"));
          viewport.height += 300;
          window.requestAnimationFrame(() => moveSheet(viewport.height));
          viewport.dispatchEvent(new Event("scroll"));
          await waitFor(() => expect(menu.style.bottom).toBe("128px"));
        }
        fireEvent.keyDown(element, { key: "Escape" });
        await waitFor(() => expect(hide).toHaveBeenCalledOnce());
      } finally {
        slot.lifecycle.unmount();
        vi.unstubAllGlobals();
        Reflect.deleteProperty(prototype, "showPopover");
        Reflect.deleteProperty(prototype, "hidePopover");
      }
    },
  );

  it("keeps a single-word query that matches nothing open", async () => {
    search.mention = searchState([]);
    search.command = searchState([]);
    const { slot, type } = await mountComposer();
    try {
      type("@nothing");
      await waitFor(() => expect(slot.queryByText("No matching mentions")).not.toBeNull());
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("closes a multiword query once the search settles with no matches, and stays closed while typing on", async () => {
    search.mention = searchState([]);
    search.command = searchState([]);
    const { slot, type } = await mountComposer();
    try {
      type("@see you");
      await waitFor(() => expect(slot.queryByText("No matching mentions")).toBeNull());
      type(" later");
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(slot.queryByText("No matching mentions")).toBeNull();
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("reopens a closed multiword query once a shorter query matches", async () => {
    search.mention = searchState([]);
    search.command = searchState([]);
    const { slot, type, deleteBack } = await mountComposer();
    try {
      type("@src index");
      await waitFor(() => expect(slot.queryByText("No matching mentions")).toBeNull());
      // Still nothing to show: the reopened menu waits for a match instead of an empty list.
      deleteBack();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(slot.queryByText("No matching mentions")).toBeNull();
      search.mention = searchState([
        { key: "workspace", label: "Workspace", suggestions: [pathMention("src/index.ts")] },
      ]);
      deleteBack();
      await waitFor(() => expect(slot.queryByText("src/index.ts")).not.toBeNull());
    } finally {
      slot.lifecycle.unmount();
    }
  });
  it.each(["before", "after"])(
    "offers another file when typing %s the mention focus frame",
    async (timing) => {
      search.mention = searchState([
        {
          key: "workspace",
          label: "Workspace",
          suggestions: [pathMention("App.tsx"), pathMention("Login.tsx")],
        },
      ]);
      const { slot, type, moveCaret } = await mountComposer();
      try {
        type("Compare before merging");
        moveCaret(7);
        type(" @app");
        const suggestion = await waitFor(() => slot.getByText("App.tsx"));
        const frames: FrameRequestCallback[] = [];
        const raf = vi
          .spyOn(globalThis, "requestAnimationFrame")
          .mockImplementation((fn) => frames.push(fn));
        const finishFrame = () => {
          raf.mockRestore();
          act(() => {
            for (const fn of frames) fn(performance.now());
          });
        };
        try {
          fireEvent.mouseDown(suggestion);
          expect(frames.length).toBeGreaterThan(0);
          expect(slot.queryByRole("listbox")).toBeNull();
          if (timing === "after") finishFrame();
          type(" and @log");
          if (timing === "before") {
            expect(slot.getByText("Login.tsx")).toBeTruthy();
            finishFrame();
          }
        } finally {
          raf.mockRestore();
        }
        fireEvent.mouseDown(await waitFor(() => slot.getByText("Login.tsx")));
        await waitFor(() =>
          expect(slot.composer.draft.text).toBe("Compare @App.tsx and @Login.tsx before merging"),
        );
        expect(slot.composer.draft.mentions).toHaveLength(2);
      } finally {
        slot.lifecycle.unmount();
      }
    },
  );
  it("points the editor at the highlighted row while results show", async () => {
    search.mention = searchState([
      {
        key: "workspace",
        label: "Workspace",
        suggestions: [pathMention("a.ts"), pathMention("b.ts")],
      },
    ]);
    search.command = searchState([]);
    const { slot, type, element } = await mountComposer();
    try {
      type("@a");
      const listbox = await waitFor(() => slot.getByRole("listbox", { name: "Mentions" }));
      expect(element.getAttribute("aria-autocomplete")).toBe("list");
      expect(element.getAttribute("aria-controls")).toBe(listbox.id);
      const options = slot.getAllByRole("option");
      expect(element.getAttribute("aria-activedescendant")).toBe(options[0]!.id);
      expect(slot.getByText("2 mentions").getAttribute("aria-live")).toBe("polite");
      fireEvent.keyDown(element, { key: "ArrowDown" });
      await waitFor(() =>
        expect(element.getAttribute("aria-activedescendant")).toBe(options[1]!.id),
      );
      fireEvent.keyDown(element, { key: "Escape" });
      await waitFor(() => expect(element.hasAttribute("aria-activedescendant")).toBe(false));
      expect(element.hasAttribute("aria-controls")).toBe(false);
    } finally {
      slot.lifecycle.unmount();
    }
  });
});

describe("/ command menu", () => {
  it.each(["click", "Enter"])(
    "submits mid-draft handoff as a leading built-in command via %s",
    async (action) => {
      search.mention = searchState([]);
      search.command = searchState([
        { key: "commands", label: "Commands", suggestions: [command("handoff", "builtin", true)] },
      ]);
      const { slot, run, type, element } = await mountComposer("thread");
      const submitted: ComposerDraftSnapshot[] = [];
      run.mockImplementation(() => {
        submitted.push(slot.composer.draft);
      });
      try {
        type(action === "click" ? "Review fixture /hand" : "Review fixture /handoff");
        const row = await waitFor(() => slot.getByTitle("handoff"));
        if (action === "click") {
          fireEvent.mouseDown(row);
        } else {
          fireEvent.keyDown(element, { key: "Enter" });
        }
        await waitFor(() => expect(run).toHaveBeenCalledOnce());
        expect(submitted).toMatchObject([
          {
            text: expect.stringMatching(/^\/handoff Review fixture\s*$/),
            mentions: [
              {
                kind: "command",
                trigger: "/",
                origin: "builtin",
                source: "command",
                name: "handoff",
                from: 0,
                to: 8,
              },
            ],
          },
        ]);
      } finally {
        slot.lifecycle.unmount();
      }
    },
  );

  it("sends plain text ending in /handoff after the menu is dismissed", async () => {
    search.mention = searchState([]);
    search.command = searchState([
      { key: "commands", label: "Commands", suggestions: [command("handoff", "builtin", true)] },
    ]);
    const { slot, run, type, element } = await mountComposer("thread");
    const text = "List the flags for /handoff";
    run.mockImplementation(() => slot.composer.draft);
    try {
      type(text);
      await waitFor(() => slot.getByTitle("handoff"));
      fireEvent.keyDown(element, { key: "Escape" });
      fireEvent.click(slot.getByRole("button", { name: "Submit (Enter)" }));
      expect(run).toHaveBeenCalledOnce();
      expect(run).toHaveReturnedWith(expect.objectContaining({ text, mentions: [] }));
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("submits a plain leading /handoff and its follow-up with the menu closed", async () => {
    search.mention = searchState([]);
    search.command = searchState([]);
    const { slot, run, type } = await mountComposer("thread");
    const text = "/handoff Keep this follow-up";
    run.mockImplementation(() => slot.composer.draft);
    try {
      type(text);
      expect(slot.composer.draft).toMatchObject({ text, mentions: [] });
      expect(slot.queryByTitle("handoff")).toBeNull();
      fireEvent.click(slot.getByRole("button", { name: "Submit (Enter)" }));
      expect(run).toHaveBeenCalledOnce();
      expect(run).toHaveReturnedWith(
        expect.objectContaining({
          text,
          mentions: [
            expect.objectContaining({
              kind: "command",
              trigger: "/",
              origin: "builtin",
              source: "command",
              name: "handoff",
              from: 0,
              to: 8,
            }),
          ],
        }),
      );
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it.each([0, 2, 4, 13])("keeps handoff indentation at offset %i", async (offset) => {
    search.mention = searchState([]);
    search.command = searchState([
      { key: "commands", label: "Commands", suggestions: [command("handoff", "builtin", true)] },
    ]);
    const { slot, run, type, moveCaret, replaceDraft } = await mountComposer("thread");
    const followUp = "    print(1) ";
    const prefix = "Continue from @thread:t1";
    if (!replaceDraft) throw new Error("Composer draft handle was not mounted");
    run.mockImplementation(() => {
      const { text, mentions } = slot.composer.draft;
      const [picked] = mentions;
      if (picked?.kind !== "command" || text.slice(0, picked.from).trim() !== "") return;
      // BB 0.50.1 trims the text after the command before seeding the handoff.
      replaceDraft({
        text: prefix + "\n\n" + text.slice(picked.to).trimStart(),
        mentions: [
          {
            kind: "thread",
            threadId: "t1",
            label: "Source",
            from: "Continue from ".length,
            to: prefix.length,
          },
        ],
      });
    });
    try {
      type(followUp);
      moveCaret(offset);
      type("/hand");
      fireEvent.mouseDown(await waitFor(() => slot.getByTitle("handoff")));
      await waitFor(() => expect(run).toHaveBeenCalledOnce());
      expect(slot.composer.draft.text).toBe(prefix + "\n\n" + followUp);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it.each([
    // BB's flag decides, not the name or origin.
    { origin: "builtin" as const, name: "compact", submitOnSelect: true, sends: true },
    { origin: "builtin" as const, name: "compact", submitOnSelect: false, sends: false },
    { origin: "user" as const, name: "review", submitOnSelect: true, sends: true },
  ])(
    "a click on a $origin /$name command (submitOnSelect $submitOnSelect) sends it: $sends",
    async ({ origin, name, submitOnSelect, sends }) => {
      search.mention = searchState([]);
      search.command = searchState([
        {
          key: "commands",
          label: "Commands",
          suggestions: [command(name, origin, submitOnSelect)],
        },
      ]);
      const { slot, run, type } = await mountComposer();
      try {
        type(`/${name.slice(0, 3)}`);
        const row = await waitFor(() => slot.getByTitle(name));
        fireEvent.mouseDown(row);
        if (sends) {
          await waitFor(() => expect(run).toHaveBeenCalledOnce());
        } else {
          await new Promise((resolve) => setTimeout(resolve, 20));
          expect(run).not.toHaveBeenCalled();
        }
      } finally {
        slot.lifecycle.unmount();
      }
    },
  );

  it("picking builtin /goal from the menu via click inserts /goal and keeps focus without sending", async () => {
    search.mention = searchState([]);
    search.command = searchState([
      { key: "commands", label: "Commands", suggestions: [command("goal", "builtin")] },
    ]);
    const { slot, run, type, element } = await mountComposer("thread");
    try {
      element.focus();
      type("/goal");
      const row = await waitFor(() => slot.getByTitle("goal"));
      fireEvent.mouseDown(row);
      fireEvent.mouseUp(row);
      fireEvent.click(row);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(run).not.toHaveBeenCalled();
      expect(slot.composer.draft).toMatchObject({
        text: "/goal ",
        mentions: [
          expect.objectContaining({
            kind: "command",
            trigger: "/",
            name: "goal",
            source: "command",
            origin: "builtin",
            from: 0,
            to: 5,
          }),
        ],
      });
      expect(document.activeElement).toBe(element);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("pressing Enter on builtin /goal inserts /goal without sending", async () => {
    search.mention = searchState([]);
    search.command = searchState([
      { key: "commands", label: "Commands", suggestions: [command("goal", "builtin")] },
    ]);
    const { slot, run, type, element } = await mountComposer("thread");
    try {
      type("/goal");
      await waitFor(() => slot.getByTitle("goal"));
      fireEvent.keyDown(element, { key: "Enter" });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(run).not.toHaveBeenCalled();
      expect(slot.composer.draft.text).toBe("/goal ");
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("pressing Tab on builtin /goal still inserts /goal without sending", async () => {
    search.mention = searchState([]);
    search.command = searchState([
      { key: "commands", label: "Commands", suggestions: [command("goal", "builtin")] },
    ]);
    const { slot, run, type, element } = await mountComposer("thread");
    try {
      type("/goal");
      await waitFor(() => slot.getByTitle("goal"));
      fireEvent.keyDown(element, { key: "Tab" });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(run).not.toHaveBeenCalled();
      expect(slot.composer.draft.text).toBe("/goal ");
    } finally {
      slot.lifecycle.unmount();
    }
  });
});

describe("Antigravity slash commands", () => {
  const skills = { key: "skill", label: "Skills", suggestions: [command("example", "user")] };
  const builtins = {
    key: "agent-command",
    label: "Commands",
    suggestions: [command("handoff", "builtin", true), command("compact", "builtin", true)],
  };
  it.each(["claude-code", "acp-omp", "acp-antigravity"])(
    "orders Commands first and supplies the fallback only for Antigravity (%s)",
    async (provider) => {
      search.mention = searchState([]);
      search.command = searchState([skills, builtins]);
      const { slot, type } = await mountComposer("thread", provider);
      try {
        type("/");
        await waitFor(() => slot.getByTitle("example"));
        const names = slot.getAllByRole("option").map((option) => option.textContent);
        if (provider === "acp-antigravity") {
          expect(names[0]).toMatch(/^goal/);
          expect(names.some((name) => name?.startsWith("swarm"))).toBe(true);
          expect(names.filter((name) => name === "compact")).toHaveLength(1);
          expect(names).toHaveLength(16);
        } else expect(names).toEqual(["example", "handoff", "compact"]);
      } finally {
        slot.lifecycle.unmount();
      }
    },
  );
  it("leaves compact hidden when bb excludes it on a new thread", async () => {
    search.mention = searchState([]);
    search.command = searchState([]);
    const { slot, type } = await mountComposer("new-thread", "acp-antigravity");
    try {
      type("/");
      await waitFor(() => slot.getByText("goal"));
      expect(slot.queryByText("compact")).toBeNull();
      type("compact");
      await waitFor(() => expect(slot.queryByRole("listbox")).toBeNull());
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it.each([
    ["sw", "swift", "swarm", "swarm"],
    ["go", "google", "goal", "goal"],
    ["go", "go", "goal", "go"],
    ["run", "team:run", "run-workflow", "team:run"],
  ])(
    "ranks /%s with only skill %s and fallback %s, selecting %s",
    async (query, skill, fallback, selected) => {
      search.mention = searchState([]);
      search.command = searchState([{ ...skills, suggestions: [command(skill, "user")] }]);
      const { slot, type, element } = await mountComposer("new-thread", "acp-antigravity");
      try {
        type("/" + query);
        await waitFor(() => slot.getByText(fallback));
        expect(slot.getByText(skill)).toBeTruthy();
        fireEvent.keyDown(element, { key: "Enter" });
        await waitFor(() => expect(slot.composer.draft.text).toBe("/" + selected + " "));
      } finally {
        slot.lifecycle.unmount();
      }
    },
  );

  it.each(["fallback", "session"])(
    "selects the exact unqualified skill before a %s command prefix",
    async (source) => {
      search.mention = searchState([]);
      const skill = { ...skills, suggestions: [command("team:run", "project")] };
      search.command = searchState([
        skill,
        source === "session"
          ? { ...builtins, suggestions: [command("run-workflow", "builtin")] }
          : builtins,
      ]);
      const { slot, type, element } = await mountComposer("thread", "acp-antigravity");
      try {
        type("/run");
        await waitFor(() => slot.getByText("run-workflow"));
        expect(slot.getAllByRole("option")[0]?.textContent).toContain("team:run");
        fireEvent.keyDown(element, { key: "Enter" });
        await waitFor(() => expect(slot.composer.draft.text).toBe("/team:run "));
      } finally {
        slot.lifecycle.unmount();
      }
    },
  );

  it("replaces the entire fallback with the session list even on a filtered query", async () => {
    search.mention = searchState([]);
    const lookup = vi.fn();
    search.command = { ...searchState([skills, builtins]), search: lookup };
    const { slot, type, deleteBack } = await mountComposer("thread", "acp-antigravity");
    try {
      type("/sw");
      await waitFor(() => slot.getByText("swarm"));
      expect(lookup).toHaveBeenLastCalledWith({ text: "", trigger: "/" });
      search.command = {
        ...searchState([skills, { ...builtins, suggestions: [command("live-only", "builtin")] }]),
        search: lookup,
      };
      type("a");
      await waitFor(() => expect(slot.queryByText("swarm")).toBeNull());
      expect(lookup).toHaveBeenLastCalledWith({ text: "", trigger: "/" });
      deleteBack();
      deleteBack();
      deleteBack();
      await waitFor(() => slot.getByTitle("live-only"));
      expect(slot.getAllByRole("option")[0]?.textContent).toContain("live-only");
      expect(slot.queryByText("goal")).toBeNull();
    } finally {
      slot.lifecycle.unmount();
    }
  });
  it.each([
    ["go", "goal"],
    ["sw", "swarm"],
  ])("inserts /%s as an editable command", async (prefix, name) => {
    search.mention = searchState([]);
    search.command = searchState([]);
    const { slot, type, element, run } = await mountComposer("thread", "acp-antigravity");
    try {
      type("/" + prefix);
      await waitFor(() => slot.getByText(name));
      fireEvent.keyDown(element, { key: "Enter" });
      await waitFor(() => expect(slot.composer.draft.text).toBe("/" + name + " "));
      expect(run).not.toHaveBeenCalled();
    } finally {
      slot.lifecycle.unmount();
    }
  });
});

describe("while a menu's search has not answered", () => {
  const builtins = (...names: string[]) => ({
    key: "agent-command",
    label: "Commands",
    suggestions: names.map((name) => command(name, "builtin")),
  });
  const skills = (...names: string[]) => ({
    key: "skill",
    label: "Skills",
    suggestions: names.map((name) => command(name, "user")),
  });
  const files = (...paths: string[]) => ({
    key: "workspace",
    label: "Folder",
    suggestions: paths.map(pathMention),
  });
  const rows = (slot: { queryAllByRole(role: string): HTMLElement[] }) =>
    slot.queryAllByRole("option").map((row) => row.querySelector(".truncate")?.textContent);
  const highlighted = (slot: { queryAllByRole(role: string): HTMLElement[] }) =>
    slot
      .queryAllByRole("option")
      .filter((row) => row.getAttribute("aria-selected") === "true")
      .map((row) => row.querySelector(".truncate")?.textContent);

  it("claims nothing in the / menu before the commands arrive", async () => {
    search.command = { ...searchState([]), ...loading };
    const { Composer, options } = await composerSlot("thread", "acp-antigravity");
    function ComposerWithSlash() {
      useEffect(() => {
        void waitFor(() => {
          const element = document.querySelector<HTMLElement & { editor: Editor }>(".ProseMirror")!;
          element.editor.commands.insertContent("/");
        });
      }, []);
      return <Composer />;
    }
    const until = "[data-t3-typeahead-list]";
    const slot = await mountUnanswered(
      renderSlot,
      { component: ComposerWithSlash },
      {},
      { ...options, until },
    );
    expect(slot.container.querySelector(`${until} .animate-pulse`)).not.toBeNull();
    slot.lifecycle.unmount();
  });

  it.each(["/", "/go"])(
    "shimmers for Antigravity instead of guessing its commands (%s)",
    async (text) => {
      search.command = { ...searchState([]), ...loading };
      const { slot, type } = await mountComposer("thread", "acp-antigravity");
      type(text);
      const menu = await waitFor(() => slot.container.querySelector("[data-t3-typeahead-list]")!);
      await waitFor(() => expect(menu.querySelector(".animate-pulse")).not.toBeNull());
      expect(rows(slot)).toEqual([]);

      answer({ command: searchState([]) });
      expect(rows(slot)).toContain("goal");
      expect(menu.querySelector(".animate-pulse")).toBeNull();
      slot.lifecycle.unmount();
    },
  );

  it("says the commands could not be read, and keeps Antigravity's own list", async () => {
    search.command = { ...searchState([]), ...failed };
    const { slot, type } = await mountComposer("thread", "acp-antigravity");
    type("/");
    await waitFor(() => slot.getByText("Failed to load commands"));
    expect(rows(slot)).toContain("goal");
    slot.lifecycle.unmount();
  });

  it("keeps bb's own commands usable, and still, while the rest load", async () => {
    search.command = { ...searchState([builtins("handoff", "compact")]), refreshing: true };
    const { slot, type, element } = await mountComposer("thread", "codex");
    type("/");
    await waitFor(() => expect(rows(slot)).toEqual(["handoff", "compact"]));
    expect(slot.container.querySelector("[data-t3-typeahead-list] .animate-pulse")).not.toBeNull();
    fireEvent.keyDown(element, { key: "ArrowDown" });
    expect(highlighted(slot)).toEqual(["compact"]);

    answer({ command: searchState([skills("alpha"), builtins("goal", "handoff", "compact")]) });
    expect(rows(slot)).toEqual(["handoff", "compact", "goal", "alpha"]);
    expect(highlighted(slot)).toEqual(["compact"]);
    expect(slot.container.querySelector("[data-t3-typeahead-list] .animate-pulse")).toBeNull();
    slot.lifecycle.unmount();
  });

  it("does not shimmer again when a later refresh matches only bb's own commands", async () => {
    search.command = searchState([skills("alpha"), builtins("compact")]);
    const { slot, type } = await mountComposer("thread", "codex");
    type("/");
    await waitFor(() => expect(rows(slot)).toEqual(["alpha", "compact"]));
    answer({ command: { ...searchState([builtins("compact")]), refreshing: true } });
    type("comp");
    await waitFor(() => expect(rows(slot)).toEqual(["compact"]));
    expect(slot.container.querySelector("[data-t3-typeahead-list] .animate-pulse")).toBeNull();
    slot.lifecycle.unmount();
  });

  it("does not send a command that is still loading", async () => {
    search.command = { ...searchState([]), ...loading };
    const { slot, type, element, run } = await mountComposer("thread", "codex");
    type("/deploy");
    await waitFor(() =>
      expect(slot.container.querySelector("[data-t3-typeahead-list]")).not.toBeNull(),
    );
    fireEvent.keyDown(element, { key: "Enter" });
    expect(run).not.toHaveBeenCalled();

    answer({ command: searchState([]) });
    fireEvent.keyDown(element, { key: "Enter" });
    expect(run).toHaveBeenCalledOnce();
    slot.lifecycle.unmount();
  });

  it("takes the highlight off a row that leaves, and picks nothing then", async () => {
    search.mention = searchState([files("a.ts", "b.ts", "c.ts")]);
    const { slot, type, element } = await mountComposer();
    type("@s");
    await waitFor(() => expect(rows(slot)).toHaveLength(3));
    fireEvent.keyDown(element, { key: "ArrowDown" });

    answer({ mention: searchState([files("new.ts", "c.ts", "b.ts")]) });
    expect(highlighted(slot)).toEqual(["b.ts"]);
    answer({ mention: searchState([files("new.ts", "c.ts")]) });
    expect(highlighted(slot)).toEqual([]);
    expect(element.hasAttribute("aria-activedescendant")).toBe(false);
    fireEvent.keyDown(element, { key: "Enter" });
    expect(slot.composer.draft.text).toBe("@s");
    fireEvent.keyDown(element, { key: "ArrowDown" });
    expect(highlighted(slot)).toEqual(["new.ts"]);
    slot.lifecycle.unmount();
  });

  it("shimmers below a matching attachment, then says the rest failed, then retries", async () => {
    const lookup = vi.fn();
    search.mention = { ...searchState([]), ...loading, search: lookup };
    const file = (name: string): ComposerAttachment => ({
      type: "localFile",
      path: `/a/${name}`,
      name,
      sizeBytes: 1,
    });
    const attached = [file("shot.txt"), file("short.txt")];
    const { slot, type, element } = await mountComposer("new-thread", undefined, attached);
    type("@sho");
    await waitFor(() => expect(rows(slot)).toEqual(["shot.txt", "short.txt"]));
    const list = slot.container.querySelector("[data-t3-typeahead-list]")!;
    expect(list.querySelector(".animate-pulse")).not.toBeNull();
    fireEvent.keyDown(element, { key: "ArrowDown" });

    answer({ mention: { ...searchState([]), ...failed, search: lookup } });
    expect(list.querySelector(".animate-pulse")).toBeNull();
    slot.getByText("Failed to load suggestions");
    lookup.mockClear();
    lookup.mockImplementation((query: unknown) => {
      if (query) answer({ mention: { ...searchState([]), ...loading, search: lookup } });
    });
    act(() => slot.getByRole("button", { name: "Retry" }).click());
    // bb reads again only once the search has been off for a render.
    expect(lookup.mock.calls.map(([query]) => query && query.text)).toEqual([null, "sho"]);
    await waitFor(() => expect(slot.queryByText("Failed to load suggestions")).toBeNull());
    expect(list.querySelector(".animate-pulse")).not.toBeNull();
    expect(rows(slot)).toEqual(["shot.txt", "short.txt"]);
    expect(highlighted(slot)).toEqual(["short.txt"]);
    slot.lifecycle.unmount();
  });

  describe("before it is known which skills are inline prompts", () => {
    /** Reads that end when the test says so. */
    function heldRead() {
      const waiting: ((names: Promise<unknown>) => void)[] = [];
      const read = vi.fn(() => new Promise((resolve) => waiting.push(resolve)));
      const end = (names: () => Promise<unknown>) =>
        act(async () => {
          for (const resolve of waiting.splice(0)) resolve(names());
          await new Promise((resolve) => setTimeout(resolve, 20));
        });
      return { read, end };
    }
    const listOf = (slot: { container: Element }) =>
      slot.container.querySelector("[data-t3-typeahead-list]")!;
    const isShimmering = (slot: { container: Element }) =>
      listOf(slot).querySelector(".animate-pulse") !== null;
    const pill = (slot: { container: Element }) =>
      slot.container
        .querySelector("[data-test-prompt-mention]")
        ?.getAttribute("data-test-prompt-mention");
    async function openMenu(read: () => unknown, text = "/") {
      const project = { ...skills(), key: "project", suggestions: [command("deploy", "project")] };
      search.command = searchState([builtins("compact"), project, skills("review")]);
      const mounted = await mountComposer("thread", "codex", [], read);
      act(() => mounted.element.focus());
      mounted.type(text);
      return mounted;
    }

    it("keeps your own skills loading, and the other rows usable", async () => {
      const { read, end } = heldRead();
      const { slot, element } = await openMenu(read);
      await waitFor(() => expect(rows(slot)).toEqual(["compact", "deploy"]));
      expect(isShimmering(slot)).toBe(true);

      await end(async () => ({ names: ["review"] }));
      expect(rows(slot)).toEqual(["compact", "deploy", "review"]);
      expect(highlighted(slot)).toEqual(["compact"]);
      expect(isShimmering(slot)).toBe(false);
      fireEvent.keyDown(element, { key: "ArrowUp" });
      fireEvent.keyDown(element, { key: "Enter" });
      expect(pill(slot)).toContain('"provider":"inline-prompts"');
      expect(slot.composer.draft.text).toBe("@review ");
      slot.lifecycle.unmount();
    });

    it("does not shimmer when no skill of yours matches", async () => {
      const { read } = heldRead();
      search.command = searchState([builtins("compact")]);
      const { slot, type } = await mountComposer("thread", "codex", [], read);
      type("/comp");
      await waitFor(() => expect(rows(slot)).toEqual(["compact"]));
      expect(isShimmering(slot)).toBe(false);
      slot.lifecycle.unmount();
    });

    it("sends a command typed in full, and never changes it later", async () => {
      const { read, end } = heldRead();
      search.command = searchState([skills("review")]);
      const { slot, run, type, options } = await mountComposer("thread", "codex", [], read);
      type("/review");
      await waitFor(() => expect(isShimmering(slot)).toBe(true));
      fireEvent.submit(slot.container.querySelector("form")!);
      expect(run).toHaveBeenCalledOnce();
      await end(async () => ({ names: ["review"] }));
      expect(slot.composer.draft.text).toBe("/review");
      expect(options.composerRenderer.showError).not.toHaveBeenCalled();
      slot.lifecycle.unmount();
    });

    it("still shimmers after they failed while the search has not answered", async () => {
      search.command = { ...searchState([skills("review")]), status: "loading" };
      const { read, end } = heldRead();
      const { slot, type } = await mountComposer("thread", "codex", [], read);
      type("/");
      await waitFor(() => expect(isShimmering(slot)).toBe(true));
      await end(() => Promise.reject(new Error("offline")));
      expect(isShimmering(slot)).toBe(true);
      expect(slot.queryByText("Failed to load commands")).toBeNull();
      answer({ command: searchState([skills("review")]) });
      await waitFor(() => expect(listOf(slot).textContent).toContain("Failed to load commands"));
      slot.lifecycle.unmount();
    });

    describe.each(["loading", "failed"])("on Antigravity, %s", (state) => {
      const read = () =>
        state === "failed" ? Promise.reject(new Error("offline")) : new Promise(() => {});
      async function openAntigravity(text: string) {
        search.command = searchState([builtins("live-only", "compact"), skills("review")]);
        const mounted = await mountComposer("thread", "acp-antigravity", [], read);
        act(() => mounted.element.focus());
        mounted.type(text);
        return mounted;
      }

      it("sends a path that no command matches", async () => {
        const { slot, element, run } = await openAntigravity("/etc");
        await waitFor(() => expect(listOf(slot)).toBeNull());
        fireEvent.keyDown(element, { key: "Enter" });
        expect(run).toHaveBeenCalledOnce();
        slot.lifecycle.unmount();
      });

      it("shows a command as all there is when none of your skills matches", async () => {
        const { slot } = await openAntigravity("/compact");
        await waitFor(() => expect(rows(slot)).toEqual(["compact"]));
        expect(isShimmering(slot)).toBe(false);
        expect(slot.queryByText("Failed to load commands")).toBeNull();
        slot.lifecycle.unmount();
      });

      it("holds back a skill of yours that matches", async () => {
        const { slot } = await openAntigravity("/rev");
        await waitFor(() => {
          const isFailed = listOf(slot).textContent!.includes("Failed to load commands");
          expect([isShimmering(slot), isFailed]).toEqual([state === "loading", state === "failed"]);
        });
        expect(rows(slot)).toEqual([]);
        slot.lifecycle.unmount();
      });
    });

    it("says when they could not be read, and Retry reads them again", async () => {
      let isUp = false;
      const { read, end } = heldRead();
      const { slot } = await openMenu(() => (isUp ? read() : Promise.reject(new Error("offline"))));
      await waitFor(() => slot.getByText("Failed to load commands"));
      expect(rows(slot)).toEqual(["compact", "deploy"]);
      isUp = true;
      act(() => slot.getByRole("button", { name: "Retry" }).click());
      await waitFor(() => expect(read).toHaveBeenCalledOnce());
      expect(slot.queryByText("Failed to load commands")).toBeNull();
      expect(isShimmering(slot)).toBe(true);
      await end(async () => ({ names: [] }));
      expect(rows(slot)).toEqual(["compact", "deploy", "review"]);
      slot.lifecycle.unmount();
    });
  });
});
