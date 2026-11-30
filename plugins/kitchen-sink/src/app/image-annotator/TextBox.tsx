import { useEffect, useRef, useState } from "react";
import { Button } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { Textarea } from "@bb-plugins/ui/textarea";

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
 * A phone's text editor: one row at the bottom of the annotator, as the prompt bar is, which bb
 * sizes to the space above the keyboard. The editor stays in view above it, its mark selected,
 * so the image keeps its context; it takes no taps while the box is open.
 * Done saves; Cancel, Escape (handled by the annotator) and back discard only this edit.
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
  const field = useRef<HTMLTextAreaElement>(null);

  // Focus and select once, as the box opens. Every render re-renders the box while the keyboard
  // rises and the shell resizes; taking focus or the selection again then fights the user's own
  // caret, and on iOS the keyboard.
  const selectAll = request.selectAll;
  useEffect(() => {
    const node = field.current;
    if (!node) return;
    node.focus();
    if (selectAll) node.select();
    else node.setSelectionRange(node.value.length, node.value.length);
  }, [selectAll]);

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
      className="absolute inset-0 z-10 m-0 flex size-full max-h-none max-w-none flex-col justify-end border-0 bg-black/40 p-0 pr-[max(0.5rem,env(safe-area-inset-right))] pb-[max(0.5rem,var(--bb-safe-area-bottom,env(safe-area-inset-bottom)))] pl-[max(0.5rem,env(safe-area-inset-left))] text-foreground"
    >
      <div className="mx-auto flex w-full max-w-md items-end gap-1.5 rounded-xl border border-border bg-popover p-1.5 text-popover-foreground">
        <Button
          variant="ghost"
          size="icon"
          className="size-11 shrink-0"
          aria-label="Cancel"
          onClick={onClose}
        >
          <Icon name="X" aria-hidden />
        </Button>
        <Textarea
          aria-label={request.label}
          value={value}
          rows={1}
          maxLength={request.maxLength}
          placeholder={request.placeholder}
          onChange={(event) => setValue(event.currentTarget.value)}
          ref={field}
          className="max-h-40 min-h-11 min-w-0 flex-1 resize-none py-2.5 text-base [field-sizing:content]"
        />
        <Button size="icon" className="size-11 shrink-0" aria-label="Done" onClick={done}>
          <Icon name="Check" aria-hidden />
        </Button>
      </div>
    </dialog>
  );
}
