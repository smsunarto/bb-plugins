// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type {
  ComposerSelection,
  ExperimentalComposerInput,
  ExperimentalComposerRendererApi,
} from "@get-bb/plugin-sdk/app";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { buildNewThreadRequestFromComposer } from "../../core/new-thread-request";
import { advanceAfterThreadSend, resolveNextActionThreadId } from "./next-action";
import {
  dispatchShortcutLabel,
  doesPrimarySubmitRequireModifier,
  isDispatchShortcutEvent,
} from "./shortcut";
import { clearAllDispatchToasts, pushDispatchToast } from "../toasts/toast-store";
import { clearAllFanoutTargets } from "../fanout/store";

const PROSE_MIRROR = "[data-promptbox-editor-content] .ProseMirror";

afterEach(() => {
  cleanup();
  clearAllDispatchToasts();
  clearAllFanoutTargets();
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

  it("detects when primary submit already requires Cmd/Ctrl+Enter", () => {
    expect(doesPrimarySubmitRequireModifier({ label: "Enter", ariaKeyshortcuts: "Enter" })).toBe(
      false,
    );
    expect(doesPrimarySubmitRequireModifier({ label: "⌘↵", ariaKeyshortcuts: "Meta+Enter" })).toBe(
      true,
    );
    expect(
      doesPrimarySubmitRequireModifier({ label: "Ctrl+Enter", ariaKeyshortcuts: "Control+Enter" }),
    ).toBe(true);
  });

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

  it("navigates to Next Action thread or falls back to fresh New Thread draft", () => {
    const toThread = vi.fn();
    const toCompose = vi.fn();

    const dest1 = advanceAfterThreadSend({
      currentThreadId: "thr_1",
      projectId: "proj_1",
      navigate: { toThread, toCompose },
      win: { __bbGtdSidebarNextAction: () => "thr_2" },
    });
    expect(dest1).toEqual({ kind: "thread", threadId: "thr_2" });
    expect(toThread).toHaveBeenCalledWith("thr_2");
    expect(toCompose).not.toHaveBeenCalled();

    const dest2 = advanceAfterThreadSend({
      currentThreadId: "thr_2",
      projectId: "proj_1",
      navigate: { toThread, toCompose },
      win: { __bbGtdSidebarNextAction: () => null },
    });
    expect(dest2).toEqual({ kind: "compose", projectId: "proj_1" });
    expect(toCompose).toHaveBeenCalledWith({ projectId: "proj_1", focusPrompt: true });
  });

  it("stays on the thread while the sidebar's list has not loaded", () => {
    const toThread = vi.fn();
    const toCompose = vi.fn();
    const args = {
      currentThreadId: "thr_1",
      projectId: "proj_1",
      navigate: { toThread, toCompose },
    };

    expect(
      advanceAfterThreadSend({ ...args, win: { __bbGtdSidebarNextAction: () => undefined } }),
    ).toEqual({ kind: "stay" });
    expect(toThread).not.toHaveBeenCalled();
    expect(toCompose).not.toHaveBeenCalled();

    // Without the sidebar there is no list to wait for.
    expect(advanceAfterThreadSend({ ...args, win: {} })).toEqual({
      kind: "compose",
      projectId: "proj_1",
    });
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

  it("returns null when selection or draft is incomplete", () => {
    expect(
      buildNewThreadRequestFromComposer(
        { projectId: "proj_1" },
        { text: "Hello", mentions: [], attachments: [] },
      ),
    ).toBeNull();
    expect(
      buildNewThreadRequestFromComposer(fullSelection, {
        text: "   ",
        mentions: [],
        attachments: [],
      }),
    ).toBeNull();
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
  it("submits and advances to the next Next Action thread on Cmd/Ctrl+Enter in an idle thread", async () => {
    const nextAction = vi.fn(() => "thr_next_action");
    (
      window as unknown as { __bbGtdSidebarNextAction?: (exclude?: string) => string | null }
    ).__bbGtdSidebarNextAction = nextAction;

    const { slot, proseMirror, run } = await mountComposerSlot({
      surface: "thread",
      text: "Please refactor auth",
    });
    try {
      act(() => proseMirror.focus());
      fireEvent.keyDown(proseMirror, { key: "Enter", code: "Enter", metaKey: true });

      expect(run).toHaveBeenCalledOnce();
      expect(nextAction).toHaveBeenCalledWith("thr_current");
      expect(slot.inspection.navigateCalls).toContainEqual({
        method: "toThread",
        threadId: "thr_next_action",
        options: undefined,
      });
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("falls back to fresh New Thread draft when no Next Action thread remains", async () => {
    (
      window as unknown as { __bbGtdSidebarNextAction?: (exclude?: string) => string | null }
    ).__bbGtdSidebarNextAction = () => null;

    const { slot, proseMirror, run } = await mountComposerSlot({
      surface: "thread",
      text: "Done with this one",
    });
    try {
      act(() => proseMirror.focus());
      fireEvent.keyDown(proseMirror, { key: "Enter", code: "Enter", ctrlKey: true });

      expect(run).toHaveBeenCalledOnce();
      expect(slot.inspection.navigateCalls).toContainEqual({
        method: "toCompose",
        options: { projectId: "proj_1", focusPrompt: true },
      });
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("uses Cmd/Ctrl+Shift+Enter when primary send shortcut already requires Cmd/Ctrl+Enter", async () => {
    (
      window as unknown as { __bbGtdSidebarNextAction?: (exclude?: string) => string | null }
    ).__bbGtdSidebarNextAction = () => "thr_next_after_shift";

    const { slot, proseMirror, run } = await mountComposerSlot({
      surface: "thread",
      text: "Check modifier conflict",
      enterShortcut: { label: "⌘↵", ariaKeyshortcuts: "Meta+Enter" },
    });
    try {
      act(() => proseMirror.focus());
      // Plain Meta+Enter should run ordinary submit without advancing
      fireEvent.keyDown(proseMirror, { key: "Enter", code: "Enter", metaKey: true });
      expect(run).toHaveBeenCalledTimes(1);
      expect(slot.inspection.navigateCalls).toHaveLength(0);

      // Meta+Shift+Enter submits AND advances
      fireEvent.keyDown(proseMirror, {
        key: "Enter",
        code: "Enter",
        metaKey: true,
        shiftKey: true,
      });
      expect(run).toHaveBeenCalledTimes(2);
      expect(slot.inspection.navigateCalls).toContainEqual({
        method: "toThread",
        threadId: "thr_next_after_shift",
        options: undefined,
      });
    } finally {
      slot.lifecycle.unmount();
    }
  });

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

  it("fires new thread in background via startThread RPC without navigating, clears draft, preserves selection, and shows toast link", async () => {
    const startThreadRpc = vi.fn(async () => ({ threadId: "thr_bg_99" }));
    const selection: ComposerSelection = {
      projectId: "proj_1",
      providerId: "anthropic",
      model: "claude-opus-4-6",
      reasoningLevel: "high",
      permissionMode: "auto",
      environment: {
        type: "host",
        hostId: "host_1",
        workspace: { type: "managed-worktree", baseBranch: { kind: "named", name: "main" } },
      },
    };
    const { app, slot, proseMirror, run } = await mountComposerSlot({
      surface: "new-thread",
      text: "Run background migration",
      selection,
      startThreadRpc,
    });
    const overlaySlot = renderSlot(
      app.appOverlays.find((o) => o.id === "new-thread")!,
      {},
    );
    try {
      act(() => proseMirror.focus());
      fireEvent.keyDown(proseMirror, { key: "Enter", code: "Enter", metaKey: true });

      expect(run).not.toHaveBeenCalled();
      await waitFor(() => expect(startThreadRpc).toHaveBeenCalledOnce());
      expect(startThreadRpc).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: "proj_1",
          providerId: "anthropic",
          model: "claude-opus-4-6",
          reasoningLevel: "high",
          environment: selection.environment,
        }),
      );
      expect(slot.inspection.navigateCalls).toHaveLength(0);
      // Draft cleared immediately while preserving selection
      expect(proseMirror.textContent).toBe("");

      // Toast appears with link to open the background thread
      await screen.findByText("Started in background");
      fireEvent.click(screen.getByRole("button", { name: "Open" }));
      expect(overlaySlot.inspection.navigateCalls).toContainEqual({
        method: "toThread",
        threadId: "thr_bg_99",
        options: undefined,
      });
    } finally {
      overlaySlot.lifecycle.unmount();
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

  it("renders BackgroundFireToastHost with error details and dismisses on click", async () => {
    const app = await loadPluginApp(() => import("../app"));
    const overlaySlot = renderSlot(
      app.appOverlays.find((o) => o.id === "new-thread")!,
      {},
    );
    try {
      act(() => {
        pushDispatchToast({ kind: "error", message: "Host disconnected" });
      });
      expect(await screen.findByRole("alert")).toBeTruthy();
      expect(screen.getByText("Host disconnected")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Dismiss notification" }));
      await waitFor(() => expect(screen.queryByText("Host disconnected")).toBeNull());
    } finally {
      overlaySlot.lifecycle.unmount();
    }
  });
});
