import { Button } from "@bb-plugins/ui/button";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { useCallback, useEffect, useState } from "react";
import type { SecretPasteController } from "./useSecretPaste";

type Tray = typeof import("./SecretPasteTray").SecretPasteTray;

const TOUCH_HEIGHT = "max-md:h-11 pointer-coarse:h-11";

/**
 * Loads the Secret Chips UI only once secrets are intercepted, keeping `t3-composer`'s initial
 * startup bundle lean. Its frame and size stand in until then.
 */
export function SecretPasteTraySlot({ state }: { state: SecretPasteController }) {
  const [LoadedTray, setTray] = useState<Tray | null>(null);
  const [isFailed, setIsFailed] = useState(false);
  const isNeeded = state.hasPendingSecrets && !LoadedTray;
  const load = useCallback(() => {
    import("./SecretPasteTray").then(
      ({ SecretPasteTray }) => setTray(() => SecretPasteTray),
      () => setIsFailed(true),
    );
  }, []);
  useEffect(() => {
    if (isNeeded) load();
  }, [isNeeded, load]);

  if (!state.hasPendingSecrets) return null;
  if (LoadedTray) return <LoadedTray state={state} />;
  return (
    <section
      aria-label="Intercepted secrets"
      className="mx-2 mt-2 flex flex-col gap-2 rounded-lg border border-border bg-surface-recessed p-2.5 text-xs"
    >
      {isFailed ? (
        <div className="flex items-center justify-between gap-2">
          <span className="truncate text-destructive">Could not load the pasted secrets</span>
          <Button
            type="button"
            size="xs"
            variant="secondary"
            className={TOUCH_HEIGHT}
            onClick={() => {
              setIsFailed(false);
              load();
            }}
          >
            Retry
          </Button>
        </div>
      ) : (
        <>
          <div className={`flex h-6 items-center justify-between ${TOUCH_HEIGHT}`}>
            <Skeleton className="h-4 w-36" />
            <Skeleton className={`h-6 w-40 ${TOUCH_HEIGHT}`} />
          </div>
          <div className="flex flex-wrap gap-2">
            {state.stagedSecrets.map(({ id }) => (
              <Skeleton
                key={id}
                className="h-9.5 w-80 max-w-full rounded-lg max-md:h-14.5 pointer-coarse:h-14.5"
              />
            ))}
          </div>
        </>
      )}
    </section>
  );
}
