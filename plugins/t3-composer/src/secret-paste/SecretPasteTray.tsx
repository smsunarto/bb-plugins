import { Badge } from "@bb-plugins/ui/badge";
import { Button } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { Input } from "@bb-plugins/ui/input";
import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent,
} from "react";
import { isValidSecretVariableName, suggestUniqueVariableName } from "./secret-detect";
import { findConflictingSecret, type StagedSecret } from "./state";
import {
  PENDING_SECRETS_SUBMIT_BLOCKED_REASON,
  type SecretPasteController,
} from "./useSecretPaste";

const TOUCH_BUTTON = "max-md:min-h-11 pointer-coarse:min-h-11";
const TOUCH_ICON_BUTTON = "size-6 max-md:size-11 pointer-coarse:size-11 shrink-0";

function preventFocusLoss(event: MouseEvent<HTMLElement>): void {
  event.preventDefault();
}

function SecretChipEditor({
  secretName,
  draftName,
  hasError,
  isSecuring,
  onDraftChange,
  onSave,
  onCancel,
}: {
  secretName: string;
  draftName: string;
  hasError: boolean;
  isSecuring: boolean;
  onDraftChange: (value: string) => void;
  onSave: () => void;
  onCancel: () => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  return (
    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
      <Input
        ref={inputRef}
        type="text"
        value={draftName}
        onChange={(event) => onDraftChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            event.stopPropagation();
            onSave();
          } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onCancel();
          }
        }}
        aria-label={`Rename variable ${secretName}`}
        aria-invalid={hasError}
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        disabled={isSecuring}
        className="h-7 min-w-36 flex-1 font-mono text-xs max-md:h-11 pointer-coarse:h-11"
      />
      <Button
        type="button"
        size="xs"
        variant="secondary"
        className={TOUCH_BUTTON}
        disabled={isSecuring}
        onClick={onSave}
      >
        Save
      </Button>
      <Button
        type="button"
        size="xs"
        variant="ghost"
        className={TOUCH_BUTTON}
        disabled={isSecuring}
        onClick={onCancel}
      >
        Cancel
      </Button>
    </div>
  );
}

function SecretChipConflictBanner({
  conflictName,
  isSecuring,
  onRenameUnique,
  onReplaceExisting,
}: {
  conflictName: string;
  isSecuring: boolean;
  onRenameUnique: () => void;
  onReplaceExisting: () => void;
}) {
  return (
    <div
      role="alert"
      data-t3-secret-duplicate=""
      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-surface-recessed px-2 py-1.5 text-xs"
    >
      <span className="min-w-0 truncate text-warning-text" title={`${conflictName} already staged`}>
        {conflictName} already exists
      </span>
      <div className="flex shrink-0 items-center gap-1.5">
        <Button
          type="button"
          size="xs"
          variant="outline"
          className={TOUCH_BUTTON}
          disabled={isSecuring}
          onMouseDown={preventFocusLoss}
          onClick={onRenameUnique}
        >
          Rename
        </Button>
        <Button
          type="button"
          size="xs"
          variant="secondary"
          className={TOUCH_BUTTON}
          disabled={isSecuring}
          onMouseDown={preventFocusLoss}
          onClick={onReplaceExisting}
        >
          Replace existing
        </Button>
      </div>
    </div>
  );
}

function SecretChipReadout({
  secret,
  revealed,
  isSecuring,
  onStartEdit,
  onToggleReveal,
  onRemove,
}: {
  secret: StagedSecret;
  revealed: boolean;
  isSecuring: boolean;
  onStartEdit: () => void;
  onToggleReveal: () => void;
  onRemove: () => void;
}) {
  return (
    <>
      <div className="flex min-w-0 max-w-full items-center gap-1.5 max-md:basis-full">
        <button
          type="button"
          onClick={onStartEdit}
          disabled={isSecuring}
          title={`Rename ${secret.name}`}
          className="flex min-w-0 items-center gap-1.5 rounded text-left font-mono font-medium text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11 pointer-coarse:min-h-11"
        >
          <span className="truncate">{secret.name}</span>
        </button>
        {secret.provider ? (
          <Badge variant="secondary" size="sm" className="shrink-0">
            {secret.provider}
          </Badge>
        ) : null}
      </div>
      <div className="flex min-w-0 max-w-full grow items-center gap-1.5">
        <code
          data-t3-secret-preview=""
          className="flex min-w-0 rounded bg-surface-raised px-1.5 py-0.5 font-mono text-muted-foreground"
          title={revealed ? "Revealed locally" : "Masked preview"}
        >
          {/* A masked value's last four characters tell two of one kind apart, so they stay. */}
          <span className="truncate">{revealed ? secret.value : secret.masked.slice(0, -4)}</span>
          {revealed ? null : <span className="shrink-0">{secret.masked.slice(-4)}</span>}
        </code>
        <div className="ml-auto flex shrink-0 items-center gap-0.5">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className={TOUCH_ICON_BUTTON}
            disabled={isSecuring}
            onMouseDown={preventFocusLoss}
            onClick={onToggleReveal}
            aria-label={`${revealed ? "Hide" : "Reveal"} ${secret.name} value`}
          >
            <Icon name={revealed ? "EyeOff" : "Eye"} className="size-3.5" aria-hidden />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className={TOUCH_ICON_BUTTON}
            disabled={isSecuring}
            onClick={onStartEdit}
            aria-label={`Rename ${secret.name}`}
          >
            <Icon name="Edit" className="size-3.5" aria-hidden />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className={TOUCH_ICON_BUTTON}
            disabled={isSecuring}
            onMouseDown={preventFocusLoss}
            onClick={onRemove}
            aria-label={`Remove ${secret.name}`}
          >
            <Icon name="X" className="size-3.5" aria-hidden />
          </Button>
        </div>
      </div>
    </>
  );
}

interface SecretChipProps {
  secret: StagedSecret;
  allSecrets: readonly StagedSecret[];
  revealed: boolean;
  isDuplicate: boolean;
  isSecuring: boolean;
  onToggleReveal: (id: string) => void;
  onRename: (id: string, nextName: string, mode: "rename" | "replace") => void;
  onRemove: (id: string) => void;
}

const SecretChip = memo(function SecretChip({
  secret,
  allSecrets,
  revealed,
  isDuplicate,
  isSecuring,
  onToggleReveal,
  onRename,
  onRemove,
}: SecretChipProps) {
  const [editing, setEditing] = useState(false);
  const [draftName, setDraftName] = useState(secret.name);
  const [nameError, setNameError] = useState<string | null>(null);
  const [pendingConflictName, setPendingConflictName] = useState<string | null>(null);

  const resetEdit = useCallback(() => {
    setEditing(false);
    setNameError(null);
    setPendingConflictName(null);
  }, []);

  const startEditing = useCallback(() => {
    setDraftName(secret.name);
    setNameError(null);
    setPendingConflictName(null);
    setEditing(true);
  }, [secret.name]);

  const commitRename = useCallback(
    (event?: FormEvent) => {
      event?.preventDefault();
      const trimmed = draftName.trim();
      if (!isValidSecretVariableName(trimmed)) {
        setNameError("Use letters, digits, and underscores (cannot start with a digit).");
        setPendingConflictName(null);
        return;
      }
      if (findConflictingSecret(allSecrets, secret.id, trimmed)) {
        setPendingConflictName(trimmed);
        setNameError(null);
        return;
      }
      onRename(secret.id, trimmed, "rename");
      resetEdit();
    },
    [allSecrets, draftName, onRename, resetEdit, secret.id],
  );

  const conflictName = pendingConflictName ?? (isDuplicate ? secret.name : null);

  const handleRenameUnique = useCallback(() => {
    if (!conflictName) return;
    const otherNames = new Set(
      allSecrets.filter((item) => item.id !== secret.id).map((item) => item.name),
    );
    onRename(secret.id, suggestUniqueVariableName(conflictName, otherNames), "rename");
    resetEdit();
  }, [allSecrets, conflictName, onRename, resetEdit, secret.id]);

  const handleReplaceExisting = useCallback(() => {
    if (!conflictName) return;
    onRename(secret.id, conflictName, "replace");
    resetEdit();
  }, [conflictName, onRename, resetEdit, secret.id]);

  return (
    <div
      data-t3-secret-chip=""
      data-secret-name={secret.name}
      className="flex min-w-0 max-w-full flex-col gap-1.5 rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs text-foreground"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-1.5">
        {editing ? (
          <SecretChipEditor
            secretName={secret.name}
            draftName={draftName}
            hasError={nameError !== null}
            isSecuring={isSecuring}
            onDraftChange={(value) => {
              setDraftName(value);
              setNameError(null);
              setPendingConflictName(null);
            }}
            onSave={() => commitRename()}
            onCancel={resetEdit}
          />
        ) : (
          <SecretChipReadout
            secret={secret}
            revealed={revealed}
            isSecuring={isSecuring}
            onStartEdit={startEditing}
            onToggleReveal={() => onToggleReveal(secret.id)}
            onRemove={() => onRemove(secret.id)}
          />
        )}
      </div>

      {nameError ? (
        <p role="alert" className="text-xs text-destructive">
          {nameError}
        </p>
      ) : null}

      {conflictName ? (
        <SecretChipConflictBanner
          conflictName={conflictName}
          isSecuring={isSecuring}
          onRenameUnique={handleRenameUnique}
          onReplaceExisting={handleReplaceExisting}
        />
      ) : null}
    </div>
  );
});

export interface SecretPasteTrayProps {
  state: SecretPasteController;
}

export function SecretPasteTray({ state }: SecretPasteTrayProps) {
  if (!state.hasPendingSecrets) return null;

  const count = state.stagedSecrets.length;
  const heading = count === 1 ? "1 secret intercepted" : `${count} secrets intercepted`;
  const secureLabel = count === 1 ? "Secure key" : "Secure all";

  return (
    <section
      data-t3-secret-tray=""
      aria-label="Intercepted secrets"
      className="mx-2 mt-2 flex flex-col gap-2 rounded-lg border border-border bg-surface-recessed p-2.5 text-xs text-foreground"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <Icon name="SecurityCheck" className="size-4 shrink-0 text-warning-text" aria-hidden />
          <span className="truncate font-medium text-foreground" title={heading}>
            {heading}
          </span>
        </div>

        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {state.confirmPasteRaw ? (
            <>
              <span className="truncate text-warning-text">
                {count === 1
                  ? "Paste raw secret into prompt?"
                  : `Paste ${count} raw secrets into prompt?`}
              </span>
              <Button
                type="button"
                size="xs"
                variant="destructive"
                className={TOUCH_BUTTON}
                disabled={state.isSecuring}
                onMouseDown={preventFocusLoss}
                onClick={state.confirmPasteAsIs}
              >
                Confirm paste
              </Button>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                className={TOUCH_BUTTON}
                disabled={state.isSecuring}
                onMouseDown={preventFocusLoss}
                onClick={state.cancelPasteAsIs}
              >
                Cancel
              </Button>
            </>
          ) : (
            <>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                className={TOUCH_BUTTON}
                disabled={state.isSecuring}
                onMouseDown={preventFocusLoss}
                onClick={state.requestPasteAsIs}
              >
                Paste as is
              </Button>
              <Button
                type="button"
                size="xs"
                variant="default"
                className={TOUCH_BUTTON}
                disabled={!state.canSecure}
                onMouseDown={preventFocusLoss}
                onClick={() => void state.secureAll()}
              >
                {state.isSecuring ? (
                  <>
                    <Icon
                      name="Loading"
                      className="size-3.5 animate-spin motion-reduce:animate-none"
                      aria-hidden
                    />
                    <span>Securing…</span>
                  </>
                ) : (
                  secureLabel
                )}
              </Button>
            </>
          )}
        </div>
      </div>

      <div className="flex flex-wrap gap-2">
        {state.stagedSecrets.map((secret) => (
          <SecretChip
            key={secret.id}
            secret={secret}
            allSecrets={state.stagedSecrets}
            revealed={state.revealedIds.has(secret.id)}
            isDuplicate={state.duplicateNames.has(secret.name)}
            isSecuring={state.isSecuring}
            onToggleReveal={state.toggleReveal}
            onRename={state.renameSecret}
            onRemove={state.removeSecret}
          />
        ))}
      </div>

      {state.submitBlockedNotice ? (
        <p role="alert" className="text-xs text-warning-text">
          {PENDING_SECRETS_SUBMIT_BLOCKED_REASON}
        </p>
      ) : null}

      {state.secureError ? (
        <p role="alert" className="text-xs text-destructive">
          {state.secureError}
        </p>
      ) : null}
    </section>
  );
}
