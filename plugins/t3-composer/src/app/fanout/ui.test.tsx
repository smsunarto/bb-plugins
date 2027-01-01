// @vitest-environment jsdom
import type { CatalogModel, CatalogProvider } from "../../core/catalog";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { TooltipProvider } from "@bb-plugins/ui/tooltip";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { ModelCatalog } from "../model-picker/catalog";
import { ModelPicker } from "../model-picker/ModelPicker";
import type { FanoutModelTarget } from "../../core/fanout";
import { resetWindow } from "../../../test/reset-window";
import { shared } from "../window";

afterEach(() => {
  cleanup();
  resetWindow();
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

  it("seeds with active + toggled model, updates effort, and collapses cleanly on remove", () => {
    const scope = "draft_1";
    const first = shared.fanout.toggle(scope, opus, gpt);
    expect(first.targets).toEqual([opus, gpt]);
    expect(first.collapsedTo).toBeNull();

    const second = shared.fanout.toggle(scope, opus, sonnet);
    expect(second.targets).toEqual([opus, gpt, sonnet]);

    shared.fanout.setEffort(scope, "anthropic", "claude-opus-4-6", "max");
    expect(shared.fanout.get(scope)[0]!.reasoningLevel).toBe("max");

    const afterRemoveOne = shared.fanout.remove(scope, "openai", "gpt-5.4");
    expect(afterRemoveOne.targets).toHaveLength(2);
    expect(afterRemoveOne.collapsedTo).toBeNull();

    const afterCollapse = shared.fanout.remove(scope, "anthropic", "claude-sonnet-4-6");
    expect(afterCollapse.targets).toEqual([]);
    expect(afterCollapse.collapsedTo?.model).toBe("claude-opus-4-6");
    expect(shared.fanout.get(scope)).toEqual([]);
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
