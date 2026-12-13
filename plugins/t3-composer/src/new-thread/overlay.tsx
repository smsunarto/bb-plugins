import type { ComposerSelection, PluginComposerApi } from "@get-bb/plugin-sdk/app";
import { createContext, lazy, Suspense, useEffect, useRef, useState, type RefObject } from "react";

export const PopupComposer = createContext<RefObject<PluginComposerApi | null> | null>(null);

const Popup = lazy(() => import("./popup"));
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
  const [request, setRequest] = useState<{
    projectId: string | null;
    opener: HTMLElement | null;
  } | null>(null);
  useEffect(() => {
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
      setRequest(
        (current) =>
          current ?? {
            projectId: event.detail.projectId,
            opener: opener instanceof HTMLElement ? opener : null,
          },
      );
    }
    window.addEventListener(eventName, open);
    return () => window.removeEventListener(eventName, open);
  }, []);
  if (!request) return null;
  return (
    <Suspense fallback={null}>
      <PopupComposer.Provider value={composer}>
        <Popup
          draftKey={draftKey}
          seed={selection ?? { projectId: request.projectId ?? undefined }}
          close={(restore) => {
            const current = composer.current;
            setSelection(restore && current && !current.isEmpty ? current.selection : null);
            setRequest(null);
            if (restore)
              requestAnimationFrame(() => request.opener?.focus({ preventScroll: true }));
          }}
        />
      </PopupComposer.Provider>
    </Suspense>
  );
}
