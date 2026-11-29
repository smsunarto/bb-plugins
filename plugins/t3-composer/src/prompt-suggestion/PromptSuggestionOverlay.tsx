import { Pill } from "@/components/ui/pill";

export interface PromptSuggestionOverlayProps {
  readonly suggestion: string;
  readonly isPointerCoarse: boolean;
  readonly onAccept: () => void;
}

/**
 * Ghost text rendered in the empty composer's grid cell, inheriting the editor's font size and
 * line-height and matching the unlayered placeholder rule in app.css (`--muted-foreground`,
 * weight 400, opacity 0.4) plus ProseMirror's break-spaces and ligature rules so accepting never
 * shifts line breaks or composer height. Both accept pills sit in a zero-growth inline anchor so
 * the 44×44 touch target stays inside the scroller without stretching its line box.
 */
export function PromptSuggestionOverlay({
  suggestion,
  isPointerCoarse,
  onAccept,
}: PromptSuggestionOverlayProps) {
  return (
    <div
      data-prompt-suggestion=""
      className="pointer-events-none col-start-1 row-start-1 min-w-0 select-none break-words font-normal text-muted-foreground"
    >
      <span className="opacity-40">{suggestion}</span>
      {isPointerCoarse ? (
        <span className="relative ml-1.5 inline-block h-[1em] w-11 align-baseline">
          <button
            type="button"
            tabIndex={-1}
            aria-label="Use suggested prompt"
            data-prompt-suggestion-accept="tap"
            onPointerDown={(event) => event.preventDefault()}
            onClick={onAccept}
            className="pointer-events-auto absolute bottom-[-4px] left-0 inline-flex min-h-11 min-w-11 cursor-pointer items-end justify-start rounded-md pb-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Pill variant="outline" size="sm" className="text-muted-foreground">
              Use
            </Pill>
          </button>
        </span>
      ) : (
        <span className="relative ml-2 inline-block h-[1em] w-14 align-baseline">
          <button
            type="button"
            tabIndex={-1}
            aria-label="Use suggested prompt"
            data-prompt-suggestion-accept="tab"
            onPointerDown={(event) => event.preventDefault()}
            onClick={onAccept}
            className="pointer-events-auto absolute top-1/2 left-0 inline-flex -translate-y-1/2 cursor-pointer items-center rounded transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Pill variant="outline" size="sm" className="font-mono text-muted-foreground">
              ⇥ Tab
            </Pill>
          </button>
        </span>
      )}
    </div>
  );
}
