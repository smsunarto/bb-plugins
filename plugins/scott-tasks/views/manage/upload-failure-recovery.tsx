import type { ComponentProps } from "react";
import type { Task } from "../../shared/contract.js";
import { AttachmentChip, type StagedAttachment } from "../../components/staged-attachments.js";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";

export interface UploadFailureRecoveryProps {
  task: Task;
  pendingFiles: readonly StagedAttachment[];
  onRemoveFile: (id: number) => void;
  onRetryUpload: ComponentProps<typeof AttachmentChip>["onRetry"];
}

export function UploadFailureRecovery({
  task,
  pendingFiles,
  onRemoveFile,
  onRetryUpload,
}: UploadFailureRecoveryProps) {
  const failedCount = pendingFiles.filter((entry) => entry.status === "failed").length;
  return (
    <div className="px-4 pt-2">
      <Alert variant="warning">
        <AlertTitle>
          Task {task.key} was created, but {failedCount} attachment
          {failedCount === 1 ? "" : "s"} failed to upload.
        </AlertTitle>
        <AlertDescription>
          Retry the uploads below, remove a file to skip it, or skip them all and open the task.
        </AlertDescription>
      </Alert>
      <div className="mt-3 flex flex-wrap gap-2">
        {pendingFiles.map((entry) => (
          <AttachmentChip
            key={entry.id}
            entry={entry}
            onRemove={() => onRemoveFile(entry.id)}
            onRetry={onRetryUpload}
          />
        ))}
      </div>
    </div>
  );
}
