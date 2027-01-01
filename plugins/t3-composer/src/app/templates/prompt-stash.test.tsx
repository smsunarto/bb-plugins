// @vitest-environment jsdom
import { shiftMention } from "../../core/mentions";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
import { afterEach, describe, expect, it, vi, onTestFinished } from "vite-plus/test";
import { ComposerHandleProvider, useComposerController } from "../composer/composer-handle";
import { isDraftEmpty } from "../../core/draft";
import { restorePromptStash, stashComposerDraft } from "./draft-templates";
import Database from "better-sqlite3";
import { templateLibrary } from "../../server/templates";
import { useSubmission } from "../submission/useSubmission";
import { isTemplateShortcut } from "./shortcut";
import { resetWindow } from "../../../test/reset-window";

const db = new Database(":memory:");
const library = templateLibrary(db);
const mutate = vi.fn(async (change: Parameters<typeof library.changeTemplates>[0]) =>
  library.changeTemplates(change),
);
const mockActiveComposer = vi.hoisted(() => ({ current: null as PluginComposerApi | null }));
const mockShowErrorToast = vi.hoisted(() => vi.fn());

vi.mock("@get-bb/plugin-sdk/app", async (original) => ({
  ...(await original<typeof import("@get-bb/plugin-sdk/app")>()),
  experimental_useRpcMutation: () => ({ mutate }),
  experimental_useRpcQuery: () => ({ data: library.templates() }),
  useComposer: () => mockActiveComposer.current,
  useBbNavigate: () => ({ toThread: () => {}, toCompose: () => {} }),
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

interface HarnessProps {
  composer: PluginComposerApi;
  pendingUploads?: readonly ExperimentalComposerPendingUpload[];
  secrets?: Parameters<typeof useSubmission>[0]["secrets"];
  showError: (message: string) => void;
}

const noSecrets = { hasPendingSecrets: false, warnPendingSubmit: () => {} };

function ShortcutForm({ composer, pendingUploads, secrets = noSecrets, showError }: HarnessProps) {
  const controller = useComposerController();
  useSubmission({
    input: {
      surface: "thread",
      submission: { enter: { kind: "send", requiresInput: true }, modifier: null },
      attachments: { pendingUploads },
    } as unknown as Parameters<typeof useSubmission>[0]["input"],
    place: "thread",
    formRef: { current: null },
    inputLocked: false,
    isVoiceActive: false,
    secrets,
    showError,
  });
  return (
    <textarea
      aria-label="Prompt"
      defaultValue={composer.draft.text}
      onKeyDown={({ nativeEvent }) => {
        if (isTemplateShortcut(nativeEvent)) void controller.submit({ kind: "template" });
      }}
    />
  );
}

/** Mounts a composer as far as its keys go: Cmd/Ctrl+S asks its controller for a template. */
function renderShortcut(props: HarnessProps) {
  mockActiveComposer.current = props.composer;
  return render(
    <ComposerHandleProvider>
      <ShortcutForm {...props} />
    </ComposerHandleProvider>,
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
  db.exec("DELETE FROM prompt_templates");
  resetWindow();
  mockActiveComposer.current = null;
  vi.clearAllMocks();
});

const mention: ComposerMention = {
  kind: "path",
  from: 7,
  to: 15,
  label: "app.tsx",
  path: "app.tsx",
  source: "workspace",
  entryKind: "file",
};

describe("Prompt Stash workflow", () => {
  it("warns and preserves draft when uploads are still in flight", () => {
    stubPlatform("MacIntel");
    const { composer } = createMockComposer({ text: "Waiting on upload" });
    const showError = vi.fn();
    const pendingUploads = [
      { id: "up_1", file: new File(["abc"], "shot.png", { type: "image/png" }) },
    ] as unknown as readonly ExperimentalComposerPendingUpload[];

    renderShortcut({ composer, pendingUploads, showError });
    const textbox = screen.getByRole("textbox");

    fireEvent.keyDown(textbox, { key: "s", code: "KeyS", metaKey: true });
    expect(showError).toHaveBeenCalledWith("Wait for file uploads to finish before saving.");
    expect(composer.draft.text).toBe("Waiting on upload");
    expect(library.templates()).toHaveLength(0);
  });

  describe("Save draft in the dialog, over an open composer", () => {
    async function openTemplates(composer: PluginComposerApi) {
      const app = await loadPluginApp(() => import("../app"));
      const mounted = renderSlot(
        app.appOverlays.find(({ id }) => id === "prompt-stash")!,
        {},
      );
      onTestFinished(() => mounted.unmount());
      await act(async () => {
        await app.commands
          .find(({ id }) => id === "prompt-stash")!
          .run({ composer } as unknown as PluginCommandContext);
      });
      return screen.findByRole<HTMLButtonElement>("button", { name: "Save draft" });
    }

    it("saves nothing while pasted secrets are pending, and says so in the dialog", async () => {
      const { composer } = createMockComposer({ text: "Use this key" });
      const secrets = { hasPendingSecrets: true, warnPendingSubmit: vi.fn() };
      renderShortcut({ composer, secrets, showError: vi.fn() });
      fireEvent.click(await openTemplates(composer));

      const dialog = await screen.findByRole("dialog");
      expect((await within(dialog).findByRole("alert")).textContent).toBe(
        "Secure or remove pending secrets before saving.",
      );
      expect(secrets.warnPendingSubmit).toHaveBeenCalledOnce();
      expect(mutate).not.toHaveBeenCalled();
      expect(composer.draft.text).toBe("Use this key");
    });
  });

  it("drops a replaced mention without losing the next untouched one", async () => {
    const { composer } = createMockComposer({
      text: "Review @app.tsx and @app.tsx carefully",
      mentions: [mention, { ...mention, from: 20, to: 28 }],
    });
    await stashComposerDraft({ composer, mutate });
    const [saved] = library.templates();
    library.changeTemplates({
      type: "edit",
      id: saved!.id,
      revision: 0,
      title: "Updated",
      text: "Check @new.tsx and @app.tsx now",
    });
    expect(library.templates()[0]?.mentions).toEqual([{ ...mention, from: 19, to: 27 }]);
  });
  it("persists dialog edits, inserts the updated mention twice and deletes only after confirmation", async () => {
    const app = await loadPluginApp(() => import("../app"));
    const mounted = renderSlot(
      app.appOverlays.find((slot) => slot.id === "prompt-stash")!,
      {},
    );
    onTestFinished(() => mounted.unmount());
    const { composer } = createMockComposer({
      text: "Review @app.tsx carefully",
      mentions: [mention],
    });
    mockActiveComposer.current = composer;
    await stashComposerDraft({ composer, mutate });
    const open = async () =>
      act(async () => {
        await app.commands
          .find((c) => c.id === "prompt-stash")!
          .run({ composer } as unknown as PluginCommandContext);
      });
    const click = async (name: string) =>
      fireEvent.click(await screen.findByRole("button", { name }));
    await open();
    await click("Edit Review @app.tsx carefully");
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Check file" } });
    fireEvent.change(screen.getByLabelText("Prompt text"), {
      target: { value: "Check @app.tsx now" },
    });
    await click("Save");
    expect(await screen.findByText("Check file")).toBeTruthy();
    expect(screen.queryByText("Review @app.tsx carefully")).toBeNull();
    const saved = library.templates();
    expect(saved[0]).toMatchObject({
      title: "Check file",
      text: "Check @app.tsx now",
      mentions: [{ ...mention, from: 6, to: 14 }],
    });
    for (let i = 0; i < 2; i++) {
      await click("Check file");
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await open();
    }
    expect(composer.draft.text).toBe("Check @app.tsx now\nCheck @app.tsx now");
    expect(composer.draft.mentions).toEqual([
      { ...mention, from: 6, to: 14 },
      { ...mention, from: 25, to: 33 },
    ]);
    await click("Edit Check file");
    await click("Delete");
    expect(screen.getByText("Delete template?")).toBeTruthy();
    await click("Cancel");
    expect(screen.queryByText("Delete template?")).toBeNull();
    expect(library.templates()).toEqual(saved);
    await click("Delete");
    await click("Delete");
    expect(await screen.findByText("No prompt templates yet")).toBeTruthy();
    expect(library.templates()).toEqual([]);
  });
});

describe("whole mention edits", () => {
  it.each([
    ["Review @app.tsx-related", "Review @app.tsx-related!", true],
    ["检查@app.tsx是否有效", "检查@app.tsx是否有效!", true],
    ["Review @app.tsx/@lib.tsx", "Review @app.tsx/@lib.tsx!", true],
    ["Review @app.tsx-related", "🎮 Check @new.tsx and @app.tsx-related!", true],
    ["Review @app.tsx", "Review @app.tsx.bak", false],
    ["Review @app.tsx.", "Review @app.tsx.bak", false],
    ["Review @app.tsx-related", "Review @new.tsx-related!", false],
  ] as const)("maps the saved range from %s to %s", async (original, text, keep) => {
    const originalMention = shiftMention(mention, original.indexOf("@app.tsx") - mention.from);
    const { composer } = createMockComposer({ text: original, mentions: [originalMention] });
    await stashComposerDraft({ composer, mutate });
    const { id, title, revision } = library.templates()[0]!;
    library.changeTemplates({ type: "edit", id, title, revision, text });
    const edited = library.templates()[0]!;
    const expected = keep ? [shiftMention(mention, text.indexOf("@app.tsx") - mention.from)] : [];
    expect(edited.mentions).toEqual(expected);
    expect(restorePromptStash(composer, edited, vi.fn())).toBe(true);
    expect(composer.draft).toMatchObject({ text, mentions: expected });
  });
});

describe("save acknowledgement conflicts", () => {
  it.each(["edit", "rename", "delete"])(
    "keeps the only draft after remote %s and repeated retries",
    async (action) => {
      const { composer, replace } = createMockComposer({ key: action, text: "game" });
      const showError = vi.fn();
      const options = { composer, mutate, showError };
      mutate.mockImplementationOnce(async (change) => {
        library.changeTemplates(change);
        throw Error("lost reply");
      });
      expect(await stashComposerDraft(options)).toBe(false);
      const { id, revision } = library.templates()[0]!;
      library.changeTemplates(
        action === "delete"
          ? { type: "delete", id, revision }
          : {
              type: "edit",
              id,
              revision,
              title: action === "rename" ? "renamed" : "game",
              text: action === "edit" ? "other" : "game",
            },
      );
      const remote = library.templates();
      for (let i = 0; i < 2; i++) {
        expect(await stashComposerDraft(options)).toBe(false);
        expect(showError).toHaveBeenLastCalledWith(expect.stringContaining("Save conflict"));
        expect(composer.draft.text).toBe("game");
        expect(replace).not.toHaveBeenCalled();
        expect(library.templates()).toEqual(remote);
      }
      composer.replace({ text: "new draft", mentions: [] });
      expect(await stashComposerDraft(options)).toBe(true);
      expect(library.templates().slice(1)).toEqual(remote);
      expect(library.templates()[0]?.id).not.toBe(id);
    },
  );
  it("requires matching mention and attachment metadata for the same text", async () => {
    const { composer } = createMockComposer({ text: "Review @app.tsx", mentions: [mention] });
    await stashComposerDraft({ composer, mutate });
    const saved = library.templates()[0]!;
    expect(library.changeTemplates({ type: "save", entries: [saved] })).toBe(1);
    expect(library.changeTemplates({ type: "save", entries: [{ ...saved, mentions: [] }] })).toBe(
      0,
    );
    expect(
      library.changeTemplates({
        type: "save",
        entries: [
          {
            ...saved,
            attachments: [
              { type: "localFile", path: "/a", name: "a", sizeBytes: 1, mimeType: "text/plain" },
            ],
          },
        ],
      }),
    ).toBe(0);
    expect(library.templates()).toEqual([saved]);
  });
});
