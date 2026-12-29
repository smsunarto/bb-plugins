import { useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import {
  experimental_threadDisplayTitle as threadDisplayTitle,
  experimental_useThread as useThread,
  experimental_useThreadTitleDisplayText as useThreadTitleDisplayText,
  useBbNavigate,
} from "@get-bb/plugin-sdk/app";
import { Button } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { usePortalScopeProps } from "@bb-plugins/ui/lib/portal-scope";
import {
  dismissDispatchToast,
  getDispatchToastsSnapshot,
  subscribeDispatchToasts,
  type DispatchToast,
} from "./toast-store";

interface ToastPresentation {
  role: "alert" | "status";
  icon: "AlertCircle" | "AlertTriangle" | "CircleCheck";
  iconClass: string;
  heading: string;
}

function batchHeading(toast: Extract<DispatchToast, { kind: "batch-result" }>): string {
  const launched = toast.launched.length;
  const failed = toast.failed.length;
  if (failed === 0) {
    return toast.background
      ? `Started ${launched} threads in background`
      : `Started ${launched} threads`;
  }
  if (launched > 0) {
    return `Started ${launched} of ${launched + failed} threads`;
  }
  return `Failed to start ${failed} threads`;
}

function presentToast(toast: DispatchToast): ToastPresentation {
  switch (toast.kind) {
    case "single-success":
      return {
        role: "status",
        icon: "CircleCheck",
        iconClass: "size-4 shrink-0 text-success",
        heading: toast.heading ?? "Started in background",
      };
    case "error":
      return {
        role: "alert",
        icon: "AlertCircle",
        iconClass: "size-4 shrink-0 text-destructive",
        heading: "Could not start thread",
      };
    case "batch-result": {
      const hasFailures = toast.failed.length > 0;
      return {
        role: hasFailures ? "alert" : "status",
        icon: hasFailures ? "AlertTriangle" : "CircleCheck",
        iconClass: hasFailures ? "size-4 shrink-0 text-warning" : "size-4 shrink-0 text-success",
        heading: batchHeading(toast),
      };
    }
    default: {
      const _exhaustive: never = toast;
      return _exhaustive;
    }
  }
}

/** One line under the heading that says which thread or prompt the toast is about. */
function Subject({ children }: { children: string }) {
  return (
    <p title={children} className="min-h-4 truncate text-xs text-muted-foreground">
      {children}
    </p>
  );
}

/** The new thread's name, which bb replaces once it has written a better one. */
function ThreadName({ threadId }: { threadId: string }) {
  const { status, thread } = useThread(threadId);
  const name = useThreadTitleDisplayText(thread ? threadDisplayTitle(thread) : "");
  if (thread) return <Subject>{name}</Subject>;
  if (status !== "loading") return null;
  return (
    <div className="flex h-4 items-center">
      <Skeleton className="h-3 w-32" />
    </div>
  );
}

function BatchToastBody({
  toast,
  onOpenThread,
}: {
  toast: Extract<DispatchToast, { kind: "batch-result" }>;
  onOpenThread: (threadId: string) => void;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      {toast.launched.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {toast.launched.map((item) => (
            <Button
              key={item.threadId}
              type="button"
              variant="secondary"
              size="sm"
              aria-label={`Open ${item.label}`}
              onClick={() => onOpenThread(item.threadId)}
              className="h-7 max-w-44 gap-1 px-2 text-xs max-md:min-h-11 pointer-coarse:min-h-11"
            >
              <span className="truncate" title={item.label}>
                {item.label}
              </span>
              <Icon name="ArrowUpRight" aria-hidden className="size-3 shrink-0" />
            </Button>
          ))}
        </div>
      ) : null}
      {toast.failed.length > 0 ? (
        <ul className="flex flex-col gap-1 text-xs leading-snug text-destructive">
          {toast.failed.map((item) => (
            <li key={`${item.providerId}:${item.model}`} className="flex min-w-0 gap-1">
              <span className="shrink-0 font-medium">{item.label}:</span>
              <span className="min-w-0 break-words">{item.error}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function ToastCard({
  toast,
  onOpenThread,
  onDismiss,
}: {
  toast: DispatchToast;
  onOpenThread: (threadId: string) => void;
  onDismiss: (id: string) => void;
}) {
  const presentation = presentToast(toast);
  const action =
    toast.kind === "single-success"
      ? { label: "Open", run: () => onOpenThread(toast.threadId) }
      : toast.kind === "error" && toast.reopen
        ? { label: "Reopen", run: toast.reopen }
        : null;

  return (
    <div
      role={presentation.role}
      data-t3-dispatch-toast={toast.kind}
      className="pointer-events-auto flex w-full flex-col gap-2 rounded-lg border border-border bg-popover p-3 text-popover-foreground shadow-lg"
    >
      <div className="flex min-w-0 items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <Icon
            name={presentation.icon}
            aria-hidden
            className={`mt-0.5 self-start ${presentation.iconClass}`}
          />
          <div className="flex min-w-0 flex-1 flex-col">
            <span className="truncate text-sm font-medium">{presentation.heading}</span>
            {toast.kind === "single-success" ? <ThreadName threadId={toast.threadId} /> : null}
            {toast.kind === "error" ? (
              <>
                {toast.prompt ? <Subject>{toast.prompt}</Subject> : null}
                <p
                  title={toast.message}
                  className="line-clamp-4 text-xs leading-snug text-destructive [overflow-wrap:anywhere]"
                >
                  {toast.message}
                </p>
              </>
            ) : null}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {action ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                action.run();
                onDismiss(toast.id);
              }}
              className="h-7 px-2 text-xs text-primary max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
            >
              {action.label}
            </Button>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Dismiss notification"
            onClick={() => onDismiss(toast.id)}
            className="shrink-0 text-muted-foreground max-md:size-11 pointer-coarse:size-11"
          >
            <Icon name="X" className="size-3.5" />
          </Button>
        </div>
      </div>

      {toast.kind === "batch-result" ? (
        <BatchToastBody toast={toast} onOpenThread={onOpenThread} />
      ) : null}
    </div>
  );
}

/**
 * Non-blocking toast stack for threads started from the New thread popup or in the
 * background, and multi-model fan-out results (including partial failures). Renders nothing when idle.
 */
export function BackgroundFireToastHost({
  onNavigateThread,
}: {
  onNavigateThread?: () => void;
} = {}) {
  const toasts = useSyncExternalStore(
    subscribeDispatchToasts,
    getDispatchToastsSnapshot,
    getDispatchToastsSnapshot,
  );
  const navigate = useBbNavigate();
  const scope = usePortalScopeProps();

  if (toasts.length === 0 || typeof document === "undefined") return null;

  return createPortal(
    <div
      {...scope}
      data-t3-dispatch-toast-stack=""
      aria-live="polite"
      className="pointer-events-none fixed z-[60] flex flex-col gap-2"
    >
      {toasts.map((toast) => (
        <ToastCard
          key={toast.id}
          toast={toast}
          onOpenThread={(threadId) => {
            onNavigateThread?.();
            navigate.toThread(threadId);
          }}
          onDismiss={dismissDispatchToast}
        />
      ))}
    </div>,
    document.body,
  );
}
