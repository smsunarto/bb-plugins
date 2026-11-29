import { Button } from "@/components/ui/button";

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
 * Action-row accept affordance rendered directly beside Send while a ghost suggestion is visible:
 * a `⇥ Tab` hint button on fine pointers and a 44×48 `Use` button on coarse pointers.
 * app.css owns the rectangular outer hit box and inner rounded pill.
 */
export function PromptSuggestionAcceptButton({
  isPointerCoarse,
  onAccept,
}: PromptSuggestionAcceptButtonProps) {
  return (
    <Button
      type="button"
      variant="ghost"
      tabIndex={-1}
      aria-label={isPointerCoarse ? "Use suggested prompt" : "Accept suggested prompt (Tab)"}
      data-prompt-suggestion-accept={isPointerCoarse ? "tap" : "tab"}
      onPointerDown={(event) => event.preventDefault()}
      onClick={onAccept}
    >
      <span data-prompt-suggestion-accept-pill="">{isPointerCoarse ? "Use" : "⇥ Tab"}</span>
    </Button>
  );
}
