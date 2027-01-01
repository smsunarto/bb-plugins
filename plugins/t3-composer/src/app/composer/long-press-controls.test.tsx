// @vitest-environment jsdom
// The composer's touch controls whose tooltip never shows on a phone open bb's long-press
// drawer: the context chip and the file tile, mounted in the real composer.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type {
  ComposerAttachment,
  ComposerMention,
  ExperimentalComposerAttachments,
  ExperimentalComposerInput,
  ExperimentalComposerRendererApi,
} from "@get-bb/plugin-sdk/app";
import { PHONE_MEDIA, stubMatchMedia } from "../../../test-setup";
import { AgentSwitchRow } from "../model-picker/AgentSwitchRow";
import { preloadChunks } from "./chunks";
import { drawerHeader, drawerRows, openDrawer, touchHold, touchTap } from "../../../test/touch";

async function mountComposer(
  composer: { text?: string; mentions?: readonly ComposerMention[] },
  attachments?: ExperimentalComposerAttachments,
  resolveMentionLink: ExperimentalComposerInput["resolveMentionLink"] = () => null,
) {
  const input: ExperimentalComposerInput = {
    surface: "thread",
    executionControls: null,
    mentionTriggers: ["@"],
    commandTriggers: ["/"],
    resolveMentionLink,
    mentionMenuPlacement: "top",
    attachments,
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
    showError: vi.fn(),
    attachmentSrc: (path) => path,
  };
  const app = await loadPluginApp(() => import("../app"));
  const replacement = app.composers[0];
  if (!replacement) throw new Error("Composer replacement was not registered");
  return renderSlot(
    replacement,
    {},
    {
      composer: {
        scope: { kind: "thread", threadId: "t1", projectId: "p1", environmentId: null },
        ...composer,
      },
      composerRenderer: renderer,
      rpc: {
        starredModels: () => ({ models: [] }),
        changeStarredModels: () => ({ models: [] }),
      },
    },
  );
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const annotation = (from: number, label: string, id: string): ComposerMention => ({
  kind: "plugin",
  pluginId: "agentation",
  provider: "annotation",
  id,
  label,
  from,
  to: from + 1,
});

/** Whether the editor has focus. */
const editorFocused = () => document.activeElement?.getAttribute("contenteditable") === "true";

beforeAll(preloadChunks);

describe("long-press on composer controls", () => {
  it("lists a context chip's annotations and removes them, back to the editor", async () => {
    stubMatchMedia(PHONE_MEDIA);
    const slot = await mountComposer({
      text: "@ @ fix these",
      mentions: [annotation(0, "Header overlaps", "a1"), annotation(2, "Tighten spacing", "a2")],
    });
    try {
      const chip = slot.container.querySelector("[data-t3-context-chip]");
      expect(chip?.textContent).toContain("2 annotations");
      expect(chip!.firstElementChild!.classList.contains("select-none")).toBe(true);
      slot.container.querySelector<HTMLElement>('[contenteditable="true"]')!.focus();
      vi.useFakeTimers();
      touchHold(chip!.firstElementChild!);

      const drawer = openDrawer()!;
      expect(drawerHeader(drawer)?.textContent).toBe("Header overlaps\nTighten spacing");
      expect(drawerRows(drawer).map((row) => row.textContent)).toEqual(["Remove"]);

      touchTap(drawerRows(drawer)[0]!);
      act(() => {
        vi.advanceTimersByTime(50);
      });
      expect(slot.container.querySelector("[data-t3-context-chip]")).toBeNull();
      expect(editorFocused()).toBe(true);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("names a file tile in full, opens it, and removes the file", async () => {
    stubMatchMedia(PHONE_MEDIA);
    const name = "a-really-long-attachment-file-name-for-verification.txt";
    const attachment: ComposerAttachment = { type: "localFile", path: `/uploads/${name}`, name };
    const onUpdate = vi.fn();
    const open = vi.fn();
    const slot = await mountComposer(
      { text: "see file" },
      { items: [attachment], onUpdate },
      (link) => (link.kind === "attachment" && link.path === attachment.path ? open : null),
    );
    try {
      const tile = slot.container.querySelector("[data-t3-attachment-file]");
      expect(tile).not.toBeNull();
      // A held finger must not start an iOS text selection on the file name.
      expect(tile!.classList.contains("select-none")).toBe(true);
      vi.useFakeTimers();
      touchHold(tile!);

      let drawer = openDrawer()!;
      expect(drawerHeader(drawer)?.textContent).toBe(name);
      expect(drawerRows(drawer).map((row) => row.textContent)).toEqual(["Open", "Remove"]);
      touchTap(drawerRows(drawer)[0]!);
      expect(open).toHaveBeenCalledOnce();

      touchHold(tile!);
      drawer = openDrawer()!;
      touchTap(drawerRows(drawer)[1]!);
      expect(onUpdate).toHaveBeenCalledOnce();
      const update = onUpdate.mock.calls[0]![0] as (
        items: readonly ComposerAttachment[],
      ) => readonly ComposerAttachment[];
      expect(update([attachment])).toEqual([]);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("offers no Open for a file tile bb cannot open", async () => {
    stubMatchMedia(PHONE_MEDIA);
    const attachment: ComposerAttachment = {
      type: "localFile",
      path: "/uploads/a.txt",
      name: "a.txt",
    };
    const slot = await mountComposer(
      { text: "see file" },
      { items: [attachment], onUpdate: vi.fn() },
    );
    try {
      vi.useFakeTimers();
      touchHold(slot.container.querySelector("[data-t3-attachment-file]")!);
      expect(drawerRows(openDrawer()!).map((row) => row.textContent)).toEqual(["Remove"]);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("explains the agent switch row, whose description was only its title", () => {
    vi.useFakeTimers();
    stubMatchMedia(PHONE_MEDIA);
    const onToggle = vi.fn();
    const { container } = render(
      <AgentSwitchRow
        failed={false}
        onRetry={() => {}}
        option={{ id: "daybreak", label: "Daybreak", description: "Plans before it edits." }}
        on={false}
        pending={false}
        large
        onToggle={onToggle}
      />,
    );
    const row = container.querySelector("[data-t3-agent-switch-row]")!;
    expect(row.classList.contains("select-none")).toBe(true);
    touchHold(row);
    // The click that ends the hold must not also flip the switch.
    fireEvent.click(row);

    const drawer = openDrawer()!;
    const header = drawerHeader(drawer)!;
    expect([...header.children].map((line) => line.textContent)).toEqual([
      "Daybreak",
      "Plans before it edits.",
    ]);
    // Its name is the title its header shows.
    expect(screen.getByRole("dialog", { name: "Daybreak" })).toBe(drawer);
    expect(drawerRows(drawer).map((item) => item.textContent)).toEqual(["Turn on Daybreak"]);
    expect(onToggle).not.toHaveBeenCalled();

    touchTap(drawerRows(drawer)[0]!);
    expect(onToggle).toHaveBeenCalledOnce();
  });

  it("says why a fixed agent switch cannot change", () => {
    vi.useFakeTimers();
    stubMatchMedia(PHONE_MEDIA);
    const onToggle = vi.fn();
    const { container } = render(
      <AgentSwitchRow
        failed={false}
        onRetry={() => {}}
        option={{
          id: "daybreak",
          label: "Daybreak",
          description: "Plans before it edits.",
          fixed: { on: false },
        }}
        on={false}
        pending={false}
        large
        onToggle={onToggle}
      />,
    );
    touchHold(container.querySelector("[data-t3-agent-switch-row]")!);

    const [row] = drawerRows(openDrawer()!);
    expect(row?.textContent).toBe("Turn on DaybreakSet by this model");
    expect(row?.hasAttribute("disabled") || row?.getAttribute("aria-disabled") === "true").toBe(
      true,
    );
    touchTap(row!);
    expect(onToggle).not.toHaveBeenCalled();
  });
});
