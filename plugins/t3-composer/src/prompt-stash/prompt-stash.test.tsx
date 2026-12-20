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
import { resetUploadsInFlightForTest, restorePromptStash, stashComposerDraft } from "./events";
import type { PromptStashEntry } from "./store";
const entries: PromptStashEntry[] = [];
const mutate = vi.fn(async (change: { type: string; entries: PromptStashEntry[] }) => {
  if (change.type === "add") entries.push(...change.entries);
  return 1;
});
import { PromptStashToolbarButton } from "./PromptStashToolbarButton";
import { usePromptStashShortcut } from "./usePromptStashShortcut";

const mockActiveComposer = vi.hoisted(() => ({ current: null as PluginComposerApi | null }));
const mockShowErrorToast = vi.hoisted(() => vi.fn());

vi.mock("@get-bb/plugin-sdk/app", async (original) => ({
  ...(await original<typeof import("@get-bb/plugin-sdk/app")>()),
  experimental_useRpcMutation: () => ({ mutate }),
  experimental_useRpcQuery: () => ({ data: entries }),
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
  entries.length = 0;
  resetUploadsInFlightForTest();
  mockActiveComposer.current = null;
  vi.clearAllMocks();
});

describe("Prompt Stash workflow", () => {
  it("stashes draft on Cmd+S (macOS) and clears the composer, then inserts repeatedly", async () => {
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
    expect(entries).toHaveLength(0);

    // Cmd+S stashes and clears.
    fireEvent.keyDown(textbox, { key: "s", code: "KeyS", metaKey: true });
    expect(showError).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(composer.draft).toEqual({ text: "", mentions: [], attachments: [] }),
    );
    const stashes = entries;
    expect(stashes).toHaveLength(1);
    expect(stashes[0]!.text).toBe("Review @app.tsx carefully");
    expect(stashes[0]!.mentions).toEqual([mention]);
    expect(stashes[0]!.attachments).toEqual([attachment]);

    restorePromptStash(composer, entries[0]!, showError);
    restorePromptStash(composer, entries[0]!, showError);
    expect(composer.draft.text).toBe("Review @app.tsx carefully\nReview @app.tsx carefully");
    expect(composer.draft.mentions[1]?.from).toBe(33);
    expect(composer.draft.attachments).toEqual([attachment, attachment]);
    expect(entries).toHaveLength(1);
    expect(focus).toHaveBeenCalledTimes(2);
  });

  it("stashes draft on Ctrl+S on Linux/Windows", async () => {
    stubPlatform("Linux x86_64");
    const { composer } = createMockComposer({ text: "Linux draft" });
    const showError = vi.fn();
    render(<ShortcutHarness composer={composer} showError={showError} />);
    const textbox = screen.getByRole("textbox");

    fireEvent.keyDown(textbox, { key: "s", code: "KeyS", ctrlKey: true });
    await waitFor(() => expect(composer.draft.text).toBe(""));
    expect(entries[0]?.text).toBe("Linux draft");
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
    expect(showError).toHaveBeenCalledWith("Wait for file uploads to finish before saving.");
    expect(composer.draft.text).toBe("Waiting on upload");
    expect(entries).toHaveLength(0);
  });

  it("preserves typing while saving and on failure", async () => {
    const { composer } = createMockComposer({ text: "First line\nsecond" });
    const showError = vi.fn();
    const save = stashComposerDraft({ composer, mutate: async () => 1, showError });
    composer.replace({ text: "Updated", mentions: [] });
    expect(await save).toBe(false);
    expect(
      await stashComposerDraft({
        composer,
        mutate: async () => {
          throw Error("offline");
        },
        showError,
      }),
    ).toBe(false);
    expect(composer.draft.text).toBe("Updated");
    expect(showError).toHaveBeenCalledWith("offline");
  });
  it("exposes command palette prompt-stash, toolbar button, and plus menu items for touch/mouse users", async () => {
    const app = await loadPluginApp(() => import("../../app"));
    const command = app.commands.find((entry) => entry.id === "prompt-stash");
    expect(command?.title).toBe("Open prompt templates");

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
    const trigger = screen.getByRole("button", { name: "Open prompt templates" });
    fireEvent.click(trigger);

    const stashButton = await screen.findByRole("button", { name: "Save draft" });
    fireEvent.click(stashButton);

    await waitFor(() => {
      expect(composer.draft.text).toBe("");
      expect(entries).toHaveLength(1);
    });

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await act(async () => {
      await command!.run({ composer } as unknown as PluginCommandContext);
    });
    expect(await screen.findByText("Touch user draft")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Search templates"), { target: { value: "absent" } });
    expect(screen.getByText("No matching templates")).toBeTruthy();
  });
});
