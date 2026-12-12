import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type RefObject,
} from "react";
import {
  TASK_PRIORITIES,
  type Label,
  type Project,
  type Task,
  type TaskPriority,
  type TaskStatus,
} from "../../shared/contract.js";
import { errorMessage } from "../../shared/errors.js";
import {
  AttachmentChip,
  settleStagedUploads,
  stageFiles,
  uploadStagedAttachments,
  useStagedAttachmentRetry,
  type StagedAttachment,
} from "../../components/staged-attachments.js";
import {
  DueDatePicker,
  LabelsPicker,
  PriorityPicker,
  StatusPicker,
} from "../../components/task-property-pickers.js";
import {
  clearNewTaskDraft,
  hasDraftContent,
  loadNewTaskDraft,
  storeNewTaskDraft,
  type NewTaskDraft,
} from "./new-task-draft.js";
import { UploadFailureRecovery } from "./upload-failure-recovery.js";
import { useLabels, useProjects, useTasksRpc } from "../../shell/data.js";
import { useTasksNavigation } from "../../shell/routes.js";
import { TasksEditor } from "../../editor/deferred-tasks-editor.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from "@bb-plugins/ui/dialog";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@bb-plugins/ui/select";
import { Button, CompactButton } from "@bb-plugins/ui/button";
import { Checkbox } from "@bb-plugins/ui/checkbox";
import { Field, FieldError, FieldLabel } from "@bb-plugins/ui/field";
import { Hint } from "../../components/hint.js";
import { Icon } from "@bb-plugins/ui/icon";
import { cn } from "@/lib/utils";
import { PriorityIcon, StatusIcon } from "../list/icons.js";
import { formatDueDate, PRIORITY_LABELS, STATUS_LABELS } from "../list/lib.js";
import { isNonImeKey } from "@bb-plugins/ui/lib/ime-keyboard";

const CHIP_TRIGGER = "h-7 w-auto gap-1 rounded-md px-2 text-xs font-normal text-muted-foreground";
const CHIP_BUTTON = cn(CHIP_TRIGGER, "border-input");

interface NewTaskDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string | null;
  defaultStatus?: TaskStatus;
}

function SelectedLabelsTriggerContent({ selectedLabels }: { selectedLabels: readonly Label[] }) {
  if (selectedLabels.length === 0) {
    return (
      <>
        <Icon name="Plus" className="size-3" />
        Labels
      </>
    );
  }
  return (
    <>
      <span className="flex items-center gap-1">
        {selectedLabels.slice(0, 3).map((label) => (
          <span
            key={label.id}
            aria-hidden
            className="size-2 rounded-full"
            style={{ backgroundColor: label.color }}
          />
        ))}
      </span>
      {selectedLabels.length === 1 ? selectedLabels[0]!.name : `${selectedLabels.length} labels`}
    </>
  );
}

interface NewTaskComposerProps {
  hidden: boolean;
  titleRef: RefObject<HTMLInputElement | null>;
  title: string;
  onTitleChange: (value: string) => void;
  description: string;
  onDescriptionChange: (value: string) => void;
  pendingFiles: readonly StagedAttachment[];
  submitting: boolean;
  hasOversized: boolean;
  onStageFiles: (files: File[]) => void;
  onRemoveFile: (id: number) => void;
  onRetryUpload: ComponentProps<typeof AttachmentChip>["onRetry"];
  onSubmit: () => void;
}

function NewTaskComposer({
  hidden,
  titleRef,
  title,
  onTitleChange,
  description,
  onDescriptionChange,
  pendingFiles,
  submitting,
  hasOversized,
  onStageFiles,
  onRemoveFile,
  onRetryUpload,
  onSubmit,
}: NewTaskComposerProps) {
  return (
    <div className={cn("flex min-h-0 flex-auto flex-col px-4 pt-2", hidden && "hidden")}>
      <input
        ref={titleRef}
        autoFocus
        value={title}
        onChange={(event) => onTitleChange(event.target.value)}
        onKeyDown={(event) => {
          if (isNonImeKey(event, "Enter")) {
            event.preventDefault();
            event.stopPropagation();
            onSubmit();
          }
        }}
        placeholder="Task title"
        aria-label="Task title"
        className="w-full bg-transparent text-base font-semibold text-foreground outline-none placeholder:text-muted-foreground"
      />
      <TasksEditor
        markdownDocument
        variant="comment"
        value={description}
        onChange={onDescriptionChange}
        placeholder="Description — rich text, round-trips as markdown for agents"
        ariaLabel="Description"
        className="mt-2 min-h-16 flex-auto overflow-y-auto"
        onAttachFiles={onStageFiles}
      />
      {!hidden && pendingFiles.length > 0 ? (
        <div className="mt-2 flex max-h-24 shrink-0 flex-wrap gap-2 overflow-y-auto">
          {pendingFiles.map((entry) => (
            <AttachmentChip
              key={entry.id}
              entry={entry}
              disabled={submitting}
              onRemove={() => onRemoveFile(entry.id)}
              onRetry={onRetryUpload}
            />
          ))}
        </div>
      ) : null}
      {hasOversized ? (
        <FieldError role="none" className="mt-2">
          Remove attachments over the 25 MB limit before creating the task.
        </FieldError>
      ) : null}
    </div>
  );
}

interface NewTaskAttributesRowProps {
  hidden: boolean;
  projectList: readonly Project[];
  effectiveProjectId: string | null;
  onProjectChange: (id: string) => void;
  status: TaskStatus;
  onStatusChange: (status: TaskStatus) => void;
  priority: TaskPriority;
  onPriorityChange: (priority: TaskPriority) => void;
  labels: readonly Label[] | undefined;
  selectedLabels: readonly Label[];
  labelIds: readonly string[];
  onLabelIdsChange: (labelIds: string[]) => void;
  onLabelCreated: () => void;
  onError: (message: string) => void;
  dueDate: string;
  onDueDateChange: (dueDate: string) => void;
}

function NewTaskAttributesRow({
  hidden,
  projectList,
  effectiveProjectId,
  onProjectChange,
  status,
  onStatusChange,
  priority,
  onPriorityChange,
  labels,
  selectedLabels,
  labelIds,
  onLabelIdsChange,
  onLabelCreated,
  onError,
  dueDate,
  onDueDateChange,
}: NewTaskAttributesRowProps) {
  return (
    <div className={cn("flex shrink-0 flex-wrap items-center gap-2 px-4 pt-3", hidden && "hidden")}>
      <Select value={effectiveProjectId ?? undefined} onValueChange={onProjectChange}>
        <SelectTrigger aria-label="Project" className={cn(CHIP_TRIGGER, "max-w-44")}>
          <SelectValue placeholder="Project" />
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            {projectList.map((entry) => (
              <SelectItem key={entry.id} value={entry.id}>
                <span className="flex min-w-0 items-center gap-2">
                  <span
                    aria-hidden
                    className="size-2.5 shrink-0 rounded-sm"
                    style={{ backgroundColor: entry.color }}
                  />
                  <span className="min-w-0 truncate" title={entry.name}>
                    {entry.name}
                  </span>
                </span>
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
      <StatusPicker
        value={status}
        onChange={onStatusChange}
        heading="Status"
        trigger={
          <Button variant="outline" size="sm" aria-label="Status" className={CHIP_BUTTON}>
            <StatusIcon status={status} />
            {STATUS_LABELS[status]}
          </Button>
        }
      />
      <PriorityPicker
        value={priority}
        onChange={onPriorityChange}
        heading="Priority"
        order={TASK_PRIORITIES}
        trigger={
          <Button variant="outline" size="sm" aria-label="Priority" className={CHIP_BUTTON}>
            <PriorityIcon priority={priority} />
            {PRIORITY_LABELS[priority]}
          </Button>
        }
      />
      <LabelsPicker
        projectId={effectiveProjectId}
        labels={labels}
        selectedIds={labelIds}
        onChange={onLabelIdsChange}
        onLabelCreated={onLabelCreated}
        onError={onError}
        trigger={
          <Button variant="outline" size="sm" className={CHIP_BUTTON}>
            <SelectedLabelsTriggerContent selectedLabels={selectedLabels} />
          </Button>
        }
      />
      <DueDatePicker
        value={dueDate === "" ? null : dueDate}
        onChange={(next) => onDueDateChange(next ?? "")}
        trigger={
          <Button variant="outline" size="sm" aria-label="Due date" className={CHIP_BUTTON}>
            <Icon name="Clock" className="size-3 shrink-0" />
            {dueDate ? formatDueDate(dueDate) : "Due date"}
          </Button>
        }
      />
    </div>
  );
}

interface NewTaskFooterProps {
  createdTask: Task | null;
  createMore: boolean;
  onCreateMoreChange: (value: boolean) => void;
  hasDraft: boolean;
  submitting: boolean;
  canSubmit: boolean;
  onDiscardDraft: () => void;
  onStageFiles: (files: File[]) => void;
  onSubmit: () => void;
  onFinish: (task: Task) => void;
}

function NewTaskFooter({
  createdTask,
  createMore,
  onCreateMoreChange,
  hasDraft,
  submitting,
  canSubmit,
  onDiscardDraft,
  onStageFiles,
  onSubmit,
  onFinish,
}: NewTaskFooterProps) {
  const createMoreId = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);

  if (createdTask) {
    return (
      <DialogFooter className="mt-4 shrink-0 flex-row items-center border-t border-border-hairline px-4 py-3 sm:justify-between">
        <span />
        <Button size="sm" onClick={() => onFinish(createdTask)}>
          Skip attachments and open task
        </Button>
      </DialogFooter>
    );
  }

  return (
    <DialogFooter className="mt-4 shrink-0 flex-row items-center border-t border-border-hairline px-4 py-3 sm:justify-between">
      <Field orientation="horizontal" className="w-auto gap-2">
        <Checkbox
          id={createMoreId}
          checked={createMore}
          onCheckedChange={(checked) => onCreateMoreChange(checked === true)}
        />
        <FieldLabel htmlFor={createMoreId}>Create more</FieldLabel>
      </Field>
      <div className="flex items-center gap-2">
        {hasDraft ? (
          <Button
            variant="ghost"
            size="sm"
            disabled={submitting}
            className="text-muted-foreground"
            onClick={onDiscardDraft}
          >
            Discard draft
          </Button>
        ) : null}
        <Hint label="Attach files">
          <CompactButton
            variant="ghost"
            tone="muted"
            size="icon-sm"
            aria-label="Attach files"
            disabled={submitting}
            onClick={() => fileInputRef.current?.click()}
          >
            <Icon name="Paperclip" className="size-4" />
          </CompactButton>
        </Hint>
        <input
          ref={fileInputRef}
          type="file"
          multiple
          aria-hidden
          tabIndex={-1}
          className="hidden"
          onChange={(event) => {
            onStageFiles([...(event.target.files ?? [])]);
            event.target.value = "";
          }}
        />
        <Button size="sm" disabled={!canSubmit} onClick={onSubmit}>
          Create task
        </Button>
      </div>
    </DialogFooter>
  );
}

function useNewTaskDraftForm(
  open: boolean,
  projectId: string | null,
  defaultStatus: TaskStatus | undefined,
  createdTask: Task | null,
  onOpenReset: () => void,
) {
  const [selectedProjectId, setSelectedProjectId] = useState(projectId);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [status, setStatus] = useState<TaskStatus>(defaultStatus ?? "todo");
  const [priority, setPriority] = useState<TaskPriority>("none");
  const [labelIds, setLabelIds] = useState<string[]>([]);
  const [dueDate, setDueDate] = useState("");
  // False until the fields hold the restored draft, so the first render after opening
  // doesn't save blank fields over it.
  const [draftRestored, setDraftRestored] = useState(false);

  const resetFields = (draft: NewTaskDraft | null) => {
    setSelectedProjectId(draft?.projectId ?? projectId);
    setTitle(draft?.title ?? "");
    setDescription(draft?.description ?? "");
    setStatus(draft?.status ?? defaultStatus ?? "todo");
    setPriority(draft?.priority ?? "none");
    setLabelIds(draft?.labelIds ?? []);
    setDueDate(draft?.dueDate ?? "");
  };

  useEffect(() => {
    setDraftRestored(open);
    if (!open) return;
    resetFields(loadNewTaskDraft());
    onOpenReset();
    // oxlint-disable-next-line react/exhaustive-deps
  }, [open]);

  // A dismissal (outside click, Escape, reload) keeps what was typed.
  useEffect(() => {
    if (!open || !draftRestored || createdTask !== null) return;
    storeNewTaskDraft({
      projectId: selectedProjectId,
      title,
      description,
      status,
      priority,
      labelIds,
      dueDate,
    });
  }, [
    open,
    draftRestored,
    createdTask,
    selectedProjectId,
    title,
    description,
    status,
    priority,
    labelIds,
    dueDate,
  ]);

  const clearForNextTask = () => {
    setTitle("");
    setDescription("");
    setLabelIds([]);
    setDueDate("");
  };

  return {
    selectedProjectId,
    setSelectedProjectId,
    title,
    setTitle,
    description,
    setDescription,
    status,
    setStatus,
    priority,
    setPriority,
    labelIds,
    setLabelIds,
    dueDate,
    setDueDate,
    resetFields,
    clearForNextTask,
  };
}

function useNewTaskProjectData(
  selectedProjectId: string | null,
  projectId: string | null,
  labelIds: readonly string[],
) {
  const projects = useProjects();
  const allLabels = useLabels();
  const projectList = projects.data ?? [];
  const effectiveProjectId = selectedProjectId ?? projectId ?? projectList[0]?.id ?? null;
  const project = projectList.find((entry) => entry.id === effectiveProjectId) ?? null;
  const projectLabels = useMemo(
    () => allLabels.data?.filter((label) => label.projectId === effectiveProjectId),
    [allLabels.data, effectiveProjectId],
  );
  const selectedLabels = useMemo(
    () => (projectLabels ?? []).filter((label) => labelIds.includes(label.id)),
    [projectLabels, labelIds],
  );
  return {
    projectList,
    effectiveProjectId,
    project,
    projectLabels,
    selectedLabels,
    refetchLabels: () => void allLabels.refetch(),
  };
}

export function NewTaskDialog({
  open,
  onOpenChange,
  projectId,
  defaultStatus,
}: NewTaskDialogProps) {
  const rpc = useTasksRpc();
  const navigation = useTasksNavigation();
  const [createMore, setCreateMore] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingFiles, setPendingFiles] = useState<StagedAttachment[]>([]);
  const [createdTask, setCreatedTask] = useState<Task | null>(null);
  const titleRef = useRef<HTMLInputElement>(null);

  const form = useNewTaskDraftForm(open, projectId, defaultStatus, createdTask, () => {
    setPendingFiles([]);
    setCreatedTask(null);
    setError(null);
  });

  const finish = (task: Task) => {
    onOpenChange(false);
    navigation.go({ kind: "task", taskKey: task.key });
  };

  useEffect(() => {
    if (createdTask && pendingFiles.length === 0) finish(createdTask);
    // oxlint-disable-next-line react/exhaustive-deps
  }, [createdTask, pendingFiles.length]);

  const { projectList, effectiveProjectId, project, projectLabels, selectedLabels, refetchLabels } =
    useNewTaskProjectData(form.selectedProjectId, projectId, form.labelIds);
  const retryUpload = useStagedAttachmentRetry(setPendingFiles);
  const hasOversized = pendingFiles.some((entry) => entry.status === "oversized");
  const canSubmit =
    effectiveProjectId !== null &&
    form.title.trim().length > 0 &&
    !submitting &&
    !hasOversized &&
    createdTask === null;

  const stageMore = (files: File[]) => {
    if (files.length === 0 || submitting || createdTask !== null) return;
    setPendingFiles((current) => [...current, ...stageFiles(files)]);
  };

  const removeFile = (id: number) => {
    if (submitting) return;
    setPendingFiles((files) => files.filter((entry) => entry.id !== id));
  };

  const discardDraft = () => {
    clearNewTaskDraft();
    form.resetFields(null);
    setPendingFiles([]);
    titleRef.current?.focus();
  };

  const submit = async () => {
    if (!canSubmit || effectiveProjectId === null) return;
    setSubmitting(true);
    setError(null);
    try {
      const result = await rpc.call("createTask", {
        projectId: effectiveProjectId,
        title: form.title.trim(),
        description: form.description,
        status: form.status,
        priority: form.priority,
        dueDate: form.dueDate === "" ? null : form.dueDate,
        parentTaskId: null,
        labelIds: form.labelIds,
      });
      if (!result.ok) {
        setError(result.error.message);
        return;
      }
      clearNewTaskDraft();
      const staged = pendingFiles.filter((entry) => entry.status === "staged");
      const failed = await uploadStagedAttachments(staged, {
        kind: "task",
        taskId: result.task.id,
      });
      if (failed.length > 0) {
        setPendingFiles((files) => settleStagedUploads(files, staged, failed));
        setCreatedTask(result.task);
        return;
      }
      if (createMore) {
        form.clearForNextTask();
        setPendingFiles([]);
        titleRef.current?.focus();
      } else {
        finish(result.task);
      }
    } catch (submitError) {
      setError(errorMessage(submitError));
    } finally {
      setSubmitting(false);
    }
  };

  const requestClose = (next: boolean) => {
    if (!next && createdTask !== null && pendingFiles.length > 0) return;
    onOpenChange(next);
  };

  const handleKeyDown = (event: React.KeyboardEvent) => {
    if (isNonImeKey(event, "Enter") && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void submit();
    }
  };

  const handlePaste = (event: React.ClipboardEvent) => {
    if (event.defaultPrevented || submitting || createdTask !== null) return;
    const files = [...(event.clipboardData?.files ?? [])];
    if (files.length === 0) return;
    event.preventDefault();
    stageMore(files);
  };

  return (
    <Dialog open={open} onOpenChange={requestClose}>
      <DialogContent
        className="flex max-h-[85dvh] min-h-0 max-w-xl flex-col gap-0 p-0"
        onKeyDown={handleKeyDown}
        onPaste={handlePaste}
      >
        <DialogTitle className="flex items-center gap-2 px-4 pt-4 text-xs font-normal text-muted-foreground">
          {project ? (
            <span
              aria-hidden
              className="size-3 shrink-0 rounded-sm"
              style={{ backgroundColor: project.color }}
            />
          ) : null}
          New task
          {project ? ` · ${project.name}` : ""}
        </DialogTitle>
        <DialogDescription className="sr-only">
          Create a task with a title, description, attributes, and attachments.
        </DialogDescription>
        {createdTask ? (
          <UploadFailureRecovery
            task={createdTask}
            pendingFiles={pendingFiles}
            onRemoveFile={removeFile}
            onRetryUpload={retryUpload}
          />
        ) : null}
        <NewTaskComposer
          hidden={createdTask !== null}
          titleRef={titleRef}
          title={form.title}
          onTitleChange={form.setTitle}
          description={form.description}
          onDescriptionChange={form.setDescription}
          pendingFiles={pendingFiles}
          submitting={submitting}
          hasOversized={hasOversized}
          onStageFiles={stageMore}
          onRemoveFile={removeFile}
          onRetryUpload={retryUpload}
          onSubmit={() => void submit()}
        />
        <NewTaskAttributesRow
          hidden={createdTask !== null}
          projectList={projectList}
          effectiveProjectId={effectiveProjectId}
          onProjectChange={(id) => {
            form.setSelectedProjectId(id);
            form.setLabelIds([]);
          }}
          status={form.status}
          onStatusChange={form.setStatus}
          priority={form.priority}
          onPriorityChange={form.setPriority}
          labels={projectLabels}
          selectedLabels={selectedLabels}
          labelIds={form.labelIds}
          onLabelIdsChange={form.setLabelIds}
          onLabelCreated={refetchLabels}
          onError={setError}
          dueDate={form.dueDate}
          onDueDateChange={form.setDueDate}
        />
        <FieldError className="mx-4 mt-2">{error}</FieldError>
        <NewTaskFooter
          createdTask={createdTask}
          createMore={createMore}
          onCreateMoreChange={setCreateMore}
          hasDraft={hasDraftContent({ title: form.title, description: form.description })}
          submitting={submitting}
          canSubmit={canSubmit}
          onDiscardDraft={discardDraft}
          onStageFiles={stageMore}
          onSubmit={() => void submit()}
          onFinish={finish}
        />
      </DialogContent>
    </Dialog>
  );
}
