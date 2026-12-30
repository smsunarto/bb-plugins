// @vitest-environment jsdom
import { act, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type {
  ComposerSelection,
  ExperimentalComposerInput,
  ExperimentalComposerRendererApi,
  PluginComposerScope,
} from "@get-bb/plugin-sdk/app";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { publishHiddenProjectIds, resetHiddenProjects } from "./captain-projects/hidden-projects";
import { clearFanoutTargets, setFanoutTargets } from "./multi-model-fanout/store";
import { isSideChatComposer } from "./side-chat-composer";

const SELECTION: ComposerSelection = {
  projectId: "proj_1",
  providerId: "anthropic",
  model: "claude-opus-4-6",
  reasoningLevel: "high",
  permissionMode: "auto",
  environment: { type: "reuse", environmentId: "env_1" },
};

/**
 * Mounts a new-thread composer in bb's wrappers. The harness keys it by project, so a project
 * named after the side chat's draft key gives it the key Kitchen Sink's tab gives the real one.
 */
async function mount(
  projectId: string,
  selection = SELECTION,
  scope: PluginComposerScope = { kind: "new-thread", projectId },
  marks: Record<string, string> = {},
) {
  const run = vi.fn();
  const startThread = vi.fn(async () => ({ threadId: "thr_plain" }));
  const startThreads = vi.fn(async () => ({ results: [] }));
  const input: ExperimentalComposerInput = {
    surface: "new-thread",
    executionControls: null,
    mentionTriggers: ["@"],
    commandTriggers: ["/"],
    resolveMentionLink: () => null,
    mentionMenuPlacement: "top",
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
    clipboard: { readMessage: () => null, readMessageImage: async () => new File([], "m.png") },
    dispatchAppCommandKey: () => false,
    showError: vi.fn(),
    attachmentSrc: (path) => path,
  };
  const app = await loadPluginApp(() => import("../app"));
  const Composer = app.composers[0]!.component;
  const slot = renderSlot(
    {
      ...app.composers[0]!,
      component: () => (
        <div {...marks}>
          <div data-app-composer="">
            <div data-composer-box="">
              <Composer />
            </div>
          </div>
        </div>
      ),
    },
    {},
    {
      composer: { scope, text: "Why?", selection },
      composerRenderer: renderer,
      sdk: { subscribe: () => () => {} },
      rpc: {
        starredModels: () => ({ models: [] }),
        changeStarredModels: () => ({ models: [] }),
        homeProjects: () => ({ projectIds: ["proj_captains"] }),
        startThread,
        startThreads,
      },
    },
  );
  const editor = slot.container.querySelector<HTMLElement>(
    "[data-promptbox-editor-content] .ProseMirror",
  )!;
  return { slot, editor, run, startThread, startThreads };
}

const SIDE_CHAT = "side-chat-composer-thr_parent";
const KEYS = [`test-composer:new-thread:${SIDE_CHAT}`, "test-composer:new-thread:proj_1"];

afterEach(() => {
  for (const key of KEYS) clearFanoutTargets(key);
  localStorage.clear();
  resetHiddenProjects();
});

describe("a side chat's first composer", () => {
  it("is known by the draft key of Kitchen Sink's tab, and only in a new-thread composer", () => {
    const key = `bb.promptbox.contents-plugin-draft-${SIDE_CHAT}-3`;
    const newThread = { kind: "new-thread", projectId: "proj_1" } as const;
    expect(isSideChatComposer({ key, scope: newThread })).toBe(true);
    expect(isSideChatComposer({ key: "bb.promptbox.contents", scope: newThread })).toBe(false);
    const thread = { kind: "thread", threadId: "t", projectId: "p", environmentId: null } as const;
    expect(isSideChatComposer({ key, scope: thread })).toBe(false);
  });

  it.each([
    { name: "sends through the tab", projectId: SIDE_CHAT, runs: 1, plain: 0 },
    { name: "still starts a background thread elsewhere", projectId: "proj_1", runs: 0, plain: 1 },
  ])("$name on Cmd/Ctrl+Enter", async ({ projectId, runs, plain }) => {
    const { slot, editor, run, startThread } = await mount(projectId);
    try {
      act(() => editor.focus());
      fireEvent.keyDown(editor, { key: "Enter", code: "Enter", ctrlKey: true });
      await waitFor(() => expect(startThread).toHaveBeenCalledTimes(plain));
      expect(run).toHaveBeenCalledTimes(runs);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("ignores several picked models, which would start plain threads", async () => {
    const pick = { providerId: "anthropic", reasoningLevel: "high", label: "Opus" } as const;
    setFanoutTargets(KEYS[0]!, [
      { ...pick, model: "claude-opus-4-6" },
      { ...pick, model: "claude-opus-4-5" },
    ]);
    const { slot, editor, run, startThreads } = await mount(SIDE_CHAT);
    try {
      act(() => editor.focus());
      fireEvent.keyDown(editor, { key: "Enter", code: "Enter" });
      expect(run).toHaveBeenCalledOnce();
      expect(startThreads).not.toHaveBeenCalled();
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("leaves its parent's project alone, even a Captain's", async () => {
    publishHiddenProjectIds(["proj_captains"]);
    const { slot } = await mount(SIDE_CHAT, { ...SELECTION, projectId: "proj_captains" });
    try {
      await act(async () => {});
      expect(slot.composer.selections).toEqual([]);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it.each([
    { projectId: SIDE_CHAT, marked: true },
    { projectId: "proj_1", marked: false },
  ])("marks bb's wrapper and takes no focus: $marked", async ({ projectId, marked }) => {
    const { slot, editor } = await mount(projectId);
    try {
      const host = slot.container.querySelector("[data-app-composer]")!;
      expect(host.hasAttribute("data-t3-side-chat")).toBe(marked);
      await waitFor(() => expect(editor === document.activeElement).toBe(!marked));
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it.each([
    { where: "in the Side chats tab", mark: "data-ks-side-chat-opened", focused: false },
    { where: "anywhere else", mark: "data-elsewhere", focused: true },
  ])("a thread's composer $where takes focus on mount: $focused", async ({ mark, focused }) => {
    const thread = { kind: "thread", threadId: "t", projectId: "p", environmentId: null } as const;
    const { slot, editor } = await mount("p", SELECTION, thread, { [mark]: "" });
    try {
      // Focus is asked for a frame after the mount.
      await act(() => new Promise((resolve) => setTimeout(resolve, 60)));
      expect(editor === document.activeElement).toBe(focused);
    } finally {
      slot.lifecycle.unmount();
    }
  });
});
