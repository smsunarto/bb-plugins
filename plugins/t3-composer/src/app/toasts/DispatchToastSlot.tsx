import { lazy, Suspense, useSyncExternalStore } from "react";
import { shared } from "../window";

const BackgroundFireToastHost = lazy(async () => ({
  default: (await import("./DispatchToast")).BackgroundFireToastHost,
}));

export function BackgroundFireToastSlot({
  onNavigateThread,
}: {
  onNavigateThread?: () => void;
} = {}) {
  const toasts = useSyncExternalStore(shared.toasts.subscribe, shared.toasts.list);
  if (toasts.length === 0) return null;
  return (
    <Suspense fallback={null}>
      <BackgroundFireToastHost onNavigateThread={onNavigateThread} />
    </Suspense>
  );
}
