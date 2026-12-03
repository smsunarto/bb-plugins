import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { Folder, Label, Preset } from "../../shared/contract.js";
import { errorMessage } from "../../shared/errors.js";
import { machinesQuery } from "../../shell/query.js";
import {
  listAllTasks,
  useFolders,
  useLabels,
  usePresets,
  useProjects,
  queryError,
  useTasksRpc,
} from "../../shell/data.js";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@bb-plugins/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@bb-plugins/ui/tabs";
import { Button, CompactButton } from "@bb-plugins/ui/button";
import { EmptyState } from "@bb-plugins/ui/empty-state";
import { FieldError } from "@bb-plugins/ui/field";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@bb-plugins/ui/table";
import { Input } from "@bb-plugins/ui/input";
import { Icon } from "@bb-plugins/ui/icon";
import { Item, ItemGroup } from "@bb-plugins/ui/item";
import { ConfirmDialog } from "../../components/confirm-dialog.js";
import {
  PERMISSION_LABELS,
  PresetDialog,
  describePresetEnvironment,
  savePresetDraft,
  type PresetDraft,
} from "./preset-dialog.js";
import { DEFAULT_ACCENT_COLOR } from "../../shared/colors.js";
import { ColorSwatchPicker } from "./shared.js";
import { isNonImeKey } from "@bb-plugins/ui/lib/ime-keyboard";

function useActionError() {
  const [error, setError] = useState<string | null>(null);
  const run = async (action: () => Promise<unknown>) => {
    setError(null);
    try {
      await action();
    } catch (actionError) {
      setError(errorMessage(actionError));
    }
  };
  return { error, setError, run };
}

function LabelEditorRow({
  initialName,
  initialColor,
  submitLabel,
  onSubmit,
  onCancel,
}: {
  initialName: string;
  initialColor: string;
  submitLabel: string;
  onSubmit: (name: string, color: string) => Promise<void>;
  onCancel?: () => void;
}) {
  const [name, setName] = useState(initialName);
  const [color, setColor] = useState(initialColor);
  const submitAndReset = async () => {
    await onSubmit(name.trim(), color);
    if (!onCancel) {
      setName("");
      setColor(DEFAULT_ACCENT_COLOR);
    }
  };
  const submit = () => void submitAndReset();
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Input
        value={name}
        placeholder="Label name"
        onChange={(event) => setName(event.target.value)}
        onKeyDown={(event) => {
          if (isNonImeKey(event, "Enter") && name.trim() !== "") {
            event.preventDefault();
            submit();
          }
        }}
        className="h-7 w-44 text-xs"
      />
      <ColorSwatchPicker value={color} onChange={setColor} />
      <CompactButton size="sm" variant="outline" disabled={name.trim() === ""} onClick={submit}>
        {submitLabel}
      </CompactButton>
      {onCancel ? (
        <CompactButton size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </CompactButton>
      ) : null}
    </div>
  );
}

function LabelsSection() {
  const rpc = useTasksRpc();
  const projects = useProjects();
  const projectList = projects.data ?? [];
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const projectId = selectedProjectId ?? projectList[0]?.id ?? null;
  const allLabels = useLabels();
  const labels = {
    data: allLabels.data?.filter((label) => label.projectId === projectId),
  };
  const [editingId, setEditingId] = useState<string | null>(null);
  const { error, run } = useActionError();
  const [confirmDelete, setConfirmDelete] = useState<{
    label: Label;
    usedBy: number;
  } | null>(null);

  const askDelete = (label: Label) =>
    run(async () => {
      const tasks = await listAllTasks(rpc, { labelIds: [label.id] });
      setConfirmDelete({ label, usedBy: tasks.length });
    });

  if (projectList.length === 0) {
    return <EmptyState message="Create a project first — labels are project-scoped." />;
  }

  return (
    <div className="flex flex-col gap-3">
      <Select
        value={projectId ?? undefined}
        onValueChange={(value) => {
          setSelectedProjectId(value);
          setEditingId(null);
        }}
      >
        <SelectTrigger aria-label="Project" className="h-8 w-56">
          <SelectValue placeholder="Project" />
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            {projectList.map((project) => (
              <SelectItem key={project.id} value={project.id}>
                <span className="flex min-w-0 items-center gap-2">
                  <span
                    aria-hidden
                    className="size-2.5 shrink-0 rounded-sm"
                    style={{ backgroundColor: project.color }}
                  />
                  <span className="min-w-0 truncate" title={project.name}>
                    {project.name}
                  </span>
                </span>
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
      <ItemGroup variant="divided">
        {(labels.data ?? []).map((label) => (
          <Item key={label.id} size="xs" role="listitem">
            {editingId === label.id ? (
              <LabelEditorRow
                initialName={label.name}
                initialColor={label.color}
                submitLabel="Save"
                onCancel={() => setEditingId(null)}
                onSubmit={(name, color) =>
                  run(async () => {
                    await rpc.call("updateLabel", {
                      labelId: label.id,
                      name,
                      color,
                    });
                    setEditingId(null);
                  })
                }
              />
            ) : (
              <div className="group flex min-w-0 flex-1 items-center gap-2">
                <span
                  aria-hidden
                  className="size-2.5 shrink-0 rounded-full"
                  style={{ backgroundColor: label.color }}
                />
                <span className="min-w-0 flex-1 truncate text-sm" title={label.name}>
                  {label.name}
                </span>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  className="text-muted-foreground opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100 max-md:pointer-coarse:size-11"
                  aria-label={`Edit label ${label.name}`}
                  onClick={() => setEditingId(label.id)}
                >
                  <Icon name="Edit" className="size-3.5" />
                </Button>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  className="text-muted-foreground opacity-0 hover:text-destructive group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100 max-md:pointer-coarse:size-11"
                  aria-label={`Delete label ${label.name}`}
                  onClick={() => void askDelete(label)}
                >
                  <Icon name="scott-tasks/trash" className="size-3.5" />
                </Button>
              </div>
            )}
          </Item>
        ))}
        {(labels.data ?? []).length === 0 ? (
          <Item size="xs" role="listitem">
            <EmptyState message="No labels yet." />
          </Item>
        ) : null}
      </ItemGroup>
      <LabelEditorRow
        initialName=""
        initialColor={DEFAULT_ACCENT_COLOR}
        submitLabel="Add label"
        onSubmit={(name, color) =>
          run(async () => {
            if (!projectId) return;
            await rpc.call("createLabel", { projectId, name, color });
          })
        }
      />
      <FieldError>{error}</FieldError>
      <ConfirmDialog
        open={confirmDelete !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmDelete(null);
        }}
        heading={`Delete label “${confirmDelete?.label.name ?? ""}”?`}
        description={
          confirmDelete && confirmDelete.usedBy > 0
            ? `Used by ${confirmDelete.usedBy} task${confirmDelete.usedBy > 1 ? "s" : ""} — removing it detaches them.`
            : "This label isn't used by any tasks."
        }
        confirmLabel="Delete label"
        onConfirm={() => {
          const target = confirmDelete;
          if (target) {
            void run(() => rpc.call("deleteLabel", { labelId: target.label.id }));
          }
        }}
      />
    </div>
  );
}

function PresetsSection() {
  const rpc = useTasksRpc();
  const presets = usePresets();
  const machines = useQuery(machinesQuery);
  const [dialog, setDialog] = useState<{
    key: number;
    editing: Preset | null;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const save = async (editing: Preset | null, draft: PresetDraft) => {
    await savePresetDraft(rpc, editing, draft);
    void presets.refetch();
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between">
        <p className="text-sm text-muted-foreground">
          Presets available when dispatching a task to an agent.
        </p>
        <CompactButton size="sm" onClick={() => setDialog({ key: Date.now(), editing: null })}>
          <Icon name="Plus" className="size-3.5" />
          New preset
        </CompactButton>
      </div>
      <div className="overflow-x-auto rounded-md border border-border">
        <Table>
          <TableHeader>
            <TableRow className="border-border-hairline text-xs hover:bg-transparent">
              <TableHead className="h-auto px-3 py-2">Name</TableHead>
              <TableHead className="h-auto px-3 py-2">Provider</TableHead>
              <TableHead className="h-auto px-3 py-2">Model</TableHead>
              <TableHead className="h-auto px-3 py-2">Reasoning</TableHead>
              <TableHead className="h-auto px-3 py-2">Tier</TableHead>
              <TableHead className="h-auto px-3 py-2">Permissions</TableHead>
              <TableHead className="h-auto px-3 py-2">Environment</TableHead>
              <TableHead className="h-auto px-3 py-2">Instructions</TableHead>
              <TableHead className="h-auto px-3 py-2" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {(presets.data ?? []).map((preset) => (
              <TableRow key={preset.id} className="group border-border-hairline">
                <TableCell className="px-3 py-2">
                  <span className="flex items-center gap-2">
                    <Icon name="Bot" className="size-3.5 text-muted-foreground" />
                    {preset.name}
                  </span>
                </TableCell>
                <TableCell className="px-3 py-2 text-muted-foreground">
                  {preset.providerId}
                </TableCell>
                <TableCell className="px-3 py-2 font-mono text-xs text-muted-foreground">
                  {preset.modelId}
                </TableCell>
                <TableCell className="px-3 py-2 text-muted-foreground">
                  {preset.reasoningLevel}
                </TableCell>
                <TableCell className="px-3 py-2 text-muted-foreground">
                  {preset.serviceTier ?? "—"}
                </TableCell>
                <TableCell className="px-3 py-2 text-muted-foreground">
                  {PERMISSION_LABELS[preset.permissionMode]}
                </TableCell>
                <TableCell className="whitespace-nowrap px-3 py-2 text-muted-foreground">
                  {describePresetEnvironment(preset, machines.data ?? [])}
                </TableCell>
                <TableCell
                  className="max-w-48 truncate px-3 py-2 text-xs text-muted-foreground"
                  title={preset.instructions}
                >
                  {preset.instructions === "" ? "—" : preset.instructions}
                </TableCell>
                <TableCell className="px-3 py-2">
                  <span className="flex items-center justify-end gap-1 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100">
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      className="text-muted-foreground max-md:pointer-coarse:size-11"
                      aria-label={`Edit preset ${preset.name}`}
                      onClick={() => setDialog({ key: Date.now(), editing: preset })}
                    >
                      <Icon name="Edit" className="size-3.5" />
                    </Button>
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      className="text-muted-foreground hover:text-destructive max-md:pointer-coarse:size-11"
                      aria-label={`Delete preset ${preset.name}`}
                      onClick={() => {
                        setError(null);
                        rpc
                          .call("deletePreset", { presetId: preset.id })
                          .then(() => presets.refetch())
                          .catch((deleteError: unknown) => setError(errorMessage(deleteError)));
                      }}
                    >
                      <Icon name="scott-tasks/trash" className="size-3.5" />
                    </Button>
                  </span>
                </TableCell>
              </TableRow>
            ))}
            {(presets.data ?? []).length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={8} className="px-3 py-3">
                  <EmptyState message="No presets yet." />
                </TableCell>
              </TableRow>
            ) : null}
          </TableBody>
        </Table>
      </div>
      <FieldError>{error}</FieldError>
      {dialog ? (
        <PresetDialog
          key={dialog.key}
          open
          onOpenChange={(open) => {
            if (!open) setDialog(null);
          }}
          editing={dialog.editing}
          onSave={(draft) => save(dialog.editing, draft)}
        />
      ) : null}
    </div>
  );
}

const ROOT_PARENT = "__root__";

function FolderRow({
  folder,
  rootFolders,
  onRename,
  onMove,
  onDelete,
}: {
  folder: Folder;
  rootFolders: Folder[];
  onRename: (name: string) => Promise<void>;
  onMove: (parentFolderId: string | null) => Promise<void>;
  onDelete: () => void;
}) {
  const [renaming, setRenaming] = useState(false);
  const [draftName, setDraftName] = useState(folder.name);
  const parentOptions = rootFolders.filter((entry) => entry.id !== folder.id);
  const rename = () => {
    void onRename(draftName.trim()).then(() => setRenaming(false));
  };

  return (
    <Item size="xs" role="listitem">
      <Icon name="Folder" className="size-3.5 shrink-0 text-muted-foreground" />
      {renaming ? (
        <>
          <Input
            autoFocus
            value={draftName}
            onChange={(event) => setDraftName(event.target.value)}
            onKeyDown={(event) => {
              if (isNonImeKey(event, "Enter") && draftName.trim() !== "") {
                event.preventDefault();
                rename();
              }
              if (isNonImeKey(event, "Escape")) setRenaming(false);
            }}
            className="h-7 w-44 text-xs"
          />
          <CompactButton
            size="sm"
            variant="outline"
            disabled={draftName.trim() === ""}
            onClick={rename}
          >
            Save
          </CompactButton>
          <CompactButton size="sm" variant="ghost" onClick={() => setRenaming(false)}>
            Cancel
          </CompactButton>
        </>
      ) : (
        <>
          <span className="flex-1 truncate text-sm" title={folder.name}>
            {folder.name}
          </span>
          <Select
            value={folder.parentFolderId ?? ROOT_PARENT}
            onValueChange={(value) => void onMove(value === ROOT_PARENT ? null : value)}
          >
            <SelectTrigger
              aria-label={`Parent of ${folder.name}`}
              className="h-7 w-40 text-xs text-muted-foreground"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                <SelectItem value={ROOT_PARENT}>Top level</SelectItem>
                {parentOptions.map((parent) => (
                  <SelectItem key={parent.id} value={parent.id}>
                    {parent.name}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
          <Button
            size="icon-xs"
            variant="ghost"
            className="text-muted-foreground max-md:pointer-coarse:size-11"
            aria-label={`Rename folder ${folder.name}`}
            onClick={() => {
              setDraftName(folder.name);
              setRenaming(true);
            }}
          >
            <Icon name="Edit" className="size-3.5" />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            className="text-muted-foreground hover:text-destructive max-md:pointer-coarse:size-11"
            aria-label={`Delete folder ${folder.name}`}
            onClick={onDelete}
          >
            <Icon name="scott-tasks/trash" className="size-3.5" />
          </Button>
        </>
      )}
    </Item>
  );
}

function FoldersSection() {
  const rpc = useTasksRpc();
  const folders = useFolders();
  const projects = useProjects();
  const { error, setError, run } = useActionError();
  const [confirmDelete, setConfirmDelete] = useState<Folder | null>(null);
  const folderList = useMemo(() => folders.data ?? [], [folders.data]);
  const rootFolders = useMemo(
    () => folderList.filter((folder) => folder.parentFolderId === null),
    [folderList],
  );

  const impactError = queryError(folders.error ?? projects.error);
  const impactReady =
    impactError === null &&
    folders.data !== undefined &&
    !folders.isLoading &&
    projects.data !== undefined &&
    !projects.isLoading;

  function describeDeleteImpact(folder: Folder): string {
    if (!impactReady) {
      return impactError !== null
        ? `Could not load the folder's contents: ${impactError}`
        : "Checking what the folder contains…";
    }
    const projectCount = (projects.data ?? []).filter(
      (project) => project.folderId === folder.id,
    ).length;
    const subfolderCount = folderList.filter((entry) => entry.parentFolderId === folder.id).length;
    const moved = [
      projectCount > 0 ? `${projectCount} project${projectCount > 1 ? "s" : ""}` : null,
      subfolderCount > 0 ? `${subfolderCount} subfolder${subfolderCount > 1 ? "s" : ""}` : null,
    ].filter((part) => part !== null);
    return moved.length === 0
      ? "The folder is empty."
      : `${moved.join(" and ")} move to the top level. No tasks are deleted.`;
  }

  return (
    <div className="flex flex-col gap-3">
      {folderList.length === 0 ? (
        <EmptyState message="No folders yet — create one from the New project dialog." />
      ) : (
        <ItemGroup variant="divided">
          {folderList.map((folder) => (
            <FolderRow
              key={folder.id}
              folder={folder}
              rootFolders={rootFolders}
              onRename={(name) =>
                run(() => rpc.call("renameFolder", { folderId: folder.id, name }))
              }
              onMove={(parentFolderId) =>
                run(() =>
                  rpc.call("moveFolder", {
                    folderId: folder.id,
                    parentFolderId,
                  }),
                )
              }
              onDelete={() => {
                setError(null);
                setConfirmDelete(folder);
              }}
            />
          ))}
        </ItemGroup>
      )}
      <FieldError>{error}</FieldError>
      <ConfirmDialog
        open={confirmDelete !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmDelete(null);
        }}
        heading={`Delete folder “${confirmDelete?.name ?? ""}”?`}
        description={confirmDelete ? describeDeleteImpact(confirmDelete) : ""}
        confirmLabel="Delete folder"
        confirmDisabled={!impactReady}
        onConfirm={() => {
          const target = confirmDelete;
          if (target) {
            void run(async () => {
              const result = await rpc.call("deleteFolder", {
                folderId: target.id,
              });
              if (!result.deleted) {
                void folders.refetch();
                void projects.refetch();
                throw new Error(`Folder “${target.name}” was already deleted.`);
              }
            });
          }
        }}
      />
    </div>
  );
}

export function ManagePanel() {
  return (
    <div className="flex h-full min-h-0 flex-col gap-4 overflow-y-auto p-4 pb-[calc(1rem+var(--plugin-page-bottom-inset,0px))]">
      <header className="flex flex-col gap-1">
        <h2 className="text-base font-semibold">Manage</h2>
        <p className="text-sm text-muted-foreground">Labels, agent presets, and folders.</p>
      </header>
      <Tabs defaultValue="labels">
        <TabsList>
          <TabsTrigger value="labels">Labels</TabsTrigger>
          <TabsTrigger value="presets">Presets</TabsTrigger>
          <TabsTrigger value="folders">Folders</TabsTrigger>
        </TabsList>
        <TabsContent value="labels" className="pt-3">
          <LabelsSection />
        </TabsContent>
        <TabsContent value="presets" className="pt-3">
          <PresetsSection />
        </TabsContent>
        <TabsContent value="folders" className="pt-3">
          <FoldersSection />
        </TabsContent>
      </Tabs>
    </div>
  );
}
