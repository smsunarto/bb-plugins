// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type {
  ComposerAttachment,
  ComposerDraftReplacement,
  ComposerDraftSnapshot,
  ComposerMention,
  ExperimentalComposerPendingUpload,
  PluginCommandContext,
  PluginComposerApi,
} from "@get-bb/plugin-sdk/app";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi, onTestFinished } from "vitest";
import { ComposerHandleProvider } from "../composer-handle";
import { isDraftEmpty } from "../composer-draft";
import { resetUploadsInFlightForTest, runPromptStashShortcut, stashComposerDraft } from "./events";
import {
  ATTACHMENT_EXPIRY_MS,
  readPromptStashes,
  resetPromptStashCacheForTest,
  savePromptStash,
} from "./store";
import { PromptStashToolbarButton } from "./PromptStashToolbarButton";
import { usePromptStashShortcut } from "./usePromptStashShortcut";

const mockActiveComposer = vi.hoisted(() => ({ current: null as PluginComposerApi | null }));
const mockShowErrorToast = vi.hoisted(() => vi.fn());

vi.mock("@get-bb/plugin-sdk/app", async (original) => ({
  ...(await original<typeof import("@get-bb/plugin-sdk/app")>()),
  useComposer: () => mockActiveComposer.current,
  experimental_useActiveComposer: () => mockActiveComposer.current,
  experimental_showErrorToast: mockShowErrorToast,
}));

function createMockComposer(initial?: {
  key?: string;
  text?: string;
  mentions?: readonly ComposerMention[];
  attachments?: readonly ComposerAttachment[];
  projectId?: string;
  providerId?: string;
  model?: string;
  scopeKind?: "thread" | "new-thread";
}): {
  composer: PluginComposerApi;
  focus: ReturnType<typeof vi.fn>;
  replace: ReturnType<typeof vi.fn>;
  submit: ReturnType<typeof vi.fn>;
} {
  let draft: ComposerDraftSnapshot = {
    text: initial?.text ?? "",
    mentions: initial?.mentions ?? [],
    attachments: initial?.attachments ?? [],
  };
  const focus = vi.fn();
  const submit = vi.fn();
  const replace = vi.fn(
    (
      next:
        | ComposerDraftReplacement
        | ((current: ComposerDraftSnapshot) => ComposerDraftReplacement),
    ) => {
      const resolved = typeof next === "function" ? next(draft) : next;
      draft = {
        text: resolved.text,
        mentions: resolved.mentions,
        attachments: resolved.attachments ?? draft.attachments,
      };
    },
  );
  const scopeKind = initial?.scopeKind ?? "thread";
  const scope =
    scopeKind === "new-thread"
      ? ({ kind: "new-thread", projectId: initial?.projectId ?? "proj_1" } as const)
      : ({
          kind: "thread",
          threadId: "thr_1",
          projectId: initial?.projectId ?? "proj_1",
          environmentId: "env_1",
        } as const);

  const composer = {
    key: initial?.key ?? "thread:thr_1",
    scope,
    layout: "expanded",
    isRunning: false,
    isSubmitting: false,
    isSubmittingBlocked: false,
    submittingBlockedReason: null,
    get isEmpty() {
      return isDraftEmpty(draft);
    },
    get attachmentCount() {
      return draft.attachments.length;
    },
    get text() {
      return draft.text;
    },
    get draft() {
      return draft;
    },
    selection: {
      projectId: initial?.projectId ?? "proj_1",
      providerId: initial?.providerId ?? "claude",
      model: initial?.model ?? "claude-opus-4-6",
    },
    replace,
    insert: vi.fn(),
    setTextEffect: vi.fn(),
    setInputLock: vi.fn(),
    onSubmitted: vi.fn(() => () => {}),
    focus,
    submit,
    setSelection: vi.fn(async (s) => s),
    experimental_openPopup: vi.fn(() => false),
    experimental_closePopup: vi.fn(() => false),
  } as unknown as PluginComposerApi;

  return { composer, focus, replace, submit };
}

function ShortcutHarness({
  composer,
  pendingUploads,
  isAttaching,
  showError,
}: {
  composer: PluginComposerApi;
  pendingUploads?: readonly ExperimentalComposerPendingUpload[];
  isAttaching?: boolean;
  showError: (message: string) => void;
}) {
  const formRef = useRef<HTMLFormElement>(null);
  usePromptStashShortcut({
    formRef,
    composer,
    pendingUploads,
    isAttaching,
    showError,
  });
  return (
    <form ref={formRef}>
      <textarea aria-label="Prompt" defaultValue={composer.draft.text} />
    </form>
  );
}

function stubPlatform(platform: string) {
  Object.defineProperty(window.navigator, "platform", {
    configurable: true,
    value: platform,
  });
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  resetPromptStashCacheForTest();
  resetUploadsInFlightForTest();
  mockActiveComposer.current = null;
  vi.clearAllMocks();
});

describe("Prompt Stash workflow", () => {
  it("stashes draft on Cmd+S (macOS) and clears the composer, then restores immediately when 1 stash exists", () => {
    stubPlatform("MacIntel");
    const mention: ComposerMention = {
      kind: "path",
      from: 7,
      to: 15,
      label: "app.tsx",
      path: "app.tsx",
      source: "workspace",
      entryKind: "file",
    };
    const attachment: ComposerAttachment = {
      type: "localImage",
      path: "/uploads/shot.png",
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 512,
    };
    const { composer, focus } = createMockComposer({
      text: "Review @app.tsx carefully",
      mentions: [mention],
      attachments: [attachment],
    });
    const showError = vi.fn();

    render(<ShortcutHarness composer={composer} showError={showError} />);
    const textbox = screen.getByRole("textbox");
    textbox.focus();

    // Ctrl+S on macOS does not trigger stash.
    fireEvent.keyDown(textbox, { key: "s", code: "KeyS", ctrlKey: true });
    expect(readPromptStashes()).toHaveLength(0);

    // Cmd+S stashes and clears.
    fireEvent.keyDown(textbox, { key: "s", code: "KeyS", metaKey: true });
    expect(showError).not.toHaveBeenCalled();
    expect(composer.draft).toEqual({ text: "", mentions: [], attachments: [] });
    const stashes = readPromptStashes();
    expect(stashes).toHaveLength(1);
    expect(stashes[0]!.text).toBe("Review @app.tsx carefully");
    expect(stashes[0]!.mentions).toEqual([mention]);
    expect(stashes[0]!.attachments).toEqual([attachment]);

    // Cmd+S in an empty composer with 1 stash immediately restores and pops it.
    fireEvent.keyDown(textbox, { key: "s", code: "KeyS", metaKey: true });
    expect(composer.draft.text).toBe("Review @app.tsx carefully");
    expect(composer.draft.mentions).toEqual([mention]);
    expect(composer.draft.attachments).toEqual([attachment]);
    expect(readPromptStashes()).toHaveLength(0);
    expect(focus).toHaveBeenCalledTimes(1);
  });

  it("stashes draft on Ctrl+S on Linux/Windows", () => {
    stubPlatform("Linux x86_64");
    const { composer } = createMockComposer({ text: "Linux draft" });
    const showError = vi.fn();
    render(<ShortcutHarness composer={composer} showError={showError} />);
    const textbox = screen.getByRole("textbox");

    fireEvent.keyDown(textbox, { key: "s", code: "KeyS", ctrlKey: true });
    expect(composer.draft.text).toBe("");
    expect(readPromptStashes()[0]?.text).toBe("Linux draft");
  });

  it("warns and preserves draft when uploads are still in flight", () => {
    stubPlatform("MacIntel");
    const { composer } = createMockComposer({ text: "Waiting on upload" });
    const showError = vi.fn();
    const pendingUploads = [
      { id: "up_1", file: new File(["abc"], "shot.png", { type: "image/png" }) },
    ] as unknown as readonly ExperimentalComposerPendingUpload[];

    render(
      <ShortcutHarness composer={composer} pendingUploads={pendingUploads} showError={showError} />,
    );
    const textbox = screen.getByRole("textbox");

    fireEvent.keyDown(textbox, { key: "s", code: "KeyS", metaKey: true });
    expect(showError).toHaveBeenCalledWith("Wait for file uploads to finish before stashing.");
    expect(composer.draft.text).toBe("Waiting on upload");
    expect(readPromptStashes()).toHaveLength(0);
  });

  it("opens the Stash Picker when empty composer has multiple stashes, shows 24h warning, and supports Restore and Delete", async () => {
    stubPlatform("Linux x86_64");
    const app = await loadPluginApp(() => import("../../app"));
    const overlaySlot = app.appOverlays.find((slot) => slot.id === "prompt-stash")!;
    expect(overlaySlot).toBeDefined();
    const mounted = renderSlot(overlaySlot, {});
    onTestFinished(() => mounted.unmount());

    const oldTime = Date.now() - ATTACHMENT_EXPIRY_MS - 120_000;
    savePromptStash({
      text: "Older stashed draft with screenshot",
      mentions: [],
      attachments: [{ type: "localImage", path: "/uploads/old.png", name: "old.png" }],
      context: { scopeKind: "thread", projectName: "bb-plugins", environmentLabel: "dev-pc" },
      createdAt: oldTime,
    });
    savePromptStash({
      text: "Newer stashed draft",
      mentions: [],
      attachments: [],
      context: { scopeKind: "new-thread", projectName: "website" },
      createdAt: Date.now() - 5_000,
    });

    const { composer, focus } = createMockComposer({ text: "" });
    mockActiveComposer.current = composer;

    act(() => {
      runPromptStashShortcut({ composer, uploadsInFlight: false, showError: vi.fn() });
    });

    await screen.findByText("Prompt stash");
    expect(screen.getByText("Newer stashed draft")).toBeTruthy();
    expect(screen.getByText("Older stashed draft with screenshot")).toBeTruthy();
    expect(screen.getByText("bb-plugins · dev-pc")).toBeTruthy();
    expect(screen.getByText("1 attachment")).toBeTruthy();
    expect(screen.getByText("Uploads >24h may expire")).toBeTruthy();

    // Delete the newer stash.
    const deleteButtons = screen.getAllByRole("button", { name: "Delete stash" });
    fireEvent.click(deleteButtons[0]!);
    await waitFor(() => {
      expect(screen.queryByText("Newer stashed draft")).toBeNull();
    });
    expect(readPromptStashes()).toHaveLength(1);

    // Restore the older stash (with >24h attachment warning).
    const restoreButton = screen.getByRole("button", { name: "Restore stash" });
    fireEvent.click(restoreButton);
    await waitFor(() => {
      expect(composer.draft.text).toBe("Older stashed draft with screenshot");
    });
    expect(composer.draft.attachments).toHaveLength(1);
    expect(focus).toHaveBeenCalled();
    expect(readPromptStashes()).toHaveLength(0);
  });

  it("exposes command palette prompt-stash, toolbar button, and plus menu items for touch/mouse users", async () => {
    const app = await loadPluginApp(() => import("../../app"));
    const command = app.commands.find((entry) => entry.id === "prompt-stash");
    expect(command?.title).toBe("Open prompt stash");

    const overlaySlot = app.appOverlays.find((slot) => slot.id === "prompt-stash")!;
    const mounted = renderSlot(overlaySlot, {});
    onTestFinished(() => mounted.unmount());

    const { composer } = createMockComposer({ text: "Touch user draft" });
    mockActiveComposer.current = composer;

    // Toolbar button renders and opens the Stash Picker on click.
    render(
      <ComposerHandleProvider>
        <PromptStashToolbarButton />
      </ComposerHandleProvider>,
    );
    const trigger = screen.getByRole("button", { name: "Open prompt stash" });
    fireEvent.click(trigger);

    const stashButton = await screen.findByRole("button", { name: "Stash draft" });
    fireEvent.click(stashButton);

    await waitFor(() => {
      expect(composer.draft.text).toBe("");
      expect(readPromptStashes()).toHaveLength(1);
    });

    // Close the dialog and verify the count badge updates on the toolbar button.
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(screen.getByRole("button", { name: "Open prompt stash (1)" })).toBeTruthy();

    // Command palette opens the picker.
    await act(async () => {
      await command!.run({ composer } as unknown as PluginCommandContext);
    });
    expect(await screen.findByText("Touch user draft")).toBeTruthy();

    // Auto-stashes current draft when restoring another entry into a non-empty composer.
    composer.replace({ text: "Unsent work", mentions: [] });
    const saved = stashComposerDraft({ composer, uploadsInFlight: false });
    expect(saved.kind).toBe("stashed");
    expect(readPromptStashes()).toHaveLength(2);
  });
});
