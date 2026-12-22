// @vitest-environment jsdom
// The `@` and `/` menus in a mounted composer, with BB's mention and command search stubbed.
import { useEffect } from "react";
import { act, fireEvent, waitFor } from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { useComposer } from "@get-bb/plugin-sdk/app";
import type {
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
}));

vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => {
  const sdk = await importOriginal<typeof import("@get-bb/plugin-sdk/app")>();
  return {
    ...sdk,
    experimental_useComposerMentionSearch: () => search.mention,
    experimental_useComposerCommandSearch: () => search.command,
  };
});

function searchState<Group>(groups: readonly Group[]): SearchState<Group> {
  return { status: "ready", refreshing: false, groups, search: () => {} };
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

async function mountComposer(
  surface: ExperimentalComposerInput["surface"] = "new-thread",
  providerId?: string,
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
  let replaceDraft: ((draft: ComposerDraftReplacement) => void) | undefined;
  function ComposerWithHostDraft() {
    const { replace } = useComposer();
    useEffect(() => {
      replaceDraft = replace;
    }, [replace]);
    return <composer.component />;
  }
  const slot = renderSlot(
    { component: ComposerWithHostDraft },
    {},
    {
      composer: {
        scope:
          surface === "thread"
            ? { kind: "thread", threadId: "t1", projectId: "p1", environmentId: null }
            : { kind: "new-thread", projectId: "p1" },
        ...(providerId ? { selection: { providerId, model: "test" } } : {}),
        text: "",
      },
      composerRenderer: renderer,
      sdk: { subscribe: () => () => {} },
      rpc: { starredModels: () => ({ models: [] }), changeStarredModels: () => ({ models: [] }) },
    },
  );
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
  return { slot, run, type, moveCaret, deleteBack, element, replaceDraft };
}

afterEach(() => {
  search.mention = searchState([]);
  search.command = searchState([]);
});

describe("@ mention menu", () => {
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
