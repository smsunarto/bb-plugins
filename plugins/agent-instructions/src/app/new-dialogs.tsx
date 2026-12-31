import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@bb-plugins/ui/dialog";
import { useIsCompactViewport } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { useFocusReturn } from "@bb-plugins/ui/hooks/use-focus-return";
import { Input } from "@bb-plugins/ui/input";
import { Label } from "@bb-plugins/ui/label";
import { useQueryClient } from "@tanstack/react-query";
import { useId, useState, type ReactNode } from "react";
import type { CatalogChange } from "../contract/catalog.ts";
import type { DocumentSource } from "../contract/documents.ts";
import { messageOf, refusalOf, useCatalogChange } from "./data.ts";
import { Act, useGo } from "./page.tsx";
import type { Route } from "./routes.ts";
import { queryKey, useRpcMutation } from "./rpc.ts";

/** A short form: fields, one button, and what went wrong under them. */
export function FormDialog({
  open,
  title,
  action,
  icon = "Plus",
  busy,
  error,
  ready,
  onClose,
  onSubmit,
  children,
}: {
  open: boolean;
  title: string;
  action: string;
  icon?: string;
  busy: boolean;
  error: string | null;
  ready: boolean;
  onClose: () => void;
  onSubmit: () => void;
  children: ReactNode;
}) {
  const onCloseAutoFocus = useFocusReturn(open);
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        className="max-w-[26rem]"
        aria-describedby={undefined}
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (ready && !busy) onSubmit();
          }}
        >
          <DialogHeader>
            <DialogTitle className="truncate" title={title}>
              {title}
            </DialogTitle>
          </DialogHeader>
          {children}
          {error !== null && (
            <p role="alert" className="text-destructive-text">
              {error}
            </p>
          )}
          <DialogFooter>
            <Act icon="X" onClick={onClose}>
              Cancel
            </Act>
            <Act icon={icon} type="submit" variant="default" disabled={!ready || busy}>
              {action}
            </Act>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function Field({
  label,
  value,
  onChange,
  first = false,
  ...input
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  /** The field its form opens on. */
  first?: boolean;
} & Omit<React.ComponentProps<typeof Input>, "onChange" | "value">) {
  const id = useId();
  const compact = useIsCompactViewport();
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1.5">
      <Label htmlFor={id} className="text-xs font-normal text-muted-foreground">
        {label}
      </Label>
      <Input
        {...input}
        // A phone's sheet takes the focus itself, and returns it only to what had it before that.
        // oxlint-disable-next-line jsx-a11y/no-autofocus -- the person just opened this form.
        autoFocus={first && !compact}
        id={id}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  );
}

const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const NAME_RULE = "Use lowercase letters, numbers and single dashes.";
/** "Release notes" becomes `release-notes` as it is typed. */
const asSkillName = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 64);

function useForm(onClose: () => void) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (work: () => Promise<string | null>) => {
    setBusy(true);
    setError(null);
    try {
      const refused = await work();
      if (refused === null) onClose();
      else setError(refused);
    } catch (thrown) {
      setError(messageOf(thrown));
    } finally {
      setBusy(false);
    }
  };
  return { error, busy, submit, setError };
}

/** A new skill, in your own folder or in one project's checkout. */
export function NewSkillDialog({
  open,
  onClose,
  source,
}: {
  open: boolean;
  onClose: () => void;
  source?: DocumentSource;
}) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const go = useGo();
  const client = useQueryClient();
  const change = useCatalogChange();
  const save = useRpcMutation("saveDocument");
  const close = () => {
    setName("");
    setDescription("");
    onClose();
  };
  const form = useForm(close);
  const create = async (): Promise<string | null> => {
    const clean = name.replace(/-+$/, "");
    if (!SKILL_NAME.test(clean)) return NAME_RULE;
    if (source === undefined) {
      const refused = refusalOf(
        await change.mutateAsync({
          op: "createSkill",
          name: clean,
          description: description.trim(),
        }),
      );
      if (refused === null) go({ page: "skill", name: clean, path: "SKILL.md" });
      return refused;
    }
    const path = `.agents/skills/${clean}/SKILL.md`;
    const { outcome } = await save.mutateAsync({
      ...source,
      path,
      content: `---\nname: ${clean}\ndescription: ${JSON.stringify(description.trim())}\n---\n\n`,
      expectedSha256: null,
    });
    if (outcome === "conflict") return `This project already has a ${clean} skill.`;
    await client.invalidateQueries({ queryKey: queryKey("documentFiles", source) });
    go({ page: "project-file", projectId: source.projectId, sourceId: source.sourceId, path });
    return null;
  };
  return (
    <FormDialog
      open={open}
      title="New skill"
      action="Create"
      busy={form.busy}
      error={form.error}
      ready={name !== "" && description.trim() !== ""}
      onClose={close}
      onSubmit={() => void form.submit(create)}
    >
      <Field label="Name" value={name} first onChange={(text) => setName(asSkillName(text))} />
      <Field
        label="When to use it"
        value={description}
        maxLength={1024}
        onChange={setDescription}
      />
    </FormDialog>
  );
}

/** One name to type, then a change to the global folder. */
export function NameDialog({
  open,
  title,
  label,
  action,
  icon,
  initial = "",
  onClose,
  change,
  then,
}: {
  open: boolean;
  title: string;
  label: string;
  action: string;
  icon?: string;
  initial?: string;
  onClose: () => void;
  change: (name: string) => CatalogChange;
  then?: (name: string, id: string | undefined) => Route | null;
}) {
  const [typed, setTyped] = useState<string | null>(null);
  const name = typed ?? initial;
  const go = useGo();
  const catalogChange = useCatalogChange();
  const close = () => {
    setTyped(null);
    onClose();
  };
  const form = useForm(close);
  return (
    <FormDialog
      open={open}
      title={title}
      action={action}
      {...(icon === undefined ? {} : { icon })}
      busy={form.busy}
      error={form.error}
      ready={name.trim() !== "" && name.trim() !== initial}
      onClose={close}
      onSubmit={() =>
        void form.submit(async () => {
          const result = await catalogChange.mutateAsync(change(name.trim()));
          const refused = refusalOf(result);
          const next =
            refused === null && result.outcome === "saved" ? then?.(name.trim(), result.id) : null;
          if (next) go(next);
          return refused;
        })
      }
    >
      <Field label={label} value={name} first maxLength={200} onChange={setTyped} />
    </FormDialog>
  );
}
