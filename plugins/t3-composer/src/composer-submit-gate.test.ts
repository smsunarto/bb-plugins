import { describe, expect, it } from "vite-plus/test";
import type { ExperimentalComposerAction } from "@get-bb/plugin-sdk/app";
import { canRunAction, type ComposerSubmitContext } from "./composer-submit-gate";

const send: ExperimentalComposerAction = {
  kind: "send",
  requiresInput: true,
  shortcut: { label: "Enter", ariaKeyshortcuts: "Enter" },
  run: () => {},
};
const steer: ExperimentalComposerAction = { ...send, kind: "steer", requiresInput: false };

const idle: ComposerSubmitContext = {
  hasSubmittableInput: true,
  isAttaching: false,
  isSubmitting: false,
  voiceActive: false,
  disabled: false,
};

describe("canRunAction", () => {
  it("lets an idle composer with a draft submit", () => {
    expect(canRunAction(send, idle)).toBe(true);
  });

  it.each<[string, Partial<ComposerSubmitContext>]>([
    ["while an upload runs", { isAttaching: true }],
    ["while the host disables it", { disabled: true }],
    ["while voice input shows", { voiceActive: true }],
    ["while a submit is under way", { isSubmitting: true }],
    ["with an empty draft", { hasSubmittableInput: false }],
  ])("blocks a send %s", (_name, blocked) => {
    expect(canRunAction(send, { ...idle, ...blocked })).toBe(false);
  });

  it("lets a steer run on an empty draft", () => {
    expect(canRunAction(steer, { ...idle, hasSubmittableInput: false })).toBe(true);
  });

  it("lets a finished voice transcript through while voice input is still shown", () => {
    const ctx = { ...idle, voiceActive: true };
    expect(canRunAction(send, ctx, { allowVoice: true })).toBe(true);
  });
});
