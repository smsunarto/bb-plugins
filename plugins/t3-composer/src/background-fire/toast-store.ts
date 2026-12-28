export interface BatchLaunchedThread {
  threadId: string;
  providerId: string;
  model: string;
  label: string;
}

export interface BatchFailedThread {
  providerId: string;
  model: string;
  label: string;
  error: string;
}

export type DispatchToast =
  | {
      id: string;
      kind: "single-success";
      threadId: string;
      /** Defaults to the heading of a background send. */
      heading?: string;
    }
  | {
      id: string;
      kind: "batch-result";
      background: boolean;
      launched: readonly BatchLaunchedThread[];
      failed: readonly BatchFailedThread[];
    }
  | {
      id: string;
      kind: "error";
      message: string;
      /** Starts the prompt that was not sent, to tell two failures apart. */
      prompt?: string;
      /** Opens the prompt that was not sent. The toast then stays until it is used or dismissed. */
      reopen?: () => void;
    };

type NewDispatchToast =
  | Omit<Extract<DispatchToast, { kind: "single-success" }>, "id">
  | Omit<Extract<DispatchToast, { kind: "batch-result" }>, "id">
  | Omit<Extract<DispatchToast, { kind: "error" }>, "id">;

const MAX_TOASTS = 4;
const SUCCESS_AUTO_DISMISS_MS = 6_000;
const PARTIAL_OR_ERROR_AUTO_DISMISS_MS = 12_000;

let nextToastId = 1;
let toasts: readonly DispatchToast[] = [];
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

function clearTimer(id: string) {
  const timer = timers.get(id);
  if (timer !== undefined) {
    clearTimeout(timer);
    timers.delete(id);
  }
}

export function dismissDispatchToast(id: string): void {
  clearTimer(id);
  const next = toasts.filter((toast) => toast.id !== id);
  if (next.length === toasts.length) return;
  toasts = next;
  emit();
}

export function clearAllDispatchToasts(): void {
  for (const id of timers.keys()) clearTimer(id);
  if (toasts.length === 0) return;
  toasts = [];
  emit();
}

function staysOpen(toast: DispatchToast): boolean {
  return toast.kind === "error" && toast.reopen !== undefined;
}

export function pushDispatchToast(toast: NewDispatchToast): string {
  const id = `t3-dispatch-toast-${nextToastId++}`;
  const entry = { ...toast, id } as DispatchToast;
  if (toasts.length >= MAX_TOASTS) {
    const dropped = toasts.find((item) => !staysOpen(item)) ?? toasts[0]!;
    clearTimer(dropped.id);
    toasts = toasts.filter((item) => item !== dropped);
  }
  toasts = [...toasts, entry];
  emit();
  if (staysOpen(entry)) return id;

  const durationMs =
    entry.kind === "error" || (entry.kind === "batch-result" && entry.failed.length > 0)
      ? PARTIAL_OR_ERROR_AUTO_DISMISS_MS
      : SUCCESS_AUTO_DISMISS_MS;

  timers.set(
    id,
    setTimeout(() => {
      dismissDispatchToast(id);
    }, durationMs),
  );
  return id;
}

export function subscribeDispatchToasts(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getDispatchToastsSnapshot(): readonly DispatchToast[] {
  return toasts;
}
