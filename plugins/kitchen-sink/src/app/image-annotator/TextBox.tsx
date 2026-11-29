import { useEffect, useId, useRef, useState } from "react";
import { Button } from "../components/ui/button.tsx";
import { Textarea } from "../components/ui/textarea.tsx";

/** What a phone edits in the text box: a mark's text or comment, or the prompt. */
export interface TextBoxRequest {
  readonly label: string;
  readonly value: string;
  readonly maxLength: number;
  readonly placeholder?: string;
  /** Select the whole value on open, so typing replaces a placeholder such as "Text". */
  readonly selectAll?: boolean;
  /** Called with the edited value on Done. */
  readonly save: (value: string) => void;
}

/** Marks the history entry the text box pushes, so back closes the box, not the page. */
const HISTORY_MARK = "ksAnnotatorTextBox";

/**
 * Back closes the open box. The box adds one history entry for the same URL, and back leaves it.
 * Done and Cancel keep the entry for the next box rather than pop it, as a pop lands a moment
 * later and could close a box opened in between; the editor gives it back as it closes.
 */
const back = {
  /** Closes the open box, if any; set while one is open. */
  close: null as (() => void) | null,
  /** Which box the current entry belongs to; a popstate to any other entry is back. */
  box: 0,
  onPopState() {
    if (window.history.state?.[HISTORY_MARK] === back.box) return;
    const close = back.close;
    back.close = null;
    window.removeEventListener("popstate", back.onPopState);
    close?.();
  },
  /** Gives the box its history entry, so back calls `close`. Returns the box's cleanup. */
  open(close: () => void): () => void {
    back.box += 1;
    const state = { ...window.history.state, [HISTORY_MARK]: back.box };
    if (window.history.state?.[HISTORY_MARK]) window.history.replaceState(state, "");
    else window.history.pushState(state, "");
    back.close = close;
    window.addEventListener("popstate", back.onPopState);
    return () => {
      if (back.close !== close) return;
      back.close = null;
      window.removeEventListener("popstate", back.onPopState);
    };
  },
};

/** Gives back the entry a closed text box kept, when the editor closes. */
export function releaseTextBoxHistory(): void {
  if (window.history.state?.[HISTORY_MARK]) window.history.back();
}

/**
 * A full-screen text editor over the annotator, for phones. A keyboard then never shares the
 * screen with the image and the sheet, so their layout never changes while the user types.
 * Done saves; Cancel, Escape (handled by the annotator) and back discard only this edit.
 * The box fills the annotator, which bb sizes to the space above the keyboard.
 */
export function TextBox({
  request,
  onClose,
}: {
  request: TextBoxRequest;
  /** Called once, after Done saved or when the edit is discarded. */
  onClose: () => void;
}) {
  const [value, setValue] = useState(request.value);
  const id = useId();
  const latestClose = useRef(onClose);
  useEffect(() => {
    latestClose.current = onClose;
  });

  // Back discards the edit: the box takes a history entry for the same URL, and gives it back
  // when it closes any other way.
  useEffect(() => back.open(() => latestClose.current()), []);

  const done = () => {
    request.save(value);
    onClose();
  };

  return (
    <section
      aria-label={`Edit ${request.label}`}
      className="absolute inset-0 z-10 flex flex-col bg-background"
    >
      <header className="flex shrink-0 items-center gap-2 border-b border-border pt-[max(0.5rem,env(safe-area-inset-top))] pr-[max(0.75rem,env(safe-area-inset-right))] pb-2 pl-[max(0.75rem,env(safe-area-inset-left))]">
        <Button variant="outline" className="shrink-0 pointer-coarse:h-11" onClick={onClose}>
          Cancel
        </Button>
        <label htmlFor={id} className="min-w-0 flex-1 truncate text-center text-sm font-medium">
          {request.label}
        </label>
        <Button className="shrink-0 pointer-coarse:h-11" onClick={done}>
          Done
        </Button>
      </header>
      <div className="flex min-h-0 flex-1 pt-3 pr-[max(0.75rem,env(safe-area-inset-right))] pb-[max(0.75rem,var(--bb-safe-area-bottom,env(safe-area-inset-bottom)))] pl-[max(0.75rem,env(safe-area-inset-left))]">
        <Textarea
          id={id}
          value={value}
          maxLength={request.maxLength}
          placeholder={request.placeholder}
          onChange={(event) => setValue(event.currentTarget.value)}
          ref={(node) => {
            if (!node || node.ownerDocument.activeElement === node) return;
            node.focus();
            if (request.selectAll) node.select();
            else node.setSelectionRange(node.value.length, node.value.length);
          }}
          className="size-full min-h-0 resize-none text-base"
        />
      </div>
    </section>
  );
}
