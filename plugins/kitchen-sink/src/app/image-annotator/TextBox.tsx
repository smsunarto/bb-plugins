import { useEffect, useId, useState } from "react";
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

/** Marks the history entry a phone's editor takes, so back acts in the editor, not the page. */
const HISTORY_MARK = "ksAnnotatorTextBox";

/**
 * Back on a phone. The first text box takes one history entry for the same URL, and the editor
 * keeps it until it closes. Back then closes the open box, else goes to the editor, and the entry
 * is taken again unless the editor closed. Done and Cancel keep the entry rather than pop it, as a
 * pop lands a moment later and could close a box opened in between.
 */
const back = {
  /** Closes the open box, if any. */
  box: null as (() => void) | null,
  /** The editor's own back, while no box is open: returns whether the editor stays open. */
  editor: null as (() => boolean) | null,
  onPopState() {
    // Forward onto the entry, or a move between two of them, is not back.
    if (window.history.state?.[HISTORY_MARK]) return;
    const { box, editor } = back;
    if (box) box();
    if (box || editor?.()) takeEntry();
    else window.removeEventListener("popstate", back.onPopState);
  },
};

/** Takes the editor's history entry, unless it holds one already, and listens for back. */
function takeEntry(): void {
  if (!window.history.state?.[HISTORY_MARK])
    window.history.pushState({ ...window.history.state, [HISTORY_MARK]: true }, "");
  window.addEventListener("popstate", back.onPopState);
}

/**
 * Routes back, once the editor holds an entry, to `onBack` while no box is open. `onBack`
 * returns whether the editor stays open. Returns the cleanup.
 */
export function handleEditorBack(onBack: () => boolean): () => void {
  back.editor = onBack;
  return () => {
    if (back.editor === onBack) back.editor = null;
  };
}

/** Gives back the entry the editor kept, when it closes. */
export function releaseTextBoxHistory(): void {
  window.removeEventListener("popstate", back.onPopState);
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

  // Back discards the edit: the box takes the editor's history entry.
  useEffect(() => {
    takeEntry();
    back.box = onClose;
    return () => {
      if (back.box === onClose) back.box = null;
    };
  }, [onClose]);

  const done = () => {
    request.save(value);
    onClose();
  };

  return (
    // A dialog inside the annotator's own; the editor behind it is inert while it is open, so it
    // needs no modal. The classes undo the user agent's dialog box: centred, bordered, padded.
    <dialog
      open
      aria-label={`Edit ${request.label}`}
      className="absolute inset-0 z-10 m-0 flex size-full max-h-none max-w-none flex-col border-0 bg-background p-0 text-foreground"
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
    </dialog>
  );
}
