import { TASK_STATUSES, type Task, type TaskStatus } from "../../shared/contract.js";
import { errorMessage } from "../../shared/errors.js";
import {
  changedSinceIntent,
  pendingStatusEdits,
  settlePendingStatus,
  taskIntent,
  tasksCollection,
  type TaskIntent,
  writeTaskStatus,
} from "../../shell/collections.js";
import { useTasksUi } from "../../shell/ui-store.js";
import { Button } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@bb-plugins/ui/dropdown-menu";
import { StatusIcon } from "./icons.js";
import { STATUS_LABELS } from "./lib.js";

const BULK_STATUS_CONCURRENCY = 4;
/**
 * How long a bulk run waits, in all, on rows' own pending status edits; an RPC answers well
 * inside it. One deadline covers the run, so stuck edits on many rows cannot stack their waits.
 */
export const PENDING_STATUS_WAIT_MS = 10_000;

async function applyBulkTaskStatus(
  intent: TaskIntent,
  status: TaskStatus,
  deadline: Promise<unknown>,
  onError: (message: string) => void,
): Promise<void> {
  const task = intent.shown;
  try {
    // A pending edit shows the target. Skip the row once the server confirmed it. After a
    // refusal the server's status is unknown, so the write below sets it. An edit still
    // unanswered at the deadline may yet be refused, so the row is reported, not written over.
    if (task.status === status) {
      const outcome = await settlePendingStatus(intent, deadline);
      if (outcome === "pending") {
        onError(`${task.key}: Still saving; status not changed`);
        return;
      }
      if (outcome === "confirmed") return;
    }
    const latest = tasksCollection.get(task.id);
    // A change after the selection outranks the bulk intent: a later local edit, or a remote
    // write the collection applied before this row's turn. Remote writes wait while any edit
    // persists, so during a running bulk few arrive in time.
    if (latest && changedSinceIntent(intent, latest)) {
      onError(`${task.key}: Skipped because the task changed`);
      return;
    }
    await writeTaskStatus(task.id, status);
  } catch (error) {
    onError(`${task.key}: ${errorMessage(error)}`);
  }
}

export async function runBulkStatusUpdate(
  selectedTasks: readonly Task[],
  status: TaskStatus,
  onClearSelection: () => void,
  onError: (message: string) => void,
): Promise<void> {
  if (useTasksUi.getState().bulkStatusPending) return;
  // What the user saw when choosing the status, earlier pending edits included. A row with a
  // pending status edit stays queued even when it shows the target, in case the server refuses
  // that edit or confirms an earlier one away from the target.
  const queue = selectedTasks
    .map(taskIntent)
    .filter(
      (intent) =>
        intent.shown.status !== status ||
        intent.base.status !== status ||
        pendingStatusEdits(intent).length > 0,
    )
    .values();
  useTasksUi.setState({ bulkStatusPending: true });
  onClearSelection();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, PENDING_STATUS_WAIT_MS);
  });
  try {
    await Promise.all(
      Array.from({ length: Math.min(BULK_STATUS_CONCURRENCY, selectedTasks.length) }, async () => {
        for (const intent of queue) {
          await applyBulkTaskStatus(intent, status, deadline, onError);
        }
      }),
    );
  } finally {
    clearTimeout(timer);
    useTasksUi.setState({ bulkStatusPending: false });
  }
}

export function BulkSelectionBar({
  selectedCount,
  disabled,
  onSetStatus,
  onClear,
}: {
  selectedCount: number;
  disabled: boolean;
  onSetStatus: (status: TaskStatus) => void;
  onClear: () => void;
}) {
  if (selectedCount === 0) return null;
  return (
    <div className="flex items-center gap-2 border-b border-border-hairline px-4 text-xs">
      <span role="status" className="mr-auto tabular-nums">
        {selectedCount} selected
      </span>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="outline"
            size="sm"
            className="gap-1 max-md:pointer-coarse:h-11"
            disabled={disabled}
          >
            Set status
            <Icon name="ChevronDown" className="size-3.5" aria-hidden />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" mobileTitle="Set status">
          {TASK_STATUSES.map((status) => (
            <DropdownMenuItem key={status} onSelect={() => onSetStatus(status)}>
              <StatusIcon status={status} />
              {STATUS_LABELS[status]}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      <Button
        variant="ghost"
        size="sm"
        className="gap-1 text-muted-foreground max-md:pointer-coarse:h-11"
        onClick={onClear}
      >
        <Icon name="X" className="size-3.5" aria-hidden />
        Clear selection
      </Button>
    </div>
  );
}
