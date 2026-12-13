import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { eq } from "@tanstack/react-db";
import type { Task, TaskThread } from "../../shared/contract.js";
import { errorMessage } from "../../shared/errors.js";
import type { DelegationRpcContract } from "../../delegate/contract.js";
import { useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import {
  writeServerTask,
  editTask,
  taskThreadsCollection,
  tasksCollection,
} from "../../shell/collections.js";
import {
  tasksLoadError,
  useLabels,
  useMentionItems,
  usePresets,
  useProjects,
  useTasksLiveQuery,
  useTasksRpc,
} from "../../shell/data.js";
import { attachmentsQuery, tasksKeys } from "../../shell/query.js";
import { useTasksNavigation } from "../../shell/routes.js";
import { TasksEditor } from "../../editor/deferred-tasks-editor.js";
import { TaskActivity, TaskCommentComposer } from "../activity/task-activity.js";
import { AttachmentsGrid, uploadAttachment } from "./attachments.js";
import { createDescriptionSaver, type DescriptionSaver } from "./description-save.js";
import { StatusIcon } from "./meta.js";
import { STATUS_LABELS } from "../list/lib.js";
import { sortTasks } from "../../shared/sort.js";
import { PropertiesRail, type TaskPropertyUpdate } from "./rail.js";
import { usePanelHeightVar } from "./panel-height.js";
import { ThreadsSection } from "./threads.js";
import { showTaskError } from "./toast.js";
import { DelayedLoading } from "@bb-plugins/ui/delayed-loading";
import { Button, CompactButton } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { Item, ItemGroup } from "@bb-plugins/ui/item";
import { Hint } from "../../components/hint.js";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { isNonImeKey } from "@bb-plugins/ui/lib/ime-keyboard";

interface DetailViewProps {
  taskKey: string;
}

const DESCRIPTION_SAVE_DELAY_MS = 800;
function SubTaskDonut({ subtasks, onClick }: { subtasks: Task[]; onClick: () => void }) {
  if (subtasks.length === 0) return null;
  const done = subtasks.filter((subtask) => subtask.status === "done").length;
  const degrees = (done / subtasks.length) * 360;
  return (
    <Hint label="Sub-tasks completed">
      <Button
        variant="outline"
        size="sm"
        onClick={onClick}
        className="h-6 gap-1 rounded-full px-2 font-normal tabular-nums text-muted-foreground"
      >
        <span
          aria-hidden
          className="inline-block size-3 rounded-full"
          style={{
            background: `conic-gradient(var(--primary) ${degrees}deg, var(--muted) 0)`,
          }}
        />
        {done}/{subtasks.length} sub-tasks
      </Button>
    </Hint>
  );
}

function EditableTitle({ task, onSave }: { task: Task; onSave: (title: string) => void }) {
  return (
    <h1
      key={`${task.id}:${task.title}`}
      contentEditable
      suppressContentEditableWarning
      role="textbox"
      aria-label="Task title"
      title={task.title}
      // One line at rest, like every title; the whole title while it is being edited.
      className="min-w-0 truncate text-[1.75rem] font-semibold leading-tight tracking-tight outline-none focus:overflow-visible focus:whitespace-normal focus:text-clip focus-visible:underline focus-visible:decoration-ring focus-visible:underline-offset-4 @[45rem]:text-[2.125rem]"
      onKeyDown={(event) => {
        if (isNonImeKey(event, "Enter")) {
          event.preventDefault();
          event.currentTarget.blur();
        }
      }}
      onBlur={(event) => {
        const next = event.currentTarget.textContent?.trim() ?? "";
        if (!next) {
          event.currentTarget.textContent = task.title;
          return;
        }
        if (next !== task.title) onSave(next);
      }}
    >
      {task.title}
    </h1>
  );
}

function SubTasksSection({
  ref,
  task,
  subtasks,
  onCreate,
}: {
  ref: React.Ref<HTMLElement>;
  task: Task;
  subtasks: Task[];
  onCreate: (title: string) => Promise<boolean>;
}) {
  const navigation = useTasksNavigation();
  const [adding, setAdding] = useState(false);
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    const trimmed = title.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    const created = await onCreate(trimmed);
    setBusy(false);
    if (created) setTitle("");
  };

  return (
    <section ref={ref} className="mt-5">
      <ItemGroup variant="flush" role="none">
        {subtasks.map((subtask) => (
          <Item key={subtask.id} asChild size="row">
            <button
              type="button"
              title={STATUS_LABELS[subtask.status]}
              onClick={() => navigation.go({ kind: "task", taskKey: subtask.key })}
            >
              <StatusIcon status={subtask.status} />
              <span className="shrink-0 text-xs text-muted-foreground">{subtask.key}</span>
              <span className="min-w-0 truncate" title={subtask.title}>
                {subtask.title}
              </span>
            </button>
          </Item>
        ))}
        {adding ? (
          <Item size="row">
            <StatusIcon status="todo" className="opacity-60" />
            <input
              autoFocus
              value={title}
              placeholder={`Sub-task of ${task.key}…`}
              className="h-full min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
              onChange={(event) => setTitle(event.target.value)}
              onKeyDown={(event) => {
                if (isNonImeKey(event, "Enter")) void submit();
                if (isNonImeKey(event, "Escape")) {
                  setAdding(false);
                  setTitle("");
                }
              }}
              onBlur={() => {
                if (!title.trim()) setAdding(false);
              }}
            />
          </Item>
        ) : null}
      </ItemGroup>
      <CompactButton
        variant="ghost"
        size="sm"
        className="gap-1 text-muted-foreground max-md:pointer-coarse:h-11"
        onClick={() => setAdding(true)}
      >
        <Icon name="Plus" className="size-3" />
        Add sub-task
      </CompactButton>
    </section>
  );
}

function DetailSkeleton() {
  return (
    <DelayedLoading>
      <div className="mx-auto w-full max-w-3xl px-8 py-12">
        <Skeleton className="mb-4 h-7 w-2/3" />
        <Skeleton className="mb-2 h-4 w-full" />
        <Skeleton className="mb-2 h-4 w-5/6" />
        <Skeleton className="h-4 w-1/2" />
      </div>
    </DelayedLoading>
  );
}

type TasksRpc = ReturnType<typeof useTasksRpc>;

/** The description as typed: saved on a debounce, and flushed when the page leaves the task. */
function useDescriptionSaver(task: Task, rpc: TasksRpc) {
  const rpcRef = useRef(rpc);
  useLayoutEffect(() => {
    rpcRef.current = rpc;
  });
  const saverRef = useRef<DescriptionSaver | null>(null);
  saverRef.current ??= createDescriptionSaver({
    save: async (taskId, markdown) => {
      const result = await rpcRef.current.call("updateTask", {
        taskId,
        description: markdown,
      });
      return result.ok ? { ok: true } : { ok: false, errorMessage: result.error.message };
    },
    onError: (message) => showTaskError(message),
    delayMs: DESCRIPTION_SAVE_DELAY_MS,
  });
  useEffect(() => {
    return () => saverRef.current?.flush(task.id);
  }, [task.id]);
  return {
    onChange: (markdown: string) => saverRef.current?.onChange(task.id, markdown),
    flush: () => saverRef.current?.flush(task.id),
  };
}

// Keep each keystroke local to the editor. The page owns the saver so it can flush before a move.
function DescriptionEditor({
  task,
  onChange,
  onUploadImage,
}: {
  task: Task;
  onChange: (markdown: string) => void;
  onUploadImage: ReturnType<typeof useTaskAttachments>["uploadFromEditor"];
}) {
  const [draft, setDraft] = useState<{ taskId: string; markdown: string }>();
  const mentionItems = useMentionItems();
  const navigate = useBbNavigate();
  return (
    <TasksEditor
      value={draft?.taskId === task.id ? draft.markdown : task.description}
      onChange={(markdown) => {
        setDraft({ taskId: task.id, markdown });
        onChange(markdown);
      }}
      variant="doc"
      className="min-h-20 @[45rem]:[--tasks-editor-font-size:15px]"
      placeholder="Add a description…"
      ariaLabel="Description"
      onUploadImage={onUploadImage}
      mentionItems={mentionItems}
      onOpenThread={(threadId) => navigate.toThread(threadId)}
    />
  );
}

const NO_SUBTASKS: Task[] = [];
const NO_THREADS: TaskThread[] = [];

/** The task's parent, its sub-tasks in manual order, its project's labels, and its threads. */
function useTaskRelations(task: Task) {
  const { parentTaskId } = task;
  const parent = useTasksLiveQuery(["task-by-id", parentTaskId], (q) =>
    parentTaskId === null
      ? undefined
      : q
          .from({ parent: tasksCollection })
          .where(({ parent }) => eq(parent.id, parentTaskId))
          .findOne(),
  );
  const subtaskRows = useTasksLiveQuery(["subtasks", task.id], (q) =>
    q.from({ subtask: tasksCollection }).where(({ subtask }) => eq(subtask.parentTaskId, task.id)),
  );
  const subtasks = useMemo(
    () => (subtaskRows.data ? sortTasks(subtaskRows.data, "manual") : NO_SUBTASKS),
    [subtaskRows.data],
  );
  const allLabels = useLabels();
  const labels = useMemo(
    () => allLabels.data?.filter((label) => label.projectId === task.projectId),
    [allLabels.data, task.projectId],
  );
  const threads = useTasksLiveQuery(["task-threads", task.id], (q) =>
    q.from({ link: taskThreadsCollection }).where(({ link }) => eq(link.taskId, task.id)),
  );
  return {
    parentTask: parent.data ?? null,
    subtasks,
    labels,
    threads: threads.data ?? NO_THREADS,
  };
}

/** The task's attachments, and uploads to it from the editor or the file picker. */
function useTaskAttachments(taskId: string) {
  const queryClient = useQueryClient();
  const attachments = useQuery(attachmentsQuery(taskId));
  const refresh = () => queryClient.invalidateQueries({ queryKey: tasksKeys.attachments(taskId) });
  return {
    data: attachments.data ?? [],
    refresh,
    uploadFromEditor: async (file: File) => {
      const result = await uploadAttachment(file, { kind: "task", taskId });
      void refresh();
      return result;
    },
    uploadFiles: async (files: FileList | null) => {
      for (const file of files ?? []) {
        try {
          await uploadAttachment(file, { kind: "task", taskId });
        } catch (error) {
          showTaskError(errorMessage(error));
        }
      }
      void refresh();
    },
  };
}

/** Writes that move the task or add a sub-task; a failure shows the task error toast. */
function useTaskWrites(task: Task, flushDescription: () => void) {
  const rpc = useTasksRpc();
  const navigation = useTasksNavigation();
  // A move gives the task a new key, so the page follows it there.
  const moveToProject = async (projectId: string) => {
    flushDescription();
    try {
      const result = await rpc.call("moveTaskToProject", { taskId: task.id, projectId });
      if (!result.ok) {
        showTaskError(result.error.message);
        return;
      }
      await writeServerTask(result.task);
      navigation.go({ kind: "task", taskKey: result.task.key }, { replace: true });
    } catch (error) {
      showTaskError(errorMessage(error));
    }
  };
  const createSubtask = async (title: string): Promise<boolean> => {
    try {
      const result = await rpc.call("createTask", {
        projectId: task.projectId,
        title,
        parentTaskId: task.id,
        status: "todo",
      });
      if (!result.ok) {
        showTaskError(result.error.message);
        return false;
      }
      await writeServerTask(result.task);
      return true;
    } catch (error) {
      showTaskError(errorMessage(error));
      return false;
    }
  };
  return { moveToProject, createSubtask };
}

function TaskDetail({ task }: { task: Task }) {
  const rpc = useTasksRpc();
  const queryClient = useQueryClient();
  const delegationRpc = useRpc<DelegationRpcContract>();
  const navigation = useTasksNavigation();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const subtasksRef = useRef<HTMLElement>(null);
  const pageRef = useRef<HTMLDivElement>(null);
  usePanelHeightVar(pageRef);

  const saver = useDescriptionSaver(task, rpc);
  const projects = useProjects();
  const project = projects.data?.find((entry) => entry.id === task.projectId);
  const { parentTask, subtasks, labels, threads } = useTaskRelations(task);
  const attachments = useTaskAttachments(task.id);
  const { moveToProject, createSubtask } = useTaskWrites(task, saver.flush);
  const presets = usePresets();

  // Title and property edits draw on the click, the same way the list's do,
  // and roll back with a toast when the write fails.
  const updateTask = (input: TaskPropertyUpdate & { title?: string }) => {
    editTask(task.id, input).catch((error: unknown) => showTaskError(errorMessage(error)));
  };

  return (
    <div ref={pageRef} className="@container flex min-h-full flex-col bg-background">
      {/* The article grows to the page's height (a percentage height would not resolve under a
          min-height), so its 1fr row takes the slack and the composer row ends at the bottom. */}
      <article className="grid flex-1 grid-cols-[minmax(0,1fr)] grid-rows-[auto_auto_1fr_auto] @[45rem]:grid-cols-[minmax(0,1fr)_16rem] @[45rem]:grid-rows-[auto_1fr_auto] @[70rem]:grid-cols-[minmax(0,1fr)_18rem]">
        <div className="mx-auto w-full min-w-0 max-w-[49rem] px-4 pb-4 pt-5 @[45rem]:col-start-1 @[45rem]:row-start-1 @[45rem]:px-8 @[45rem]:pb-7 @[45rem]:pt-12 @[70rem]:px-10">
          {parentTask || subtasks.length ? (
            <div className="mb-4 flex flex-wrap items-center gap-2">
              {parentTask ? (
                <Button
                  variant="outline"
                  size="sm"
                  className="h-6 max-w-full gap-1 rounded-full px-2 font-normal text-muted-foreground"
                  onClick={() => navigation.go({ kind: "task", taskKey: parentTask.key })}
                >
                  Sub-task of
                  <StatusIcon status={parentTask.status} className="size-3" />
                  <span className="font-medium text-foreground">{parentTask.key}</span>
                  <span className="min-w-0 truncate" title={parentTask.title}>
                    {parentTask.title}
                  </span>
                </Button>
              ) : null}
              <SubTaskDonut
                subtasks={subtasks}
                onClick={() =>
                  subtasksRef.current?.scrollIntoView({
                    behavior: "smooth",
                    block: "center",
                  })
                }
              />
            </div>
          ) : null}

          <EditableTitle task={task} onSave={(title) => updateTask({ title })} />
        </div>
        <PropertiesRail
          key={task.id}
          task={task}
          project={project}
          projects={projects.data}
          labels={labels}
          threads={threads}
          presets={presets.data}
          onUpdate={updateTask}
          onMoveToProject={(projectId) => void moveToProject(projectId)}
          onError={showTaskError}
          className="mx-auto w-full max-w-[55rem] px-4 pb-4 @[45rem]:col-start-2 @[45rem]:row-span-3 @[45rem]:row-start-1 @[45rem]:max-w-none @[45rem]:p-0"
        >
          {threads.length > 0 ? (
            <div className="w-full @[45rem]:mt-4">
              <ThreadsSection
                threads={threads}
                onDetach={async (thread) => {
                  await delegationRpc.call("taskThreadsDetach", {
                    taskId: task.id,
                    threadId: thread.threadId,
                  });
                  await queryClient.invalidateQueries({ queryKey: ["taskThreads"] });
                }}
                onError={showTaskError}
              />
            </div>
          ) : null}
        </PropertiesRail>
        <div className="mx-auto w-full min-w-0 max-w-[49rem] px-4 pb-6 @[45rem]:col-start-1 @[45rem]:row-start-2 @[45rem]:px-8 @[70rem]:px-10">
          <DescriptionEditor
            task={task}
            onChange={saver.onChange}
            onUploadImage={attachments.uploadFromEditor}
          />

          <SubTasksSection
            ref={subtasksRef}
            task={task}
            subtasks={subtasks}
            onCreate={createSubtask}
          />

          {/* Files sit below the sub-tasks, so only the activity feed is under the grid that
              grows when they load. */}
          <div className="mb-1 mt-3 flex items-center gap-1">
            <Hint label="Attach file">
              <Button
                variant="ghost"
                size="icon"
                aria-label="Attach file"
                className="size-7 text-muted-foreground max-md:pointer-coarse:size-11"
                onClick={() => fileInputRef.current?.click()}
              >
                <Icon name="Paperclip" className="size-4" />
              </Button>
            </Hint>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={(event) => {
                void attachments.uploadFiles(event.target.files);
                event.target.value = "";
              }}
            />
          </div>

          <AttachmentsGrid
            attachments={attachments.data}
            onRemove={async (attachment) => {
              const result = await rpc.call("deleteAttachment", {
                attachmentId: attachment.id,
                removeDescriptionReferences: true,
              });
              if (!result.ok) throw new Error(result.error.message);
              void attachments.refresh();
            }}
            onError={showTaskError}
          />

          <div className="mt-1">
            <TaskActivity taskId={task.id} />
          </div>
        </div>
        {/* The composer is the article's last row, pinned to the bottom of the page, so nothing
            above it (activity, attachments, sub-tasks, the rail on a phone) moves it as it loads.
            It takes the page's bottom inset as its own padding, so its background covers it. */}
        <div
          data-comment-composer
          className="sticky bottom-0 z-10 mx-auto w-full min-w-0 max-w-[49rem] bg-background px-4 pb-[calc(0.75rem+var(--plugin-page-bottom-inset,0px))] pt-2 @[45rem]:col-start-1 @[45rem]:row-start-3 @[45rem]:px-8 @[45rem]:pb-[calc(1.5rem+var(--plugin-page-bottom-inset,0px))] @[70rem]:px-10"
        >
          <TaskCommentComposer taskId={task.id} />
        </div>
      </article>
    </div>
  );
}

export function DetailView({ taskKey }: DetailViewProps) {
  // Task keys are an upper-case project prefix and a number.
  const key = taskKey.trim().toUpperCase();
  const query = useTasksLiveQuery(["task-by-key", key], (q) =>
    q
      .from({ task: tasksCollection })
      .where(({ task }) => eq(task.key, key))
      .findOne(),
  );

  if (!query.isReady) {
    return query.isError ? (
      <div className="flex h-full items-center justify-center p-6 text-sm text-destructive">
        {tasksLoadError()}
      </div>
    ) : (
      <DetailSkeleton />
    );
  }
  if (query.data === undefined) return <MovedTaskRedirect taskKey={key} />;
  return <TaskDetail task={query.data} />;
}

/**
 * The local collection only knows live keys. A key a task had before it moved projects still
 * resolves on the server, so ask it once and follow the task to its current key.
 */
function MovedTaskRedirect({ taskKey }: { taskKey: string }) {
  const rpc = useTasksRpc();
  const navigation = useTasksNavigation();
  const lookup = useQuery({
    queryKey: ["tasks", "task-key-alias", taskKey],
    queryFn: async () => (await rpc.call("getTaskByKey", { taskKey })).task,
    staleTime: Infinity,
  });
  const currentKey = lookup.data?.key;
  useEffect(() => {
    if (currentKey !== undefined && currentKey !== taskKey) {
      navigation.go({ kind: "task", taskKey: currentKey }, { replace: true });
    }
  }, [currentKey, taskKey, navigation]);

  if (lookup.isPending || (currentKey !== undefined && currentKey !== taskKey)) {
    return <DetailSkeleton />;
  }
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-sm text-muted-foreground">
      <Icon name="FileQuestion" className="size-5" />
      Task {taskKey} was not found.
    </div>
  );
}
