import { Button } from "@bb-plugins/ui/button";
import { CHROME_SUBTLE_ICON_BUTTON_FOREGROUND_CLASS } from "@bb-plugins/ui/chrome-style-tokens";
import { COARSE_POINTER_PROMPT_ICON_ACTION_BUTTON_CLASS } from "@bb-plugins/ui/coarse-pointer-sizing";
import { Icon } from "@bb-plugins/ui/icon";
import { cn } from "@bb-plugins/ui/utils";
import { usePickerComposer } from "../composer/composer-handle";
import { openPromptStashPicker } from "./draft-templates";

export function PromptStashToolbarButton() {
  const composer = usePickerComposer();

  if (composer.scope.kind === "queued-message") return null;

  const label = "Open prompt templates";

  return (
    <Button
      type="button"
      size="icon"
      variant="ghost"
      aria-label={label}
      data-t3-prompt-stash-trigger=""
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => openPromptStashPicker(composer)}
      className={cn(
        "relative",
        COARSE_POINTER_PROMPT_ICON_ACTION_BUTTON_CLASS,
        CHROME_SUBTLE_ICON_BUTTON_FOREGROUND_CLASS,
      )}
    >
      <Icon name="Archive" className="size-4" aria-hidden />
    </Button>
  );
}
