import type { Editor } from "@tiptap/react";
import { useEffect } from "react";
import type { ComposerMenu } from "./useComposerMenu";

/** Names the open menu and its highlighted row on the editor, as a search box does for its list. */
export function useMenuAria(
  editor: Editor | null,
  { hasRows, listboxId, activeOptionId }: ComposerMenu,
) {
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const { dom } = editor.view;
    const set = (name: string, value: string | null) =>
      value === null ? dom.removeAttribute(name) : dom.setAttribute(name, value);
    dom.setAttribute("aria-autocomplete", "list");
    set("aria-controls", hasRows ? listboxId : null);
    set("aria-activedescendant", activeOptionId);
  }, [activeOptionId, editor, hasRows, listboxId]);
}
