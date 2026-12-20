import { useEffect, useSyncExternalStore } from "react";
import { Spinner } from "@bb-plugins/ui/spinner";
import { useBbNavigate, type PluginNavPanelProps } from "@get-bb/plugin-sdk/app";

export const pendingPath = "starting";
type Pending = { id: string; prompt: string; model: string };
let preview: Pending | null = null;
let sending = false;
let settleRoute: ((success: boolean) => void) | undefined;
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

// Keep the source route in both BB's navigation stack and browser history.
// Replacing its URL silently leaves the router showing the pending panel.
export function openPending(navigate: ReturnType<typeof useBbNavigate>, pending: Pending) {
  sending = true;
  showPending(pending);
  const { href } = window.location;
  const state = window.history.state;
  const index = state?.idx;
  navigate.toPluginPanel(pendingPath, { subPath: pending.id });
  const route = window.location.href;
  if (route === href || !window.location.pathname.endsWith("/" + pendingPath + "/" + pending.id))
    return;
  const nextIndex = window.history.state?.idx;
  if (typeof index === "number" && nextIndex !== index + 1) {
    // A host that replaced rather than pushed has no entry to traverse.
    window.history.replaceState(state, "", href);
    settleRoute = (success) => {
      if (!success && window.location.href === href)
        window.dispatchEvent(new PopStateEvent("popstate", { state }));
    };
    return;
  }
  settleRoute = (success) => {
    if (window.location.href !== route) return;
    window.history.replaceState(
      { ...window.history.state, t3Preview: pending.id, t3Step: success ? -1 : 0 },
      "",
    );
    if (!success) window.history.back();
  };
}

export function finishPending(success: boolean) {
  sending = false;
  settleRoute?.(success);
  settleRoute = undefined;
  if (!success) showPending(null);
}

// A completed preview is transient. Back crosses it to the source and
// Forward crosses it in the other direction. Direct links have no marker.
export function skipPreview() {
  const state = window.history.state;
  if (
    !state?.t3Preview ||
    !window.location.pathname.endsWith("/" + pendingPath + "/" + state.t3Preview)
  )
    return;
  // A rejected preview has no destination beyond it.
  if (state.t3Step === 0) {
    window.history.back();
    return;
  }
  const step = state.t3Step === 1 ? 1 : -1;
  window.history.replaceState({ ...state, t3Step: -step }, "");
  window.history.go(step);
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

  if (!pending || pending.id !== subPath) {
    if (
      window.history.state?.t3Preview === subPath ||
      !window.location.pathname.endsWith("/" + pendingPath + "/" + subPath)
    )
      return null;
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
  }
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
