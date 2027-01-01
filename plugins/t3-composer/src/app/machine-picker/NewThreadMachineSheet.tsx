// The startup half of the phone's "Run on" sheet: it takes over BB's machine button. The sheet
// itself loads on phones alone, once their composer is up.
import { memo, useEffect, useRef, useState, type RefObject } from "react";
import { useIsCompactViewport } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { usePickerComposer } from "../composer/composer-handle";
import { hasEditablePickers } from "../model-picker/ComposerModelControls";

/** BB's machine or environment button in the new-thread row; see app.css for the row. */
const BB_TRIGGER =
  '[data-new-thread-footer] button:is([aria-label="Environment"], [aria-label="Machine"])';

/**
 * Opens the machine sheet when BB's machine button is pressed on a phone. `anchor` is any node
 * inside this composer; the press is caught on BB's wrapper around it, before BB's button
 * sees it, so only this composer's row is taken over.
 */
export const NewThreadMachineSheet = memo(function NewThreadMachineSheet(props: {
  anchor: RefObject<HTMLElement | null>;
}) {
  const composer = usePickerComposer();
  const isSheet = useIsCompactViewport();
  const enabled = isSheet && hasEditablePickers(composer) && composer.selection?.projectId != null;
  const [open, setOpen] = useState(false);
  const passThrough = useRef(false);
  // Until it has loaded, or if it can't, BB's own picker opens.
  const [Sheet, setSheet] = useState<typeof import("./MachineSheet").MachineSheet>();
  useEffect(() => {
    if (enabled)
      // One chunk with the presets, which a phone's New thread page loads anyway.
      void import("../new-thread/preset-picker").then(
        ({ MachineSheet }) => setSheet(() => MachineSheet),
        () => {},
      );
  }, [enabled]);

  useEffect(() => {
    const host = props.anchor.current?.closest("[data-app-composer]");
    if (!enabled || !Sheet || !host) return;
    const onClick = (event: Event) => {
      const trigger = (event.target as Element | null)?.closest?.(BB_TRIGGER);
      if (!trigger || !host.contains(trigger) || (trigger as HTMLButtonElement).disabled) return;
      if (passThrough.current) {
        passThrough.current = false;
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      setOpen(true);
    };
    host.addEventListener("click", onClick, true);
    return () => host.removeEventListener("click", onClick, true);
  }, [enabled, Sheet, props.anchor]);

  // Leaving the phone layout with the sheet open hands the row back to BB.
  if (!enabled && open) setOpen(false);

  const openBbPicker = () => {
    setOpen(false);
    const trigger = props.anchor.current
      ?.closest("[data-app-composer]")
      ?.querySelector<HTMLButtonElement>(BB_TRIGGER);
    if (!trigger) return;
    // After this sheet starts closing, so the two never hold focus at once.
    requestAnimationFrame(() => {
      passThrough.current = true;
      trigger.click();
      passThrough.current = false;
    });
  };

  return Sheet && <Sheet open={open} onOpenChange={setOpen} onMoreOptions={openBbPicker} />;
});
