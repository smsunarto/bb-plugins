import { useLayoutEffect, type RefObject } from "react";
import { observeSharedResize } from "@bb-plugins/ui/lib/shared-resize-observer";
import { COMPOSER_EDITOR_AVAILABLE_HEIGHT_PROPERTY } from "./ComposerEditorSlot";
import { useEditorSession } from "./composer-handle";

/** Keeps the whole composer within `maxHeight` by capping the editor at what the rest leaves. */
export function useEditorHeightCap(
  formRef: RefObject<HTMLFormElement | null>,
  maxHeight: number | undefined,
) {
  const { scroller } = useEditorSession();
  useLayoutEffect(() => {
    const form = formRef.current;
    const box = scroller.current;
    if (!form || !box) return;
    if (maxHeight === undefined) {
      form.style.removeProperty(COMPOSER_EDITOR_AVAILABLE_HEIGHT_PROPERTY);
      return;
    }
    const readChrome = () => form.offsetHeight - box.offsetHeight;
    const cap = (chrome: number) =>
      form.style.setProperty(COMPOSER_EDITOR_AVAILABLE_HEIGHT_PROPERTY, `${maxHeight - chrome}px`);
    cap(readChrome());
    if (typeof ResizeObserver === "undefined") return;
    return observeSharedResize(form, { read: readChrome, write: cap });
  }, [formRef, maxHeight, scroller]);
}
