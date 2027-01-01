import { Button } from "@bb-plugins/ui/button";
import type { ReactNode } from "react";
import { useChunk, type ChunkName, type Chunks } from "./chunks";

/** Draws what a chunk holds: `loading` until it arrives, a retry when it couldn't be fetched. */
export function FromChunk<C extends ChunkName>({
  name,
  loading,
  children,
}: {
  name: C;
  loading: ReactNode;
  children: (chunk: Chunks[C]) => ReactNode;
}): ReactNode {
  const { chunk, failed, retry } = useChunk(name);
  if (chunk !== undefined) return children(chunk);
  return failed ? <LoadFailure what="this block" onRetry={retry} /> : loading;
}

export function LoadFailure({ what, onRetry }: { what: string; onRetry: () => void }) {
  return (
    <div className="flex min-w-0 items-center gap-2 py-2">
      <p role="alert" className="min-w-0 text-sm text-muted-foreground">
        Couldn’t load {what}.
      </p>
      <Button
        type="button"
        variant="outline"
        className="max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
        onClick={onRetry}
      >
        Retry
      </Button>
    </div>
  );
}
