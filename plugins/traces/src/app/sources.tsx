import { useId, useState } from "react";
import type { FormEvent } from "react";
import type { SourceRoot, TraceStatus } from "../shared/schema.ts";
import { useTracesRpc } from "./rpc.ts";
import { providerLabel } from "./controls.tsx";
import { Badge } from "@bb-plugins/ui/badge";
import { Button } from "@bb-plugins/ui/button";
import { Checkbox } from "@bb-plugins/ui/checkbox";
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
import { Item, ItemActions, ItemContent, ItemMedia, ItemTitle } from "@bb-plugins/ui/item";
import { Label } from "@bb-plugins/ui/label";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@bb-plugins/ui/select";

type SourcesProps = {
  hostId: string;
  status: TraceStatus;
  onClose: () => void;
  onSaved: () => void;
  onVerify: () => void;
  scanning: boolean;
};

// The dialog stays mounted so it can animate and hand focus back on close; the form
// inside it mounts per opening, so every opening starts from the saved sources.
export function Sources({
  open,
  onClosed,
  ...props
}: SourcesProps & { open: boolean; onClosed: () => void }) {
  return (
    <Dialog open={open} onOpenChange={(next) => !next && props.onClose()}>
      <DialogContent
        className="tr-dialog max-h-[85vh] overflow-y-auto sm:max-w-xl"
        // A stray click outside must not discard source edits that are not saved yet.
        onInteractOutside={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
        onAfterCloseAutoFocus={onClosed}
      >
        {/* The kit keeps the last open children through the close animation, then drops them. */}
        {open && <SourcesForm {...props} />}
      </DialogContent>
    </Dialog>
  );
}

function SourcesForm({
  hostId,
  status,
  onClose,
  onSaved,
  onVerify,
  scanning,
}: {
  hostId: string;
  status: TraceStatus;
  onClose: () => void;
  onSaved: () => void;
  onVerify: () => void;
  scanning: boolean;
}) {
  const formId = useId();
  const client = useTracesRpc();
  const [roots, setRoots] = useState<SourceRoot[]>(
    status.roots.map(({ provider, path, enabled }) => ({ provider, path, enabled })),
  );
  const [provider, setProvider] = useState(status.providers[0]?.id ?? "claude-code");
  const [path, setPath] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  function add(event: FormEvent) {
    event.preventDefault();
    const normalized = path.trim();
    if (!normalized.startsWith("/")) {
      setError("Use an absolute path on the selected host.");
      return;
    }
    if (roots.some((root) => root.path === normalized && root.provider === provider)) {
      setError("That source is already listed.");
      return;
    }
    setRoots([...roots, { provider, path: normalized, enabled: true }]);
    setPath("");
    setError("");
  }
  async function save() {
    setBusy(true);
    setError("");
    try {
      await client.call("configureSources", { hostId, roots });
      onSaved();
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to save sources.");
    } finally {
      setBusy(false);
    }
  }
  const errorId = `${formId}-error`;
  return (
    <>
      <DialogHeader>
        <DialogTitle>Trace sources</DialogTitle>
        <DialogDescription>
          Read Claude Code and Codex session files on this host. Source files are never modified.
        </DialogDescription>
      </DialogHeader>
      <div className="tr-source-list">
        {roots.map((root) => {
          const current = status.roots.find(
            (item) => item.path === root.path && item.provider === root.provider,
          );
          const id = `${formId}-${root.provider}:${root.path}`;
          const state = current?.state;
          return (
            <Item
              variant="outline"
              size="sm"
              className="my-3"
              key={`${root.provider}:${root.path}`}
            >
              <ItemMedia>
                {/* The 16px box gets a 44px hit area on touch screens. */}
                <Checkbox
                  id={id}
                  className="relative pointer-coarse:after:absolute pointer-coarse:after:-inset-3.5"
                  checked={root.enabled}
                  onCheckedChange={(checked) =>
                    setRoots(
                      roots.map((item) =>
                        item === root ? { ...item, enabled: checked === true } : item,
                      ),
                    )
                  }
                />
              </ItemMedia>
              <ItemContent>
                <ItemTitle>
                  <Label htmlFor={id}>{providerLabel(root.provider)}</Label>
                </ItemTitle>
                <code className="text-xs break-all">{root.path}</code>
                {current?.message && (
                  <small className="text-xs text-muted-foreground">{current.message}</small>
                )}
              </ItemContent>
              <ItemActions>
                <Badge variant={state === "missing" || state === "error" ? "warning" : "outline"}>
                  {state ?? "New"}
                </Badge>
                <Button
                  variant="ghost"
                  size="sm"
                  className="pointer-coarse:h-11"
                  onClick={() => setRoots(roots.filter((item) => item !== root))}
                >
                  Remove source
                </Button>
              </ItemActions>
            </Item>
          );
        })}
      </div>
      <form onSubmit={add} className="tr-source-add">
        <Field className="flex-1 gap-1">
          <FieldLabel htmlFor={`${formId}-provider`}>Provider</FieldLabel>
          <Select value={provider} onValueChange={setProvider}>
            <SelectTrigger id={`${formId}-provider`} className="pointer-coarse:h-11">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {status.providers.map((item) => (
                  <SelectItem key={item.id} value={item.id}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </Field>
        <Field className="min-w-60 flex-1 gap-1">
          <FieldLabel htmlFor={`${formId}-path`}>Folder or JSONL file</FieldLabel>
          <Input
            id={`${formId}-path`}
            value={path}
            onChange={(event) => setPath(event.target.value)}
            placeholder="/absolute/path/to/sessions"
            className="pointer-coarse:h-11"
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? errorId : undefined}
            required
          />
        </Field>
        <Button
          type="submit"
          variant="outline"
          className="pointer-coarse:h-11"
          disabled={roots.length >= 32}
        >
          Add source
        </Button>
      </form>
      <FieldError id={errorId}>{error}</FieldError>
      <DialogFooter className="items-center">
        <span className="tr-index-count">
          {status.sessions.toLocaleString()} sessions · {status.events.toLocaleString()} events
          indexed
        </span>
        <Button
          variant="ghost"
          size="sm"
          className="pointer-coarse:h-11"
          disabled={scanning}
          onClick={onVerify}
        >
          {scanning ? "Verifying…" : "Verify sources"}
        </Button>
        <Button variant="outline" size="sm" className="pointer-coarse:h-11" onClick={onClose}>
          Cancel
        </Button>
        <Button
          size="sm"
          className="pointer-coarse:h-11"
          disabled={busy}
          onClick={() => void save()}
        >
          {busy ? "Saving…" : "Save sources"}
        </Button>
      </DialogFooter>
    </>
  );
}
