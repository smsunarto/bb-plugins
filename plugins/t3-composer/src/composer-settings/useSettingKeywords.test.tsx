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
import { waitFor } from "@testing-library/react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type {
  ExperimentalComposerInput,
  ExperimentalComposerRendererApi,
  PluginComposerScope,
} from "@get-bb/plugin-sdk/app";
import { resetMachineDataForTest } from "../machine-picker/machine-data";
import * as catalogStore from "../model-picker/catalog";
import { noteTyped } from "./useSettingKeywords";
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
  { providers = PROVIDERS as object[], popup = scope.kind === "new-thread", sdk = {} } = {},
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
    popup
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
      sdk: { subscribe: () => () => {}, ...sdk },
      providers: { status: "ready", providers: providers as never },
      rpc: {
        starredModels: stars,
        changeStarredModels: () => ({ models: [] }),
      },
    },
  );
  return { slot, showError };
}

/** Typing, which the editor reports. Text set without that was put in by code. */
function typeText(slot: Awaited<ReturnType<typeof mount>>["slot"], text: string) {
  noteTyped(text);
  return slot.setComposerText(text);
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
      await typeText(slot, "#high fix it");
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
      await typeText(slot, "#high fix it");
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
      await typeText(slot, "#opus ");
      await settle();
      expect(slot.composer.selections).toEqual([]);
      await typeText(slot, edited ? "#other draft" : "#opus draft");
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
      await typeText(slot, text);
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

describe("a machine's short form", () => {
  const host = (id: string, name: string, status = "connected") => ({
    id,
    name,
    type: "persistent",
    status,
  });
  const HOSTS = [
    host("host_pmac", "Personal Mac"),
    host("host_dmac", "Dev Mac"),
    host("host_dpc", "Dev PC"),
    host("host_omac", "Old Mac", "disconnected"),
  ];
  const requires = {
    gitCheckout: false,
    gitRemote: false,
    projectCheckout: false,
    projectless: false,
  };
  const worktree = {
    id: "worktree",
    displayName: "Worktree",
    machineProviderId: null,
    machineAvailability: {},
    requires,
  };
  const sdkWith = (hosts: () => Promise<unknown>) => ({
    projects: {
      list: async () => [{ id: "proj_web", name: "alpha-web", kind: "standard" }],
      get: async () => ({ kind: "standard", sources: [], gitRemoteUrl: null }),
    },
    hosts: { list: hosts },
    environments: { listProviders: async () => [worktree] },
  });
  const NEW_THREAD: PluginComposerScope = { kind: "new-thread", projectId: "p1" };
  const onMachine = (hostId: string) => ({
    environment: { machine: { type: "existing", hostId } },
  });
  let listed: { mockRestore: () => void };

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    resetStarredModelsForTest();
    catalogStore.forgetCatalogs();
    resetMachineDataForTest();
    listed = vi.spyOn(catalogStore, "useListedProviders").mockReturnValue(PROVIDERS as never);
  });
  afterEach(() => listed.mockRestore());

  describe.each([
    { name: "New thread page", popup: false },
    { name: "New thread popup", popup: true },
  ])("in the $name", ({ popup }) => {
    it.each([
      ["#pmac", "host_pmac"],
      ["#dmac", "host_dmac"],
      ["#DPC", "host_dpc"],
    ])("%s picks its machine after the project typed before it", async (word, hostId) => {
      const { slot, showError } = await mount(NEW_THREAD, undefined, {
        popup,
        sdk: sdkWith(async () => HOSTS),
      });
      try {
        await settle();
        await typeText(slot, `#web ${word} fix it`);
        await waitFor(() => expect(slot.composer.draft.text).toBe("fix it"));
        expect(slot.composer.selections).toMatchObject([
          { projectId: "proj_web" },
          onMachine(hostId),
        ]);
        expect(showError).not.toHaveBeenCalled();
      } finally {
        slot.lifecycle.unmount();
      }
    });

    it("says an offline machine is offline, and keeps the word", async () => {
      const { slot, showError } = await mount(NEW_THREAD, undefined, {
        popup,
        sdk: sdkWith(async () => HOSTS),
      });
      try {
        await settle();
        await typeText(slot, "#omac fix it");
        await waitFor(() =>
          expect(showError).toHaveBeenCalledExactlyOnceWith("Old Mac is offline."),
        );
        expect(slot.composer.selections).toEqual([]);
        expect(slot.composer.draft.text).toBe("#omac fix it");
      } finally {
        slot.lifecycle.unmount();
      }
    });

    it("typed before the machines load, waits in the popup and stays as text on the page", async () => {
      let load!: () => void;
      const hosts = new Promise((resolve) => {
        load = () => resolve(HOSTS);
      });
      const { slot } = await mount(NEW_THREAD, undefined, { popup, sdk: sdkWith(() => hosts) });
      try {
        await settle();
        await typeText(slot, "#web #dmac fix it");
        await settle();
        expect(slot.composer.selections).toEqual([]);
        await act(async () => load());
        await settle();
        await waitFor(() =>
          expect(slot.composer.draft.text).toBe(popup ? "fix it" : "#web #dmac fix it"),
        );
        expect(slot.composer.selections).toMatchObject(
          popup ? [{ projectId: "proj_web" }, onMachine("host_dmac")] : [],
        );
      } finally {
        slot.lifecycle.unmount();
      }
    });
  });

  it("cannot move an existing thread", async () => {
    const { slot, showError } = await mount(
      { kind: "thread", threadId: "t1", projectId: "p1", environmentId: null },
      undefined,
      { sdk: sdkWith(async () => HOSTS) },
    );
    try {
      await settle();
      await typeText(slot, "#dmac fix it");
      await waitFor(() =>
        expect(showError).toHaveBeenCalledExactlyOnceWith(
          "Only a new thread can change its machine.",
        ),
      );
      expect(slot.composer.selections).toEqual([]);
      expect(slot.composer.draft.text).toBe("#dmac fix it");
    } finally {
      slot.lifecycle.unmount();
    }
  });
});

// workaround:t3-composer/codex-persistent-effort begin
describe("#persistent, which bb's Codex provider does not declare", () => {
  const CODEX = { ...PROVIDERS[0], id: "codex", displayName: "Codex" };
  const ASTRA = { providerId: "codex", model: "gpt-6.3-astra" };
  const NEW_THREAD: PluginComposerScope = { kind: "new-thread", projectId: "p1" };
  const THREAD: PluginComposerScope = {
    kind: "thread",
    threadId: "t1",
    projectId: "p1",
    environmentId: null,
  };

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    resetStarredModelsForTest();
    catalogStore.forgetCatalogs();
    resetMachineDataForTest();
  });

  it.each([
    { name: "a new thread", scope: NEW_THREAD, popup: false },
    { name: "a thread", scope: THREAD, popup: false },
    { name: "the New thread popup", scope: NEW_THREAD, popup: true },
  ])("sets the effort after the model typed before it in $name", async ({ scope, popup }) => {
    const providers = [...PROVIDERS, CODEX];
    const listed = vi.spyOn(catalogStore, "useListedProviders").mockReturnValue(providers as never);
    const { slot, showError } = await mount(scope, () => ({ models: [ASTRA] }), {
      providers,
      popup,
    });
    try {
      await settle();
      await typeText(slot, "#astra #Persistent fix it");
      await settle();
      expect(slot.composer.selections).toMatchObject([ASTRA, { reasoningLevel: "persistent" }]);
      expect(slot.composer.draft.text).toBe("fix it");
      expect(showError).not.toHaveBeenCalled();
    } finally {
      slot.lifecycle.unmount();
      listed.mockRestore();
    }
  });

  it("stays as typed while Codex is unavailable", async () => {
    const providers = [...PROVIDERS, { ...CODEX, available: false }];
    const { slot } = await mount(THREAD, undefined, { providers });
    try {
      await settle();
      await typeText(slot, "#persistent fix it");
      await settle();
      expect(slot.composer.selections).toEqual([]);
      expect(slot.composer.draft.text).toBe("#persistent fix it");
    } finally {
      slot.lifecycle.unmount();
    }
  });
});
// workaround:t3-composer/codex-persistent-effort end
