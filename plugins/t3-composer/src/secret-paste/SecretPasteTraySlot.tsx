import { lazy, Suspense } from "react";
import type { SecretPasteController } from "./useSecretPaste";

const LazySecretPasteTray = lazy(() =>
  import("./SecretPasteTray").then((mod) => ({ default: mod.SecretPasteTray })),
);

/**
 * Defers loading the Secret Chips UI chunk until secrets are actually intercepted,
 * keeping `t3-composer`'s initial startup bundle lean.
 */
export function SecretPasteTraySlot({ state }: { state: SecretPasteController }) {
  if (!state.hasPendingSecrets) return null;
  return (
    <Suspense fallback={null}>
      <LazySecretPasteTray state={state} />
    </Suspense>
  );
}
