import { useEffect, useSyncExternalStore } from "react";
import { Spinner } from "@bb-plugins/ui/spinner";
import { useBbNavigate, type PluginNavPanelProps } from "@get-bb/plugin-sdk/app";

export const pendingPath = "starting";
type Pending = { id: string; prompt: string; model: string };
let preview: Pending | null = null;
let sending = false;
let rollback: (() => void) | undefined;
let position: number | undefined;
let forwardThrough: number | undefined;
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
  rollback = undefined;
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
    rollback = () => {
      if (window.location.href === href)
        window.dispatchEvent(new PopStateEvent("popstate", { state }));
    };
    return;
  }
  // A → preview → [side trip] → [created thread]. Mark the push now:
  // once the user leaves, replaceState would overwrite the side trip.
  position = nextIndex;
  forwardThrough = nextIndex;
  window.history.replaceState(
    { ...window.history.state, t3Preview: pending.id, t3Length: window.history.length },
    "",
  );
  rollback = () => {
    if (window.location.href === route && window.history.state?.t3Preview === pending.id)
      window.history.back();
  };
}

export function finishPending(success: boolean) {
  sending = false;
  const restore = rollback;
  rollback = undefined;
  // A destination follows a successful push. A side trip can also put an
  // entry after the preview even when the launch fails. Remember the router
  // index because a browser can cap history.length.
  const index = window.history.state?.idx;
  if (typeof index === "number" && typeof forwardThrough === "number") {
    // finishPending runs just before toThread pushes the destination.
    const destination = success && index === forwardThrough ? index + 1 : index;
    forwardThrough = Math.max(forwardThrough, destination);
  }
  if (success) return;
  restore?.();
  showPending(null);
}

// Record every traversal, including jumps over the preview. A push from
// below it would truncate it, so the first return after a push is Back.
export function skipPreview() {
  const { state } = window.history;
  const from = position;
  position = state?.idx;
  if (typeof position === "number") forwardThrough = Math.max(forwardThrough ?? position, position);
  if (
    !state?.t3Preview ||
    !window.location.pathname.endsWith("/" + pendingPath + "/" + state.t3Preview)
  )
    return;
  // A failed, terminal preview has no destination in front of it. Prefer
  // the browser's answer where available (history length can be capped).
  const knownNext =
    typeof forwardThrough === "number" && typeof position === "number" && forwardThrough > position;
  const hasNext =
    window.navigation?.canGoForward ?? (knownNext || window.history.length > state.t3Length);
  const forward = typeof from === "number" && typeof position === "number" && position > from;
  window.history.go(forward && hasNext ? 1 : -1);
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
