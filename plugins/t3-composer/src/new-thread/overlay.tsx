import { newDraft, type PopupDraft } from "./popup-draft";
import { ignoreHeldKey, trackReturnFocus } from "./return-focus";
import { savedPicks } from "./saved-picks";
import { usePublishNewThreadShortcut } from "./shortcut";
import { COMPACT_VIEWPORT_QUERY } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { getMediaQuerySnapshot } from "@bb-plugins/ui/hooks/use-media-query";
import { POINTER_COARSE_QUERY } from "@bb-plugins/ui/hooks/use-pointer-coarse";
import {
  useBbNavigate,
  type ComposerSelection,
  type PluginComposerApi,
  type PluginCommandContext,
} from "@get-bb/plugin-sdk/app";
import { createContext, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";
import type { PromptLinkSeed } from "../prompt-links/events";
import { BackgroundFireToastSlot } from "../background-fire/BackgroundFireToastSlot";
import {
  dismissDispatchToast,
  getDispatchToastsSnapshot,
  pushDispatchToast,
} from "../background-fire/toast-store";
import type { FailedSend } from "../background-fire/useNewThreadDispatch";
import { clearFanoutTargets, setFanoutTargets } from "../multi-model-fanout/store";

/** Hears each selection of a composer with presets, before it paints. */
export type TrackSelection = (composer: PluginComposerApi, selection: ComposerSelection) => void;
export const PopupSelection = createContext<TrackSelection | null>(null);
export const PopupComposer = createContext<RefObject<PluginComposerApi | null> | null>(null);

type PopupComponent = typeof import("./popup").default;
export const PopupEditor = createContext<RefObject<HTMLElement | null> | "passive" | null>(null);
const eventName = "t3-composer:new-thread";

/** One opening of the popup, kept until it closes. */
export interface PopupRequest {
  draft: PopupDraft;
  projectId: string | null;
  saved: ComposerSelection;
  sheet: boolean;
  opener: HTMLElement | null;
  promptLink?: PromptLinkSeed;
}
type OpenPopup = PopupRequest & { Popup: PopupComponent };
export type PopupPhase = "focus" | "passive" | "closing";

export function openNewThread({ projectId, navigate }: PluginCommandContext) {
  const unhandled = window.dispatchEvent(
    new CustomEvent(eventName, { cancelable: true, detail: { projectId, source: "command" } }),
  );
  if (unhandled) navigate.toCompose({ projectId: projectId ?? undefined, focusPrompt: true });
}

/** False while a toast still offers to reopen the draft, so a new popup starts empty beside it. */
function isPutAway({ toastId }: PopupDraft) {
  return !getDispatchToastsSnapshot().some((toast) => toast.id === toastId);
}

export function NewThreadOverlay() {
  usePublishNewThreadShortcut();
  const navigate = useBbNavigate();
  const composer = useRef<PluginComposerApi>(null);
  const [phase, setPhase] = useState<PopupPhase>("passive");
  const [request, setRequest] = useState<OpenPopup | null>(null);
  // The overlay lives for the tab, so unsent drafts outlive the popup, independent of other
  // windows. The next one to open is last.
  const unsent = useRef<PopupDraft[]>([]);
  const returnFocus = useRef<ReturnType<typeof trackReturnFocus>>(null);
  useLayoutEffect(() => {
    const compact = () => getMediaQuerySnapshot(COMPACT_VIEWPORT_QUERY);
    const focus = trackReturnFocus();
    returnFocus.current = focus;
    let Popup: PopupComponent | undefined;
    let invocation = 0;
    // The link of an opening still loading its chunk.
    let loadingLink: PromptLinkSeed | undefined;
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
      loadingLink?.onFailed();
      loadingLink = undefined;
      return ++invocation;
    }
    function escape(key: KeyboardEvent) {
      if (key.key !== "Escape" || loadingLink?.signal.aborted) return;
      key.preventDefault();
      key.stopImmediatePropagation();
      invalidatePending();
    }
    function open(event: Event) {
      if (!(event instanceof CustomEvent) || !event.detail) return;
      const { projectId, promptLink, source } = event.detail;
      // Even a page fallback supersedes a desktop request still loading its chunk.
      const id = invalidatePending();
      if (compact()) return promptLink?.onFailed();
      event.preventDefault();
      // The SDK reports "new-thread" for both page and plugin editors.
      const page = document.getElementById("root-compose-main-panel");
      const editor = page?.querySelector<HTMLElement>('[data-promptbox] [contenteditable="true"]');
      if (
        editor &&
        !editor.closest('[inert],[hidden],[aria-hidden="true"]') &&
        editor.checkVisibility?.() !== false
      ) {
        if (promptLink) promptLink.onFailed();
        else editor.focus({ preventScroll: true });
        return;
      }
      const sheet = getMediaQuerySnapshot(POINTER_COARSE_QUERY);
      const opener = focus.find(event.detail.opener ?? document.activeElement);
      const fresh = newDraft();
      function show(component: PopupComponent) {
        flushSync(() => {
          // A hardware keyboard can reopen a touch sheet mid-dismissal.
          setPhase(source === "command" || !sheet ? "focus" : "passive");
          setRequest((current) => {
            // An open popup stays as it is until the link is in it.
            if (current) return promptLink ? { ...current, promptLink } : current;
            return {
              // A link brings its own prompt, so it never opens on an unsent one.
              draft:
                (promptLink ? undefined : [...unsent.current].reverse().find(isPutAway)) ?? fresh,
              Popup: component,
              saved: savedPicks(),
              sheet,
              projectId: projectId ?? null,
              opener,
              promptLink,
            };
          });
        });
      }
      if (Popup) return show(Popup);
      loadingLink = promptLink;
      window.addEventListener("keydown", escape, true);
      void loadPopup().then(
        (component) => {
          if (id !== invocation) return;
          if (promptLink?.signal.aborted) return void invalidatePending();
          loadingLink = undefined;
          window.removeEventListener("keydown", escape, true);
          return show(component);
        },
        () => {
          if (id === invocation) invalidatePending();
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
  function keepFailed(popup: OpenPopup, { prompt, selection, targets, picked, error }: FailedSend) {
    const failed = prompt
      ? newDraft({ selection, restore: prompt, error })
      : Object.assign(popup.draft, { selection, error });
    failed.hand.picked = picked;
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

  // Everything an open popup needs beyond this is in its chunk, off the startup bundle.
  return (
    <>
      <BackgroundFireToastSlot
        onNavigateThread={() => {
          putAway();
          setRequest(null);
        }}
      />
      {request && (
        <request.Popup
          key={request.draft.key}
          request={request}
          composer={composer}
          phase={phase}
          setPhase={setPhase}
          onClose={() => {
            putAway();
            close();
          }}
          onCancel={() => {
            clearFanoutTargets(request.draft.key);
            close();
          }}
          onSent={() => {
            clearFanoutTargets(request.draft.key);
            ignoreHeldKey();
            close();
          }}
          onStarted={(threadId, sentFrom) => {
            // On another page, or writing the next prompt, they get the toast instead.
            const open = current.current;
            if (location.pathname !== sentFrom || (open && open !== request)) return false;
            navigate.toThread(threadId);
            return true;
          }}
          onFailed={(send) => keepFailed(request, send)}
        />
      )}
    </>
  );
}
