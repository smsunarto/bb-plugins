import { useId, useLayoutEffect } from "react";
import type { Editor } from "@tiptap/react";
import { Button } from "@bb-plugins/ui/button";

export interface PromptSuggestionOverlayProps {
  readonly suggestion: string;
}

/**
 * Ghost text rendered in the empty composer's grid cell, inheriting the editor's font size and
 * line-height and matching the unlayered placeholder rule in app.css (`--muted-foreground`,
 * weight 400, opacity 0.4) plus ProseMirror's break-spaces and ligature rules.
 */
export function PromptSuggestionOverlay({ suggestion }: PromptSuggestionOverlayProps) {
  return (
    <div
      data-prompt-suggestion=""
      className="pointer-events-none col-start-1 row-start-1 min-w-0 self-start select-none break-words font-normal text-muted-foreground"
    >
      <span className="opacity-40">{suggestion}</span>
    </div>
  );
}

export interface PromptSuggestionDescriptionProps {
  readonly editor: Editor | null;
  readonly suggestion: string;
}

/**
 * Describes the editor to a screen reader while a suggestion is offered. The ghost text is not
 * part of the editor, and nothing on screen says that Tab accepts it.
 */
export function PromptSuggestionDescription({
  editor,
  suggestion,
}: PromptSuggestionDescriptionProps) {
  const id = useId();
  useLayoutEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const dom = editor.view.dom;
    dom.setAttribute("aria-describedby", id);
    return () => dom.removeAttribute("aria-describedby");
  }, [editor, id]);
  return (
    <p id={id} hidden>
      Press Tab to accept the suggested prompt: {suggestion}
    </p>
  );
}

/**
 * Touch has no Tab key, so an offered suggestion puts a 44×48 `Use` button beside Send there.
 * app.css owns the rectangular outer hit box and inner rounded pill.
 */
export function PromptSuggestionUseButton({ onAccept }: { readonly onAccept: () => void }) {
  return (
    <Button
      type="button"
      variant="ghost"
      tabIndex={-1}
      aria-label="Use suggested prompt"
      data-prompt-suggestion-accept="tap"
      onPointerDown={(event) => event.preventDefault()}
      onClick={onAccept}
    >
      <span data-prompt-suggestion-accept-pill="">Use</span>
    </Button>
  );
}
