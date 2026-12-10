// @vitest-environment jsdom
/**
 * Setting keywords in a composer with no pickers. bb 0.52's Bulk reply composer (the
 * "threads" scope) reports `selection: null` and has no `setSelection`, so the SDK's
 * handle throws "This composer has no pickers to set." (PluginFollowUpComposer.tsx:60-79,
 * plugin-composer-handle.ts:164 and plugin-sdk internal/composer-handle.ts:296-302 at
 * desktop-v0.52.0). The SDK test harness gives its "queued-message" composer the same
 * shape, so it stands in for that scope here; SDK 0.6.216 has no "threads" scope yet.
 */
import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type {
  ExperimentalComposerInput,
  ExperimentalComposerRendererApi,
  PluginComposerScope,
} from "@get-bb/plugin-sdk/app";
import { resetMachineDataForTest } from "../machine-picker/machine-data";
import * as catalogStore from "../model-picker/catalog";
import { resetStarredModelsForTest } from "../starred-models/useStarredModels";

const PROVIDERS = [
  {
    id: "claude-code",
    displayName: "Claude Code",
    available: true,
    logoUrl: null,
    reasoningLevels: [
      { id: "low", label: "Low" },
      { id: "high", label: "High" },
    ],
    capabilities: { permissionModes: [] },
  },
];

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 50)));

async function mount(scope: PluginComposerScope) {
  const showError = vi.fn();
  const input: ExperimentalComposerInput = {
    surface: "thread",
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
      readMessageImage: async () => new File([], "message.png"),
    },
    dispatchAppCommandKey: () => false,
    showError,
    attachmentSrc: (path) => path,
  };
  const app = await loadPluginApp(() => import("../../app"));
  const composer = app.composers[0];
  if (!composer) throw new Error("Composer replacement was not registered");
  const slot = renderSlot(
    composer,
    {},
    {
      composer: { scope, text: "A draft" },
      composerRenderer: renderer,
      providers: { status: "ready", providers: PROVIDERS as never },
      rpc: {
        starredModels: () => ({ models: [] }),
        changeStarredModels: () => ({ models: [] }),
      },
    },
  );
  return { slot, showError };
}

describe("setting keywords by composer", () => {
  beforeEach(() => {
    localStorage.clear();
    resetStarredModelsForTest();
    catalogStore.forgetCatalogs();
    resetMachineDataForTest();
  });

  it("leaves every # word as typed in a composer with no pickers", async () => {
    const { slot, showError } = await mount({
      kind: "queued-message",
      threadId: "t1",
      queuedMessageId: "q1",
      projectId: "p1",
      environmentId: null,
    });
    try {
      expect(slot.composer.selection).toBeNull();
      await settle();
      await slot.setComposerText("#high fix it");
      await settle();
      expect(slot.composer.draft.text).toBe("#high fix it");
      expect(slot.composer.selections).toEqual([]);
      expect(showError).not.toHaveBeenCalled();
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("still applies a keyword in a thread's composer", async () => {
    const { slot, showError } = await mount({
      kind: "thread",
      threadId: "t1",
      projectId: "p1",
      environmentId: null,
    });
    try {
      await settle();
      await slot.setComposerText("#high fix it");
      await settle();
      expect(slot.composer.selections).toMatchObject([{ reasoningLevel: "high" }]);
      expect(slot.composer.draft.text).toBe("fix it");
      expect(showError).not.toHaveBeenCalled();
    } finally {
      slot.lifecycle.unmount();
    }
  });
});
