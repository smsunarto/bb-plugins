import { useId, useState, type FormEvent } from "react";
import { CompactButton as Button } from "@bb-plugins/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@bb-plugins/ui/dialog";
import { Field, FieldError, FieldLabel } from "@bb-plugins/ui/field";
import { Input } from "@bb-plugins/ui/input";
import { cn } from "@bb-plugins/ui/utils";
import { Icon } from "../hugeicon";
import {
  normalizeGroupIcon,
  THREAD_GROUP_ICONS,
  type ThreadGroupIconName,
} from "../../lib/thread-groups";

export type ThreadGroupDialogRequest =
  | {
      seq: number;
      mode: "create";
      initialThreadIds?: readonly string[];
    }
  | {
      seq: number;
      mode: "edit";
      groupId: string;
      initialName: string;
      initialIcon: string;
    };

export function ThreadGroupDialog({
  request,
  onClose,
  onCreate,
  onUpdate,
}: {
  request: ThreadGroupDialogRequest | null;
  onClose: () => void;
  onCreate: (input: { name: string; icon: string; threadIds?: string[] }) => Promise<void>;
  onUpdate: (input: { groupId: string; name: string; icon: string }) => Promise<void>;
}) {
  return (
    <Dialog
      open={request !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="sm:max-w-md">
        {request === null ? null : (
          <ThreadGroupForm
            key={request.seq}
            request={request}
            onCancel={onClose}
            onCreate={onCreate}
            onUpdate={onUpdate}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function ThreadGroupForm({
  request,
  onCancel,
  onCreate,
  onUpdate,
}: {
  request: ThreadGroupDialogRequest;
  onCancel: () => void;
  onCreate: (input: { name: string; icon: string; threadIds?: string[] }) => Promise<void>;
  onUpdate: (input: { groupId: string; name: string; icon: string }) => Promise<void>;
}) {
  const nameId = useId();
  const errorId = useId();
  const [name, setName] = useState(request.mode === "edit" ? request.initialName : "");
  const [icon, setIcon] = useState<ThreadGroupIconName>(
    request.mode === "edit" ? normalizeGroupIcon(request.initialIcon) : "Folder",
  );
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (submitting) return;
    const trimmed = name.trim();
    if (trimmed.length === 0) {
      setError("Enter a group name.");
      return;
    }
    setError(null);
    setSubmitting(true);
    const work =
      request.mode === "create"
        ? onCreate({
            name: trimmed,
            icon,
            ...(request.initialThreadIds && request.initialThreadIds.length > 0
              ? { threadIds: [...request.initialThreadIds] }
              : {}),
          })
        : onUpdate({ groupId: request.groupId, name: trimmed, icon });
    void work.then(
      () => {
        setSubmitting(false);
        onCancel();
        return undefined;
      },
      (err: unknown) => {
        setSubmitting(false);
        setError(err instanceof Error ? err.message : "Couldn’t save group.");
        return undefined;
      },
    );
  };

  return (
    <form className="flex min-w-0 flex-col gap-4" onSubmit={handleSubmit} noValidate>
      <DialogHeader>
        <DialogTitle>{request.mode === "create" ? "New thread group" : "Edit group"}</DialogTitle>
        <DialogDescription>Group threads across projects and machines.</DialogDescription>
      </DialogHeader>
      <Field className="gap-1.5">
        <FieldLabel htmlFor={nameId}>Name</FieldLabel>
        <Input
          id={nameId}
          value={name}
          autoComplete="off"
          placeholder="Release prep"
          maxLength={120}
          aria-invalid={error !== null || undefined}
          aria-describedby={error === null ? undefined : errorId}
          onChange={(event) => {
            setName(event.target.value);
            if (error !== null) setError(null);
          }}
        />
        {error === null ? null : <FieldError id={errorId}>{error}</FieldError>}
      </Field>
      <Field className="gap-1.5">
        <FieldLabel>Icon</FieldLabel>
        <fieldset aria-label="Group icon" className="grid grid-cols-5 gap-1.5 border-0 p-0">
          {THREAD_GROUP_ICONS.map((iconName) => {
            const selected = icon === iconName;
            return (
              <button
                key={iconName}
                type="button"
                aria-pressed={selected}
                aria-label={iconName}
                onClick={() => setIcon(iconName)}
                className={cn(
                  "flex h-9 items-center justify-center rounded-md border border-border text-muted-foreground max-md:h-11 pointer-coarse:h-11 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  selected
                    ? "bg-surface-selected text-foreground"
                    : "hover:bg-state-hover hover:text-foreground",
                )}
              >
                <Icon name={iconName} className="size-4" aria-hidden />
              </button>
            );
          })}
        </fieldset>
      </Field>
      <DialogFooter>
        <Button
          type="button"
          variant="ghost"
          onClick={onCancel}
          className="max-md:pointer-coarse:min-h-11"
        >
          Cancel
        </Button>
        <Button
          type="submit"
          disabled={submitting}
          aria-busy={submitting || undefined}
          className="max-md:pointer-coarse:min-h-11"
        >
          {request.mode === "create" ? "Create" : "Save"}
        </Button>
      </DialogFooter>
    </form>
  );
}
