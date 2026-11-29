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

export interface PromptSuggestionAcceptButtonProps {
  readonly isPointerCoarse: boolean;
  readonly onAccept: () => void;
}

/**
 * Action-row accept affordance rendered beside Send while a ghost suggestion is visible:
 * a `⇥ Tab` hint button on fine pointers and a 44×44+ `Use` button on coarse pointers.
 * The outer button keeps a rectangular hit box so every corner of the 44×48 target is tappable,
 * while the inner span renders the rounded pill matching neighbouring action-row controls.
 */
export function PromptSuggestionAcceptButton({
  isPointerCoarse,
  onAccept,
}: PromptSuggestionAcceptButtonProps) {
  return (
    <button
      type="button"
      tabIndex={-1}
      aria-label="Use suggested prompt"
      data-prompt-suggestion-accept={isPointerCoarse ? "tap" : "tab"}
      onPointerDown={(event) => event.preventDefault()}
      onClick={onAccept}
      className={
        isPointerCoarse
          ? "inline-flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          : "inline-flex h-7 shrink-0 cursor-pointer items-center justify-center rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      }
    >
      <span
        data-prompt-suggestion-accept-pill=""
        className={
          isPointerCoarse
            ? "inline-flex items-center justify-center rounded-full text-sm font-medium text-foreground transition-colors"
            : "inline-flex items-center justify-center rounded-full font-mono text-xs text-muted-foreground transition-colors"
        }
      >
        {isPointerCoarse ? "Use" : "⇥ Tab"}
      </span>
    </button>
  );
}
