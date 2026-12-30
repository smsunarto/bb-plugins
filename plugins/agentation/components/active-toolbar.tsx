import { useEffect, useState, useSyncExternalStore } from "react";
import { Agentation } from "../vendor/agentation/dist/index.mjs";
import { startAnnotationToolbar, type ToolbarView } from "../lib/toolbar.ts";
import { keepToolbarClear } from "../lib/toolbar-clearance.ts";
import {
  feedbackModeSnapshot,
  feedbackModeLauncher,
  setFeedbackModeActive,
  subscribeFeedbackMode,
} from "../lib/feedback-mode.ts";

export { hasLocalAnnotations } from "../lib/toolbar.ts";

export function ActiveToolbar() {
  const [view, setView] = useState<ToolbarView>(null);
  const active = useSyncExternalStore(subscribeFeedbackMode, feedbackModeSnapshot);

  useEffect(() => {
    return startAnnotationToolbar("agentation", (next) => {
      setView(next);
      // The toolbar is turned off, so there is nothing to annotate with.
      if (next === null) setFeedbackModeActive(false);
    });
  }, []);

  const open = active && view !== null;
  useEffect(() => (open ? keepToolbarClear() : undefined), [open]);

  return view === null ? null : (
    <Agentation
      key={view.key}
      {...view.props}
      active={active}
      onActiveChange={setFeedbackModeActive}
      getLauncherElement={feedbackModeLauncher}
      hideLauncher
    />
  );
}
