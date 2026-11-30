import { useState } from "react";
import { experimental_useComposerRenderer } from "@get-bb/plugin-sdk/app";
import { Button } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { useComposerHandle } from "./composer-handle";
import { TooltipHint } from "./LongPressHint";
import { TooltipProvider } from "@bb-plugins/ui/tooltip";

export function SaveDraftAction({ available }: { available: boolean }) {
  const composer = useComposerHandle();
  const renderer = experimental_useComposerRenderer();
  const [saving, setSaving] = useState(false);

  if (
    !available ||
    composer.scope.kind === "queued-message" ||
    (renderer.input.surface === "thread" && composer.scope.kind !== "thread")
  )
    return null;

  const disabled = saving || composer.isEmpty || composer.isSubmittingBlocked;
  const save = async () => {
    if (disabled) return;
    setSaving(true);
    try {
      await composer.submit({
        experimental_mode: "queue-if-active",
        experimental_data: { kind: "draft" },
      });
    } catch (error) {
      renderer.showError(error instanceof Error ? error.message : "Could not save draft");
    } finally {
      setSaving(false);
    }
  };

  const label = "Save draft";
  return (
    <TooltipProvider delayDuration={300}>
      <TooltipHint
        label={label}
        header={false}
        disabled={disabled}
        actions={[{ key: "save", label, icon: "EditFile", onSelect: save }]}
      >
        <Button
          type="button"
          variant="ghost"
          size="icon"
          data-t3-composer-save-draft=""
          aria-label={label}
          disabled={disabled}
          onMouseDown={(event) => event.preventDefault()}
          onClick={save}
        >
          <Icon name="EditFile" className="size-4" />
        </Button>
      </TooltipHint>
    </TooltipProvider>
  );
}
