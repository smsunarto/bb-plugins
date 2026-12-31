import { Button } from "@bb-plugins/ui/button";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { useChunk } from "../composer/useChunk";
import type { SecretPasteController } from "./useSecretPaste";

const loadTray = () => import("./SecretPasteTray");

const TOUCH_HEIGHT = "max-md:h-11 pointer-coarse:h-11";

/**
 * Loads the Secret Chips UI only once secrets are intercepted, keeping `t3-composer`'s initial
 * startup bundle lean. Its frame and size stand in until then.
 */
export function SecretPasteTraySlot({ state }: { state: SecretPasteController }) {
  const { chunk, isFailed, retry } = useChunk(loadTray, state.hasPendingSecrets);

  if (!state.hasPendingSecrets) return null;
  if (chunk) return <chunk.SecretPasteTray state={state} />;
  return (
    <section
      aria-label="Intercepted secrets"
      className="mx-2 mt-2 flex flex-col gap-2 rounded-lg border border-border bg-surface-recessed p-2.5 text-xs"
    >
      {isFailed ? (
        <div className="flex items-center justify-between gap-2">
          <span title="Could not load the pasted secrets" className="truncate text-destructive">
            Could not load the pasted secrets
          </span>
          <Button
            type="button"
            size="xs"
            variant="secondary"
            className={`${TOUCH_HEIGHT} max-md:min-w-11 pointer-coarse:min-w-11`}
            onClick={retry}
          >
            Retry
          </Button>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Skeleton className="h-5 w-39" />
            <Skeleton className={`h-6 w-47 ${TOUCH_HEIGHT}`} />
          </div>
          <div className="flex flex-wrap gap-2">
            {state.stagedSecrets.map(({ id }) => (
              <Skeleton
                key={id}
                className="h-9.5 w-80 max-w-full rounded-lg max-md:h-25.5 md:pointer-coarse:h-14.5"
              />
            ))}
          </div>
        </>
      )}
    </section>
  );
}
