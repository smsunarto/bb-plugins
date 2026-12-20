// @vitest-environment jsdom
import { useMemo } from "react";
import { renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ComposerSelection, PluginComposerApi } from "@get-bb/plugin-sdk/app";
import type { CatalogModel } from "../model-picker/catalog";
import { PopupSeed, rememberEffort, requestEffort, resolveEffort, usePopupEffort } from "./effort";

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
  const request = { current: seed?.reasoningLevel ? null : seed };
  const value = seed && { request };
  const hook = renderHook((model: CatalogModel | undefined) => usePopupEffort(composer, model), {
    initialProps: undefined as CatalogModel | undefined,
    wrapper: ({ children }) => (
      <PopupSeed.Provider value={useMemo(() => value, [])}>{children}</PopupSeed.Provider>
    ),
  });
  return { ...hook, setSelection, selection, request };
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
  expect(resolveEffort({ providerId: "codex", model: "one" }, catalog)).toBe("high");
  expect(resolveEffort({ providerId: "other", model: "one" }, catalog)).toBeUndefined();
  expect(
    resolveEffort({ providerId: "codex", model: "two" }, { ...catalog, model: "two" }),
  ).toBeUndefined();
  for (const seed of [null, { ...choice, reasoningLevel: "low" }]) {
    const popup = open(seed);
    popup.rerender(catalog);
    expect(popup.setSelection).not.toHaveBeenCalled();
  }
  expect(localStorage.getItem(storageKey)).toBe("high");
});

it("resolves a provider-only request against bb's selected model, even after a cold switch", () => {
  const popup = open();
  popup.rerender(catalog);
  const next = { providerId: "second", model: "other", reasoningLevel: "high" };
  rememberEffort(next);
  expect(requestEffort(popup.request, { providerId: next.providerId })).toEqual({
    providerId: "second",
  });
  popup.selection.providerId = next.providerId;
  popup.rerender(undefined);
  expect(popup.setSelection).not.toHaveBeenCalled();
  popup.selection.model = next.model;
  popup.rerender({ ...catalog, model: next.model });
  expect(popup.setSelection).toHaveBeenCalledWith({ reasoningLevel: "high" });
  popup.rerender(undefined);
  popup.rerender({ ...catalog, model: next.model });
  expect(popup.setSelection).toHaveBeenCalledTimes(1);
});

it("an explicit preset supersedes an unresolved choice without changing storage", () => {
  const popup = open();
  rememberEffort(choice);
  const preset = { ...choice, reasoningLevel: "low" };
  Object.assign(popup.selection, requestEffort(popup.request, preset));
  popup.rerender(catalog);
  expect(popup.setSelection).not.toHaveBeenCalled();
  expect(resolveEffort({ providerId: "codex", model: "one" }, catalog)).toBe("high");
});
