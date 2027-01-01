import type { Editor } from "@tiptap/react";
import { useContext, useEffect, useLayoutEffect, type RefObject } from "react";
import {
  observedBorderBoxBlockSize,
  observeSharedResize,
} from "@bb-plugins/ui/lib/shared-resize-observer";
import { PopupEditor } from "../new-thread/context";
import { useComposerHandle, useEditorSession } from "./composer-handle";
import { isInOpenedSideChat } from "./side-chat-composer";

/** Gives the editor focus when its draft opens, and keeps the caret in view as its box changes. */
export function useEditorFocus(
  editor: Editor | null,
  {
    formRef,
    autoFocus,
    isSideChat,
    isTouch,
    minHeight,
    resetKey,
  }: {
    formRef: RefObject<HTMLFormElement | null>;
    autoFocus: boolean;
    isSideChat: boolean;
    isTouch: boolean;
    minHeight: number;
    /** Changes when bb opens another draft in the same composer. */
    resetKey: unknown;
  },
) {
  const session = useEditorSession();
  const scopeKind = useComposerHandle().scope.kind;

  const popupRef = useContext(PopupEditor);
  useLayoutEffect(() => {
    if (!editor || !popupRef || popupRef === "passive") return;
    popupRef.current = editor.view.dom;
    session.focusEnd();
    return () => {
      popupRef.current = null;
    };
  }, [editor, popupRef, session]);

  useEffect(() => {
    // The Side chats tab asks for focus itself, when the user opens or starts a chat.
    if (!editor || isSideChat) return;
    if (scopeKind === "thread" && isInOpenedSideChat(formRef.current)) return;
    if (!autoFocus) {
      if (editor.view.dom.contains(document.activeElement)) session.blur();
      return;
    }
    if (isTouch || popupRef) return;
    const frame = requestAnimationFrame(() => {
      if (document.activeElement?.closest("[data-sidebar-rename-editor]")) return;
      session.focusEnd();
    });
    return () => cancelAnimationFrame(frame);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- another draft is a trigger.
  }, [autoFocus, editor, formRef, isSideChat, isTouch, popupRef, resetKey, scopeKind, session]);

  useLayoutEffect(() => {
    session.reveal();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a new height is the trigger.
  }, [minHeight, session]);

  // On touch screens the on-screen keyboard shrinks the editor's cap while it has focus;
  // keep the caret in the smaller box.
  useEffect(() => {
    const box = session.scroller.current;
    if (!isTouch || !box) return;
    let lastHeight: number | undefined;
    return observeSharedResize(box, {
      read: (entry) => (entry ? observedBorderBoxBlockSize(entry) : undefined),
      write: (height) => {
        if (height === undefined) return;
        const shrank = lastHeight !== undefined && height < lastHeight;
        lastHeight = height;
        if (shrank && box.contains(document.activeElement)) session.reveal();
      },
    });
  }, [isTouch, session]);
}
