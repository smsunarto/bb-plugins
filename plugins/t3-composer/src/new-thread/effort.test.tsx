// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ComposerSelection, PluginComposerApi } from "@get-bb/plugin-sdk/app";
import type { CatalogModel } from "../model-picker/catalog";
import { PopupSeed, rememberEffort, savedEffort, usePopupEffort } from "./effort";

const choice = { providerId: "codex", model: "one", reasoningLevel: "high" };
const catalog = {
  model: "one",
  defaultReasoningEffort: "low",
  supportedReasoningEfforts: ["low", "high"].map((reasoningEffort) => ({
    reasoningEffort,
    description: "",
  })),
} as CatalogModel;
afterEach(() => localStorage.clear());

function open(seed: ComposerSelection | null = {}) {
  const setSelection = vi.fn(async (change: ComposerSelection) => change);
  const selection = { ...choice, reasoningLevel: "medium" };
  const composer = { selection, setSelection } as unknown as PluginComposerApi;
  const hook = renderHook((model: CatalogModel | undefined) => usePopupEffort(composer, model), {
    initialProps: undefined as CatalogModel | undefined,
    wrapper: ({ children }) => <PopupSeed.Provider value={seed}>{children}</PopupSeed.Provider>,
  });
  return { ...hook, setSelection, selection };
}

it("restores only the active popup provider/model once its catalog arrives, including after remount", () => {
  rememberEffort(choice);
  const first = open();
  expect(first.setSelection).not.toHaveBeenCalled();
  first.rerender(catalog);
  expect(first.setSelection).toHaveBeenCalledWith({ reasoningLevel: "high" });
  first.selection.reasoningLevel = "low";
  first.rerender(catalog);
  first.selection.providerId = "other";
  first.rerender(catalog);
  first.selection.providerId = "codex";
  rememberEffort({ ...choice, model: "two", reasoningLevel: "high" });
  // An explicit preset switches models and selects low in one request.
  first.selection.model = "two";
  first.rerender({ ...catalog, model: "two" });
  expect(first.setSelection).toHaveBeenCalledTimes(1);
  first.unmount();
  const next = open();
  next.rerender(catalog);
  expect(next.setSelection).toHaveBeenCalledWith({ reasoningLevel: "high" });
});

it("uses the model default for an obsolete effort without replacing the saved pick", () => {
  rememberEffort({ ...choice, reasoningLevel: "ultra" });
  const popup = open();
  popup.rerender(catalog);
  expect(popup.setSelection).toHaveBeenCalledWith({ reasoningLevel: "low" });
});

it("leaves previous preferences, explicit draft seeds and ordinary composers alone", () => {
  const storageKey = 't3-composer:popup-effort:["codex","one"]';
  const fresh = open();
  fresh.rerender(catalog);
  expect(fresh.setSelection).not.toHaveBeenCalled();
  expect(localStorage.getItem(storageKey)).toBeNull();
  localStorage.setItem(storageKey, "high");
  expect(savedEffort("codex", catalog)).toBe("high");
  expect(savedEffort("other", catalog)).toBeUndefined();
  expect(savedEffort("codex", { ...catalog, model: "two" })).toBeUndefined();
  for (const seed of [null, { ...choice, reasoningLevel: "low" }]) {
    const popup = open(seed);
    popup.rerender(catalog);
    expect(popup.setSelection).not.toHaveBeenCalled();
  }
  expect(localStorage.getItem(storageKey)).toBe("high");
});
