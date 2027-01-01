// @vitest-environment jsdom
// The parts of the composer that load after it: what stands in for each until its code arrives,
// where focus goes when it does, and what a failed load says.
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { TooltipProvider } from "@bb-plugins/ui/tooltip";
import type { ComposerAttachment } from "@get-bb/plugin-sdk/app";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { MentionMenuSlot } from "../mentions/MentionMenuSlot";
import { useModelCatalog } from "../model-picker/catalog";
import { ModelPicker } from "../model-picker/ModelPicker";
import { TraitsPicker } from "../model-picker/TraitsPicker";
import { resetWindow } from "../../../test/reset-window";
import { AttachmentRow } from "./AttachmentRow";
import { ComposerHandleProvider, usePickerComposer } from "./composer-handle";

/** Holds every part's code back until `arrive`, or fails it. */
const network = vi.hoisted(() => {
  const waiting: { resolve(): void; reject(cause: Error): void }[] = [];
  return {
    waiting,
    fetch: async (original: () => Promise<object>) => {
      await new Promise<void>((resolve, reject) => waiting.push({ resolve, reject }));
      return original();
    },
  };
});
vi.mock("./AttachmentTiles", network.fetch);
vi.mock("../mentions/MentionMenu", network.fetch);
vi.mock("../model-picker/ModelPickerContent", network.fetch);
vi.mock("../model-picker/TraitsPanel", network.fetch);

async function requested() {
  await vi.waitFor(() => expect(network.waiting).toHaveLength(1));
  return network.waiting.shift()!;
}
const arrive = async () => (await requested()).resolve();

const shimmers = (root: ParentNode) => root.querySelectorAll(".animate-pulse").length;

afterEach(() => {
  cleanup();
  resetWindow();
});

const newThread = { scope: { kind: "new-thread" as const, projectId: "p1" } };

describe("the attachments", () => {
  const picture = { type: "localImage", path: "/a/shot.png", name: "shot.png", sizeBytes: 1 };
  const file = { type: "localFile", path: "/a/notes.pdf", name: "notes.pdf", sizeBytes: 1 };
  let attach: (attachments: ComposerAttachment[]) => void;
  function Row() {
    const [attachments, setAttachments] = useState<ComposerAttachment[]>([]);
    attach = setAttachments;
    return (
      <AttachmentRow
        attachments={attachments}
        expandedImagePath={null}
        onExpandedImagePathChange={() => {}}
      />
    );
  }
  it("holds their places, and keeps other plugins' slot mounted when they arrive", async () => {
    const component = () => (
      <ComposerHandleProvider>
        <Row />
      </ComposerHandleProvider>
    );
    const slot = renderSlot(
      { component },
      {},
      {
        composer: { ...newThread, text: "" },
        composerRenderer: {
          attachmentSrc: (path: string) => path,
          input: { resolveMentionLink: () => null },
        } as never,
      },
    );
    const row = slot.container.querySelector("[data-t3-attachments]")!;
    const contextSlot = row.querySelector("[data-composer-context-slot]");
    expect(row.children).toHaveLength(1);
    expect(network.waiting).toHaveLength(0);

    act(() => attach([picture, file] as ComposerAttachment[]));
    const sizes = () => [...row.children].map((tile) => tile.className.match(/w-\[\d+px\]/)?.[0]);
    // Files come first, whichever was attached first.
    expect(sizes()).toEqual(["w-[160px]", "w-[120px]", undefined]);
    expect(shimmers(row)).toBe(2);

    await arrive();
    await slot.findByAltText("shot.png");
    slot.getByText("notes.pdf");
    expect(sizes()).toEqual(["w-[160px]", "w-[120px]", undefined]);
    expect(row.querySelector("[data-composer-context-slot]")).toBe(contextSlot);
  });
});

describe("the suggestion menu", () => {
  it("says when it could not load, and Retry loads it", async () => {
    const suggestions = { trigger: "mention", state: { kind: "results", groups: [] } } as const;
    const component = () => (
      <MentionMenuSlot
        state={{ ...suggestions, state: { ...suggestions.state, groups: [], refreshing: false } }}
        selectedIndex={0}
        listboxId="menu"
        onApply={() => {}}
        onRetry={() => {}}
      />
    );
    const slot = renderSlot({ component }, {});
    const frame = slot.container.firstElementChild!;
    expect(shimmers(frame)).toBe(5);
    const { className } = frame;

    (await requested()).reject(new Error("offline"));
    await screen.findByText("Could not show the suggestions");
    expect(shimmers(slot.container)).toBe(0);

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(shimmers(slot.container)).toBe(5);
    await arrive();
    await vi.waitFor(() => expect(shimmers(slot.container)).toBe(0));
    expect(slot.container.querySelector('[class*="mention-menu"]')!.className).toBe(className);
  });
});

describe("the model picker", () => {
  it("puts the caret in the search box when the models arrive after it opened", async () => {
    function Picker() {
      const catalog = useModelCatalog(usePickerComposer(), true);
      return <ModelPicker catalog={catalog} providerId="claude" model="Opus" onSelect={() => {}} />;
    }
    const component = () => (
      <ComposerHandleProvider>
        <TooltipProvider>
          <Picker />
        </TooltipProvider>
      </ComposerHandleProvider>
    );
    renderSlot({ component } as never, {}, {
      composer: { ...newThread, selection: { providerId: "claude", model: "Opus" } },
      rpc: { starredModels: () => ({ models: [] }) },
      sdk: { providers: { models: () => new Promise(() => {}) }, subscribe: () => () => {} },
    } as never);
    fireEvent.click(document.querySelector("[data-t3-model-picker-trigger]")!);
    const popover = await screen.findByRole("dialog", { name: "Model" });
    expect(shimmers(popover)).toBe(8);

    await arrive();
    const search = await screen.findByPlaceholderText("Search models...");
    await vi.waitFor(() => expect(document.activeElement).toBe(search));
    expect(screen.getByRole("dialog", { name: "Model" })).toBe(popover);
  });
});

describe("the effort panel", () => {
  it("takes the arrow keys once it arrives", async () => {
    const effort = {
      options: ["low", "high"].map((id) => ({ id, label: id, isDefault: id === "low" })),
      current: "low",
      currentLabel: "low",
    };
    const component = () => (
      <TooltipProvider>
        <TraitsPicker
          effort={effort}
          speed={null}
          daybreak={null}
          bbPicker={null}
          switchKey="opus"
          onEffortChange={() => {}}
          onSpeedChange={() => {}}
          error={null}
          onError={() => {}}
        />
      </TooltipProvider>
    );
    renderSlot({ component }, {});
    const pill = document.querySelector("[data-t3-traits-trigger]")!;
    fireEvent.pointerDown(pill, { button: 0, pointerType: "mouse" });
    const menu = await screen.findByRole("menu");
    expect(shimmers(menu)).toBe(2);
    fireEvent.keyDown(menu, { key: "ArrowRight" });
    expect(screen.queryByRole("menu")).toBe(menu);

    await arrive();
    const slider = await screen.findByRole("slider");
    fireEvent.keyDown(menu, { key: "ArrowRight" });
    expect(document.activeElement).toBe(slider);
  });
});
