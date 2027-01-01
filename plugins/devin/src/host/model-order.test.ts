import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import type { AvailableModel } from "@get-bb/plugin-sdk/provider-bridge";
import { createModelListRewriter, orderModelCatalog } from "./model-order.ts";

function model(id: string, displayName: string, isDefault = false): AvailableModel {
  return {
    id,
    model: id,
    displayName,
    description: "",
    reasoningDiscovery: "known",
    supportedReasoningEfforts: [],
    defaultReasoningEffort: "medium",
    isDefault,
  };
}

// Devin CLI 3000.11.3's catalog, in Devin's order. GPT-6.1 Sol is its default.
const DEVIN_CATALOG: AvailableModel[] = [
  model("swe-2-high", "SWE-2"),
  model("claude-fable-5-1-medium", "Claude Fable 5.1"),
  model("claude-opus-5-5-medium", "Claude Opus 5.5"),
  model("gpt-6-astra-medium", "GPT-6 Astra"),
  model("gpt-6-sol-medium", "GPT-6 Sol"),
  model("gpt-6-luna-medium", "GPT-6 Luna"),
  model("claude-sonnet-5-5-medium", "Claude Sonnet 5.5"),
  model("gpt-6-1-sol-medium", "GPT-6.1 Sol", true),
  model("grok-4-7-medium", "Grok 4.7"),
  ...["swe-2-medium", "gpt-6-luna-high", "swe-2-high", "claude-sonnet-5-5-medium"].flatMap(
    (sidekick) => [
      model(`fusion-claude-fable-5-1-medium-sidekick-${sidekick}`, `Fusion (Fable + ${sidekick})`),
      model(`fusion-claude-opus-5-5-high-sidekick-${sidekick}`, `Fusion (Opus + ${sidekick})`),
      model(`fusion-gpt-6-astra-high-sidekick-${sidekick}`, `Fusion (Astra + ${sidekick})`),
      model(`fusion-gpt-6-sol-high-sidekick-${sidekick}`, `Fusion (6 Sol + ${sidekick})`),
      model(`fusion-gpt-6-1-sol-high-sidekick-${sidekick}`, `Fusion (6.1 Sol + ${sidekick})`),
    ],
  ),
];

const names = (models: readonly AvailableModel[]) => models.map((m) => m.displayName);

test("Adaptive follows SWE-2 in the headline tier", () => {
  const ordered = orderModelCatalog({
    models: [model("adaptive", "Adaptive"), ...DEVIN_CATALOG],
    selectedOnlyModels: [],
  });
  const shown = names(ordered.models);
  assert.equal(shown.indexOf("Adaptive"), shown.indexOf("SWE-2") + 1);
  assert.equal(shown[shown.indexOf("Adaptive") + 1], "Claude Sonnet 5.5");
});

test("the wire rewrite keeps a shown Fusion pair's native id, effort metadata, and drops the baked-in lead effort", () => {
  const fusion = {
    ...model(
      "fusion-gpt-6-astra-high-sidekick-swe-2-high",
      "Fusion (GPT-6 Astra High Thinking + SWE-2 High)",
    ),
    supportedReasoningEfforts: [
      { reasoningEffort: "low", description: "Low" },
      { reasoningEffort: "medium", description: "Medium" },
      { reasoningEffort: "high", description: "High" },
      { reasoningEffort: "xhigh", description: "XHigh" },
      { reasoningEffort: "max", description: "Max" },
    ],
    defaultReasoningEffort: "high",
  } satisfies AvailableModel;
  const rewriter = createModelListRewriter();
  rewriter.beforeInbound(
    `${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "model/list", params: {} })}\n`,
  );
  const answer = `${JSON.stringify({
    jsonrpc: "2.0",
    id: 3,
    result: {
      models: [
        model("gpt-6-astra-medium", "GPT-6 Astra", true),
        model("fusion-gpt-6-astra-medium-sidekick-swe-2-medium", "Fusion (Astra + swe-2-medium)"),
        model(
          "fusion-gpt-6-astra-high-sidekick-gpt-6-luna-high",
          "Fusion (Astra + gpt-6-luna-high)",
        ),
        fusion,
      ],
      selectedOnlyModels: [
        model("fusion-claude-opus-5-5-high-sidekick-swe-2-high", "Fusion (Opus + SWE-2 High)"),
        model("claude-haiku-4-5-medium", "Claude Haiku 4.5", true),
      ],
    },
  })}\n`;

  const rewritten = JSON.parse(rewriter.rewrite(answer)) as {
    result: { models: AvailableModel[]; selectedOnlyModels: AvailableModel[] };
  };
  assert.deepEqual(
    rewritten.result.models.map((m) => m.id),
    ["fusion-gpt-6-astra-high-sidekick-swe-2-high", "gpt-6-astra-medium"],
  );
  const shown = rewritten.result.models[0]!;
  assert.equal(shown.id, "fusion-gpt-6-astra-high-sidekick-swe-2-high");
  assert.equal(shown.model, "fusion-gpt-6-astra-high-sidekick-swe-2-high");
  assert.equal(shown.displayName, "Fusion (GPT-6 Astra + SWE-2 High)");
  assert.equal(shown.defaultReasoningEffort, "high");
  assert.deepEqual(
    shown.supportedReasoningEfforts.map((effort) => effort.reasoningEffort),
    ["low", "medium", "high", "xhigh", "max"],
  );
  assert.equal(shown.isDefault, false);
  assert.equal(rewritten.result.models[1]?.isDefault, true);
  assert.deepEqual(
    rewritten.result.selectedOnlyModels.map((m) => m.id),
    ["claude-haiku-4-5-medium"],
  );
  assert.equal(rewritten.result.selectedOnlyModels[0]?.isDefault, false);
});
