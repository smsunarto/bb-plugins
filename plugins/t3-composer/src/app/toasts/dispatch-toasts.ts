import { Store } from "../store";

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

function staysOpen(toast: DispatchToast): boolean {
  return toast.kind === "error" && toast.reopen !== undefined;
}

/** The toasts about started and failed threads, which outlive the composer that sent them. */
export class DispatchToasts extends Store {
  #nextId = 1;
  #toasts: readonly DispatchToast[] = [];
  readonly #timers = new Map<string, ReturnType<typeof setTimeout>>();

  readonly list = (): readonly DispatchToast[] => this.#toasts;

  readonly dismiss = (id: string): void => {
    this.#stopTimer(id);
    const next = this.#toasts.filter((toast) => toast.id !== id);
    if (next.length === this.#toasts.length) return;
    this.#toasts = next;
    this.changed();
  };

  push(toast: NewDispatchToast): string {
    const id = `t3-dispatch-toast-${this.#nextId++}`;
    const entry = { ...toast, id } as DispatchToast;
    if (this.#toasts.length >= MAX_TOASTS) {
      const dropped = this.#toasts.find((item) => !staysOpen(item)) ?? this.#toasts[0]!;
      this.#stopTimer(dropped.id);
      this.#toasts = this.#toasts.filter((item) => item !== dropped);
    }
    this.#toasts = [...this.#toasts, entry];
    this.changed();
    if (staysOpen(entry)) return id;

    const durationMs =
      entry.kind === "error" || (entry.kind === "batch-result" && entry.failed.length > 0)
        ? PARTIAL_OR_ERROR_AUTO_DISMISS_MS
        : SUCCESS_AUTO_DISMISS_MS;
    this.#timers.set(
      id,
      setTimeout(() => this.dismiss(id), durationMs),
    );
    return id;
  }

  #stopTimer(id: string) {
    clearTimeout(this.#timers.get(id));
    this.#timers.delete(id);
  }
}
