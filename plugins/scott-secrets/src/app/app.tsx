import { definePluginApp, type PluginPendingInteractionProps } from "@get-bb/plugin-sdk/app";
import { memo, useCallback, useId, useMemo, useState } from "react";
import { displayCommand } from "../shared/command.ts";
import {
  type SecretRequestPayload,
  SECRET_REQUEST_RENDERER,
  SUDO_REQUEST_RENDERER,
  secretRequestPayloadSchema,
  sudoRequestPayloadSchema,
} from "../shared/schema.ts";
import { secretValueErrors, sudoPasswordError } from "../shared/validate.ts";
import { Badge } from "@bb-plugins/ui/badge";
import { Button } from "@bb-plugins/ui/button";
import { EmptyState } from "@bb-plugins/ui/empty-state";
import { Field, FieldDescription, FieldError, FieldLabel } from "@bb-plugins/ui/field";
import { Icon } from "@bb-plugins/ui/icon";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@bb-plugins/ui/input-group";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@bb-plugins/ui/tooltip";

type SubmitEvent = { preventDefault(): void };
type Busy = "submit" | "cancel" | null;

function actionErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message;
  return fallback;
}

/** Parse pasted KEY=VALUE dotenv lines into a name→value map for 1-tap mobile bulk fill. */
function parseDotenvPaste(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const stripped = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eq = stripped.indexOf("=");
    if (eq <= 0) continue;
    const key = stripped.slice(0, eq).trim();
    let value = stripped.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    if (key && value) out[key] = value;
  }
  return out;
}

/** Brings the first invalid field into view above the sticky actions, then focuses it. */
function focusFirstInvalid(form: HTMLFormElement | null) {
  const input = form?.querySelector<HTMLInputElement>("input[aria-invalid=true]");
  if (!input) return;
  input.closest("[data-slot=field]")?.scrollIntoView({ block: "nearest" });
  input.focus({ preventScroll: true });
}

/** Ids of the description and error that describe a field, for `aria-describedby`. */
function describedBy(...ids: Array<string | false | null | undefined>): string | undefined {
  const present = ids.filter((id): id is string => typeof id === "string");
  return present.length > 0 ? present.join(" ") : undefined;
}

/** Tall enough for a finger: 44px on any coarse pointer, landscape phones above md included. */
const TOUCH = "pointer-coarse:min-h-11";

function InvalidRequest({ cancel, what }: { cancel: () => Promise<void>; what: string }) {
  return (
    <div className="flex flex-col gap-3">
      <EmptyState message={`This ${what} request is invalid.`} />
      <Button variant="outline" onClick={() => void cancel().catch(() => {})}>
        Cancel
      </Button>
    </div>
  );
}

function Actions({
  busy,
  submitLabel,
  cancelLabel,
  cancellingLabel,
  onCancel,
}: {
  busy: Busy;
  submitLabel: string;
  cancelLabel: string;
  cancellingLabel: string;
  onCancel: () => void;
}) {
  return (
    // A phone stacks the actions full width; a fine pointer puts them in one row.
    <div className="sticky -bottom-3 z-10 -mx-3 -mb-3 flex flex-col-reverse gap-2 border-t border-border bg-surface-recessed-solid px-3 pt-4 pb-[max(0.75rem,env(safe-area-inset-bottom,0px))] @min-[24rem]/secrets:not-pointer-coarse:flex-row @min-[24rem]/secrets:not-pointer-coarse:items-center @min-[24rem]/secrets:not-pointer-coarse:justify-end">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className={`w-full @min-[24rem]/secrets:not-pointer-coarse:w-auto ${TOUCH}`}
        disabled={busy !== null}
        onClick={onCancel}
      >
        {busy === "cancel" ? cancellingLabel : cancelLabel}
      </Button>
      <Button
        type="submit"
        size="sm"
        className={`w-full @min-[24rem]/secrets:not-pointer-coarse:w-auto ${TOUCH}`}
        disabled={busy !== null}
      >
        {busy === "submit" ? "Sending…" : submitLabel}
      </Button>
    </div>
  );
}

/**
 * An icon button inside a secret field: the kit's input-group button, 44px on a coarse pointer, with
 * its short name in a tooltip and the field's name in its accessible name.
 */
function FieldAction(props: {
  hint: string;
  label: string;
  /** A bb icon name, or this plugin's declared `scott-secrets/<name>` glyph. */
  icon: string;
  disabled: boolean;
  onPress: () => void;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <InputGroupButton
          type="button"
          size="icon-xs"
          // 44px on any coarse pointer, landscape phones and tablets above md included.
          className="pointer-coarse:size-11"
          aria-label={props.label}
          // The press leaves focus in the field, so a phone keeps its keyboard up.
          onPointerDown={(event) => event.preventDefault()}
          onMouseDown={(event) => event.preventDefault()}
          onClick={props.onPress}
          disabled={props.disabled}
        >
          <Icon name={props.icon} aria-hidden />
        </InputGroupButton>
      </TooltipTrigger>
      <TooltipContent>{props.hint}</TooltipContent>
    </Tooltip>
  );
}

function SecretField(props: {
  id: string;
  /** The form field's `name`. */
  name: string;
  /** What the Show/Hide toggle names, such as the variable. */
  label: string;
  value: string;
  disabled: boolean;
  invalid: boolean;
  describedBy: string | undefined;
  autoComplete?: string;
  enterKeyHint?: "next" | "done";
  allowPaste?: boolean;
  nextFieldName?: string;
  onChange: (value: string) => void;
}) {
  const [visible, setVisible] = useState(false);
  const canPaste =
    props.allowPaste &&
    typeof navigator !== "undefined" &&
    typeof navigator.clipboard?.readText === "function";

  const pasteValue = async () => {
    try {
      const text = (await navigator.clipboard.readText()).replace(/[\r\n]+/gu, "").trim();
      if (text) props.onChange(text);
    } catch {
      // Clipboard permission denied or unavailable; native paste remains available.
    }
  };

  return (
    <InputGroup className="pointer-coarse:h-11">
      <InputGroupInput
        id={props.id}
        name={props.name}
        type={visible ? "text" : "password"}
        // `new-password` keeps password managers from filling a saved login into env secrets.
        autoComplete={props.autoComplete ?? "new-password"}
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        enterKeyHint={props.enterKeyHint}
        aria-invalid={props.invalid}
        aria-describedby={props.describedBy}
        value={props.value}
        onKeyDown={(event) => {
          if (event.key === "Enter" && props.nextFieldName) {
            const next = event.currentTarget.form?.elements.namedItem(props.nextFieldName);
            if (next instanceof HTMLInputElement) {
              event.preventDefault();
              next.focus();
            }
          }
        }}
        onChange={(event) => props.onChange(event.target.value)}
        disabled={props.disabled}
        // The kit grows a field and its 16px text for touch only below md; a landscape
        // phone is wider, so match it on every coarse pointer.
        className="font-mono pointer-coarse:h-11 pointer-coarse:text-base"
      />
      <InputGroupAddon align="inline-end">
        <TooltipProvider delayDuration={300}>
          {canPaste ? (
            <FieldAction
              hint="Paste"
              label={`Paste ${props.label}`}
              icon="scott-secrets/clipboard-paste"
              disabled={props.disabled}
              onPress={() => void pasteValue()}
            />
          ) : null}
          {/* The name flips with the state, so it carries it; no aria-pressed. */}
          <FieldAction
            hint={visible ? "Hide" : "Show"}
            label={`${visible ? "Hide" : "Show"} ${props.label}`}
            icon={visible ? "EyeOff" : "Eye"}
            disabled={props.disabled}
            onPress={() => setVisible((shown) => !shown)}
          />
        </TooltipProvider>
      </InputGroupAddon>
    </InputGroup>
  );
}

// Keep unchanged rows and their tooltip trees out of the typing path.
const DotenvField = memo(function DotenvField({
  id,
  field,
  value,
  error,
  disabled,
  canReadClipboard,
  nextFieldName,
  onChange,
}: {
  id: string;
  field: SecretRequestPayload["fields"][number];
  value: string;
  error: string | undefined;
  disabled: boolean;
  canReadClipboard: boolean;
  nextFieldName: string | undefined;
  onChange: (name: string, value: string, hadError: boolean) => void;
}) {
  return (
    <Field
      data-invalid={error ? true : undefined}
      className="min-w-0 scroll-mb-24 gap-1 max-md:pointer-coarse:scroll-mb-36"
    >
      <FieldLabel htmlFor={id} className="font-mono" translate="no">
        {field.name}
      </FieldLabel>
      {field.description ? (
        <FieldDescription id={`${id}-description`}>{field.description}</FieldDescription>
      ) : null}
      <SecretField
        id={id}
        name={field.name}
        label={field.name}
        value={value}
        disabled={disabled}
        invalid={error !== undefined}
        allowPaste={canReadClipboard}
        enterKeyHint={nextFieldName === undefined ? "done" : "next"}
        nextFieldName={nextFieldName}
        describedBy={describedBy(field.description && `${id}-description`, error && `${id}-error`)}
        onChange={(next) => onChange(field.name, next, Boolean(error))}
      />
      {error ? <FieldError id={`${id}-error`}>{error}</FieldError> : null}
    </Field>
  );
});

/** The builtin Secrets form, with each value checked under its own field. */
function SecretRequestForm({ interaction, submit, cancel }: PluginPendingInteractionProps) {
  const parsed = useMemo(
    () => secretRequestPayloadSchema.safeParse(interaction.payload),
    [interaction.payload],
  );
  const [values, setValues] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const changeField = useCallback((name: string, value: string, hadError: boolean) => {
    setValues((current) => ({ ...current, [name]: value }));
    if (hadError) setErrors(({ [name]: _fixed, ...rest }) => rest);
  }, []);
  if (!parsed.success) return <InvalidRequest cancel={cancel} what="secret" />;
  const request = parsed.data;
  const canReadClipboard =
    typeof navigator !== "undefined" && typeof navigator.clipboard?.readText === "function";

  const pasteDotenvBlock = async () => {
    try {
      const text = await navigator.clipboard.readText();
      const matched = parseDotenvPaste(text);
      const next: Record<string, string> = {};
      let count = 0;
      for (const field of request.fields) {
        if (matched[field.name] !== undefined) {
          next[field.name] = matched[field.name]!;
          count++;
        }
      }
      if (count === 0) {
        setSubmitError("Clipboard did not contain matching KEY=VALUE entries.");
        return;
      }
      setSubmitError(null);
      setValues((current) => ({ ...current, ...next }));
      setErrors((current) => {
        const remaining = { ...current };
        for (const key of Object.keys(next)) delete remaining[key];
        return remaining;
      });
    } catch {
      setSubmitError("Could not read clipboard. Paste into each field instead.");
    }
  };

  const onSubmit = async (event: SubmitEvent, form: HTMLFormElement) => {
    event.preventDefault();
    const names = request.fields.map((field) => field.name);
    const found = secretValueErrors(names, values);
    setErrors(found);
    if (Object.keys(found).length > 0) {
      // After React commits aria-invalid.
      requestAnimationFrame(() => focusFirstInvalid(form));
      return;
    }
    setSubmitError(null);
    setBusy("submit");
    try {
      await submit({ values });
    } catch (reason) {
      setSubmitError(
        actionErrorMessage(reason, "Could not save secrets. The request may have expired."),
      );
      setBusy(null);
    }
  };
  const onCancel = async () => {
    setSubmitError(null);
    setBusy("cancel");
    try {
      await cancel();
    } catch (reason) {
      setSubmitError(actionErrorMessage(reason, "Could not cancel the request."));
      setBusy(null);
    }
  };

  return (
    <form
      noValidate
      className="@container/secrets flex flex-col gap-4"
      onSubmit={(event) => void onSubmit(event, event.currentTarget)}
    >
      <div className="flex flex-col gap-2">
        {request.purpose ? (
          <p className="text-pretty text-sm leading-relaxed text-foreground">{request.purpose}</p>
        ) : null}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="min-w-0 text-xs text-muted-foreground">
            Secrets will be written directly to{" "}
            {request.destination.machine ? (
              <>
                <strong className="font-medium text-foreground [overflow-wrap:anywhere]">
                  {request.destination.machine}
                </strong>{" "}
                {request.destination.machineId ? (
                  <span translate="no" className="font-mono [overflow-wrap:anywhere]">
                    ({request.destination.machineId}){" "}
                  </span>
                ) : null}
                at{" "}
              </>
            ) : null}
            <code className="rounded bg-surface-raised px-1 font-mono text-foreground [overflow-wrap:anywhere]">
              {request.destination.path}
            </code>
          </p>
          {request.fields.length > 1 && canReadClipboard ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={TOUCH}
              disabled={busy !== null}
              onClick={() => void pasteDotenvBlock()}
            >
              Paste .env
            </Button>
          ) : null}
        </div>
      </div>
      <div className="flex flex-col gap-4">
        {request.fields.map((field, index) => (
          <DotenvField
            key={field.name}
            id={`secret-${interaction.id}-${field.name}`}
            field={field}
            value={values[field.name] ?? ""}
            error={errors[field.name]}
            disabled={busy !== null}
            canReadClipboard={canReadClipboard}
            nextFieldName={request.fields[index + 1]?.name}
            onChange={changeField}
          />
        ))}
      </div>
      {submitError ? <FieldError>{submitError}</FieldError> : null}
      <Actions
        busy={busy}
        submitLabel="Add secrets"
        cancelLabel="Cancel"
        cancellingLabel="Cancelling…"
        onCancel={() => void onCancel()}
      />
    </form>
  );
}

/**
 * Approve a root command by typing the sudo password. The thread then runs
 * further sudo commands without asking until the cache window ends.
 */
function SudoRequestForm({ interaction, submit, cancel }: PluginPendingInteractionProps) {
  const parsed = useMemo(
    () => sudoRequestPayloadSchema.safeParse(interaction.payload),
    [interaction.payload],
  );
  const passwordId = useId();
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState<string | null>(null);
  if (!parsed.success) return <InvalidRequest cancel={cancel} what="sudo" />;
  const request = parsed.data;
  const command = displayCommand(request.argv);

  const onSubmit = async (event: SubmitEvent, form: HTMLFormElement) => {
    event.preventDefault();
    const found = sudoPasswordError(password);
    setError(found);
    if (found) {
      requestAnimationFrame(() => focusFirstInvalid(form));
      return;
    }
    setBusy("submit");
    try {
      await submit({ approved: true, password });
    } catch (reason) {
      setError(
        actionErrorMessage(reason, "Could not submit password. The request may have expired."),
      );
      setBusy(null);
    }
  };
  const onCancel = async () => {
    setError(null);
    setBusy("cancel");
    try {
      await cancel();
    } catch (reason) {
      setError(actionErrorMessage(reason, "Could not deny the request."));
      setBusy(null);
    }
  };

  return (
    <form
      noValidate
      className="@container/secrets flex flex-col gap-4"
      onSubmit={(event) => void onSubmit(event, event.currentTarget)}
    >
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="warning">ROOT · {request.host}</Badge>
          <span className="text-xs text-muted-foreground">
            Caches for {request.cacheMinutes} min in this thread
          </span>
        </div>
        {request.previousPasswordRejected ? (
          <p className="text-pretty text-sm leading-relaxed text-warning-text">
            sudo rejected the previous password, so nothing ran. Type it again to run this command.
          </p>
        ) : null}
        {request.purpose ? (
          <p className="text-pretty text-sm leading-relaxed text-foreground">{request.purpose}</p>
        ) : null}
        <pre className="max-h-48 overflow-auto whitespace-pre rounded-md bg-surface-raised p-2 font-mono text-xs text-foreground">
          <span className="select-none text-muted-foreground"># </span>
          {command}
        </pre>
        <p className="min-w-0 text-xs text-muted-foreground">
          Runs as root in{" "}
          <code className="rounded bg-surface-raised px-1 font-mono text-foreground [overflow-wrap:anywhere]">
            {request.cwd}
          </code>{" "}
          on <span className="font-medium text-foreground">{request.host}</span>.
        </p>
      </div>
      <Field
        data-invalid={error ? true : undefined}
        className="min-w-0 scroll-mb-24 gap-1 max-md:pointer-coarse:scroll-mb-36"
      >
        <FieldLabel htmlFor={passwordId}>sudo password</FieldLabel>
        <SecretField
          id={passwordId}
          name="sudo-password"
          label="sudo password"
          value={password}
          disabled={busy !== null}
          invalid={error !== null}
          autoComplete="current-password"
          enterKeyHint="done"
          describedBy={describedBy(`${passwordId}-cache`, error && `${passwordId}-error`)}
          onChange={(value) => {
            setPassword(value);
            if (error) setError(null);
          }}
        />
        {error ? <FieldError id={`${passwordId}-error`}>{error}</FieldError> : null}
        <FieldDescription id={`${passwordId}-cache`}>
          Kept only in memory on {request.host}, for this thread only, for {request.cacheMinutes}{" "}
          min. Until then, this thread runs sudo commands without asking again.
        </FieldDescription>
      </Field>
      <Actions
        busy={busy}
        submitLabel={`Run as root · allow ${request.cacheMinutes} min`}
        cancelLabel="Deny"
        cancellingLabel="Denying…"
        onCancel={() => void onCancel()}
      />
    </form>
  );
}

export default definePluginApp((app) => {
  app.slots.pendingInteraction({ id: SECRET_REQUEST_RENDERER, component: SecretRequestForm });
  app.slots.pendingInteraction({ id: SUDO_REQUEST_RENDERER, component: SudoRequestForm });
});
