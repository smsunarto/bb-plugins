import { TASK_STATUSES, type Task, type TaskStatus } from "../../shared/contract.js";
import { errorMessage } from "../../shared/errors.js";
import {
  editTask,
  localEditCount,
  taskFieldsChanged,
  tasksCollection,
} from "../../shell/collections.js";
import { useTasksUi } from "../../shell/ui-store.js";
import { Button } from "@bb-plugins/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@bb-plugins/ui/dropdown-menu";
import { StatusIcon } from "./icons.js";
import { STATUS_LABELS } from "./lib.js";

const BULK_STATUS_CONCURRENCY = 4;

export { hasPendingWrites } from "../../shell/collections.js";

async function applyBulkTaskStatus(
  { task, edits }: { task: Task; edits: number },
  status: TaskStatus,
  onError: (message: string) => void,
): Promise<void> {
  try {
    const latest = tasksCollection.get(task.id);
    // Only an edit after the selection, here or remote, outranks the bulk intent.
    if (latest && (localEditCount(task.id) !== edits || taskFieldsChanged(task, latest))) {
      onError(`${task.key}: Skipped because the task changed`);
      return;
    }
    await editTask(task.id, { status });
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
  // What the user saw when choosing the status, earlier pending edits included.
  const queue = selectedTasks
    .map((task) => tasksCollection.get(task.id) ?? task)
    .filter((task) => task.status !== status)
    .map((task) => ({ task, edits: localEditCount(task.id) }))
    .values();
  useTasksUi.setState({ bulkStatusPending: true });
  onClearSelection();
  try {
    await Promise.all(
      Array.from({ length: Math.min(BULK_STATUS_CONCURRENCY, selectedTasks.length) }, async () => {
        for (const intent of queue) {
          await applyBulkTaskStatus(intent, status, onError);
        }
      }),
    );
  } finally {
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
            variant="ghost"
            size="sm"
            className="max-md:pointer-coarse:h-11"
            disabled={disabled}
          >
            Set status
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
      <Button variant="ghost" size="sm" className="max-md:pointer-coarse:h-11" onClick={onClear}>
        Clear selection
      </Button>
    </div>
  );
}
