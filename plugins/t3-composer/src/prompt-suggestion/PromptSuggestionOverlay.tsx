import { Pill } from "@/components/ui/pill";

export interface PromptSuggestionOverlayProps {
  readonly suggestion: string;
  readonly isPointerCoarse: boolean;
  readonly onAccept: () => void;
}

/**
 * Ghost text rendered in the empty composer's grid cell, inheriting the editor's font size and
 * line-height and matching the unlayered placeholder rule in app.css (`--muted-foreground`,
 * weight 400, opacity 0.4) plus ProseMirror's break-spaces and ligature rules. Both accept pills
 * are positioned absolutely at the bottom-right of the text box (`self-start` prevents stretching
 * to min-height on single-line drafts) so the pill can never wrap onto an extra line or change
 * composer height on accept, while keeping the coarse-pointer `Use` hit area 44×44 inside the
 * scroller and centered on the last line.
 */
export function PromptSuggestionOverlay({
  suggestion,
  isPointerCoarse,
  onAccept,
}: PromptSuggestionOverlayProps) {
  return (
    <div
      data-prompt-suggestion=""
      className="pointer-events-none relative col-start-1 row-start-1 min-w-0 self-start select-none break-words font-normal text-muted-foreground"
    >
      <span className="opacity-40">{suggestion}</span>
      {isPointerCoarse ? (
        <button
          type="button"
          tabIndex={-1}
          aria-label="Use suggested prompt"
          data-prompt-suggestion-accept="tap"
          onPointerDown={(event) => event.preventDefault()}
          onClick={onAccept}
          className="pointer-events-auto absolute right-0 bottom-0 inline-flex min-h-11 min-w-11 cursor-pointer items-end justify-end rounded-md pb-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Pill variant="outline" size="sm" className="bg-background text-muted-foreground">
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
          className="pointer-events-auto absolute right-0 bottom-0 inline-flex h-5 cursor-pointer items-center rounded transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Pill
            variant="outline"
            size="sm"
            className="bg-background font-mono text-muted-foreground"
          >
            ⇥ Tab
          </Pill>
        </button>
      )}
    </div>
  );
}
