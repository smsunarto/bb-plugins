import { lazy, Suspense, useSyncExternalStore } from "react";
import { getDispatchToastsSnapshot, subscribeDispatchToasts } from "./toast-store";

const BackgroundFireToastHost = lazy(async () => ({
  default: (await import("./BackgroundFireToast")).BackgroundFireToastHost,
}));

export function BackgroundFireToastSlot({
  onNavigateThread,
}: {
  onNavigateThread?: () => void;
} = {}) {
  const toasts = useSyncExternalStore(
    subscribeDispatchToasts,
    getDispatchToastsSnapshot,
    getDispatchToastsSnapshot,
  );
  if (toasts.length === 0) return null;
  return (
    <Suspense fallback={null}>
      <BackgroundFireToastHost onNavigateThread={onNavigateThread} />
    </Suspense>
  );
}
