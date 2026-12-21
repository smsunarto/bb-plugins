// @vitest-environment jsdom
/**
 * Setting keywords in a composer with no pickers. bb 0.52's Bulk reply composer (the
 * "threads" scope) reports `selection: null` and has no `setSelection`, so the SDK's
 * handle throws "This composer has no pickers to set." (PluginFollowUpComposer.tsx:60-79,
 * plugin-composer-handle.ts:164 and plugin-sdk internal/composer-handle.ts:296-302 at
 * desktop-v0.52.0). The SDK test harness gives its "queued-message" composer the same
 * shape, so it stands in for that scope here; SDK 0.6.216 has no "threads" scope yet.
 */
import { popupModel, rememberModel } from "../new-thread/model";
import { PopupSeed } from "../new-thread/effort";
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

const seed = {};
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

async function mount(scope: PluginComposerScope, stars: () => unknown = () => ({ models: [] })) {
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
  const Renderer = composer.component;
  const slot = renderSlot(
    scope.kind === "new-thread"
      ? {
          ...composer,
          component: () => (
            <PopupSeed.Provider value={seed}>
              <Renderer />
            </PopupSeed.Provider>
          ),
        }
      : composer,
    {},
    {
      composer: { scope, text: "A draft" },
      composerRenderer: renderer,
      sdk: { subscribe: () => () => {} },
      providers: { status: "ready", providers: PROVIDERS as never },
      rpc: {
        starredModels: stars,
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

it.each([false, true])(
  "resolves a cold popup keyword only while intact (edited: %s)",
  async (edited) => {
    resetStarredModelsForTest();
    const providers = vi
      .spyOn(catalogStore, "useListedProviders")
      .mockReturnValue(PROVIDERS as never);
    let finish!: () => void;
    const delayed = new Promise((resolve) => {
      finish = () => resolve({ models: [{ providerId: "claude-code", model: "opus" }] });
    });
    const { slot } = await mount({ kind: "new-thread", projectId: "p1" }, () => delayed);
    try {
      await slot.setComposerText("#opus ");
      await settle();
      expect(slot.composer.selections).toEqual([]);
      await slot.setComposerText(edited ? "#other draft" : "#opus draft");
      await act(async () => finish());
      await settle();
      expect(slot.composer.draft.text).toBe(edited ? "#other draft" : "draft");
      expect(slot.composer.selections).toMatchObject(
        edited ? [] : [{ providerId: "claude-code", model: "opus" }],
      );
    } finally {
      slot.lifecycle.unmount();
      providers.mockRestore();
    }
  },
);
it.each(["#full #opus #high draft", "#full #opus draft", "#opus #high draft", "#opus draft"])(
  "delayed stars %s",
  async (text) => {
    resetStarredModelsForTest();
    const spy = vi.spyOn(catalogStore, "useListedProviders").mockReturnValue(PROVIDERS as never);
    rememberModel({ providerId: "codex", model: "one" });
    let finish!: () => void;
    const delayed = new Promise((resolve) => {
      finish = () => resolve({ models: [{ providerId: "claude-code", model: "opus" }] });
    });
    const { slot } = await mount({ kind: "new-thread", projectId: "p1" }, () => delayed);
    try {
      await slot.setComposerText(text);
      await settle();
      await act(async () => finish());
      await settle();
      expect(slot.composer.draft.text).toBe("draft");
      expect(slot.composer.selections.some((s) => s.model === "opus")).toBe(true);
      if (text === "#opus draft") expect(popupModel().model).toBe("opus");
    } finally {
      slot.lifecycle.unmount();
      spy.mockRestore();
      localStorage.clear();
    }
  },
);
