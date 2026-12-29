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
const failedEvent = "t3-composer:failed-send";

/** Keeps a prompt that started no thread, behind a toast that reopens it in the popup. */
export function offerFailedSend(detail: FailedSend) {
  window.dispatchEvent(new CustomEvent(failedEvent, { detail }));
}

/** Where the window's popup is, for composers outside it. Null while there is none. */
let shown: PopupPhase | null = null;
/** The page's editor that last asked for focus while there was a popup. */
let waiting: HTMLElement | null = null;

/** Whether there is a popup that is not on its way out. */
export function isPopupOpen() {
  return shown !== null && shown !== "closing";
}

/** Whether an open popup keeps focus from `editor`, such as one of a thread that just opened. */
export function popupKeepsFocusFrom(editor: HTMLElement) {
  if (!shown || editor.closest("[data-t3-new-thread]")) return false;
  waiting = editor;
  return isPopupOpen();
}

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
  const current = useRef(request);
  useLayoutEffect(() => {
    const compact = () => getMediaQuerySnapshot(COMPACT_VIEWPORT_QUERY);
    const focus = trackReturnFocus();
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
      // `draft` is a failed send to reopen, which only the popup can show.
      const { projectId, promptLink, source, draft } = event.detail;
      // Even a page fallback supersedes a desktop request still loading its chunk.
      const id = invalidatePending();
      if (compact() && !draft) return promptLink?.onFailed();
      event.preventDefault();
      // The SDK reports "new-thread" for both page and plugin editors.
      const page = document.getElementById("root-compose-main-panel");
      const editor = page?.querySelector<HTMLElement>('[data-promptbox] [contenteditable="true"]');
      if (
        !draft &&
        editor &&
        !editor.closest('[inert],[hidden],[aria-hidden="true"]') &&
        editor.checkVisibility?.() !== false
      ) {
        if (promptLink) promptLink.onFailed();
        else editor.focus({ preventScroll: true });
        return;
      }
      const sheet = getMediaQuerySnapshot(POINTER_COARSE_QUERY);
      const opener =
        (draft && current.current?.opener) ??
        focus.find(event.detail.opener ?? document.activeElement);
      const fresh = newDraft();
      function show(component: PopupComponent) {
        if (draft) putAway();
        flushSync(() => {
          // A hardware keyboard can reopen a touch sheet mid-dismissal.
          setPhase(source === "command" || !sheet ? "focus" : "passive");
          setRequest((current) => {
            // An open popup stays as it is until the link is in it.
            if (current && !draft) return promptLink ? { ...current, promptLink } : current;
            return {
              // A link brings its own prompt, so it never opens on an unsent one.
              draft:
                draft ??
                (promptLink ? undefined : [...unsent.current].reverse().find(isPutAway)) ??
                fresh,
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
    const failed = (event: Event) => keepFailed((event as CustomEvent<FailedSend>).detail);
    window.addEventListener(eventName, open);
    window.addEventListener(failedEvent, failed);
    return () => {
      if (idle !== undefined) window.cancelIdleCallback(idle);
      invalidatePending();
      focus.stop();
      shown = waiting = null;
      window.removeEventListener(eventName, open);
      window.removeEventListener(failedEvent, failed);
    };
  }, []);
  useLayoutEffect(() => {
    shown = request && phase;
  }, [request, phase]);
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
  /** Takes the popup away at once, so that what comes next can have focus. */
  function leave() {
    setRequest(null);
    shown = waiting = null;
  }
  function close() {
    const opener = current.current?.opener;
    // Opening a thread takes the old page's focused element away.
    const back = opener?.isConnected && opener !== document.body ? opener : waiting;
    // A thread that opened while the popup slid out has focus already.
    const isTaken = waiting !== null && waiting === document.activeElement;
    leave();
    if (!isTaken && back?.isConnected) back.focus({ preventScroll: true });
  }
  /**
   * The send settles after its popup closed, and perhaps after another opened. Without a prompt,
   * bb has put it back under the key of `sent`.
   */
  function keepFailed(
    { prompt, selection, targets, picked, error }: FailedSend,
    sent = newDraft(),
  ) {
    const failed = prompt
      ? newDraft({ selection, restore: prompt, error })
      : Object.assign(sent, { selection, error });
    failed.hand.picked = picked;
    setFanoutTargets(failed.key, targets);
    // Behind any draft the user has moved on to.
    unsent.current.unshift(failed);
    failed.toastId = pushDispatchToast({
      kind: "error",
      message: error,
      prompt: prompt?.text.trim().split("\n")[0] || prompt?.attachments[0]?.name,
      reopen() {
        window.dispatchEvent(
          new CustomEvent(eventName, { cancelable: true, detail: { draft: failed } }),
        );
      },
    });
  }

  // Everything an open popup needs beyond this is in its chunk, off the startup bundle.
  return (
    <>
      <BackgroundFireToastSlot
        onNavigateThread={() => {
          putAway();
          leave();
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
            if (location.pathname !== sentFrom || isPopupOpen()) return false;
            navigate.toThread(threadId);
            return true;
          }}
          onFailed={(send) => keepFailed(send, request.draft)}
        />
      )}
    </>
  );
}
