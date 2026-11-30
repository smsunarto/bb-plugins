// @vitest-environment jsdom
// The composer's touch controls whose tooltip never shows on a phone open bb's long-press
// drawer: the context chip and the file tile, mounted in the real composer.
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type {
  ComposerAttachment,
  ComposerMention,
  ExperimentalComposerAttachments,
  ExperimentalComposerInput,
  ExperimentalComposerRendererApi,
} from "@get-bb/plugin-sdk/app";
import { AgentSwitchRow } from "./model-picker/AgentSwitchRow";

const LONG_PRESS_MS = 700;

// jsdom has no PointerEvent, so fireEvent would drop pointerType and pointerId.
if (typeof window.PointerEvent !== "function") {
  class PointerEventPolyfill extends MouseEvent {
    readonly pointerId: number;
    readonly pointerType: string;
    readonly isPrimary: boolean;
    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 0;
      this.pointerType = init.pointerType ?? "";
      this.isPrimary = init.isPrimary ?? false;
    }
  }
  Reflect.set(window, "PointerEvent", PointerEventPolyfill);
}

/** A phone: coarse pointer, within the 767px compact breakpoint. */
function mockPhone() {
  vi.stubGlobal(
    "matchMedia",
    (query: string) =>
      ({
        matches: query === "(pointer: coarse)" || query === "(max-width: 767px)",
        media: query,
        addEventListener() {},
        removeEventListener() {},
        addListener() {},
        removeListener() {},
      }) as unknown as MediaQueryList,
  );
}

async function mountComposer(
  composer: { text?: string; mentions?: readonly ComposerMention[] },
  attachments?: ExperimentalComposerAttachments,
) {
  const input: ExperimentalComposerInput = {
    surface: "thread",
    executionControls: null,
    mentionTriggers: ["@"],
    commandTriggers: ["/"],
    resolveMentionLink: () => null,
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
      composer: { scope: { kind: "thread", threadId: "t1" }, ...composer },
      composerRenderer: renderer,
      rpc: {
        starredModels: () => ({ models: [] }),
        changeStarredModels: () => ({ models: [] }),
      },
    },
  );
}

async function hold(target: Element) {
  fireEvent.pointerDown(target, {
    pointerId: 1,
    pointerType: "touch",
    isPrimary: true,
    clientX: 10,
    clientY: 10,
  });
  await act(() => new Promise((resolve) => setTimeout(resolve, LONG_PRESS_MS + 50)));
  fireEvent.pointerUp(target, { pointerId: 1, pointerType: "touch", isPrimary: true });
  // The drawer renders its content a frame or two after it opens.
  await act(() => new Promise((resolve) => setTimeout(resolve, 300)));
}

/** A tap on a drawer row: the pointerdown that ends the hold's click suppression, then the click. */
async function tapRow(row: HTMLElement) {
  await act(async () => {
    fireEvent.pointerDown(row, { pointerId: 2, pointerType: "touch", isPrimary: true });
    fireEvent.pointerUp(row, { pointerId: 2, pointerType: "touch", isPrimary: true });
    fireEvent.click(row);
  });
}

function openDrawer() {
  const drawers = document.querySelectorAll('[data-persistent-drawer-content][data-state="open"]');
  const drawer = drawers[drawers.length - 1];
  if (!drawer) return null;
  return {
    header: drawer.querySelector("[data-t3-long-press-label]")?.textContent ?? null,
    rows: [...drawer.querySelectorAll<HTMLElement>('[role="menuitem"]')],
  };
}

afterEach(() => {
  cleanup();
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

describe("long-press on composer controls", () => {
  it("lists a context chip's annotations and removes them", async () => {
    mockPhone();
    const slot = await mountComposer({
      text: "@ @ fix these",
      mentions: [annotation(0, "Header overlaps", "a1"), annotation(2, "Tighten spacing", "a2")],
    });
    try {
      const chip = slot.container.querySelector("[data-t3-context-chip]");
      expect(chip?.textContent).toContain("2 annotations");
      expect(chip!.firstElementChild!.classList.contains("select-none")).toBe(true);
      await hold(chip!.firstElementChild!);

      const drawer = openDrawer();
      expect(drawer?.header).toBe("Header overlaps\nTighten spacing");
      expect(drawer?.rows.map((row) => row.textContent)).toEqual(["Remove"]);

      await tapRow(drawer!.rows[0]!);
      expect(slot.container.querySelector("[data-t3-context-chip]")).toBeNull();
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("names a file tile in full and removes the file", async () => {
    mockPhone();
    const name = "a-really-long-attachment-file-name-for-verification.txt";
    const attachment: ComposerAttachment = { type: "localFile", path: `/uploads/${name}`, name };
    const onUpdate = vi.fn();
    const slot = await mountComposer({ text: "see file" }, { items: [attachment], onUpdate });
    try {
      const tile = slot.container.querySelector("[data-t3-attachment-file]");
      expect(tile).not.toBeNull();
      // A held finger must not start an iOS text selection on the file name.
      expect(tile!.classList.contains("select-none")).toBe(true);
      await hold(tile!);

      const drawer = openDrawer();
      expect(drawer?.header).toBe(name);
      expect(drawer?.rows.map((row) => row.textContent)).toEqual(["Remove"]);

      await tapRow(drawer!.rows[0]!);
      expect(onUpdate).toHaveBeenCalledOnce();
      const update = onUpdate.mock.calls[0]![0] as (
        items: readonly ComposerAttachment[],
      ) => readonly ComposerAttachment[];
      expect(update([attachment])).toEqual([]);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("explains the agent switch row, whose description was only its title", async () => {
    mockPhone();
    const onToggle = vi.fn();
    const { container } = render(
      <AgentSwitchRow
        option={{ id: "daybreak", label: "Daybreak", description: "Plans before it edits." }}
        on={false}
        pending={false}
        large
        onToggle={onToggle}
      />,
    );
    const row = container.querySelector("[data-t3-agent-switch-row]")!;
    expect(row.classList.contains("select-none")).toBe(true);
    await hold(row);
    // The click that ends the hold must not also flip the switch.
    fireEvent.click(row);

    const drawer = openDrawer();
    expect(drawer?.header).toBe("Daybreak\nPlans before it edits.");
    expect(drawer?.rows.map((item) => item.textContent)).toEqual(["Turn on Daybreak"]);
    expect(onToggle).not.toHaveBeenCalled();

    await tapRow(drawer!.rows[0]!);
    expect(onToggle).toHaveBeenCalledOnce();
  });
});
