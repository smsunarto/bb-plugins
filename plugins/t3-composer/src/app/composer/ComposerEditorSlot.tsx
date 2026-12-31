import type { RefObject } from "react";
import { EditorContent, type Editor } from "@tiptap/react";
import { COARSE_POINTER_TEXT_BASE_CLASS } from "@bb-plugins/ui/coarse-pointer-sizing";
import { isNonImeKey } from "@bb-plugins/ui/lib/ime-keyboard";
import { cn } from "@bb-plugins/ui/utils";
import {
  PromptMentionLinkContext,
  type PromptMentionLinkResolver,
} from "../editor/prompt-mention-link";
import { PromptSuggestionOverlay } from "../suggestion/PromptSuggestionOverlay";

export const COMPOSER_EDITOR_AVAILABLE_HEIGHT_PROPERTY = "--composer-editor-available-height";

/** The floor a capped editor keeps: one line (bb's composer, desktop-v0.52.0 3d75511af0). */
const COMPOSER_EDITOR_SINGLE_LINE_HEIGHT = 28;

export type ComposerEditorLayout = "thread" | "root-compose";

const COMPOSER_EDITOR_MAX_HEIGHT_BY_LAYOUT: Record<ComposerEditorLayout, string> = {
  thread: "calc(var(--bb-shell-height, 100dvh) * 0.5 - 3rem)",
  "root-compose": "calc(var(--bb-shell-height, 100dvh) * 0.7 - 3rem)",
};

export function blurPromptEditor(editor: Editor | null | undefined): void {
  editor?.view.dom.blur();
  window.getSelection()?.removeAllRanges();
}

export function ComposerEditorSlot({
  editor,
  scrollContainerRef,
  inputLocked,
  minHeight,
  layout,
  resolveMentionLink,
  promptSuggestion = null,
}: {
  editor: Editor | null;
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  inputLocked: boolean;
  minHeight: number;
  layout: ComposerEditorLayout;
  resolveMentionLink: PromptMentionLinkResolver | undefined;
  promptSuggestion?: string | null;
}) {
  return (
    <div
      ref={scrollContainerRef}
      data-promptbox-editor-scroll=""
      aria-busy={inputLocked || undefined}
      className={cn(
        "w-full overflow-y-auto bg-transparent px-4 pb-1 pr-14 pt-3 outline-none",
        COARSE_POINTER_TEXT_BASE_CLASS,
        "leading-relaxed",
      )}
      style={{
        // Yields to the composer pane's cap down to one line, so the draft scrolls inside.
        minHeight: `min(${minHeight}px, max(${COMPOSER_EDITOR_SINGLE_LINE_HEIGHT}px, var(${COMPOSER_EDITOR_AVAILABLE_HEIGHT_PROPERTY}, ${minHeight}px)))`,
        maxHeight: `min(${COMPOSER_EDITOR_MAX_HEIGHT_BY_LAYOUT[layout]}, var(${COMPOSER_EDITOR_AVAILABLE_HEIGHT_PROPERTY}, 100dvh))`,
      }}
    >
      <PromptMentionLinkContext.Provider value={resolveMentionLink ?? null}>
        <div className="grid h-full min-h-full grid-cols-[minmax(0,1fr)]">
          <EditorContent
            editor={editor}
            onKeyDown={(event) => {
              if (!isNonImeKey(event, "Escape")) return;
              if (editor === null || editor.isEditable) return;
              event.preventDefault();
              blurPromptEditor(editor);
            }}
            data-promptbox-editor-content=""
            className={cn(
              "col-start-1 row-start-1 h-full min-h-full min-w-0",
              "[&_.ProseMirror]:min-h-full [&_.ProseMirror]:leading-[1.7] [&_.ProseMirror]:outline-none",
              "[&_.ProseMirror_p]:m-0",
              "[&_.ProseMirror_blockquote]:my-1 [&_.ProseMirror_blockquote]:border-l-2 [&_.ProseMirror_blockquote]:border-surface-selected-border [&_.ProseMirror_blockquote]:pl-3 [&_.ProseMirror_blockquote]:text-muted-foreground",
              "[&_.ProseMirror_p.is-editor-empty:first-child::before]:pointer-events-none",
              "[&_.ProseMirror_p.is-editor-empty:first-child::before]:float-left",
              "[&_.ProseMirror_p.is-editor-empty:first-child::before]:h-0",
              "[&_.ProseMirror_p.is-editor-empty:first-child::before]:text-subtle-foreground",
              "[&_.ProseMirror_p.is-editor-empty:first-child::before]:font-light",
              "[&_.ProseMirror_p.is-editor-empty:first-child::before]:opacity-70",
            )}
          />
          {promptSuggestion !== null ? (
            <PromptSuggestionOverlay suggestion={promptSuggestion} />
          ) : null}
        </div>
      </PromptMentionLinkContext.Provider>
    </div>
  );
}
