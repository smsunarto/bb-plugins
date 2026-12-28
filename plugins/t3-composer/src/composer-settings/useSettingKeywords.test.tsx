// @vitest-environment jsdom
/**
 * Setting keywords in a composer with no pickers. bb 0.52's Bulk reply composer (the
 * "threads" scope) reports `selection: null` and has no `setSelection`, so the SDK's
 * handle throws "This composer has no pickers to set." (PluginFollowUpComposer.tsx:60-79,
 * plugin-composer-handle.ts:164 and plugin-sdk internal/composer-handle.ts:296-302 at
 * desktop-v0.52.0). The SDK test harness gives its "queued-message" composer the same
 * shape, so it stands in for that scope here; SDK 0.6.216 has no "threads" scope yet.
 */
import { PopupPicksContext, savedPicks } from "../new-thread/saved-picks";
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

const picks = { following: false, applying: 0 };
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

async function mount(
  scope: PluginComposerScope,
  stars: () => unknown = () => ({ models: [] }),
  providers: readonly object[] = PROVIDERS,
) {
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
            <PopupPicksContext.Provider value={picks}>
              <Renderer />
            </PopupPicksContext.Provider>
          ),
        }
      : composer,
    {},
    {
      composer: { scope, text: "A draft" },
      composerRenderer: renderer,
      sdk: { subscribe: () => () => {} },
      providers: { status: "ready", providers: providers as never },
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
      if (text === "#opus draft") expect(savedPicks().model).toBe("opus");
    } finally {
      slot.lifecycle.unmount();
      spy.mockRestore();
      localStorage.clear();
      sessionStorage.clear();
    }
  },
);

describe("#persistent, an effort only a model declares", () => {
  // As live: Codex's own levels leave `persistent` out; only GPT-6.3-Astra lists it.
  const CODEX = {
    ...PROVIDERS[0],
    id: "codex",
    displayName: "Codex",
    reasoningLevels: ["low", "medium", "high", "ultra"].map((id) => ({ id, label: id })),
  };
  const ASTRA = { providerId: "codex", model: "gpt-6.3-astra" };
  const THREAD: PluginComposerScope = {
    kind: "thread",
    threadId: "t1",
    projectId: "p1",
    environmentId: null,
  };
  /** Stars that arrive when `finish` is called, as in a composer opened a moment ago. */
  function lateStars() {
    let finish!: () => void;
    const answer = new Promise((resolve) => {
      finish = () => resolve({ models: [ASTRA] });
    });
    return { stars: () => answer, finish: () => act(async () => finish()) };
  }

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    resetStarredModelsForTest();
    catalogStore.forgetCatalogs();
    resetMachineDataForTest();
    const listed = vi
      .spyOn(catalogStore, "useListedProviders")
      .mockReturnValue([...PROVIDERS, CODEX] as never);
    return () => {
      listed.mockRestore();
      vi.useRealTimers();
    };
  });

  it.each<[string, PluginComposerScope]>([
    ["a new thread", { kind: "new-thread", projectId: "p1" }],
    ["a thread's composer", THREAD],
  ])("sets the effort in %s, in any letter case", async (_name, scope) => {
    const { slot, showError } = await mount(scope, undefined, [...PROVIDERS, CODEX]);
    try {
      await settle();
      await slot.setComposerText("#PersisTent fix it");
      await settle();
      expect(slot.composer.selections).toMatchObject([{ reasoningLevel: "persistent" }]);
      expect(slot.composer.draft.text).toBe("fix it");
      expect(showError).not.toHaveBeenCalled();
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("stays as typed when no provider that has it is available", async () => {
    const { slot } = await mount(THREAD, undefined, [...PROVIDERS, { ...CODEX, available: false }]);
    try {
      await settle();
      await slot.setComposerText("#persistent fix it");
      await settle();
      expect(slot.composer.selections).toEqual([]);
      expect(slot.composer.draft.text).toBe("#persistent fix it");
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("follows the model typed before it, in a thread's composer", async () => {
    const { slot } = await mount(THREAD, () => ({ models: [ASTRA] }), [...PROVIDERS, CODEX]);
    try {
      await settle();
      await slot.setComposerText("#astra #persistent fix it");
      await settle();
      expect(slot.composer.selections).toMatchObject([ASTRA, { reasoningLevel: "persistent" }]);
      expect(slot.composer.draft.text).toBe("fix it");
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it.each(["pasted", "typed"])(
    "waits in a cold popup for the model %s before it",
    async (entered) => {
      const { stars, finish } = lateStars();
      const { slot } = await mount({ kind: "new-thread", projectId: "p1" }, stars, [
        ...PROVIDERS,
        CODEX,
      ]);
      try {
        if (entered === "typed") {
          await slot.setComposerText("#astra ");
          await settle();
        }
        await slot.setComposerText("#astra #persistent ");
        await settle();
        expect(slot.composer.selections).toEqual([]);
        await finish();
        await settle();
        const set = slot.composer.selections.flatMap(({ model, reasoningLevel }) => [
          ...(model ? [model] : []),
          ...(reasoningLevel ? [reasoningLevel] : []),
        ]);
        expect(set).toEqual(["gpt-6.3-astra", "persistent"]);
        expect(slot.composer.draft.text).toBe("");
      } finally {
        slot.lifecycle.unmount();
      }
    },
  );

  it("applies without the word before it when no list arrives to claim that word", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { slot } = await mount({ kind: "new-thread", projectId: "p1" }, lateStars().stars, [
      ...PROVIDERS,
      CODEX,
    ]);
    try {
      await slot.setComposerText("#foo #high draft");
      await act(async () => vi.advanceTimersByTimeAsync(4_000));
      expect(slot.composer.selections).toEqual([]);
      await act(async () => vi.advanceTimersByTimeAsync(1_500));
      expect(slot.composer.selections).toMatchObject([{ reasoningLevel: "high" }]);
      expect(slot.composer.draft.text).toBe("#foo draft");
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("leaves a held effort alone once it is edited", async () => {
    const { stars, finish } = lateStars();
    const { slot } = await mount({ kind: "new-thread", projectId: "p1" }, stars, [
      ...PROVIDERS,
      CODEX,
    ]);
    try {
      await slot.setComposerText("#astra #high draft");
      await settle();
      await slot.setComposerText("#astra high draft");
      await finish();
      await settle();
      expect(slot.composer.selections).toMatchObject([ASTRA]);
      expect(slot.composer.selections.some((s) => s.reasoningLevel)).toBe(false);
      expect(slot.composer.draft.text).toBe("high draft");
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("does not wait for a number, which never names a model", async () => {
    const { slot } = await mount({ kind: "new-thread", projectId: "p1" }, lateStars().stars, [
      ...PROVIDERS,
      CODEX,
    ]);
    try {
      await slot.setComposerText("Fix #5 #persistent draft");
      await settle();
      expect(slot.composer.selections).toMatchObject([{ reasoningLevel: "persistent" }]);
      expect(slot.composer.draft.text).toBe("Fix #5 draft");
    } finally {
      slot.lifecycle.unmount();
    }
  });
});
