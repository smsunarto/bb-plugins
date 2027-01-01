// @vitest-environment jsdom
// A composer opening on a draft that is already there, as when bb shows a thread again.
import { cleanup } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { ExperimentalComposerInput } from "@get-bb/plugin-sdk/app";
import { PHONE_MEDIA, stubMatchMedia } from "../../../test-setup";
import { resetWindow } from "../../../test/reset-window";
import { TriggerTracker } from "../mentions/trigger-tracker";

afterEach(() => {
  cleanup();
  resetWindow();
});

it.each(["Look at @src", "/rev"])("opens no menu for the %j it ends in", async (text) => {
  stubMatchMedia(PHONE_MEDIA);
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
  const set = vi.spyOn(TriggerTracker.prototype, "set");
  const app = await loadPluginApp(() => import("../app"));
  const slot = renderSlot(
    app.composers[0]!,
    {},
    {
      composer: {
        scope: { kind: "thread", threadId: "t1", projectId: "p1", environmentId: null },
        text,
      },
      composerRenderer: {
        input,
        inputLocked: false,
        focusComposerShortcut: null,
        decorationSources: [],
        threadLinks: { parse: () => null, cached: () => null, resolve: async () => {} },
        clipboard: { readMessage: () => null, readMessageImage: async () => new File([], "") },
        dispatchAppCommandKey: () => false,
        showError: vi.fn(),
        attachmentSrc: (path) => path,
      },
      rpc: { starredModels: () => ({ models: [] }) },
    },
  );
  await vi.waitFor(() => expect(slot.container.querySelector(".ProseMirror")).not.toBeNull());
  expect(slot.container.querySelector(".ProseMirror")!.textContent).toBe(text);
  expect(set.mock.calls.filter(([menu]) => menu !== null)).toEqual([]);
});
