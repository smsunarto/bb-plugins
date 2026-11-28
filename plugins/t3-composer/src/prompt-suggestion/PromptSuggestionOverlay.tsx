import { Pill } from "@/components/ui/pill";

export interface PromptSuggestionOverlayProps {
  readonly suggestion: string;
  readonly isPointerCoarse: boolean;
  readonly onAccept: () => void;
}

/**
 * Ghost text rendered in the empty composer's grid cell, inheriting the editor's font size and
 * line-height and styled with host tokens matching the composer placeholder. Clicks outside the
 * accept button fall through to focus the editor; on coarse/touch-only pointers the accept
 * control keeps a 44×44 CSS px hit area.
 */
export function PromptSuggestionOverlay({
  suggestion,
  isPointerCoarse,
  onAccept,
}: PromptSuggestionOverlayProps) {
  return (
    <div
      data-prompt-suggestion=""
      className="pointer-events-none col-start-1 row-start-1 select-none font-normal text-muted-foreground"
    >
      <span className="opacity-50">{suggestion}</span>
      {isPointerCoarse ? (
        <button
          type="button"
          tabIndex={-1}
          aria-label="Use suggested prompt"
          data-prompt-suggestion-accept="tap"
          onPointerDown={(event) => event.preventDefault()}
          onClick={onAccept}
          className="pointer-events-auto -my-2.5 ml-1 inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center rounded-md px-2 align-middle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Pill variant="outline" size="sm" className="text-muted-foreground">
            Use
          </Pill>
        </button>
      ) : (
        <button
          type="button"
          tabIndex={-1}
          aria-label="Use suggested prompt"
          data-prompt-suggestion-accept="tab"
          onPointerDown={(event) => event.preventDefault()}
          onClick={onAccept}
          className="pointer-events-auto ml-2 inline-flex cursor-pointer items-center rounded align-baseline transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Pill variant="outline" size="sm" className="font-mono text-muted-foreground">
            ⇥ Tab
          </Pill>
        </button>
      )}
    </div>
  );
}
