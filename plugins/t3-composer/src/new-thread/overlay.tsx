import { lazy, Suspense, useEffect, useState } from "react";

const Popup = lazy(() => import("./popup"));
const eventName = "t3-composer:new-thread";

export function openNewThread(projectId: string | null) {
  window.dispatchEvent(new CustomEvent(eventName, { cancelable: true, detail: { projectId } }));
}

export function NewThreadOverlay() {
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
      <Popup
        projectId={request.projectId}
        close={(restore) => {
          setRequest(null);
          if (restore) requestAnimationFrame(() => request.opener?.focus({ preventScroll: true }));
        }}
      />
    </Suspense>
  );
}
