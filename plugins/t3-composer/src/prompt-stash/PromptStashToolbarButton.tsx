import { Button } from "@bb-plugins/ui/button";
import { CHROME_SUBTLE_ICON_BUTTON_FOREGROUND_CLASS } from "@bb-plugins/ui/chrome-style-tokens";
import { COARSE_POINTER_PROMPT_ICON_ACTION_BUTTON_CLASS } from "@bb-plugins/ui/coarse-pointer-sizing";
import { Icon } from "@bb-plugins/ui/icon";
import { cn } from "@/lib/utils";
import { usePickerComposer } from "../composer-handle";
import { openPromptStashPicker } from "./events";
import { usePromptStashes } from "./store";

export function PromptStashToolbarButton() {
  const composer = usePickerComposer();
  const stashes = usePromptStashes();

  if (composer.scope.kind === "queued-message") return null;

  const count = stashes.length;
  const label = count > 0 ? `Open prompt stash (${count})` : "Open prompt stash";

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
      {count > 0 ? (
        <span
          aria-hidden="true"
          data-t3-prompt-stash-count=""
          className="pointer-events-none absolute -right-0.5 -top-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-secondary px-1 text-[10px] font-medium leading-none text-secondary-foreground"
        >
          {count > 99 ? "99+" : count}
        </span>
      ) : null}
    </Button>
  );
}
