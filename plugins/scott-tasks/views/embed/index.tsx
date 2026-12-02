import { inArray } from "@tanstack/react-db";
import type {
  ExperimentalThreadActionTabProps,
  PluginMessageDirectiveProps,
} from "@get-bb/plugin-sdk";
import { experimental_useAppPanel, useBbNavigate } from "@get-bb/plugin-sdk/app";
import { cn } from "@/lib/utils";
import { Button } from "@bb-plugins/ui/button";
import { EmptyState } from "@bb-plugins/ui/empty-state";
import { Icon } from "@bb-plugins/ui/icon";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import type { Task } from "../../shared/contract.js";
import { tasksCollection } from "../../shell/collections.js";
import { TasksDataRoot } from "../../shell/data-root.js";
import { useTasksLiveQuery } from "../../shell/data.js";
import { PANEL_PATH, tasksRouteToSubPath } from "../../shell/routes.js";
import { DetailView } from "../detail/index.js";
import { CurrentThreadIdContext } from "../detail/threads.js";
import { PRIORITY_LABELS, STATUS_LABELS } from "../list/lib.js";
import { PriorityIcon, StatusIcon } from "../list/icons.js";

const TASK_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9]{0,9}-\d+$/;

type TaskEmbedState =
  | { kind: "loading" }
  | { kind: "found"; task: Task }
  | { kind: "not_found" }
  | { kind: "error" };

/** The card's task, live: realtime patches and edits elsewhere redraw it. */
function useTaskEmbed(taskKey: string): {
  state: TaskEmbedState;
  retry: () => void;
} {
  const key = taskKey.toUpperCase();
  // `inArray` rather than `eq`: a card reads its own task, not a task page's parent and
  // sub-tasks with their descriptions.
  const query = useTasksLiveQuery(["task-embed", key], (q) =>
    key === ""
      ? undefined
      : q
          .from({ task: tasksCollection })
          .where(({ task }) => inArray(task.key, [key]))
          .findOne(),
  );
  const state: TaskEmbedState = query.isError
    ? { kind: "error" }
    : !query.isReady
      ? { kind: "loading" }
      : query.data === undefined
        ? { kind: "not_found" }
        : { kind: "found", task: query.data };
  return { state, retry: query.retry };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function taskDetailSubPath(taskKey: string): string {
  return tasksRouteToSubPath({ kind: "task", taskKey });
}

function OpenInTasksButton({ label, subPath }: { label: string; subPath?: string }) {
  const navigate = useBbNavigate();
  return (
    <Button
      className="relative z-10 shrink-0 max-md:pointer-coarse:after:absolute max-md:pointer-coarse:after:-inset-1.5"
      size="icon-sm"
      variant="ghost"
      aria-label={label}
      onClick={() => navigate.toPluginPanel(PANEL_PATH, subPath === undefined ? {} : { subPath })}
    >
      <Icon name="ArrowUpRight" className="size-4" />
    </Button>
  );
}

function CardShell({
  dashed = false,
  interactive = false,
  children,
}: {
  dashed?: boolean;
  /** Highlight on hover; only a card whose button covers it should. */
  interactive?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div
      className={
        dashed
          ? "my-3 flex h-11 items-center gap-1 rounded-lg border border-dashed border-border bg-surface-recessed-solid px-2"
          : cn(
              "relative my-3 flex h-11 items-center gap-1 rounded-lg border border-border bg-card px-2 shadow-sm",
              interactive && "select-none transition-colors hover:bg-state-hover",
            )
      }
    >
      {children}
    </div>
  );
}

function embedAriaLabel(task: Task): string {
  const parts = [`${task.key} — ${task.title}`, STATUS_LABELS[task.status].toLowerCase()];
  if (task.priority !== "none") {
    parts.push(`${PRIORITY_LABELS[task.priority].toLowerCase()} priority`);
  }
  return `${parts.join(", ")} — open in side panel`;
}

export function TaskDirectiveCard(props: PluginMessageDirectiveProps) {
  return (
    <TasksDataRoot>
      <TaskDirectiveCardContent {...props} />
    </TasksDataRoot>
  );
}

function TaskDirectiveCardContent({ attributes }: PluginMessageDirectiveProps) {
  const panel = experimental_useAppPanel();
  const navigate = useBbNavigate();
  const taskKey = attributes.key?.trim() ?? "";
  const fallbackTitle = attributes.title?.trim() || null;
  const validKey = TASK_KEY_PATTERN.test(taskKey);
  const { state, retry } = useTaskEmbed(validKey ? taskKey : "");

  if (!validKey) {
    return (
      <CardShell dashed>
        <div className="flex min-w-0 flex-1 items-center gap-2 px-1">
          <Icon
            name="AlertCircle"
            className="size-3.5 shrink-0 text-muted-foreground"
            aria-hidden
          />
          <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">
            {taskKey === ""
              ? "Task link has no key. Task keys look like ABC-12."
              : `“${taskKey}” isn't a task key. Task keys look like ABC-12.`}
          </span>
        </div>
      </CardShell>
    );
  }

  if (state.kind === "loading") {
    return (
      <CardShell>
        <div
          role="status"
          aria-label={`Loading task ${taskKey}`}
          className="flex min-w-0 flex-1 items-center gap-2 px-1"
        >
          <Skeleton className="size-3.5 shrink-0 rounded-full" />
          <span className="shrink-0 font-mono text-xs text-muted-foreground">{taskKey}</span>
          {fallbackTitle ? (
            <span className="min-w-0 flex-1 truncate text-sm font-medium text-muted-foreground">
              {fallbackTitle}
            </span>
          ) : (
            <Skeleton className="h-3 w-1/2" />
          )}
        </div>
      </CardShell>
    );
  }

  if (state.kind === "not_found") {
    return (
      <CardShell dashed>
        <div className="flex min-w-0 flex-1 items-center gap-2 px-1">
          <Icon
            name="FileQuestion"
            className="size-3.5 shrink-0 text-muted-foreground"
            aria-hidden
          />
          <span className="shrink-0 font-mono text-xs text-muted-foreground">{taskKey}</span>
          <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">
            {fallbackTitle
              ? `${fallbackTitle} · not found`
              : "Task not found — deleted, or its key changed"}
          </span>
        </div>
        <OpenInTasksButton label="Open Tasks" />
      </CardShell>
    );
  }

  if (state.kind === "error") {
    return (
      <CardShell dashed>
        <div className="flex min-w-0 flex-1 items-center gap-2 px-1">
          <Icon name="AlertCircle" className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="shrink-0 font-mono text-xs text-muted-foreground">{taskKey}</span>
          <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">
            Couldn't load this task
          </span>
        </div>
        <Button variant="ghost" size="sm" className="shrink-0" onClick={retry}>
          Retry
        </Button>
      </CardShell>
    );
  }

  const { task } = state;
  const openInSidePanel = () => {
    const opened = panel.openTab({
      tab: { id: "task", context: { kind: "thread" }, availability: "action" },
      title: task.key,
      params: { taskKey: task.key },
    });
    if (!opened) {
      navigate.toPluginPanel(PANEL_PATH, {
        subPath: taskDetailSubPath(task.key),
      });
    }
  };

  return (
    <CardShell interactive>
      <button
        type="button"
        className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-1 py-1 text-left after:absolute after:inset-0 after:rounded-lg focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-primary"
        aria-label={embedAriaLabel(task)}
        onClick={openInSidePanel}
      >
        <span aria-hidden>
          <StatusIcon status={task.status} />
        </span>
        <span aria-hidden className="shrink-0 font-mono text-xs text-muted-foreground">
          {task.key}
        </span>
        <span aria-hidden className="min-w-0 flex-1 truncate text-sm font-medium">
          {task.title}
        </span>
        {task.priority !== "none" ? (
          <span aria-hidden className="shrink-0">
            <PriorityIcon priority={task.priority} />
          </span>
        ) : null}
      </button>
      <OpenInTasksButton
        label={`Open ${task.key} in Tasks`}
        subPath={taskDetailSubPath(task.key)}
      />
    </CardShell>
  );
}

function TaskEmbedPanelContent({ params, threadId }: ExperimentalThreadActionTabProps) {
  const taskKey = isRecord(params) && typeof params.taskKey === "string" ? params.taskKey : null;
  if (taskKey === null || !TASK_KEY_PATTERN.test(taskKey.trim())) {
    return (
      <EmptyState className="m-3" message="Open a task card from a message to view it here." />
    );
  }
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border pb-2">
        <div className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">
          {taskKey.trim()}
        </div>
        <OpenInTasksButton
          label={`Open ${taskKey.trim()} in Tasks`}
          subPath={taskDetailSubPath(taskKey.trim())}
        />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <CurrentThreadIdContext.Provider value={threadId}>
          <DetailView taskKey={taskKey.trim()} />
        </CurrentThreadIdContext.Provider>
      </div>
    </div>
  );
}

export function TaskEmbedPanel(props: ExperimentalThreadActionTabProps) {
  return (
    <TasksDataRoot>
      <TaskEmbedPanelContent {...props} />
    </TasksDataRoot>
  );
}
