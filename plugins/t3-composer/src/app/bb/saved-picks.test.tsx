// @vitest-environment jsdom
import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { ComposerSelection, PluginComposerApi } from "@get-bb/plugin-sdk/app";
import {
  applyPick,
  PopupPicksContext,
  savedPicks,
  savePicks,
  useFollowSavedPicks,
  type PopupPicks,
} from "./saved-picks";

const claude = { providerId: "claude-code", model: "opus", reasoningLevel: "high" };

/** Saves as bb's own New thread page does: the tab's value and the browser's. */
function bbSaves(key: string, value: string) {
  sessionStorage.setItem(`bb.promptbox.${key}`, value);
  localStorage.setItem(`bb.promptbox.${key}`, value);
}

function saveClaude() {
  bbSaves("provider", "claude-code");
  bbSaves("model-claude-code-1", "opus");
  bbSaves("reasoning-claude-code-1", "high");
}

/** A composer that applies whatever it is asked. */
function composerWith(selection: ComposerSelection) {
  const composer = {
    selection,
    setSelection: vi.fn(async (change: ComposerSelection) => {
      composer.selection = { ...composer.selection, ...change };
      return composer.selection;
    }),
  };
  return composer;
}
const popup = (following = true): PopupPicks => ({ following, applying: 0 });

it("keeps a Cloud pick local to its draft and never restores one into the next", async () => {
  bbSaves("provider", "devin");
  const cloud = { providerId: "devin-cloud", model: "devin-default" };
  const target = composerWith(claude);
  const result = await applyPick(target, { hand: null, popup: popup() }, claude, cloud);
  expect(result.applied?.providerId).toBe("devin-cloud");
  expect(savedPicks().providerId).toBe("devin");
  bbSaves("provider", "devin-cloud");
  expect(savedPicks().providerId).toBe("devin");
});

function clear() {
  localStorage.clear();
  sessionStorage.clear();
}
beforeEach(clear);
afterEach(clear);

it("reads bb's saved provider with that provider's model, effort and speed", () => {
  saveClaude();
  bbSaves("service-tier-codex-1", "fast");
  expect(savedPicks()).toEqual(claude);
  expect(savedPicks("codex")).toEqual(claude);
});

it("prefers this tab's value, where an empty one means unset", () => {
  saveClaude();
  sessionStorage.setItem("bb.promptbox.model-claude-code-1", "sonnet");
  expect(savedPicks().model).toBe("sonnet");
  sessionStorage.setItem("bb.promptbox.provider", "");
  expect(savedPicks()).toEqual({});
  expect(savedPicks("codex")).toEqual({ providerId: "codex" });
});

it("saves a pick where bb's page reads it, for this tab and new ones", async () => {
  saveClaude();
  await applyPick(composerWith(claude), { hand: null, popup: popup() }, claude, {
    providerId: "codex",
    model: "sol",
  });
  for (const storage of [sessionStorage, localStorage]) {
    expect(storage.getItem("bb.promptbox.provider")).toBe("codex");
    expect(storage.getItem("bb.promptbox.model-codex-1")).toBe("sol");
  }
  expect(sessionStorage.getItem("bb.promptbox.model-claude-code-1")).toBe("opus");
});

it("keeps the project's provider when only a model or an effort is picked under it", () => {
  savePicks(claude, { ...claude, model: "sonnet" });
  expect(savedPicks()).toEqual({});
  expect(savedPicks("claude-code")).toEqual({ ...claude, model: "sonnet" });
  savePicks(claude, { ...claude, reasoningLevel: "low" }, { reasoningLevel: "low" });
  expect(savedPicks("claude-code").reasoningLevel).toBe("low");
});

it("brings back a provider's saved picks on a switch, without failing one it refuses", async () => {
  bbSaves("model-codex-1", "retired");
  bbSaves("reasoning-codex-1", "high");
  const composer = composerWith(claude);
  composer.setSelection.mockImplementation(async (change) => ({ ...change, model: "sol" }));
  const { error } = await applyPick(composer, { hand: null, popup: popup(false) }, claude, {
    providerId: "codex",
    model: undefined,
  });
  expect(composer.setSelection).toHaveBeenCalledWith({
    providerId: "codex",
    model: "retired",
    reasoningLevel: "high",
  });
  expect(error).toBeNull();
});

it("saves nothing for a refused pick, or for a default bb filled in", async () => {
  saveClaude();
  const composer = composerWith(claude);
  composer.setSelection.mockImplementation(async () => claude);
  const { error } = await applyPick(composer, { hand: null, popup: popup() }, claude, {
    model: "gone",
  });
  expect(error).toContain("model");
  composer.setSelection.mockImplementation(async () => ({
    projectId: "b",
    providerId: "codex",
    model: "sol",
  }));
  await applyPick(composer, { hand: null, popup: popup(false) }, claude, { projectId: "b" });
  expect(savedPicks()).toEqual(claude);
});

it("leaves saving to bb outside the popup", async () => {
  await applyPick(composerWith(claude), { hand: null, popup: null }, claude, {
    providerId: "codex",
    model: "sol",
  });
  expect(localStorage).toHaveLength(0);
});

function follow(initial: ComposerSelection, picks: PopupPicks) {
  const composer = composerWith(initial);
  const hook = renderHook(
    ({ ready }) => useFollowSavedPicks(composer as unknown as PluginComposerApi, ready),
    {
      initialProps: { ready: false },
      wrapper: ({ children }) => (
        <PopupPicksContext.Provider value={picks}>{children}</PopupPicksContext.Provider>
      ),
    },
  );
  return { composer, ...hook };
}

it("applies the saved model once bb resolves the project's provider", async () => {
  bbSaves("model-codex-1", "sol");
  const { composer, rerender } = follow({ providerId: "codex", model: "default" }, popup());
  expect(composer.setSelection).not.toHaveBeenCalled();
  rerender({ ready: true });
  expect(composer.setSelection).toHaveBeenCalledExactlyOnceWith({
    providerId: "codex",
    model: "sol",
  });
});

it("keeps the last pick when another project resets the composer", async () => {
  saveClaude();
  const { composer, rerender } = follow({ ...claude, projectId: "a" }, popup());
  rerender({ ready: true });
  expect(composer.setSelection).not.toHaveBeenCalled();
  composer.selection = { projectId: "b", providerId: "codex", model: "sol" };
  rerender({ ready: true });
  await waitFor(() => expect(composer.selection).toEqual({ ...claude, projectId: "b" }));
});

it("leaves a popup opened on its own selection alone", () => {
  saveClaude();
  const { composer, rerender } = follow({ providerId: "codex", model: "sol" }, popup(false));
  rerender({ ready: true });
  expect(composer.setSelection).not.toHaveBeenCalled();
});

it("does not undo a direct Cloud toggle when its models load or the project changes", () => {
  saveClaude();
  const { composer, rerender } = follow({ ...claude, projectId: "a" }, popup());
  rerender({ ready: true });
  composer.selection = { providerId: "devin-cloud", model: "devin-default", projectId: "a" };
  rerender({ ready: false });
  rerender({ ready: true });
  composer.selection = { ...composer.selection, projectId: "b" };
  rerender({ ready: true });
  expect(composer.setSelection).not.toHaveBeenCalled();
  expect(savedPicks()).toEqual(claude);
});
