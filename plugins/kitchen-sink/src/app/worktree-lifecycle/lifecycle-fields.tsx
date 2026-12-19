import { Field, FieldLabel } from "@bb-plugins/ui/field";
import { Input } from "@bb-plugins/ui/input";
import { Switch } from "@bb-plugins/ui/switch";
import { isValidPreviewUrl } from "../../shared/worktree-lifecycle.ts";

export interface ScriptLifecycleDraftState {
  runOnWorktreeCreate: boolean;
  async: boolean;
  stopOnSettle: boolean;
  runOnSettle: boolean;
  previewUrl: string;
  autoOpenPreview: boolean;
}

export function isPreviewUrlValidOrEmpty(previewUrl: string): boolean {
  const trimmed = previewUrl.trim();
  return trimmed.length === 0 || isValidPreviewUrl(trimmed);
}

function ToggleRow({
  id,
  label,
  description,
  checked,
  indented = false,
  onCheckedChange,
}: {
  id: string;
  label: string;
  description: string;
  checked: boolean;
  indented?: boolean;
  onCheckedChange(checked: boolean): void;
}) {
  return (
    <div
      className={
        indented
          ? "flex min-h-7 items-center justify-between gap-3 pl-3 pointer-coarse:min-h-11"
          : "flex min-h-7 items-center justify-between gap-3 pointer-coarse:min-h-11"
      }
    >
      <label htmlFor={id} className="min-w-0 flex-1 cursor-pointer">
        <span className="block truncate text-xs font-medium text-foreground">{label}</span>
        <span className="block truncate text-[11px] text-muted-foreground" title={description}>
          {description}
        </span>
      </label>
      <Switch id={id} checked={checked} onCheckedChange={onCheckedChange} />
    </div>
  );
}

/** Preview URL and worktree lifecycle hook toggles rendered inside `ScriptDialog`. */
export function ScriptLifecycleFields({
  idPrefix,
  state,
  onChange,
}: {
  idPrefix: string;
  state: ScriptLifecycleDraftState;
  onChange(patch: Partial<ScriptLifecycleDraftState>): void;
}) {
  const trimmedPreview = state.previewUrl.trim();
  const previewInvalid = trimmedPreview.length > 0 && !isValidPreviewUrl(trimmedPreview);

  return (
    <div className="flex flex-col gap-3">
      <Field className="gap-1">
        <FieldLabel htmlFor={`${idPrefix}-preview-url`}>Preview URL</FieldLabel>
        <Input
          id={`${idPrefix}-preview-url`}
          type="url"
          value={state.previewUrl}
          maxLength={2048}
          placeholder="http://localhost:3000"
          aria-invalid={previewInvalid || undefined}
          onChange={(event) => {
            const nextUrl = event.target.value;
            onChange({
              previewUrl: nextUrl,
              ...(nextUrl.trim().length === 0 ? { autoOpenPreview: false } : {}),
            });
          }}
        />
      </Field>

      {trimmedPreview.length > 0 ? (
        <ToggleRow
          id={`${idPrefix}-auto-open-preview`}
          label="Auto-open preview"
          description="Open preview URL when this script starts"
          checked={state.autoOpenPreview}
          onCheckedChange={(checked) => onChange({ autoOpenPreview: checked })}
        />
      ) : null}

      <div className="flex flex-col gap-2 rounded-md border border-border p-2.5">
        <span className="truncate text-[11px] font-medium text-muted-foreground">
          Lifecycle hooks
        </span>
        <ToggleRow
          id={`${idPrefix}-run-on-create`}
          label="Run on worktree create"
          description="Run once when a new worktree thread is created"
          checked={state.runOnWorktreeCreate}
          onCheckedChange={(checked) =>
            onChange({
              runOnWorktreeCreate: checked,
              ...(checked ? {} : { async: true }),
            })
          }
        />
        {state.runOnWorktreeCreate ? (
          <ToggleRow
            id={`${idPrefix}-async`}
            label="Run in background"
            description="Don't wait for completion before later create hooks"
            checked={state.async}
            indented
            onCheckedChange={(checked) => onChange({ async: checked })}
          />
        ) : null}
        <ToggleRow
          id={`${idPrefix}-stop-on-settle`}
          label="Stop on settle"
          description="Close terminals for this script when the thread archives"
          checked={state.stopOnSettle}
          onCheckedChange={(checked) => onChange({ stopOnSettle: checked })}
        />
        <ToggleRow
          id={`${idPrefix}-run-on-settle`}
          label="Run on settle"
          description="Worktree checkouts only — never runs on main checkout"
          checked={state.runOnSettle}
          onCheckedChange={(checked) => onChange({ runOnSettle: checked })}
        />
      </div>
    </div>
  );
}
