import { COMPACT_VIEWPORT_QUERY } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { getMediaQuerySnapshot, subscribeMediaQuery } from "@bb-plugins/ui/hooks/use-media-query";
import { POINTER_COARSE_QUERY } from "@bb-plugins/ui/hooks/use-pointer-coarse";
import type {
  ComposerDraftSnapshot,
  ComposerSelection,
  PluginComposerApi,
  PluginCommandContext,
} from "@get-bb/plugin-sdk/app";
import { createContext, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";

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

function newDraftKey() {
  return "t3-composer:new-thread:" + crypto.getRandomValues(new Uint32Array(4)).join("-");
}

type Submission = {
  detached: boolean;
  draft?: ComposerDraftSnapshot;
};

export function NewThreadOverlay() {
  // The overlay lives for the tab. Keep its SDK storage key and destination
  // together across popup unmounts, independent of other windows.
  const [draftKey, setDraftKey] = useState(newDraftKey);
  const submission = useRef<Submission | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selection, setSelection] = useState<ComposerSelection | null>(null);
  const composer = useRef<PluginComposerApi>(null);
  const editorRef = useRef<HTMLElement>(null);
  const [phase, setPhase] = useState<"focus" | "passive" | "closing">("passive");
  const [request, setRequest] = useState<{
    projectId: string | null;
    Popup: PopupComponent;
    opener: HTMLElement | null;
  } | null>(null);
  useLayoutEffect(() => {
    const compact = () => getMediaQuerySnapshot(COMPACT_VIEWPORT_QUERY);
    let Popup: PopupComponent | undefined;
    let pending: AbortController | undefined;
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
    function cancel() {
      pending?.abort();
      pending = undefined;
    }
    function open(event: Event) {
      if (compact() || !(event instanceof CustomEvent) || !event.detail) return;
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
      const { projectId, source } = event.detail;
      const opener = event.detail.opener ?? document.activeElement;
      function show(component: PopupComponent) {
        // A late SDK clear or failed-send restore still targets the old key.
        const previous = submission.current;
        const fork = previous?.detached;
        if (fork) submission.current = null;
        flushSync(() => {
          if (fork) setDraftKey(newDraftKey());
          // A hardware keyboard can reopen a touch sheet mid-dismissal.
          setPhase(
            source === "command" || !getMediaQuerySnapshot(POINTER_COARSE_QUERY)
              ? "focus"
              : "passive",
          );
          setRequest(
            (current) =>
              current ?? {
                Popup: component,
                projectId,
                opener: opener instanceof HTMLElement ? opener : null,
              },
          );
        });
        if (fork && previous.draft) composer.current?.replace(previous.draft);
      }
      if (Popup) return show(Popup);
      cancel();
      pending = new AbortController();
      const { signal } = pending;
      window.addEventListener(
        "keydown",
        (key) => {
          if (key.key !== "Escape") return;
          key.preventDefault();
          key.stopImmediatePropagation();
          cancel();
        },
        { capture: true, signal },
      );
      void loadPopup().then(
        (component) => {
          if (signal.aborted || compact()) return;
          cancel();
          return show(component);
        },
        () => {
          if (!signal.aborted) cancel();
        },
      );
    }
    // Snapshot the destination before responsive dialog children can remount.
    const unsubscribe = subscribeMediaQuery(COMPACT_VIEWPORT_QUERY, () => {
      if (!compact()) return;
      cancel();
      const current = composer.current;
      const sending = submission.current;
      if (sending && !sending.detached) {
        sending.detached = true;
        if (current && !current.isEmpty) sending.draft = current.draft;
      }
      if (current) setSelection(current.isEmpty && !sending ? null : current.selection);
      setRequest(null);
    });
    window.addEventListener(eventName, open);
    return () => {
      unsubscribe();
      if (idle !== undefined) window.cancelIdleCallback(idle);
      cancel();
      window.removeEventListener(eventName, open);
    };
  }, []);
  if (!request) return null;
  const { Popup } = request;
  return (
    <PopupEditor.Provider value={phase === "focus" ? editorRef : "passive"}>
      <PopupComposer.Provider value={composer}>
        <Popup
          draftKey={draftKey}
          editorRef={editorRef}
          closing={phase === "closing"}
          dismiss={() => setPhase("closing")}
          seed={selection ?? { projectId: request.projectId ?? undefined }}
          error={error}
          submit={async (send) => {
            const owner: Submission = { detached: false };
            submission.current = owner;
            setError(null);
            try {
              const result = await send();
              if (submission.current !== owner) return;
              setSelection(null);
              if (owner.detached) return;
              setRequest(null);
              return result;
            } catch (cause) {
              const message =
                cause instanceof Error ? cause.message : "Could not start the thread.";
              setError(owner.detached ? "Previous thread: " + message : message);
              throw cause;
            } finally {
              if (submission.current === owner) submission.current = null;
            }
          }}
          close={() => {
            setError(null);
            const current = composer.current;
            setSelection(current && !current.isEmpty ? current.selection : null);
            setRequest(null);
            request.opener?.focus({ preventScroll: true });
          }}
        />
      </PopupComposer.Provider>
    </PopupEditor.Provider>
  );
}
