import { newDraft, type PopupDraft } from "./popup-draft";
import { ignoreHeldKey, trackReturnFocus } from "./return-focus";
import { savedPicks } from "./saved-picks";
import {
  COMPACT_VIEWPORT_QUERY,
  CompactViewportOverrideProvider,
} from "@bb-plugins/ui/hooks/use-compact-viewport";
import { getMediaQuerySnapshot } from "@bb-plugins/ui/hooks/use-media-query";
import { POINTER_COARSE_QUERY } from "@bb-plugins/ui/hooks/use-pointer-coarse";
import type {
  ComposerSelection,
  PluginComposerApi,
  PluginCommandContext,
} from "@get-bb/plugin-sdk/app";
import { createContext, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";
import { applySelection } from "../composer-settings/apply-selection";
import type { PromptLinkSeed } from "../prompt-links/events";
import { BackgroundFireToastSlot } from "../background-fire/BackgroundFireToastSlot";
import {
  dismissDispatchToast,
  getDispatchToastsSnapshot,
  pushDispatchToast,
} from "../background-fire/toast-store";
import type { FailedSend } from "../background-fire/useNewThreadDispatch";
import { clearFanoutTargets, setFanoutTargets } from "../multi-model-fanout/store";

export const PopupSelection = createContext<((selection: ComposerSelection) => void) | null>(null);
export const PopupComposer = createContext<RefObject<PluginComposerApi | null> | null>(null);

type PopupComponent = typeof import("./popup").default;
export const PopupEditor = createContext<RefObject<HTMLElement | null> | "passive" | null>(null);
const eventName = "t3-composer:new-thread";

export function openNewThread({ projectId, navigate }: PluginCommandContext) {
  const unhandled = window.dispatchEvent(
    new CustomEvent(eventName, { cancelable: true, detail: { projectId, source: "command" } }),
  );
  if (unhandled) navigate.toCompose({ projectId: projectId ?? undefined, focusPrompt: true });
}

interface OpenPopup {
  draft: PopupDraft;
  projectId: string | null;
  Popup: PopupComponent;
  saved: ComposerSelection;
  sheet: boolean;
  opener: HTMLElement | null;
  promptLink?: PromptLinkSeed;
}

/** False while a toast still offers to reopen the draft, so a new popup starts empty beside it. */
function isPutAway({ toastId }: PopupDraft) {
  return !getDispatchToastsSnapshot().some((toast) => toast.id === toastId);
}

export function NewThreadOverlay() {
  const composer = useRef<PluginComposerApi>(null);
  const editorRef = useRef<HTMLElement>(null);
  const [phase, setPhase] = useState<"focus" | "passive" | "closing">("passive");
  const [request, setRequest] = useState<OpenPopup | null>(null);
  // The overlay lives for the tab, so unsent drafts outlive the popup, independent of other
  // windows. The next one to open is last.
  const unsent = useRef<PopupDraft[]>([]);
  const returnFocus = useRef<ReturnType<typeof trackReturnFocus>>(null);
  const appliedPromptLinkRef = useRef<PromptLinkSeed | null>(null);
  useLayoutEffect(() => {
    const compact = () => getMediaQuerySnapshot(COMPACT_VIEWPORT_QUERY);
    const focus = trackReturnFocus();
    returnFocus.current = focus;
    let Popup: PopupComponent | undefined;
    let invocation = 0;
    async function loadPopup() {
      Popup = (await import("./popup")).default;
      return Popup;
    }
    const idle = compact()
      ? undefined
      : window.requestIdleCallback?.(
          () => {
            // Retry on demand if speculative loading fails.
            void loadPopup().catch(() => {});
          },
          { timeout: 500 },
        );
    function invalidatePending() {
      window.removeEventListener("keydown", escape, true);
      return ++invocation;
    }
    function escape(key: KeyboardEvent) {
      if (key.key !== "Escape") return;
      key.preventDefault();
      key.stopImmediatePropagation();
      invalidatePending();
    }
    function open(event: Event) {
      if (!(event instanceof CustomEvent) || !event.detail) return;
      // Even a page fallback supersedes a desktop request still loading its chunk.
      const id = invalidatePending();
      if (compact()) return;
      event.preventDefault();
      // The SDK reports "new-thread" for both page and plugin editors.
      const page = document.getElementById("root-compose-main-panel");
      const editor = page?.querySelector<HTMLElement>('[data-promptbox] [contenteditable="true"]');
      if (
        editor &&
        !editor.closest('[inert],[hidden],[aria-hidden="true"]') &&
        editor.checkVisibility?.() !== false
      ) {
        editor.focus({ preventScroll: true });
        return;
      }
      const sheet = getMediaQuerySnapshot(POINTER_COARSE_QUERY);
      const { projectId, source, promptLink } = event.detail;
      const opener = focus.find(event.detail.opener ?? document.activeElement);
      const fresh = newDraft();
      function show(component: PopupComponent) {
        flushSync(() => {
          // A hardware keyboard can reopen a touch sheet mid-dismissal.
          setPhase(source === "command" || !sheet ? "focus" : "passive");
          setRequest((current) => {
            if (current && !promptLink) return current;
            return {
              // A link brings its own prompt, so it never opens on an unsent one.
              draft:
                current?.draft ??
                (promptLink ? undefined : [...unsent.current].reverse().find(isPutAway)) ??
                fresh,
              Popup: component,
              saved: savedPicks(),
              sheet,
              projectId: projectId ?? current?.projectId ?? null,
              opener: current?.opener ?? opener,
              promptLink,
            };
          });
        });
      }
      if (Popup) return show(Popup);
      window.addEventListener("keydown", escape, true);
      void loadPopup().then(
        (component) => {
          if (id !== invocation) return;
          window.removeEventListener("keydown", escape, true);
          return show(component);
        },
        () => {
          if (id === invocation) window.removeEventListener("keydown", escape, true);
        },
      );
    }
    window.addEventListener(eventName, open);
    return () => {
      if (idle !== undefined) window.cancelIdleCallback(idle);
      invalidatePending();
      focus.stop();
      window.removeEventListener(eventName, open);
    };
  }, []);
  useEffect(() => {
    const promptLink = request?.promptLink;
    if (!promptLink || appliedPromptLinkRef.current === promptLink) return;
    const handle = composer.current;
    if (!handle) return;
    appliedPromptLinkRef.current = promptLink;
    if (typeof handle.replace === "function" && handle.draft?.text !== promptLink.text) {
      handle.replace({ text: promptLink.text, mentions: [] });
    }
    const requested: ComposerSelection = {};
    if (request.projectId) requested.projectId = request.projectId;
    if (promptLink.providerId) requested.providerId = promptLink.providerId;
    if (promptLink.model) requested.model = promptLink.model;
    if (Object.keys(requested).length > 0 && typeof handle.setSelection === "function") {
      void applySelection(handle, requested).then(({ applied, error }) => {
        promptLink.onApplied?.(applied, error);
        return undefined;
      });
    }
  }, [request]);
  const current = useRef(request);
  const draft = request?.draft;
  useLayoutEffect(() => {
    current.current = request;
    if (!draft) return;
    unsent.current = unsent.current.filter((item) => item !== draft);
    if (draft.toastId) dismissDispatchToast(draft.toastId);
  }, [request, draft]);

  /** Keeps what is typed for the next open, or forgets an empty draft. */
  function putAway() {
    const open = current.current;
    if (!open) return;
    if (composer.current?.isEmpty) return clearFanoutTargets(open.draft.key);
    // Another composer reports nothing here, but bb still keeps its prompt under the key.
    open.draft.selection = composer.current?.selection ?? null;
    open.draft.error = null;
    unsent.current.push(open.draft);
  }
  function close() {
    setRequest(null);
    current.current?.opener?.focus({ preventScroll: true });
  }
  // The send settles after its popup closed, and perhaps after another opened.
  function keepFailed(popup: OpenPopup, { prompt, selection, targets, error }: FailedSend) {
    const failed = prompt
      ? newDraft({ selection, restore: prompt, error })
      : Object.assign(popup.draft, { selection, error });
    setFanoutTargets(failed.key, targets);
    // Behind any draft the user has moved on to.
    unsent.current.unshift(failed);
    failed.toastId = pushDispatchToast({
      kind: "error",
      message: error,
      prompt: prompt?.text.trim().split("\n")[0] || prompt?.attachments[0]?.name,
      reopen() {
        const button = document.activeElement;
        const opener = current.current?.opener ?? returnFocus.current?.find(button) ?? null;
        putAway();
        setPhase(popup.sheet ? "passive" : "focus");
        setRequest({ ...popup, draft: failed, opener, promptLink: undefined });
      },
    });
  }

  if (!request || !draft) return <BackgroundFireToastSlot />;
  const { Popup, promptLink } = request;
  // A link that names a model and a resumed draft open on their own selection.
  const own: ComposerSelection | null = promptLink
    ? promptLink.providerId || promptLink.model
      ? {
          projectId: request.projectId ?? undefined,
          providerId: promptLink.providerId,
          model: promptLink.model,
        }
      : null
    : draft.selection;
  const seed = own ?? { ...request.saved, projectId: request.projectId ?? undefined };
  return (
    <>
      <BackgroundFireToastSlot
        onNavigateThread={() => {
          putAway();
          setRequest(null);
        }}
      />
      <PopupEditor.Provider value={phase === "focus" ? editorRef : "passive"}>
        <PopupComposer.Provider value={composer}>
          {/* Keep Dialog from remounting the editor as a drawer on resize. */}
          <CompactViewportOverrideProvider isCompactViewport={false}>
            <Popup
              key={draft.key}
              sheet={request.sheet}
              draft={draft}
              editorRef={editorRef}
              closing={phase === "closing"}
              dismiss={() => setPhase("closing")}
              initialPrompt={promptLink?.text}
              seed={seed}
              following={own === null}
              close={() => {
                putAway();
                close();
              }}
              onSent={() => {
                clearFanoutTargets(draft.key);
                ignoreHeldKey();
                close();
              }}
              onFailed={(send) => keepFailed(request, send)}
            />
          </CompactViewportOverrideProvider>
        </PopupComposer.Provider>
      </PopupEditor.Provider>
    </>
  );
}
