// @vitest-environment jsdom
import { useReducer } from "react";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type {
  ComposerDraftReplacement,
  ComposerDraftSnapshot,
  ComposerSelection,
  PluginCommandContext,
  PluginComposerApi,
} from "@get-bb/plugin-sdk/app";
import { afterEach, describe, expect, it, vi, onTestFinished } from "vite-plus/test";
import { stubMatchMedia } from "../../../test-setup";
import { isDraftEmpty } from "../../core/draft";
import { copyPromptLink } from "./copy";
const saveTemplate = vi.hoisted(() => vi.fn(async () => 1));
import type { PopupOpening } from "../new-thread/popup-presence";
import { mountPromptLinkListener } from "./listener";
import { buildPromptLinkUrl, parsePromptLinkUrl } from "../../core/prompt-link-url";
import { resetWindow } from "../../../test/reset-window";
import { shared } from "../window";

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
  composersRef: { current: [] as PluginComposerApi[], redraw: () => {} },
  providersStateRef: {
    current: {
      status: "ready" as "ready" | "loading",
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
  useComposers: () => {
    const [, redraw] = useReducer((count: number) => count + 1, 0);
    composersRef.redraw = redraw;
    return composersRef.current;
  },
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
  resetWindow();
  activeComposerRef.current = null;
  composersRef.current = [];
  window.history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("Safe Prompt Links", () => {
  it("copies plain and repo+model prompt links via command palette without permissionMode", async () => {
    const app = await loadPluginApp(() => import("../app"));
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
    const app = await loadPluginApp(() => import("../app"));
    const overlaySlot = app.appOverlays.find((s) => s.id === "prompt-links")!;
    const mounted = renderSlot(overlaySlot, {});
    onTestFinished(() => mounted.unmount());

    const openings: PopupOpening[] = [];
    servePopup((opening) => {
      openings.push(opening);
      opening.promptLink!.onShown();
    });

    const hiddenPrompt = `Inspect\u200B auth${String.fromCodePoint(0xe0041)} flow\u202E`;
    const maliciousUrl =
      `${window.location.origin}/plugins/docs#bb-prompt?prompt=${encodeURIComponent(hiddenPrompt)}` +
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
    expect(window.location.pathname).toBe("/plugins/docs");

    // Visible warning banner appears.
    await screen.findByText("Hidden characters removed from prompt link");
    expect(screen.getByText(/Removed 3 hidden Unicode characters/i)).toBeTruthy();

    // New Thread composer event carries sanitized prompt, matched project, provider, model — NEVER permissionMode.
    await waitFor(() => expect(openings).toHaveLength(1));
    const { projectId, promptLink } = openings[0]!;
    expect(projectId).toBe("proj_bb");
    expect(promptLink!.text).toBe("Inspect auth flow");
    expect(promptLink!.providerId).toBe("claude");
    expect(promptLink!.model).toBe("claude-opus-4-6");
    expect("permissionMode" in promptLink!).toBe(false);
  });

  it("falls back gracefully with a notice when provider or repo is not configured", async () => {
    const app = await loadPluginApp(() => import("../app"));
    const overlaySlot = app.appOverlays.find((s) => s.id === "prompt-links")!;
    const mounted = renderSlot(overlaySlot, {});
    onTestFinished(() => mounted.unmount());

    const openings: PopupOpening[] = [];
    servePopup((opening) => {
      openings.push(opening);
      opening.promptLink!.onShown();
    });

    const { url } = buildPromptLinkUrl(`${window.location.origin}/plugins/docs`, {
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

    await waitFor(() => expect(openings).toHaveLength(1));
    const { projectId, promptLink } = openings[0]!;
    expect(projectId).toBeNull();
    expect(promptLink!.providerId).toBeUndefined();
    expect(promptLink!.model).toBeUndefined();

    await screen.findByText("Prompt link applied with adjustments");
    expect(screen.getByText(/missing\/repo/i)).toBeTruthy();
    expect(screen.getByText(/unconfigured-provider/i)).toBeTruthy();
  });

  it("confirms before overwriting an existing draft in a targeted thread and can stash current first", async () => {
    const app = await loadPluginApp(() => import("../app"));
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
    const app = await loadPluginApp(() => import("../app"));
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

const PROJECT = {
  id: "proj_bb",
  name: "bb-plugins",
  kind: "standard",
  gitRemoteUrl: "https://github.com/smsunarto/bb-plugins.git",
};
/** Stands in for the New thread popup until the test ends. */
function servePopup(open: (opening: PopupOpening) => void) {
  const release = shared.popup.host.attach({
    open: (opening) => {
      open(opening);
      return true;
    },
    keepFailed() {},
  });
  onTestFinished(release);
}
const popups: PopupOpening[] = [];
/** Whether the popup takes a link at once, or the test ends each opening itself. */
let doesPopupOpen = true;
const linkIn = (popup: PopupOpening) => popup.promptLink!;

async function openLink(path: string, params: string) {
  popups.length = 0;
  doesPopupOpen = true;
  servePopup((opening) => {
    popups.push(opening);
    if (doesPopupOpen) linkIn(opening).onShown();
  });
  const app = await loadPluginApp(() => import("../app"));
  const overlay = app.appOverlays.find(({ id }) => id === "prompt-links")!;
  shared.promptLinks.addLink(
    parsePromptLinkUrl(`${window.location.origin}${path}#bb-prompt?${params}`)!,
  );
  const mounted = renderSlot(overlay, {});
  onTestFinished(() => mounted.unmount());
}
/** BB draws again with new composer and provider objects, as it does while it loads. */
const change = (
  composers: PluginComposerApi[] = composersRef.current,
  status: "ready" | "loading" = "ready",
) =>
  act(async () => {
    composersRef.current = [...composers];
    providersStateRef.current = { ...providersStateRef.current, status };
    composersRef.redraw();
    await new Promise((resolve) => setTimeout(resolve, 80));
  });
function showComposePage() {
  const page = document.createElement("div");
  page.id = "root-compose-main-panel";
  page.innerHTML = '<div data-promptbox><div contenteditable="true"></div></div>';
  document.body.append(page);
  onTestFinished(() => page.remove());
}
/** The next read of the projects, which ends when the test says so. */
function heldProjects() {
  let end!: (projects: (typeof PROJECT)[]) => void;
  projectsList.mockImplementationOnce(() => new Promise((resolve) => (end = resolve)));
  return () => act(async () => end([PROJECT]));
}
const queue = (url: string) =>
  act(() => shared.promptLinks.addLink(parsePromptLinkUrl(`https://bb.local${url}`)!));
const pass = (ms: number) => {
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now + ms);
  onTestFinished(() => clock.mockRestore());
};

describe("a prompt link opened before BB is ready", () => {
  it("opens once, whatever BB draws again while the projects load", async () => {
    let answer!: (projects: (typeof PROJECT)[]) => void;
    projectsList.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    providersStateRef.current = { ...providersStateRef.current, status: "loading" };
    await openLink("/plugins/docs", "prompt=Fix+it&repo=smsunarto/bb-plugins&provider=codex");
    await waitFor(() => expect(projectsList).toHaveBeenCalled());
    await change([], "loading");
    await act(async () => answer([PROJECT]));
    await change([], "loading");
    // The provider in the link is not known to exist yet.
    expect(popups).toHaveLength(0);

    await change([]);
    await waitFor(() => expect(popups).toHaveLength(1));
    expect(popups[0]!).toMatchObject({
      projectId: "proj_bb",
      promptLink: { text: "Fix it", providerId: "codex" },
    });
    await change([]);
    expect(popups).toHaveLength(1);
    expect(projectsList).toHaveBeenCalledTimes(1);
  });

  it("says the projects could not be read, keeps the text, and tries again on Retry", async () => {
    projectsList.mockRejectedValueOnce(new Error("offline"));
    projectsList.mockRejectedValueOnce(new Error("offline"));
    await openLink("/plugins/docs", "prompt=Fix+it&repo=smsunarto/bb-plugins");
    await screen.findByText("Could not load projects");
    screen.getByText("Fix it");
    expect(popups).toHaveLength(0);
    expect(document.body.textContent).not.toContain("not found");

    let answer!: (projects: (typeof PROJECT)[]) => void;
    projectsList.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText("Opening prompt link");
    expect(screen.queryByText("Could not load projects")).toBeNull();
    await waitFor(() => expect(projectsList).toHaveBeenCalledTimes(3));
    await act(async () => answer([PROJECT]));
    await waitFor(() => expect(popups).toHaveLength(1));
    expect(popups[0]!.projectId).toBe("proj_bb");
    expect(screen.queryByText("Opening prompt link")).toBeNull();
  });

  it("waits for the message box of the thread it names", async () => {
    const other = makeComposer({ threadId: "thr_other" });
    composersRef.current = [other.composer];
    await openLink("/threads/thr_target", "prompt=Fix+it");
    await screen.findByText("Opening prompt link");
    expect(popups).toHaveLength(0);

    const target = makeComposer({ threadId: "thr_target" });
    await change([other.composer, target.composer]);
    await waitFor(() => expect(target.composer.draft.text).toBe("Fix it"));
    expect(other.composer.draft.text).toBe("");
    expect(popups).toHaveLength(0);
  });

  it("gives up on a thread that never opens, and goes nowhere else", async () => {
    const page = makeComposer({ scopeKind: "new-thread" });
    composersRef.current = [page.composer];
    await openLink("/threads/thr_gone", "prompt=Fix+it");
    await screen.findByText("Opening prompt link");
    pass(9_000);
    await screen.findByText("Could not open the message box of this thread");
    screen.getByText("Fix it");
    screen.getByRole("button", { name: "Retry" });
    expect(page.composer.draft.text).toBe("");
    expect(popups).toHaveLength(0);
  });

  it.each(["desktop", "phone"])(
    "asks before it replaces a draft that shows late (%s)",
    async (device) => {
      if (device === "phone") stubMatchMedia((query) => query.includes("max-width"));
      await openLink("/", "prompt=Fix+it");
      await screen.findByText("Opening prompt link");
      expect(popups).toHaveLength(0);

      showComposePage();
      const page = makeComposer({ scopeKind: "new-thread", text: "My draft" });
      await change([page.composer]);
      await screen.findByText("Replace current draft?");
      expect(page.composer.draft.text).toBe("My draft");
      if (device === "phone") expect(toCompose).toHaveBeenCalledWith({ focusPrompt: true });
      else expect(toCompose).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Replace draft" }));
      await waitFor(() => expect(page.composer.draft.text).toBe("Fix it"));
      expect(popups).toHaveLength(0);
    },
  );

  it("opens two links one after the other", async () => {
    const target = makeComposer({ threadId: "thr_target", text: "My draft" });
    composersRef.current = [target.composer];
    await openLink("/threads/thr_target", "prompt=First");
    await screen.findByText("Replace current draft?");
    act(() =>
      shared.promptLinks.addLink(
        parsePromptLinkUrl("https://bb.local/threads/thr_target#bb-prompt?prompt=Second")!,
      ),
    );
    expect(screen.queryByText("Second")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Replace draft" }));
    await waitFor(() => expect(target.composer.draft.text).toBe("First"));
    await screen.findByText("Second");
    fireEvent.click(screen.getByRole("button", { name: "Replace draft" }));
    await waitFor(() => expect(target.composer.draft.text).toBe("Second"));
  });

  it("keeps the text when the new thread window cannot load", async () => {
    await openLink("/plugins/docs", "prompt=Fix+it");
    doesPopupOpen = false;
    await waitFor(() => expect(popups).toHaveLength(1));
    act(() => linkIn(popups[0]!).onFailed());
    await screen.findByText("Could not open the new thread window");
    screen.getByText("Fix it");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(popups).toHaveLength(2));
  });

  it("fills the new thread page the person went to while the projects loaded", async () => {
    const endProjects = heldProjects();
    await openLink("/plugins/docs", "prompt=Fix+it&repo=smsunarto/bb-plugins");
    await waitFor(() => expect(projectsList).toHaveBeenCalled());
    showComposePage();
    const page = makeComposer({ scopeKind: "new-thread" });
    await change([page.composer]);
    await endProjects();
    await waitFor(() => expect(page.composer.draft.text).toBe("Fix it"));
    expect(popups).toHaveLength(0);
  });

  it("says so when that page never gets a composer, instead of dropping the link", async () => {
    showComposePage();
    await openLink("/", "prompt=Fix+it");
    await screen.findByText("Opening prompt link");
    pass(9_000);
    await screen.findByText("Could not open the new thread page");
    screen.getByText("Fix it");
    expect(popups).toHaveLength(0);
  });

  it("asks before it replaces a draft begun in the popup while the projects loaded", async () => {
    const endProjects = heldProjects();
    await openLink("/plugins/docs", "prompt=Fix+it&repo=smsunarto/bb-plugins");
    await waitFor(() => expect(projectsList).toHaveBeenCalled());
    const popup = makeComposer({ scopeKind: "new-thread", text: "My draft" });
    await change([popup.composer]);
    await endProjects();
    await screen.findByText("Replace current draft?");
    expect(popups).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Replace draft" }));
    await waitFor(() => expect(popups).toHaveLength(1));
    expect(linkIn(popups[0]!)).toMatchObject({ text: "Fix it", replaces: { text: "My draft" } });
  });

  it("asks again when the draft changed while the question was open", async () => {
    const target = makeComposer({ threadId: "thr_target", text: "My draft" });
    composersRef.current = [target.composer];
    await openLink("/threads/thr_target", "prompt=Fix+it");
    await screen.findByText("Replace current draft?");
    target.composer.replace({ text: "Another draft", mentions: [] });
    fireEvent.click(screen.getByRole("button", { name: "Save template & replace" }));
    await change();
    screen.getByText("Replace current draft?");
    expect(saveTemplate).not.toHaveBeenCalled();
    expect(target.composer.draft.text).toBe("Another draft");
    fireEvent.click(screen.getByRole("button", { name: "Save template & replace" }));
    await waitFor(() => expect(target.composer.draft.text).toBe("Fix it"));
    expect(saveTemplate).toHaveBeenCalledOnce();
  });

  it.each([true, false])(
    "asks the open composer to save the draft it replaces (saved: %s)",
    async (isSaved) => {
      const target = makeComposer({ threadId: "thr_target", text: "My draft" });
      composersRef.current = [target.composer];
      const submit = vi.fn(async () => {
        if (isSaved) target.composer.replace({ text: "", mentions: [] });
        return isSaved;
      });
      onTestFinished(shared.composers.add(target.composer.key, { submit }));
      await openLink("/threads/thr_target", "prompt=Fix+it");
      await screen.findByText("Replace current draft?");
      fireEvent.click(screen.getByRole("button", { name: "Save template & replace" }));
      if (isSaved) await waitFor(() => expect(target.composer.draft.text).toBe("Fix it"));
      else await screen.findByText("Could not save your draft as a template");

      expect(submit).toHaveBeenCalledExactlyOnceWith(
        { kind: "save-template" },
        expect.any(Function),
      );
      // The composer saves, or refuses, by its own rules.
      expect(saveTemplate).not.toHaveBeenCalled();
      expect(target.composer.draft.text).toBe(isSaved ? "Fix it" : "My draft");
    },
  );

  it("starts the next link only once the draft of this one is saved", async () => {
    let endSave!: (count: number) => void;
    saveTemplate.mockImplementationOnce(() => new Promise((resolve) => (endSave = resolve)));
    const target = makeComposer({ threadId: "thr_target", text: "My draft" });
    composersRef.current = [target.composer];
    await openLink("/threads/thr_target", "prompt=First");
    await screen.findByText("Replace current draft?");
    queue("/threads/thr_target#bb-prompt?prompt=Second");
    fireEvent.click(screen.getByRole("button", { name: "Save template & replace" }));
    await waitFor(() => expect(saveTemplate).toHaveBeenCalledOnce());
    await change();
    expect(screen.queryByText("Replace current draft?")).toBeNull();
    expect(target.composer.draft.text).toBe("My draft");

    await act(async () => endSave(1));
    await waitFor(() => expect(target.composer.draft.text).toBe("First"));
    await screen.findByText("Replace current draft?");
    screen.getByText("Second");
    expect(document.body.textContent).not.toContain("Could not save");
  });

  it("starts the next link only once the popup shows this one", async () => {
    await openLink("/plugins/docs", "prompt=First");
    doesPopupOpen = false;
    await waitFor(() => expect(popups).toHaveLength(1));
    queue("/plugins/docs#bb-prompt?prompt=Second");
    await change();
    expect(popups).toHaveLength(1);
    const popup = makeComposer({ scopeKind: "new-thread", text: "First" });
    await change([popup.composer]);
    act(() => linkIn(popups[0]!).onShown());
    await screen.findByText("Replace current draft?");
    screen.getByText("Second");
  });

  it("gives up on a popup that never comes, which then stays closed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    await openLink("/plugins/docs", "prompt=Fix+it");
    doesPopupOpen = false;
    for (let turn = 0; turn < 20 && popups.length === 0; turn++) await act(async () => {});
    const { signal } = linkIn(popups[0]!);
    expect(signal.aborted).toBe(false);
    await act(async () => void vi.advanceTimersByTime(9_000));
    vi.useRealTimers();
    await screen.findByText("Could not open the new thread window");
    expect(signal.aborted).toBe(true);
  });

  it("leaves no timer behind once the popup shows it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    await openLink("/plugins/docs", "prompt=Fix+it");
    for (let turn = 0; turn < 20 && popups.length === 0; turn++) await act(async () => {});
    expect(popups).toHaveLength(1);
    await act(async () => {});
    expect(vi.getTimerCount()).toBe(0);
  });

  it("says what it adjusted only once it is in a composer", async () => {
    await openLink("/plugins/docs", "prompt=Fix+it&provider=unconfigured-provider");
    doesPopupOpen = false;
    await waitFor(() => expect(popups).toHaveLength(1));
    await change();
    expect(screen.queryByText("Prompt link applied with adjustments")).toBeNull();
    act(() => linkIn(popups[0]!).onFailed());
    await screen.findByText("Could not open the new thread window");
    expect(screen.queryByText("Prompt link applied with adjustments")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(popups).toHaveLength(2));
    act(() => linkIn(popups[1]!).onShown());
    await screen.findByText("Prompt link applied with adjustments");
  });

  it("does not say another link is opening when Retry only puts one in line", async () => {
    const target = makeComposer({ threadId: "thr_target", text: "My draft" });
    composersRef.current = [target.composer];
    await openLink("/plugins/docs", "prompt=First");
    doesPopupOpen = false;
    await waitFor(() => expect(popups).toHaveLength(1));
    queue("/threads/thr_target#bb-prompt?prompt=Second");
    act(() => linkIn(popups[0]!).onFailed());
    await screen.findByText("Replace current draft?");
    const retry = screen.getByText("Retry");
    fireEvent.click(retry);
    expect(screen.queryByText("Opening prompt link")).toBeNull();
    expect(popups).toHaveLength(1);
  });

  it("keeps the next link when this one is cancelled as it ends", async () => {
    await openLink("/plugins/docs", "prompt=First");
    doesPopupOpen = false;
    await waitFor(() => expect(popups).toHaveLength(1));
    queue("/plugins/docs#bb-prompt?prompt=Second");
    const cancel = await screen.findByRole("button", { name: "Cancel prompt link" });
    await act(async () => {
      linkIn(popups[0]!).onShown();
      for (let turn = 0; turn < 10; turn++) await Promise.resolve();
      cancel.click();
    });
    await waitFor(() => expect(popups).toHaveLength(2));
    expect(linkIn(popups[1]!).text).toBe("Second");
  });

  it("stops reading the projects when it is cancelled, and leaves nothing behind", async () => {
    let signal!: AbortSignal;
    projectsList.mockImplementationOnce(((options: { signal: AbortSignal }) => {
      signal = options.signal;
      return new Promise((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(new Error("aborted"))),
      );
    }) as never);
    const children = document.body.childElementCount;
    await openLink("/plugins/docs", "prompt=Fix+it&repo=smsunarto/bb-plugins");
    fireEvent.click(await screen.findByRole("button", { name: "Cancel prompt link" }));
    expect(signal.aborted).toBe(true);
    await change();
    expect(projectsList).toHaveBeenCalledOnce();
    expect(popups).toHaveLength(0);
    // Only the slot itself: no portal waits there for the next banner.
    expect(document.body.childElementCount).toBe(children + 1);
  });
});

describe("copying a prompt link with its repo and model", () => {
  async function copy(options: Parameters<typeof makeComposer>[0] = {}) {
    const { composer } = makeComposer({ text: "Fix it", ...options });
    const ctx = { composer, sdk: { projects: { get: projectsGet } } };
    await copyPromptLink(ctx as unknown as PluginCommandContext, { includeContext: true });
    const app = await loadPluginApp(() => import("../app"));
    const mounted = renderSlot(
      app.appOverlays.find(({ id }) => id === "prompt-links")!,
      {},
    );
    onTestFinished(() => mounted.unmount());
    const [[copied]] = copyToClipboard.mock.calls as unknown as [[{ text: string }]];
    return parsePromptLinkUrl(copied.text)!;
  }

  it("says the repo is missing when the project could not be read", async () => {
    projectsGet.mockRejectedValueOnce(new Error("offline"));
    expect(await copy()).toMatchObject({ repo: null, model: "claude-sonnet-4-6" });
    await screen.findByText("Prompt link copied without the repo");
    screen.getByText("Could not read the project.");
  });

  it("names only what the link holds", async () => {
    projectsGet.mockResolvedValueOnce({ ...(await projectsGet()), kind: "personal" });
    expect(await copy()).toMatchObject({ repo: null });
    await screen.findByText("Prompt link with model copied");
    cleanup();
    copyToClipboard.mockClear();
    await copy();
    await screen.findByText("Prompt link with repo and model copied");
  });
});
