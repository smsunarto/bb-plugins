import type { ComposerSelection, PluginComposerApi } from "@get-bb/plugin-sdk/app";
import { createContext, useEffect, useRef, useState, type RefObject } from "react";

export const PopupComposer = createContext<RefObject<PluginComposerApi | null> | null>(null);

type PopupComponent = typeof import("./popup").default;
const loadPopup = () => import("./popup");
export const OpeningText = createContext<(() => string) | "closing" | null>(null);
const eventName = "t3-composer:new-thread";

export function openNewThread(projectId: string | null) {
  window.dispatchEvent(new CustomEvent(eventName, { cancelable: true, detail: { projectId } }));
}

export function NewThreadOverlay() {
  // The overlay lives for the tab. Keep its SDK storage key and destination
  // together across popup unmounts, independent of other windows.
  const [draftKey] = useState(
    () => "t3-composer:new-thread:" + crypto.getRandomValues(new Uint32Array(4)).join("-"),
  );
  const [selection, setSelection] = useState<ComposerSelection | null>(null);
  const composer = useRef<PluginComposerApi>(null);
  const [Popup, setPopup] = useState<PopupComponent | null>(null);
  const [closing, setClosing] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const [request, setRequest] = useState<{
    projectId: string | null;
    takeText: () => string;
    opener: HTMLElement | null;
  } | null>(null);
  useEffect(() => {
    const preload = () => {
      void loadPopup().then(
        (module) => setPopup(() => module.default),
        () => {},
      );
    };
    const idle = window.requestIdleCallback?.(preload);
    function open(event: Event) {
      if (!(event instanceof CustomEvent) || !event.detail) return;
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
      const opener = event.detail.opener ?? document.activeElement;
      setClosing(false);
      if (pending.current) return;
      const controller = new AbortController();
      pending.current = controller;
      // A stalled import or unavailable renderer must never own the keyboard indefinitely.
      const timeout = window.setTimeout(() => controller.abort(), 1000);
      controller.signal.addEventListener("abort", () => clearTimeout(timeout));
      let text = "";
      function takeText() {
        controller.abort();
        const value = text;
        text = "";
        return value;
      }
      // Only own keys between the shortcut and the editor's first layout.
      window.addEventListener(
        "keydown",
        (e) => {
          if (e.target instanceof Element && e.target.closest("[data-t3-new-thread]")) return;
          if (e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return;
          if (e.key === "Escape") {
            controller.abort();
            pending.current = null;
            setRequest(null);
          } else if (e.key === "Backspace") text = Array.from(text).slice(0, -1).join("");
          else if (Array.from(e.key).length === 1) text += e.key;
          else return;
          e.preventDefault();
          e.stopImmediatePropagation();
        },
        { capture: true, signal: controller.signal },
      );
      setRequest({
        projectId: event.detail.projectId,
        opener: opener instanceof HTMLElement ? opener : null,
        takeText,
      });
      void loadPopup().then(
        (module) => setPopup(() => module.default),
        () => {
          if (pending.current !== controller) return;
          controller.abort();
          pending.current = null;
          setRequest(null);
        },
      );
    }
    window.addEventListener(eventName, open);
    return () => {
      if (idle !== undefined) window.cancelIdleCallback(idle);
      pending.current?.abort();
      window.removeEventListener(eventName, open);
    };
  }, []);
  if (!request || !Popup) return null;
  return (
    <OpeningText.Provider value={closing ? "closing" : request.takeText}>
      <PopupComposer.Provider value={composer}>
        <Popup
          draftKey={draftKey}
          closing={closing}
          dismiss={() => setClosing(true)}
          seed={selection ?? { projectId: request.projectId ?? undefined }}
          close={(restore) => {
            const current = composer.current;
            setSelection(restore && current && !current.isEmpty ? current.selection : null);
            pending.current?.abort();
            pending.current = null;
            setRequest(null);
            if (restore) request.opener?.focus({ preventScroll: true });
          }}
        />
      </PopupComposer.Provider>
    </OpeningText.Provider>
  );
}
