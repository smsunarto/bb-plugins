import { useId, useState } from "react";

import { isAsyncWorktreeCreate } from "../../shared/script-fields.ts";
import type { ProjectScript } from "../../shared/thread-details.ts";
import { Button } from "@bb-plugins/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@bb-plugins/ui/dialog";
import { Field, FieldLabel } from "@bb-plugins/ui/field";
import { usePointerCoarse } from "@bb-plugins/ui/hooks/use-pointer-coarse";
import { Input } from "@bb-plugins/ui/input";
import { Textarea } from "@bb-plugins/ui/textarea";
import {
  isPreviewUrlValidOrEmpty,
  ScriptLifecycleFields,
  type ScriptLifecycleDraftState,
} from "../worktree-lifecycle/lifecycle-fields.tsx";

export type ScriptDraft = Omit<ProjectScript, "id" | "source">;

type DiscardTrigger = "escape" | "outside";

/**
 * Esc and outside clicks are easy to hit by accident, so edits survive the
 * first one: it arms the discard, and the same gesture again closes.
 */
function useDiscardGuard(dirty: boolean) {
  const [armedBy, setArmedBy] = useState<DiscardTrigger | null>(null);
  return {
    armedBy,
    reset: () => setArmedBy(null),
    guard: (by: DiscardTrigger) => (event: Event) => {
      if (!dirty || armedBy === by) return;
      event.preventDefault();
      setArmedBy(by);
    },
  };
}

/** The line above the buttons: how to discard once armed, else why Save is disabled. */
function dialogHint(
  armedBy: DiscardTrigger | null,
  hasNameAndCommand: boolean,
  previewUrlValid: boolean,
  isCoarse: boolean,
) {
  if (armedBy === "escape") return "Press Esc again to discard your changes.";
  if (armedBy === "outside")
    return `${isCoarse ? "Tap" : "Click"} outside again to discard your changes.`;
  if (!hasNameAndCommand) return "Enter a name and a command to save.";
  if (!previewUrlValid) return "Preview URL must start with http:// or https://.";
  return null;
}

function initialLifecycle(script: ProjectScript | null): ScriptLifecycleDraftState {
  return {
    runOnWorktreeCreate: script?.runOnWorktreeCreate === true,
    async: isAsyncWorktreeCreate({ async: script?.async }),
    stopOnSettle: script?.stopOnSettle === true,
    runOnSettle: script?.runOnSettle === true,
    previewUrl: script?.previewUrl ?? "",
    autoOpenPreview: script?.autoOpenPreview === true,
  };
}

function buildDraft(
  name: string,
  command: string,
  lifecycle: ScriptLifecycleDraftState,
): ScriptDraft {
  const draft: ScriptDraft = {
    name: name.trim(),
    command: command.trim(),
  };
  if (lifecycle.runOnWorktreeCreate) {
    draft.runOnWorktreeCreate = true;
    if (!lifecycle.async) draft.async = false;
  }
  if (lifecycle.stopOnSettle) draft.stopOnSettle = true;
  if (lifecycle.runOnSettle) draft.runOnSettle = true;
  const trimmedPreview = lifecycle.previewUrl.trim();
  if (trimmedPreview.length > 0) {
    draft.previewUrl = trimmedPreview;
    if (lifecycle.autoOpenPreview) draft.autoOpenPreview = true;
  }
  return draft;
}

function isDraftDirty(
  initial: { name: string; command: string; lifecycle: ScriptLifecycleDraftState },
  name: string,
  command: string,
  lifecycle: ScriptLifecycleDraftState,
): boolean {
  return (
    name !== initial.name ||
    command !== initial.command ||
    lifecycle.runOnWorktreeCreate !== initial.lifecycle.runOnWorktreeCreate ||
    lifecycle.async !== initial.lifecycle.async ||
    lifecycle.stopOnSettle !== initial.lifecycle.stopOnSettle ||
    lifecycle.runOnSettle !== initial.lifecycle.runOnSettle ||
    lifecycle.previewUrl !== initial.lifecycle.previewUrl ||
    lifecycle.autoOpenPreview !== initial.lifecycle.autoOpenPreview
  );
}

function dialogDescription(isT3Default: boolean, projectName: string | null): string {
  if (isT3Default) return "Loaded from t3.json. Saving creates a project override.";
  const scope = projectName ? `. Saved for every thread in ${projectName}.` : ".";
  return `Runs in a terminal at the thread's checkout${scope}`;
}

/** Add or edit one project script. The parent owns saving; this form only collects the draft. */
export function ScriptDialog({
  script,
  projectName,
  pending,
  returnFocus,
  onSave,
  onDelete,
  onClose,
}: {
  /** The script being edited, or null to add one. */
  script: ProjectScript | null;
  projectName: string | null;
  pending: boolean;
  /** Where focus goes when the dialog closes; the card that opened it has already closed. */
  returnFocus(): HTMLElement | null;
  onSave(draft: ScriptDraft): void;
  onDelete(): void;
  onClose(): void;
}) {
  const id = useId();
  const isCoarse = usePointerCoarse();
  const initial = {
    name: script?.name ?? "",
    command: script?.command ?? "",
    lifecycle: initialLifecycle(script),
  };
  const [name, setName] = useState(initial.name);
  const [command, setCommand] = useState(initial.command);
  const [lifecycle, setLifecycle] = useState<ScriptLifecycleDraftState>(initial.lifecycle);
  const hasNameAndCommand = name.trim().length > 0 && command.trim().length > 0;
  const previewUrlValid = isPreviewUrlValidOrEmpty(lifecycle.previewUrl);
  const valid = hasNameAndCommand && previewUrlValid;
  const discard = useDiscardGuard(isDraftDirty(initial, name, command, lifecycle));
  const submit = () => {
    if (valid && !pending) onSave(buildDraft(name, command, lifecycle));
  };
  const hint = dialogHint(discard.armedBy, hasNameAndCommand, previewUrlValid, isCoarse);
  const edit = (apply: () => void) => {
    apply();
    discard.reset();
  };
  const isT3Default = script?.source === "t3.json";
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent
        // The card that opened it has already closed, so focus returns to its menu trigger.
        onCloseAutoFocus={(event) => event.preventDefault()}
        onAfterCloseAutoFocus={() => returnFocus()?.focus()}
        onEscapeKeyDown={discard.guard("escape")}
        onPointerDownOutside={discard.guard("outside")}
        className="max-h-[min(90dvh,42rem)] w-full gap-3 overflow-y-auto p-4 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden md:w-[min(28rem,calc(100vw-2rem))]"
      >
        <DialogHeader>
          <DialogTitle>{script ? "Edit project script" : "Add project script"}</DialogTitle>
          <DialogDescription>{dialogDescription(isT3Default, projectName)}</DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <Field className="gap-1">
            <FieldLabel htmlFor={`${id}-name`}>Name</FieldLabel>
            <Input
              id={`${id}-name`}
              value={name}
              maxLength={80}
              placeholder="Dev server"
              onChange={(event) => edit(() => setName(event.target.value))}
            />
          </Field>
          <Field className="gap-1">
            <FieldLabel htmlFor={`${id}-command`}>Command</FieldLabel>
            <Textarea
              id={`${id}-command`}
              className="min-h-20 resize-y font-mono"
              value={command}
              maxLength={4000}
              placeholder="bun run dev"
              onChange={(event) => edit(() => setCommand(event.target.value))}
              onKeyDown={(event) => {
                if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) submit();
              }}
            />
          </Field>
          <ScriptLifecycleFields
            idPrefix={id}
            state={lifecycle}
            onChange={(patch) => edit(() => setLifecycle((prev) => ({ ...prev, ...patch })))}
          />
          <p
            id={`${id}-hint`}
            aria-live="polite"
            className="m-0 min-h-4 text-xs text-muted-foreground"
          >
            {hint}
          </p>
          <DialogFooter className="flex-wrap items-stretch sm:flex-row sm:items-center sm:justify-end">
            {script && !isT3Default ? (
              <Button
                type="button"
                variant="destructive"
                size="sm"
                className="pointer-coarse:min-h-11 sm:me-auto"
                disabled={pending}
                onClick={onDelete}
              >
                Delete
              </Button>
            ) : null}
            <DialogClose asChild>
              <Button type="button" variant="ghost" size="sm" className="pointer-coarse:min-h-11">
                Cancel
              </Button>
            </DialogClose>
            <Button
              type="submit"
              size="sm"
              className="pointer-coarse:min-h-11"
              disabled={!valid || pending}
              aria-describedby={`${id}-hint`}
            >
              {pending ? "Saving…" : "Save"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
