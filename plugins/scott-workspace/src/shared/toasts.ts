// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/shared/toasts.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Unchanged apart from this header and formatting.
import { DUR } from "./motion";

export type ToastTone = "info" | "success" | "error";

export const TOAST_MS = {
  info: 4000,
  error: 8000,
  actionable: 6000,
  ceiling: 30000,
  exit: DUR.base,
};

export function toastDuration(tone: ToastTone, actionable: boolean): number {
  if (tone === "error") return TOAST_MS.error;
  return actionable ? TOAST_MS.actionable : TOAST_MS.info;
}

type Entry = {
  left: number;
  since: number;
  timer?: ReturnType<typeof setTimeout>;
  ceiling: ReturnType<typeof setTimeout>;
};

/** Auto-dismiss timers for toasts. Pausing freezes every countdown, but no toast outlives TOAST_MS.ceiling, so a stuck pause can't make one permanent. */
export function createToastTimers(onExpire: (id: number) => void) {
  const live = new Map<number, Entry>();
  let paused = false;
  const arm = (id: number, e: Entry) => {
    e.since = Date.now();
    e.timer = setTimeout(() => expire(id), e.left);
  };
  const clear = (id: number) => {
    const e = live.get(id);
    if (!e) return;
    clearTimeout(e.timer);
    clearTimeout(e.ceiling);
    live.delete(id);
  };
  const expire = (id: number) => {
    clear(id);
    onExpire(id);
  };
  return {
    start(id: number, ms: number) {
      clear(id);
      const e: Entry = {
        left: ms,
        since: Date.now(),
        ceiling: setTimeout(() => expire(id), TOAST_MS.ceiling),
      };
      live.set(id, e);
      if (!paused) arm(id, e);
    },
    clear,
    setPaused(next: boolean) {
      if (next === paused) return;
      paused = next;
      for (const [id, e] of live) {
        if (next) {
          clearTimeout(e.timer);
          e.timer = undefined;
          e.left = Math.max(0, e.left - (Date.now() - e.since));
        } else arm(id, e);
      }
    },
  };
}
