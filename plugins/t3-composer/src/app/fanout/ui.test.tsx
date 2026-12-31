// @vitest-environment jsdom
import type { CatalogModel, CatalogProvider } from "../../core/catalog";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type {
  ComposerSelection,
  ExperimentalComposerInput,
  ExperimentalComposerRendererApi,
} from "@get-bb/plugin-sdk/app";
import { TooltipProvider } from "@bb-plugins/ui/tooltip";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { ModelCatalog } from "../model-picker/catalog";
import { ModelPicker } from "../model-picker/ModelPicker";
import { clearAllDispatchToasts } from "../toasts/toast-store";
import { reportBatchResultToast, summarizeBatchResult } from "./report-batch";
import {
  clearAllFanoutTargets,
  getFanoutTargets,
  removeFanoutTarget,
  setFanoutTargets,
  subscribeFanoutTargets,
  toggleFanoutTarget,
  updateFanoutReasoningLevel,
} from "./store";
import type { FanoutModelTarget } from "../../core/fanout";

const PROSE_MIRROR = "[data-promptbox-editor-content] .ProseMirror";
const TEST_NEW_THREAD_KEY = "test-composer:new-thread:proj_git";

afterEach(() => {
  cleanup();
  clearAllFanoutTargets();
  clearAllDispatchToasts();
  vi.restoreAllMocks();
});

function makeCatalog(): ModelCatalog {
  const providers: CatalogProvider[] = [
    {
      id: "anthropic",
      displayName: "Anthropic",
      available: true,
      reasoningLevels: [
        { id: "medium", label: "Medium" },
        { id: "high", label: "High" },
      ],
    } as unknown as CatalogProvider,
    {
      id: "openai",
      displayName: "OpenAI",
      available: true,
      reasoningLevels: [
        { id: "medium", label: "Medium" },
        { id: "high", label: "High" },
      ],
    } as unknown as CatalogProvider,
  ];
  const modelsByProvider: Record<string, CatalogModel[]> = {
    anthropic: [
      {
        model: "claude-opus-4-6",
        displayName: "Claude Opus 4.6",
        defaultReasoningEffort: "high",
        isDefault: true,
      } as unknown as CatalogModel,
      {
        model: "claude-sonnet-4-6",
        displayName: "Claude Sonnet 4.6",
        defaultReasoningEffort: "medium",
        isDefault: false,
      } as unknown as CatalogModel,
    ],
    openai: [
      {
        model: "gpt-5.4",
        displayName: "GPT-5.4",
        defaultReasoningEffort: "medium",
        isDefault: true,
      } as unknown as CatalogModel,
    ],
  };

  return {
    providers,
    providersKnown: true,
    revision: 1,
    describe: (id: string | undefined) => providers.find((provider) => provider.id === id),
    catalogFor: (id: string) => ({
      status: "ready",
      models: modelsByProvider[id] ?? [],
      fetchedAt: Date.now(),
    }),
    pickable: (id: string) => modelsByProvider[id] ?? [],
    loadAll: () => {},
  } as unknown as ModelCatalog;
}

describe("multi-model fan-out store", () => {
  const opus: FanoutModelTarget = {
    providerId: "anthropic",
    model: "claude-opus-4-6",
    reasoningLevel: "high",
    label: "Opus 4.6",
  };
  const sonnet: FanoutModelTarget = {
    providerId: "anthropic",
    model: "claude-sonnet-4-6",
    reasoningLevel: "medium",
    label: "Sonnet 4.6",
  };
  const gpt: FanoutModelTarget = {
    providerId: "openai",
    model: "gpt-5.4",
    reasoningLevel: "medium",
    label: "GPT-5.4",
  };

  it("keeps a replacement listener when its predecessor is disposed twice", () => {
    const notify = vi.fn();
    const off = subscribeFanoutTargets("s", notify);
    off();
    const latest = subscribeFanoutTargets("s", notify);
    off();
    setFanoutTargets("s", [opus, sonnet]);
    expect(notify).toHaveBeenCalledOnce();
    latest();
  });

  it("seeds with active + toggled model, updates effort, and collapses cleanly on remove", () => {
    const scope = "draft_1";
    const first = toggleFanoutTarget(scope, opus, gpt);
    expect(first.targets).toEqual([opus, gpt]);
    expect(first.collapsedTo).toBeNull();

    const second = toggleFanoutTarget(scope, opus, sonnet);
    expect(second.targets).toEqual([opus, gpt, sonnet]);

    updateFanoutReasoningLevel(scope, "anthropic", "claude-opus-4-6", "max");
    expect(getFanoutTargets(scope)[0]!.reasoningLevel).toBe("max");

    const afterRemoveOne = removeFanoutTarget(scope, "openai", "gpt-5.4");
    expect(afterRemoveOne.targets).toHaveLength(2);
    expect(afterRemoveOne.collapsedTo).toBeNull();

    const afterCollapse = removeFanoutTarget(scope, "anthropic", "claude-sonnet-4-6");
    expect(afterCollapse.targets).toEqual([]);
    expect(afterCollapse.collapsedTo?.model).toBe("claude-opus-4-6");
    expect(getFanoutTargets(scope)).toEqual([]);
  });
});

describe("ModelPicker multi-model selection UX", () => {
  it("supports Shift-click and Multi toggle to select multiple models without closing", async () => {
    const catalog = makeCatalog();
    const onSelect = vi.fn();
    const toggleModel = vi.fn();
    const clear = vi.fn();
    let targets: FanoutModelTarget[] = [];

    function Harness() {
      return (
        <TooltipProvider>
          <ModelPicker
            catalog={catalog}
            providerId="anthropic"
            model="claude-opus-4-6"
            onSelect={onSelect}
            fanout={{
              targets,
              isSelected: (p, m) => targets.some((t) => t.providerId === p && t.model === m),
              toggleModel,
              clear,
            }}
          />
        </TooltipProvider>
      );
    }

    const slot = renderSlot(
      { id: "picker-test", component: Harness } as never,
      {},
      {
        rpc: {
          starredModels: () => ({ models: [] }),
          changeStarredModels: () => ({ models: [] }),
        },
      },
    );

    try {
      // Open picker
      fireEvent.click(screen.getByRole("button", { name: /Opus 4\.6/i }));
      const sonnetRow = await screen.findByRole("option", { name: /Sonnet 4\.6/i });

      // Shift-click toggles without closing or calling single onSelect
      fireEvent.click(sonnetRow, { shiftKey: true });
      expect(toggleModel).toHaveBeenCalledWith({
        providerId: "anthropic",
        model: "claude-sonnet-4-6",
        reasoningLevel: "medium",
        label: "Claude Sonnet 4.6",
      });
      expect(onSelect).not.toHaveBeenCalled();
      expect(screen.getByRole("listbox", { name: "Models" })).toBeTruthy();

      // Multi toggle button allows plain click without Shift (touch/discoverability)
      const multiToggle = screen.getByRole("button", { name: /Multi/i });
      fireEvent.click(multiToggle);
      expect(multiToggle.getAttribute("aria-pressed")).toBe("true");
      fireEvent.click(sonnetRow);
      expect(toggleModel).toHaveBeenCalledTimes(2);
      expect(onSelect).not.toHaveBeenCalled();

      // Turning Multi back off and plain-clicking selects single model and clears fanout
      fireEvent.click(multiToggle);
      fireEvent.click(sonnetRow);
      expect(clear).toHaveBeenCalledOnce();
      expect(onSelect).toHaveBeenCalledWith("anthropic", "claude-sonnet-4-6");
    } finally {
      slot.lifecycle.unmount();
    }

    // Mount with 2 fanout targets -> trigger shows "+1"
    targets = [
      {
        providerId: "anthropic",
        model: "claude-opus-4-6",
        reasoningLevel: "high",
        label: "Opus 4.6",
      },
      { providerId: "openai", model: "gpt-5.4", reasoningLevel: "medium", label: "GPT-5.4" },
    ];
    const slotWithTwo = renderSlot(
      { id: "picker-test-two", component: Harness } as never,
      {},
      {
        rpc: {
          starredModels: () => ({ models: [] }),
          changeStarredModels: () => ({ models: [] }),
        },
      },
    );
    try {
      expect(screen.getByRole("button", { name: /Claude Opus 4\.6 \+1/i })).toBeTruthy();
    } finally {
      slotWithTwo.lifecycle.unmount();
    }
  });
});

describe("FanoutModelBar and partial failure submission feedback", () => {
  it("renders removable model pills in new-thread composer and dispatches startThreads with partial-failure toast", async () => {
    const startThreadsRpc = vi.fn().mockResolvedValue({
      results: [
        { providerId: "anthropic", model: "claude-opus-4-6", threadId: "thr_opus" },
        { providerId: "openai", model: "gpt-5.4", error: "Quota exceeded" },
      ],
    });
    const selection: ComposerSelection = {
      projectId: "proj_git",
      providerId: "anthropic",
      model: "claude-opus-4-6",
      reasoningLevel: "high",
      permissionMode: "auto",
      environment: {
        type: "host",
        hostId: "host_1",
        workspace: { type: "unmanaged", path: null },
      },
    };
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
          run: vi.fn(),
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
        readMessageImage: async () => new File([], "msg.png"),
      },
      dispatchAppCommandKey: () => false,
      showError: vi.fn(),
      attachmentSrc: (path) => path,
    };

    const app = await loadPluginApp(() => import("../app"));
    const slot = renderSlot(
      app.composers[0]!,
      {},
      {
        composer: {
          scope: { kind: "new-thread", projectId: "proj_git" },
          text: "Compare both models on this refactor",
          selection,
        },
        composerRenderer: renderer,
        sdk: {
          subscribe: () => () => {},
        },
        rpc: {
          starredModels: () => ({ models: [] }),
          changeStarredModels: () => ({ models: [] }),
          startThreads: startThreadsRpc,
        },
      },
    );
    const overlaySlot = renderSlot(
      app.appOverlays.find((o) => o.id === "new-thread")!,
      {},
    );

    try {
      act(() => {
        setFanoutTargets(TEST_NEW_THREAD_KEY, [
          {
            providerId: "anthropic",
            model: "claude-opus-4-6",
            reasoningLevel: "high",
            label: "Opus 4.6",
          },
          {
            providerId: "openai",
            model: "gpt-5.4",
            reasoningLevel: "medium",
            label: "GPT-5.4",
          },
        ]);
      });

      // Pills render with model + effort and remove buttons
      expect(await screen.findByText("Fan-out (2)")).toBeTruthy();
      expect(screen.getByText("Opus 4.6 · High")).toBeTruthy();
      expect(screen.getByText("GPT-5.4 · Medium")).toBeTruthy();

      // Press Enter to submit fan-out
      const proseMirror = slot.container.querySelector<HTMLElement>(PROSE_MIRROR)!;
      act(() => proseMirror.focus());
      fireEvent.keyDown(proseMirror, { key: "Enter", code: "Enter" });

      await waitFor(() => expect(startThreadsRpc).toHaveBeenCalledOnce());
      // Navigates to the launched thread
      await waitFor(() =>
        expect(slot.inspection.navigateCalls).toContainEqual({
          method: "toThread",
          threadId: "thr_opus",
          options: undefined,
        }),
      );

      // Partial-failure toast shows count, link to launched thread, and failed model's error
      expect(await screen.findByText("Started 1 of 2 threads")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Open Opus 4.6" })).toBeTruthy();
      expect(screen.getByText("Quota exceeded")).toBeTruthy();
    } finally {
      overlaySlot.lifecycle.unmount();
      slot.lifecycle.unmount();
    }
  });

  it("removes a pill and collapses back to single-model mode when 1 remains", async () => {
    const app = await loadPluginApp(() => import("../app"));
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
          run: vi.fn(),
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
        readMessageImage: async () => new File([], "msg.png"),
      },
      dispatchAppCommandKey: () => false,
      showError: vi.fn(),
      attachmentSrc: (path) => path,
    };

    const slot = renderSlot(
      app.composers[0]!,
      {},
      {
        composer: {
          scope: { kind: "new-thread", projectId: "proj_git" },
          text: "",
        },
        composerRenderer: renderer,
        sdk: {
          subscribe: () => () => {},
        },
        rpc: {
          starredModels: () => ({ models: [] }),
          changeStarredModels: () => ({ models: [] }),
        },
      },
    );
    try {
      act(() => {
        setFanoutTargets(TEST_NEW_THREAD_KEY, [
          {
            providerId: "anthropic",
            model: "claude-opus-4-6",
            reasoningLevel: "high",
            label: "Opus 4.6",
          },
          {
            providerId: "openai",
            model: "gpt-5.4",
            reasoningLevel: "medium",
            label: "GPT-5.4",
          },
        ]);
      });

      const removeBtn = await screen.findByRole("button", { name: "Remove GPT-5.4" });
      fireEvent.click(removeBtn);

      await waitFor(() => expect(screen.queryByText("Fan-out (2)")).toBeNull());
      expect(getFanoutTargets(TEST_NEW_THREAD_KEY)).toEqual([]);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("summarizes and reports partial-failure batch toasts accurately", () => {
    const summary = summarizeBatchResult(
      {
        results: [
          { providerId: "anthropic", model: "claude-opus-4-6", threadId: "t1" },
          { providerId: "openai", model: "gpt-5.4", error: "Offline" },
        ],
      },
      [
        {
          providerId: "anthropic",
          model: "claude-opus-4-6",
          reasoningLevel: "high",
          label: "Opus",
        },
        { providerId: "openai", model: "gpt-5.4", reasoningLevel: "medium", label: "GPT-5.4" },
      ],
    );
    expect(summary.launched).toHaveLength(1);
    expect(summary.failed).toHaveLength(1);
    expect(summary.errorSummary).toBe("GPT-5.4: Offline");
    reportBatchResultToast(summary, { background: true });
  });
});
