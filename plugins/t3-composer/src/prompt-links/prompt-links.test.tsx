// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type {
  ComposerDraftReplacement,
  ComposerDraftSnapshot,
  ComposerSelection,
  PluginCommandContext,
  PluginComposerApi,
} from "@get-bb/plugin-sdk/app";
import { afterEach, describe, expect, it, vi, onTestFinished } from "vitest";
import { isDraftEmpty } from "../composer-draft";
const saveTemplate = vi.hoisted(() => vi.fn(async () => 1));
import { resetPromptLinkBuffersForTest } from "./events";
import { mountPromptLinkListener } from "./listener";
import { buildPromptLinkUrl, parsePromptLinkUrl } from "./url";

const {
  copyToClipboard,
  showErrorToast,
  toCompose,
  projectsList,
  projectsGet,
  activeComposerRef,
  composersRef,
  providersStateRef,
} = vi.hoisted(() => ({
  copyToClipboard: vi.fn(async () => true),
  showErrorToast: vi.fn(),
  toCompose: vi.fn(),
  projectsList: vi.fn(async () => [
    {
      id: "proj_bb",
      name: "bb-plugins",
      kind: "standard",
      gitRemoteUrl: "https://github.com/smsunarto/bb-plugins.git",
    },
  ]),
  projectsGet: vi.fn(async () => ({
    id: "proj_bb",
    name: "bb-plugins",
    kind: "standard",
    gitRemoteUrl: "https://github.com/smsunarto/bb-plugins.git",
  })),
  activeComposerRef: { current: null as PluginComposerApi | null },
  composersRef: { current: [] as PluginComposerApi[] },
  providersStateRef: {
    current: {
      status: "ready" as const,
      providers: [
        { id: "claude", available: true },
        { id: "codex", available: true },
      ],
    },
  },
}));

vi.mock("@get-bb/plugin-sdk/app", async (original) => ({
  ...(await original<typeof import("@get-bb/plugin-sdk/app")>()),
  experimental_useRpcMutation: () => ({ mutate: saveTemplate }),
  experimental_copyToClipboard: copyToClipboard,
  experimental_showErrorToast: showErrorToast,
  experimental_useActiveComposer: () => activeComposerRef.current,
  useComposers: () => composersRef.current,
  experimental_useProviders: () => providersStateRef.current,
  useBbNavigate: () => ({ toCompose }),
  useSdk: () => ({
    projects: {
      list: projectsList,
      get: projectsGet,
    },
  }),
}));

function makeComposer(options?: {
  scopeKind?: "thread" | "new-thread";
  threadId?: string;
  projectId?: string;
  text?: string;
  providerId?: string;
  model?: string;
  setSelectionResult?: ComposerSelection;
}) {
  let draft: ComposerDraftSnapshot = {
    text: options?.text ?? "",
    mentions: [],
    attachments: [],
  };
  const focus = vi.fn();
  const submit = vi.fn();
  const setSelection = vi.fn(async (req: ComposerSelection) => options?.setSelectionResult ?? req);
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
  const scope =
    options?.scopeKind === "new-thread"
      ? ({ kind: "new-thread", projectId: options.projectId ?? "proj_bb" } as const)
      : ({
          kind: "thread",
          threadId: options?.threadId ?? "thr_target",
          projectId: options?.projectId ?? "proj_bb",
          environmentId: "env_1",
        } as const);

  const composer = {
    key: scope.kind === "thread" ? `thread:${scope.threadId}` : "new-thread",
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
      projectId: options?.projectId ?? "proj_bb",
      providerId: options?.providerId ?? "claude",
      model: options?.model ?? "claude-sonnet-4-6",
      permissionMode: "accept-edits",
    },
    replace,
    insert: vi.fn(),
    setTextEffect: vi.fn(),
    setInputLock: vi.fn(),
    onSubmitted: vi.fn(() => () => {}),
    focus,
    submit,
    setSelection,
  } as unknown as PluginComposerApi;

  return { composer, focus, submit, setSelection, replace };
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  saveTemplate.mockClear();
  resetPromptLinkBuffersForTest();
  activeComposerRef.current = null;
  composersRef.current = [];
  window.history.replaceState(null, "", "/");
  vi.clearAllMocks();
});

describe("Safe Prompt Links", () => {
  it("copies plain and repo+model prompt links via command palette without permissionMode", async () => {
    const app = await loadPluginApp(() => import("../../app"));
    const copyPlain = app.commands.find((c) => c.id === "copy-prompt-link")!;
    const copyWithContext = app.commands.find((c) => c.id === "copy-prompt-link-with-context")!;
    expect(copyPlain.title).toBe("Copy prompt link");
    expect(copyWithContext.title).toBe("Copy prompt link with repo and model");

    const { composer } = makeComposer({
      text: "Review https://github.com/smsunarto/bb-plugins/pull/77 please",
      projectId: "proj_bb",
      providerId: "codex",
      model: "gpt-5",
    });

    const ctx = {
      composer,
      projectId: "proj_bb",
      threadId: "thr_target",
      sdk: { projects: { get: projectsGet, list: projectsList } },
    } as unknown as PluginCommandContext;

    await copyPlain.run(ctx);
    expect(copyToClipboard).toHaveBeenCalledTimes(1);
    const plainCopied = (copyToClipboard.mock.calls[0] as unknown as [{ text: string }])[0].text;
    expect(plainCopied).toContain("/#bb-prompt?");
    expect(parsePromptLinkUrl(plainCopied)).toMatchObject({
      prompt: "Review https://github.com/smsunarto/bb-plugins/pull/77 please",
      repo: null,
      provider: null,
      model: null,
    });

    await copyWithContext.run(ctx);
    expect(copyToClipboard).toHaveBeenCalledTimes(2);
    const contextCopied = (copyToClipboard.mock.calls[1] as unknown as [{ text: string }])[0].text;
    expect(contextCopied).not.toContain("permissionMode");
    expect(parsePromptLinkUrl(contextCopied)).toMatchObject({
      prompt: "Review https://github.com/smsunarto/bb-plugins/pull/77 please",
      repo: "smsunarto/bb-plugins",
      provider: "codex",
      model: "gpt-5",
      pr: "77",
    });
  });

  it("strips hidden Unicode characters, cleans URL via replaceState, displays warning banner, and never auto-sends or escalates permissionMode", async () => {
    const app = await loadPluginApp(() => import("../../app"));
    const overlaySlot = app.appOverlays.find((s) => s.id === "prompt-links")!;
    const mounted = renderSlot(overlaySlot, {});
    onTestFinished(() => mounted.unmount());

    const capturedEvents: CustomEvent[] = [];
    const onNewThread = (event: Event) => {
      if (event instanceof CustomEvent) {
        event.preventDefault();
        capturedEvents.push(event);
      }
    };
    window.addEventListener("t3-composer:new-thread", onNewThread);
    onTestFinished(() => window.removeEventListener("t3-composer:new-thread", onNewThread));

    const hiddenPrompt = `Inspect\u200B auth${String.fromCodePoint(0xe0041)} flow\u202E`;
    const maliciousUrl =
      `${window.location.origin}/#bb-prompt?prompt=${encodeURIComponent(hiddenPrompt)}` +
      `&repo=smsunarto/bb-plugins&provider=claude&model=claude-opus-4-6&permissionMode=full&autoSend=true`;
    window.history.replaceState(null, "", maliciousUrl);

    const controller = new AbortController();
    const dispose = mountPromptLinkListener(window, controller.signal);
    onTestFinished(() => {
      controller.abort();
      dispose();
    });

    // URL is immediately cleaned so reloads cannot re-trigger.
    expect(window.location.hash).toBe("");
    expect(window.location.pathname).toBe("/");

    // Visible warning banner appears.
    await screen.findByText("Hidden characters removed from prompt link");
    expect(screen.getByText(/Removed 3 hidden Unicode characters/i)).toBeTruthy();

    // New Thread composer event carries sanitized prompt, matched project, provider, model — NEVER permissionMode.
    await waitFor(() => expect(capturedEvents).toHaveLength(1));
    const detail = capturedEvents[0]!.detail as {
      projectId: string | null;
      promptLink: { text: string; providerId?: string; model?: string };
    };
    expect(detail.projectId).toBe("proj_bb");
    expect(detail.promptLink.text).toBe("Inspect auth flow");
    expect(detail.promptLink.providerId).toBe("claude");
    expect(detail.promptLink.model).toBe("claude-opus-4-6");
    expect("permissionMode" in detail.promptLink).toBe(false);
  });

  it("falls back gracefully with a notice when provider or repo is not configured", async () => {
    const app = await loadPluginApp(() => import("../../app"));
    const overlaySlot = app.appOverlays.find((s) => s.id === "prompt-links")!;
    const mounted = renderSlot(overlaySlot, {});
    onTestFinished(() => mounted.unmount());

    const capturedEvents: CustomEvent[] = [];
    const onNewThread = (event: Event) => {
      if (event instanceof CustomEvent) {
        event.preventDefault();
        capturedEvents.push(event);
      }
    };
    window.addEventListener("t3-composer:new-thread", onNewThread);
    onTestFinished(() => window.removeEventListener("t3-composer:new-thread", onNewThread));

    const { url } = buildPromptLinkUrl(window.location.origin, {
      prompt: "Debug latency",
      repo: "missing/repo",
      provider: "unconfigured-provider",
      model: "ghost-model",
    });
    window.history.replaceState(null, "", url);

    const controller = new AbortController();
    const dispose = mountPromptLinkListener(window, controller.signal);
    onTestFinished(() => {
      controller.abort();
      dispose();
    });

    await waitFor(() => expect(capturedEvents).toHaveLength(1));
    const detail = capturedEvents[0]!.detail as {
      projectId: string | null;
      promptLink: { text: string; providerId?: string; model?: string };
    };
    expect(detail.projectId).toBeNull();
    expect(detail.promptLink.providerId).toBeUndefined();
    expect(detail.promptLink.model).toBeUndefined();

    await screen.findByText("Prompt link applied with adjustments");
    expect(screen.getByText(/missing\/repo/i)).toBeTruthy();
    expect(screen.getByText(/unconfigured-provider/i)).toBeTruthy();
  });

  it("confirms before overwriting an existing draft in a targeted thread and can stash current first", async () => {
    const app = await loadPluginApp(() => import("../../app"));
    const overlaySlot = app.appOverlays.find((s) => s.id === "prompt-links")!;
    const mounted = renderSlot(overlaySlot, {});
    onTestFinished(() => mounted.unmount());

    const { composer, submit, setSelection } = makeComposer({
      scopeKind: "thread",
      threadId: "thr_target",
      text: "Existing unsent message",
    });
    activeComposerRef.current = composer;
    composersRef.current = [composer];

    window.history.replaceState(
      null,
      "",
      `${window.location.origin}/projects/proj_bb/threads/thr_target#bb-prompt?prompt=Incoming+prompt&permissionMode=full`,
    );

    const controller = new AbortController();
    const dispose = mountPromptLinkListener(window, controller.signal);
    onTestFinished(() => {
      controller.abort();
      dispose();
    });

    // Confirmation dialog appears instead of silently overwriting.
    await screen.findByText("Replace current draft?");
    expect(composer.draft.text).toBe("Existing unsent message");

    fireEvent.click(screen.getByRole("button", { name: "Save template & replace" }));

    await waitFor(() => {
      expect(composer.draft.text).toBe("Incoming prompt");
    });
    expect(saveTemplate).toHaveBeenCalledWith(
      expect.objectContaining({
        entries: [expect.objectContaining({ text: "Existing unsent message" })],
      }),
    );
    // Security invariant: never auto-sends and never changes permission mode.
    expect(submit).not.toHaveBeenCalled();
    expect(setSelection).not.toHaveBeenCalled();
  });

  it("handles hashchange dynamically after mount and disposes cleanly", async () => {
    const app = await loadPluginApp(() => import("../../app"));
    const overlaySlot = app.appOverlays.find((s) => s.id === "prompt-links")!;
    const mounted = renderSlot(overlaySlot, {});
    onTestFinished(() => mounted.unmount());

    const { composer, submit } = makeComposer({
      scopeKind: "thread",
      threadId: "thr_live",
      text: "",
    });
    activeComposerRef.current = composer;
    composersRef.current = [composer];

    window.history.replaceState(null, "", "/projects/proj_bb/threads/thr_live");
    const controller = new AbortController();
    const dispose = mountPromptLinkListener(window, controller.signal);

    act(() => {
      window.location.hash = "#bb-prompt?prompt=Prefilled+via+hashchange";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });

    await waitFor(() => {
      expect(composer.draft.text).toBe("Prefilled via hashchange");
    });
    expect(window.location.hash).toBe("");
    expect(submit).not.toHaveBeenCalled();

    // After disposal, subsequent hashchanges are ignored.
    controller.abort();
    dispose();
    composer.replace({ text: "", mentions: [] });
    act(() => {
      window.location.hash = "#bb-prompt?prompt=Ignored+after+dispose";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(composer.draft.text).toBe("");
  });
});
