import { useEffect, useSyncExternalStore } from "react";
import { Spinner } from "@bb-plugins/ui/spinner";
import { useBbNavigate, type PluginNavPanelProps } from "@get-bb/plugin-sdk/app";

export const pendingPath = "starting";
type Pending = { id: string; prompt: string; model: string };
let preview: Pending | null = null;
let sending = false;
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export function pendingThread() {
  return sending;
}
function showPending(value: Pending | null) {
  preview = value;
  for (const listener of listeners) listener();
}

// The SDK can replace history for a plugin panel, but toThread always pushes.
// Borrow the current entry for the preview and keep its original URL and
// router state for Back. Never rewrite a different navigation.
export function openPending(navigate: ReturnType<typeof useBbNavigate>, preview: Pending) {
  sending = true;
  showPending(preview);
  const { href } = window.location;
  const state = window.history.state;
  navigate.toPluginPanel(pendingPath, { subPath: preview.id, replace: true });
  if (window.location.pathname.endsWith("/" + pendingPath + "/" + preview.id)) {
    window.history.replaceState(state, "", href);
  }
}

export function finishPending(success: boolean) {
  sending = false;
  if (!success) showPending(null);
}

// The RPC can finish before the panel even mounts, and toThread returns
// before a cold lookup commits. Keep the preview through both transitions.
export function PendingThread({ subPath }: PluginNavPanelProps) {
  const pending = useSyncExternalStore(subscribe, () => preview);
  useEffect(
    () => () => {
      queueMicrotask(() => {
        if (preview?.id === subPath && !listeners.size) showPending(null);
      });
    },
    [subPath],
  );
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
