// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { popupModel, rememberModel } from "./model";
import { rememberEffort } from "./effort";

afterEach(() => localStorage.clear());

it("keeps an explicit provider and model independent of effort and incomplete picks", () => {
  expect(popupModel()).toEqual({});
  const selection = { providerId: "codex", model: "one", reasoningLevel: "high" };
  rememberModel(selection);
  rememberEffort({ ...selection, model: "two" });
  rememberModel({ providerId: "other" });
  expect(popupModel()).toEqual({ providerId: "codex", model: "one" });
  rememberModel({ providerId: "other", model: "one" });
  expect(popupModel()).toEqual({ providerId: "other", model: "one" });
});

it.each(["{", "null", '["","one"]', '["codex",1]'])("ignores unusable storage %s", (raw) => {
  localStorage.setItem("t3-composer:popup-model", raw);
  expect(popupModel()).toEqual({});
});
