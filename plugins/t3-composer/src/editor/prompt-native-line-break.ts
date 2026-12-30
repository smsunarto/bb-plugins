import { Extension } from "@tiptap/core";
import { Plugin } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { isNonImeKey } from "@bb-plugins/ui/lib/ime-keyboard";

// WebKit writes a multi-paragraph dictation line by line into the page. Reading the page after
// each line replaces the paragraph WebKit is still writing into, and the rest is lost.
// From bb's built-in composer (get-bb/bb#10609).

/** ProseMirror's own methods, absent from its public types. */
interface EditorViewDomObserver {
  domObserver: { flushSoon(): void; forceFlush(): void };
}

/** Reads the page once WebKit is done, or before whatever the person does next. */
function deferNativeLineBreakReads(view: EditorView): () => void {
  const { domObserver } = view as EditorView & EditorViewDomObserver;
  const listeners = new AbortController();
  const capture = { capture: true, signal: listeners.signal };
  let pendingRead = false;
  let enterKeyDown: KeyboardEvent | null = null;

  const readPendingLineBreak = () => {
    if (!pendingRead) return;
    pendingRead = false;
    domObserver.forceFlush();
  };
  for (const type of ["keydown", "pointerdown", "click", "paste"])
    view.dom.ownerDocument.addEventListener(type, readPendingLineBreak, capture);
  view.dom.addEventListener(
    "keydown",
    (event) => {
      enterKeyDown = isNonImeKey(event, "Enter") ? event : null;
      setTimeout(() => {
        if (enterKeyDown === event) enterKeyDown = null;
      });
    },
    capture,
  );
  view.dom.addEventListener(
    "beforeinput",
    (event) => {
      const fromEnterKey = enterKeyDown && !enterKeyDown.defaultPrevented;
      enterKeyDown = null;
      if (
        fromEnterKey ||
        view.composing ||
        !/^insert(Paragraph|LineBreak)$/.test(event.inputType) ||
        !/Apple/.test(navigator.vendor)
      )
        return;
      pendingRead = true;
      domObserver.flushSoon();
      setTimeout(readPendingLineBreak);
    },
    capture,
  );
  return () => listeners.abort();
}

export const PromptNativeLineBreakExtension = Extension.create({
  name: "nativeLineBreak",
  addProseMirrorPlugins: () => [
    new Plugin({ view: (view) => ({ destroy: deferNativeLineBreakReads(view) }) }),
  ],
});
