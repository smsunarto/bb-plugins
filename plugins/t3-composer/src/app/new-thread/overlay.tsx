import { newDraft, type PopupDraft } from "./popup-draft";
import { ignoreHeldKey, trackReturnFocus } from "./return-focus";
import { savedPicks } from "../bb/saved-picks";
import { useOpenOnRequest, usePublishNewThreadShortcut } from "./plugin-events";
import type { PopupOpening, PopupPhase, PromptLinkSeed } from "./popup-presence";
import { COMPACT_VIEWPORT_QUERY } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { getMediaQuerySnapshot } from "@bb-plugins/ui/hooks/use-media-query";
import { POINTER_COARSE_QUERY } from "@bb-plugins/ui/hooks/use-pointer-coarse";
import {
  useBbNavigate,
  type ComposerSelection,
  type PluginComposerApi,
  type PluginCommandContext,
} from "@get-bb/plugin-sdk/app";
import { useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { BackgroundFireToastSlot } from "../toasts/DispatchToastSlot";
import type { FailedSend } from "../submission/useThreadLauncher";
import { shared } from "../window";

type PopupComponent = typeof import("./popup").default;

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

export function openNewThread({ projectId, navigate }: PluginCommandContext) {
  if (!shared.popup.host.current?.open({ projectId, isCommand: true }))
    navigate.toCompose({ projectId: projectId ?? undefined, focusPrompt: true });
}

/** False while a toast still offers to reopen the draft, so a new popup starts empty beside it. */
function isPutAway({ toastId }: PopupDraft) {
  return !shared.toasts.list().some((toast) => toast.id === toastId);
}

export function NewThreadOverlay() {
  useOpenOnRequest();
  usePublishNewThreadShortcut();
  const { popup, fanout, toasts } = shared;
  const navigate = useBbNavigate();
  const composer = useRef<PluginComposerApi>(null);
  const [phase, setPhase] = useState<PopupPhase>("passive");
  const [request, setRequest] = useState<OpenPopup | null>(null);
  // The overlay lives for the tab, so unsent drafts outlive the popup, independent of other
  // windows. The next one to open is last.
  const unsent = useRef<PopupDraft[]>([]);
  const current = useRef(request);
  const putAwayOpen = useEffectEvent(() => putAway());
  const keepUnsent = useEffectEvent((send: FailedSend) => keepFailed(send));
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
    function open(opening: PopupOpening): boolean {
      const { projectId, promptLink, isCommand, draft } = opening;
      // Even a page fallback supersedes a desktop request still loading its chunk.
      const id = invalidatePending();
      // Only the popup can show a failed send.
      if (compact() && !draft) {
        promptLink?.onFailed();
        return false;
      }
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
        return true;
      }
      const sheet = getMediaQuerySnapshot(POINTER_COARSE_QUERY);
      const opener =
        (draft && current.current?.opener) ?? focus.find(opening.opener ?? document.activeElement);
      const fresh = newDraft();
      function show(component: PopupComponent) {
        if (draft) putAwayOpen();
        flushSync(() => {
          // A hardware keyboard can reopen a touch sheet mid-dismissal.
          setPhase(isCommand || !sheet ? "focus" : "passive");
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
      if (Popup) {
        show(Popup);
        return true;
      }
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
      return true;
    }
    const release = popup.host.attach({ open, keepFailed: keepUnsent });
    return () => {
      if (idle !== undefined) window.cancelIdleCallback(idle);
      invalidatePending();
      focus.stop();
      popup.leave();
      release();
    };
  }, [popup]);
  useLayoutEffect(() => popup.show(request && phase), [popup, request, phase]);
  const draft = request?.draft;
  useLayoutEffect(() => {
    current.current = request;
    if (!draft) return;
    unsent.current = unsent.current.filter((item) => item !== draft);
    if (draft.toastId) toasts.dismiss(draft.toastId);
  }, [toasts, request, draft]);

  /** Keeps what is typed for the next open, or forgets an empty draft. */
  function putAway() {
    const open = current.current;
    if (!open) return;
    if (composer.current?.isEmpty) return fanout.clear(open.draft.key);
    // Another composer reports nothing here, but bb still keeps its prompt under the key.
    open.draft.selection = composer.current?.selection ?? null;
    open.draft.error = null;
    unsent.current.push(open.draft);
  }
  /** Takes the popup away at once, so that what comes next can have focus. */
  function leave() {
    setRequest(null);
    popup.leave();
  }
  function close() {
    const opener = current.current?.opener;
    const waiting = popup.waitingEditor;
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
    fanout.set(failed.key, targets);
    // Behind any draft the user has moved on to.
    unsent.current.unshift(failed);
    failed.toastId = toasts.push({
      kind: "error",
      message: error,
      prompt: prompt?.text.trim().split("\n")[0] || prompt?.attachments[0]?.name,
      reopen: () => void popup.host.current?.open({ draft: failed }),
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
            fanout.clear(request.draft.key);
            close();
          }}
          onSent={() => {
            fanout.clear(request.draft.key);
            ignoreHeldKey();
            close();
          }}
          onStarted={(threadId, sentFrom) => {
            // On another page, or writing the next prompt, they get the toast instead.
            if (location.pathname !== sentFrom || popup.isOpen) return false;
            navigate.toThread(threadId);
            return true;
          }}
          onFailed={(send) => keepFailed(send, request.draft)}
        />
      )}
    </>
  );
}
