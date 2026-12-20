import { useSyncExternalStore } from "react";
import { Spinner } from "@bb-plugins/ui/spinner";
import { useBbNavigate, type PluginNavPanelProps } from "@get-bb/plugin-sdk/app";

export const pendingPath = "starting";
type Pending = { id: string; prompt: string; model: string };
let current: Pending | null = null;
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export function pendingThread() {
  return current;
}
export function showPending(value: Pending | null) {
  current = value;
  for (const listener of listeners) listener();
}

// Only the active submission owns a preview. Revisiting an old route must
// never display another prompt or suggest a second submission is running.
export function PendingThread({ subPath }: PluginNavPanelProps) {
  const pending = useSyncExternalStore(subscribe, pendingThread);
  const navigate = useBbNavigate();
  if (!pending || pending.id !== subPath)
    return (
      <div className="flex h-full items-center justify-center">
        <button
          type="button"
          className="min-h-11 truncate px-3 text-muted-foreground hover:text-foreground"
          onClick={() => navigate.toCompose()}
        >
          New thread
        </button>
      </div>
    );
  return (
    <div className="mx-auto flex h-full w-full max-w-3xl flex-col gap-6 overflow-y-auto px-4 py-6 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
      <p className="max-w-full self-end whitespace-pre-wrap rounded-xl bg-muted px-4 py-3 text-sm [overflow-wrap:anywhere]">
        {pending.prompt}
      </p>
      <output className="flex min-w-0 items-center gap-2 text-sm text-muted-foreground">
        <Spinner className="size-4 shrink-0" />
        <span className="shrink-0">Starting thread</span>
        <span className="truncate" title={pending.model}>
          {pending.model}
        </span>
      </output>
    </div>
  );
}
