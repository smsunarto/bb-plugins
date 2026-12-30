import { useEffect, useState } from "react";
import { toast } from "sonner";
import { subscribeRouteChange } from "../lib/route.ts";
import {
  activateFeedbackMode,
  feedbackModeSnapshot,
  setFeedbackModeActive,
  subscribeFeedbackMode,
} from "../lib/feedback-mode.ts";

// Importing even getStorageKey from the vendored bundle makes the toolbar
// eager. This is only a hint. The vendor still owns parsing and expiration.
function mayHaveAnnotations(route: string): boolean {
  try {
    const raw = localStorage.getItem(`feedback-annotations-${route}`);
    return !!raw && raw !== "[]";
  } catch {
    return false;
  }
}

type Toolbar = typeof import("./active-toolbar.tsx").ActiveToolbar;

/** Stay idle until a person starts annotating or visits a route with markers. */
export function AnnotationToolbarOverlay() {
  const [Toolbar, setToolbar] = useState<Toolbar>();
  useEffect(() => {
    if (Toolbar) return;
    let cancelled = false;
    let loading = false;
    const engage = async () => {
      if (loading || (!feedbackModeSnapshot() && !mayHaveAnnotations(window.location.pathname)))
        return;
      loading = true;
      try {
        const module = await import("./active-toolbar.tsx");
        if (cancelled) return;
        // Check the current route in case navigation or dismissal overtook the import.
        if (!feedbackModeSnapshot() && !module.hasLocalAnnotations(window.location.pathname))
          return;
        setToolbar(() => module.ActiveToolbar);
      } catch {
        if (cancelled || !feedbackModeSnapshot()) return;
        setFeedbackModeActive(false);
        toast.error("Could not load the annotation toolbar", {
          action: { label: "Retry", onClick: activateFeedbackMode },
        });
      } finally {
        loading = false;
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        (event.metaKey || event.ctrlKey) &&
        event.shiftKey &&
        (event.key === "f" || event.key === "F")
      ) {
        event.preventDefault();
        activateFeedbackMode();
      } else if (event.key === "Escape" && feedbackModeSnapshot()) {
        event.preventDefault();
        event.stopPropagation();
        setFeedbackModeActive(false);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    const stopFeedback = subscribeFeedbackMode(() => void engage());
    const stopRoute = subscribeRouteChange(() => void engage());
    void engage();
    return () => {
      cancelled = true;
      document.removeEventListener("keydown", onKeyDown);
      stopFeedback();
      stopRoute();
    };
  }, [Toolbar]);

  return Toolbar ? <Toolbar /> : null;
}
