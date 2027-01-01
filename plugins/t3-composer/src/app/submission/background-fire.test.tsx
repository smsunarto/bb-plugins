// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type {
  ComposerSelection,
  ExperimentalComposerInput,
  ExperimentalComposerRendererApi,
} from "@get-bb/plugin-sdk/app";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { buildNewThreadRequestFromComposer } from "../../core/new-thread-request";
import { resolveNextActionThreadId } from "./next-action";
import { dispatchShortcutLabel, isDispatchShortcutEvent } from "./shortcut";
import { resetWindow } from "../../../test/reset-window";

const PROSE_MIRROR = "[data-promptbox-editor-content] .ProseMirror";

afterEach(() => {
  cleanup();
  resetWindow();
  delete (window as { __bbGtdSidebarNextAction?: unknown }).__bbGtdSidebarNextAction;
  vi.restoreAllMocks();
});

describe("dispatch shortcut matching", () => {
  const baseKey = {
    key: "Enter",
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: false,
    keyCode: 13,
  };

  it("matches Cmd/Ctrl+Enter by default and moves to Cmd/Ctrl+Shift+Enter when Enter requires modifier", () => {
    expect(
      isDispatchShortcutEvent({ ...baseKey, metaKey: true }, { primaryRequiresModifier: false }),
    ).toBe(true);
    expect(
      isDispatchShortcutEvent({ ...baseKey, ctrlKey: true }, { primaryRequiresModifier: false }),
    ).toBe(true);
    expect(
      isDispatchShortcutEvent(
        { ...baseKey, metaKey: true, shiftKey: true },
        { primaryRequiresModifier: false },
      ),
    ).toBe(false);
    expect(
      isDispatchShortcutEvent(
        { ...baseKey, metaKey: true, isComposing: true },
        { primaryRequiresModifier: false },
      ),
    ).toBe(false);

    // Primary requires Cmd/Ctrl+Enter -> moves to Cmd/Ctrl+Shift+Enter
    expect(
      isDispatchShortcutEvent({ ...baseKey, metaKey: true }, { primaryRequiresModifier: true }),
    ).toBe(false);
    expect(
      isDispatchShortcutEvent(
        { ...baseKey, metaKey: true, shiftKey: true },
        { primaryRequiresModifier: true },
      ),
    ).toBe(true);
    expect(
      isDispatchShortcutEvent(
        { ...baseKey, ctrlKey: true, shiftKey: true },
        { primaryRequiresModifier: true },
      ),
    ).toBe(true);

    expect(dispatchShortcutLabel(false, true)).toBe("⌘↵");
    expect(dispatchShortcutLabel(true, true)).toBe("⌘⇧↵");
    expect(dispatchShortcutLabel(false, false)).toBe("Ctrl+Enter");
    expect(dispatchShortcutLabel(true, false)).toBe("Ctrl+Shift+Enter");
  });
});

describe("Next Action resolution and advance", () => {
  it("resolves next thread from __bbGtdSidebarNextAction and excludes currentThreadId", () => {
    const spy = vi.fn(() => "thr_next");
    expect(resolveNextActionThreadId("thr_curr", { __bbGtdSidebarNextAction: spy })).toBe(
      "thr_next",
    );
    expect(spy).toHaveBeenCalledWith("thr_curr");

    // Rejects self-reference, empty strings, and throwing resolvers
    expect(
      resolveNextActionThreadId("thr_curr", { __bbGtdSidebarNextAction: () => "thr_curr" }),
    ).toBeNull();
    expect(
      resolveNextActionThreadId("thr_curr", { __bbGtdSidebarNextAction: () => "   " }),
    ).toBeNull();
    expect(
      resolveNextActionThreadId("thr_curr", {
        __bbGtdSidebarNextAction: () => {
          throw new Error("boom");
        },
      }),
    ).toBeNull();
  });
});

describe("buildNewThreadRequestFromComposer", () => {
  const fullSelection: ComposerSelection = {
    projectId: "proj_1",
    providerId: "anthropic",
    model: "claude-opus-4-6",
    reasoningLevel: "high",
    permissionMode: "auto",
    serviceTier: "default",
    environment: {
      type: "host",
      hostId: "host_1",
      workspace: { type: "managed-worktree", baseBranch: { kind: "named", name: "main" } },
    },
  };

  it("converts text, mentions, and attachments into a valid NewThreadRequest", () => {
    const request = buildNewThreadRequestFromComposer(fullSelection, {
      text: "Check @issue",
      mentions: [
        {
          kind: "plugin",
          from: 6,
          to: 12,
          label: "issue",
          pluginId: "linear",
          provider: "issue",
          id: "ENG-42",
        },
      ],
      attachments: [
        { type: "localImage", path: "/tmp/shot.png", name: "shot.png", hostId: "host_1" },
        {
          type: "localFile",
          path: "attachments/spec.md",
          name: "spec.md",
          mimeType: "text/markdown",
          sizeBytes: 120,
          sourceProjectId: "proj_1",
        },
      ],
    });
    expect(request).toEqual({
      ...fullSelection,
      input: [
        {
          type: "text",
          text: "Check @issue",
          mentions: [
            {
              start: 6,
              end: 12,
              resource: {
                kind: "plugin",
                label: "issue",
                pluginId: "linear",
                itemId: "issue:ENG-42",
              },
            },
          ],
        },
        { type: "localImage", path: "/tmp/shot.png", hostId: "host_1" },
        {
          type: "localFile",
          path: "attachments/spec.md",
          name: "spec.md",
          mimeType: "text/markdown",
          sizeBytes: 120,
          sourceProjectId: "proj_1",
        },
      ],
      executionInputSources: {
        providerId: "explicit",
        model: "explicit",
        reasoningLevel: "explicit",
        permissionMode: "explicit",
        serviceTier: "explicit",
      },
    });
  });
});

async function mountComposerSlot(options: {
  surface: "new-thread" | "thread";
  text?: string;
  isRunning?: boolean;
  enterShortcut?: { label: string; ariaKeyshortcuts: string };
  modifierAction?: ExperimentalComposerInput["submission"]["modifier"];
  selection?: ComposerSelection;
  startThreadRpc?: (req: unknown) => Promise<{ threadId: string }> | { threadId: string };
}) {
  const run = vi.fn();
  const input: ExperimentalComposerInput = {
    surface: options.surface,
    executionControls: null,
    mentionTriggers: ["@"],
    commandTriggers: ["/"],
    resolveMentionLink: () => null,
    mentionMenuPlacement: "top",
    submission: {
      isRunning: options.isRunning ?? false,
      enter: {
        kind: "send",
        requiresInput: true,
        shortcut: options.enterShortcut ?? { label: "Enter", ariaKeyshortcuts: "Enter" },
        run,
      },
      modifier: options.modifierAction ?? null,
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
      readMessageImage: async () => new File([], "msg.png"),
    },
    dispatchAppCommandKey: () => false,
    showError: vi.fn(),
    attachmentSrc: (path) => path,
  };
  const app = await loadPluginApp(() => import("../app"));
  const composerSlot = app.composers[0]!;
  const slot = renderSlot(
    composerSlot,
    {},
    {
      composer: {
        scope:
          options.surface === "thread"
            ? { kind: "thread", threadId: "thr_current", projectId: "proj_1", environmentId: null }
            : { kind: "new-thread", projectId: "proj_1" },
        text: options.text ?? "Ship this feature",
        selection: options.selection,
      },
      composerRenderer: renderer,
      sdk: {
        subscribe: () => () => {},
      },
      rpc: {
        starredModels: () => ({ models: [] }),
        changeStarredModels: () => ({ models: [] }),
        startThread: options.startThreadRpc ?? (() => ({ threadId: "thr_bg_1" })),
      },
    },
  );
  const proseMirror = slot.container.querySelector<HTMLElement>(PROSE_MIRROR)!;
  return { app, slot, proseMirror, run };
}

describe("composer integration: send-and-advance and background fire", () => {
  it("preserves mid-turn Queue/Steer shortcuts when thread is actively running", async () => {
    const steerRun = vi.fn();
    (
      window as unknown as { __bbGtdSidebarNextAction?: (exclude?: string) => string | null }
    ).__bbGtdSidebarNextAction = () => "thr_should_not_open";

    const { slot, proseMirror, run } = await mountComposerSlot({
      surface: "thread",
      text: "Steer the active run",
      isRunning: true,
      modifierAction: {
        kind: "steer",
        requiresInput: false,
        shortcut: { label: "⌘↵", ariaKeyshortcuts: "Meta+Enter" },
        run: steerRun,
      },
    });
    try {
      act(() => proseMirror.focus());
      fireEvent.keyDown(proseMirror, { key: "Enter", code: "Enter", metaKey: true });
      expect(steerRun).toHaveBeenCalledOnce();
      expect(run).not.toHaveBeenCalled();
      expect(slot.inspection.navigateCalls).toHaveLength(0);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it.each(["success", "failure"] as const)(
    "resets the full-page Cloud draft only on a successful background send (%s)",
    async (outcome) => {
      const startThreadRpc = vi.fn(async () => {
        if (outcome === "failure") throw new Error("Disconnected");
        return { threadId: "thr_bg_cloud" };
      });
      const { slot, proseMirror } = await mountComposerSlot({
        surface: "new-thread",
        selection: {
          projectId: "proj_1",
          providerId: "devin-cloud",
          model: "devin-default",
          reasoningLevel: "medium",
          permissionMode: "auto",
          environment: { type: "project-default" },
        },
        startThreadRpc,
      });
      try {
        act(() => proseMirror.focus());
        fireEvent.keyDown(proseMirror, { key: "Enter", code: "Enter", metaKey: true });
        await waitFor(() =>
          expect(startThreadRpc).toHaveBeenCalledWith(
            expect.objectContaining({
              providerId: "devin-cloud",
              environment: { type: "project-default" },
            }),
          ),
        );
        if (outcome === "failure") {
          await waitFor(() => expect(proseMirror.textContent).toBe("Ship this feature"));
          expect(slot.composer.selections).toHaveLength(0);
        } else {
          await waitFor(() =>
            expect(slot.composer.selections.at(-1)).toMatchObject({ providerId: "devin" }),
          );
        }
      } finally {
        slot.lifecycle.unmount();
      }
    },
  );
});
