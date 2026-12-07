import { useId, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useFolders, useProjects, useTasksRpc } from "../../shell/data.js";
import { bbProjectsQuery } from "../../shell/query.js";
import { useTasksNavigation } from "../../shell/routes.js";
import { PROJECT_PREFIX_PATTERN } from "../../shared/contract.js";
import { errorMessage } from "../../shared/errors.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@bb-plugins/ui/dialog";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@bb-plugins/ui/select";
import { Button, CompactButton } from "@bb-plugins/ui/button";
import { FieldError } from "@bb-plugins/ui/field";
import { Input } from "@bb-plugins/ui/input";
import { Icon } from "@bb-plugins/ui/icon";
import { ColorSwatchPicker, describeCreateProjectError, derivePrefix, Field } from "./shared.js";
import { DEFAULT_ACCENT_COLOR } from "../../shared/colors.js";
import { BbProjectLinkPicker } from "./bb-project-link.js";
import { isNonImeKey } from "@bb-plugins/ui/lib/ime-keyboard";

const NO_FOLDER = "__none__";
const NEW_FOLDER = "__new__";

interface NewProjectDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

// oxlint-disable-next-line complexity/complexity -- one form's field handlers; splitting it is a separate refactor.
export function NewProjectDialog({ open, onOpenChange }: NewProjectDialogProps) {
  const rpc = useTasksRpc();
  const navigation = useTasksNavigation();
  const projects = useProjects();
  const nameId = useId();
  const prefixId = useId();
  const folders = useFolders();

  const [name, setName] = useState("");
  const [prefix, setPrefix] = useState("");
  const [prefixTouched, setPrefixTouched] = useState(false);
  const [color, setColor] = useState<string>(DEFAULT_ACCENT_COLOR);
  const [folderId, setFolderId] = useState<string | null>(null);
  const [newFolderMode, setNewFolderMode] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [linkedBbProjectId, setLinkedBbProjectId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const bbProjects = useQuery(bbProjectsQuery);
  const bbProjectList = bbProjects.data ?? [];

  // Each opening starts from a blank form.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setName("");
      setPrefix("");
      setPrefixTouched(false);
      setColor(DEFAULT_ACCENT_COLOR);
      setFolderId(null);
      setNewFolderMode(false);
      setNewFolderName("");
      setLinkedBbProjectId(null);
      setError(null);
    }
  }

  const prefixError = useMemo(() => {
    if (prefix === "") return null;
    if (!PROJECT_PREFIX_PATTERN.test(prefix)) {
      return "Use 1–10 uppercase letters and digits, starting with a letter.";
    }
    const clash = (projects.data ?? []).find(
      (project) => project.prefix.toUpperCase() === prefix.toUpperCase(),
    );
    return clash ? `Already used by ${clash.name}.` : null;
  }, [prefix, projects.data]);

  const canSubmit =
    name.trim().length > 0 && prefix.length > 0 && prefixError === null && !submitting;

  const folderList = folders.data ?? [];
  const folderName = (id: string) => {
    const folder = folderList.find((entry) => entry.id === id);
    if (!folder) return "Folder";
    const parent = folder.parentFolderId
      ? folderList.find((entry) => entry.id === folder.parentFolderId)
      : null;
    return parent ? `${parent.name} / ${folder.name}` : folder.name;
  };

  const createFolderInline = async () => {
    const trimmed = newFolderName.trim();
    if (trimmed === "") return;
    setError(null);
    try {
      const { folder } = await rpc.call("createFolder", {
        name: trimmed,
        parentFolderId: null,
      });
      setFolderId(folder.id);
      setNewFolderMode(false);
      setNewFolderName("");
    } catch (folderError) {
      setError(errorMessage(folderError));
    }
  };

  const submit = async () => {
    if (!canSubmit) return;
    setSubmitting(true);
    setError(null);
    try {
      const { project } = await rpc.call("createProject", {
        name: name.trim(),
        prefix,
        color,
        folderId,
        linkedBbProjectId,
      });
      onOpenChange(false);
      navigation.go({ kind: "project", projectId: project.id, view: null });
    } catch (submitError) {
      setError(describeCreateProjectError(submitError));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-w-md"
        onKeyDown={(event) => {
          if (isNonImeKey(event, "Enter") && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            void submit();
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>New project</DialogTitle>
          <DialogDescription>Projects group tasks under a shared key prefix.</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-4">
          <Field label="Name" htmlFor={nameId}>
            <Input
              id={nameId}
              autoFocus
              value={name}
              placeholder="e.g. Tasks Plugin"
              onChange={(event) => {
                setName(event.target.value);
                if (!prefixTouched) setPrefix(derivePrefix(event.target.value));
              }}
              className="h-8"
            />
          </Field>
          <Field
            label="Prefix"
            htmlFor={prefixId}
            hint={prefixError ?? "Task keys use this prefix, e.g. TSK-12. Uppercase, unique."}
          >
            <Input
              id={prefixId}
              value={prefix}
              placeholder="TSK"
              aria-invalid={prefixError !== null}
              onChange={(event) => {
                setPrefixTouched(true);
                setPrefix(event.target.value.toUpperCase());
              }}
              className="h-8 w-32"
            />
          </Field>
          <Field label="Color">
            <ColorSwatchPicker value={color} onChange={setColor} />
          </Field>
          <Field label="Folder">
            <Select
              value={newFolderMode ? NEW_FOLDER : (folderId ?? NO_FOLDER)}
              onValueChange={(value) => {
                if (value === NEW_FOLDER) {
                  setNewFolderMode(true);
                  return;
                }
                setNewFolderMode(false);
                setFolderId(value === NO_FOLDER ? null : value);
              }}
            >
              <SelectTrigger aria-label="Folder" className="h-8">
                <SelectValue>
                  {newFolderMode ? "New folder…" : folderId ? folderName(folderId) : "No folder"}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  <SelectItem value={NO_FOLDER}>No folder</SelectItem>
                  {folderList.map((folder) => (
                    <SelectItem key={folder.id} value={folder.id}>
                      {folderName(folder.id)}
                    </SelectItem>
                  ))}
                </SelectGroup>
                <SelectSeparator />
                <SelectGroup>
                  <SelectItem value={NEW_FOLDER}>New folder…</SelectItem>
                </SelectGroup>
              </SelectContent>
            </Select>
            {newFolderMode ? (
              <div className="mt-2 flex items-center gap-2">
                <Input
                  autoFocus
                  value={newFolderName}
                  placeholder="Folder name"
                  onChange={(event) => setNewFolderName(event.target.value)}
                  onKeyDown={(event) => {
                    if (isNonImeKey(event, "Enter")) {
                      event.preventDefault();
                      void createFolderInline();
                    }
                  }}
                  className="h-7 text-xs"
                />
                <CompactButton
                  size="sm"
                  variant="outline"
                  disabled={newFolderName.trim() === ""}
                  onClick={() => void createFolderInline()}
                >
                  <Icon name="FolderPlus" className="size-3.5" />
                  Create
                </CompactButton>
              </div>
            ) : null}
          </Field>
          <Field
            label="Linked bb project"
            hint="Optional. Linking a bb project enables dispatching to agents."
          >
            <BbProjectLinkPicker
              value={linkedBbProjectId}
              onChange={setLinkedBbProjectId}
              bbProjects={bbProjectList}
            />
          </Field>
        </div>
        <FieldError>{error}</FieldError>
        <DialogFooter>
          <Button variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button size="sm" disabled={!canSubmit} onClick={() => void submit()}>
            Create project
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
