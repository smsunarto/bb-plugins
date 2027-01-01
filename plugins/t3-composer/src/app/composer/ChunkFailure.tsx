import { Button } from "@bb-plugins/ui/button";
import { cn } from "@bb-plugins/ui/utils";

/** Says that part of the composer could not load, in the place it would take. */
export function ChunkFailure({
  message,
  onRetry,
  className,
}: {
  message: string;
  onRetry: () => void;
  className?: string;
}) {
  return (
    <div className={cn("flex min-w-0 items-center justify-between gap-2 text-xs", className)}>
      <span title={message} className="truncate text-destructive">
        {message}
      </span>
      <Button
        type="button"
        size="xs"
        variant="secondary"
        className="max-md:h-11 max-md:min-w-11 pointer-coarse:h-11 pointer-coarse:min-w-11"
        onClick={onRetry}
      >
        Retry
      </Button>
    </div>
  );
}
