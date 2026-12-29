import type {
  CodexResetContract,
  ResetAnswer,
  ResetReading,
} from "../shared/codex-reset-contract.ts";
import type { PluginRpcResult } from "@get-bb/plugin-sdk/app";
import { type ChipState, chipState, oldFrom } from "./chip-state.ts";

/**
 * How often a visible window asks the bb server. The server decides when to read
 * the site, at most every 5 minutes from the end of a read. A read takes up to
 * 10 seconds, so asking 15 seconds later always finds the next one due.
 */
const ASK_EVERY_MS = 5 * 60_000 + 15_000;
/** Sooner when the bb server itself did not answer, as during its restart. */
const ASK_AGAIN_MS = 30_000;
const ASK_TIMEOUT_MS = 30_000;
/** Timers hold at most this long; a later change is reached in steps. */
const LONGEST_TIMER_MS = 24 * 60 * 60_000;
const OFF_KEY = "usage-bar:codex-reset-off";

export type ResetView =
  | { status: "loading" }
  | { status: "off" }
  /** No reading, ever. */
  | { status: "unread" }
  | {
      status: "ready";
      reading: ResetReading;
      readAt: number;
      /** The time this view was made for. */
      at: number;
      chip: ChipState;
      isOld: boolean;
      /** The latest attempt failed, so this is an earlier reading. */
      isFailed: boolean;
    };

export interface ResetStoreDeps {
  ask?: (input: { wait: boolean; retry: boolean }, signal: AbortSignal) => Promise<ResetAnswer>;
  now?: () => number;
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem">;
}

/** An icon and a content script have no plugin context for `useRpc`, so this posts what it posts. */
async function askServer(
  input: { wait: boolean; retry: boolean },
  signal: AbortSignal,
): Promise<ResetAnswer> {
  const response = await fetch("/api/v1/plugins/usage-bar/rpc/codexReset", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
    signal: AbortSignal.any([signal, AbortSignal.timeout(ASK_TIMEOUT_MS)]),
  });
  const envelope = (await response.json()) as {
    ok?: boolean;
    result?: PluginRpcResult<CodexResetContract["codexReset"]>;
  };
  if (!response.ok || !envelope.ok || !envelope.result)
    throw new Error(`codexReset failed (${response.status})`);
  return envelope.result;
}

/**
 * The window's one copy of the reading, with its one clock. Every place that
 * draws the chip reads this, so none has a timer or a request of its own. A
 * hidden window has neither: both stop, and showing it again catches up.
 */
export function createResetStore({
  ask = askServer,
  now = Date.now,
  storage = globalThis.localStorage,
}: ResetStoreDeps = {}) {
  const listeners = new Set<() => void>();
  let reading: ResetReading | null = null;
  let readAt = 0;
  let isFailed = false;
  let isOff = false;
  try {
    // Someone who turned the chip off should not see it load first.
    isOff = storage.getItem(OFF_KEY) !== null;
  } catch {
    // Storage can be blocked; the server's answer settles it.
  }
  let isAnswered = false;
  let view: ResetView = isOff ? { status: "off" } : { status: "loading" };

  let running: AbortSignal | null = null;
  let isVisible = false;
  let askTimer: ReturnType<typeof setTimeout> | undefined;
  let tickTimer: ReturnType<typeof setTimeout> | undefined;
  let nextAskAt = 0;
  /** Only the newest question may answer. */
  let latest = 0;

  const show = () => {
    clearTimeout(tickTimer);
    const time = now();
    if (isOff) view = { status: "off" };
    else if (reading === null) view = { status: isAnswered ? "unread" : "loading" };
    else {
      const chip = chipState(reading, time);
      const from = oldFrom(reading, readAt);
      const isOld = time > from;
      view = { status: "ready", reading, readAt, at: time, chip, isOld, isFailed };
      const next = Math.min(chip.changesAt, isOld ? Infinity : from + 1);
      if (isVisible && next !== Infinity) {
        tickTimer = setTimeout(show, Math.min(Math.max(0, next - time), LONGEST_TIMER_MS));
      }
    }
    for (const listener of listeners) listener();
  };

  const accept = (answer: ResetAnswer) => {
    isAnswered = true;
    isOff = !answer.enabled;
    try {
      if (isOff) storage.setItem(OFF_KEY, "1");
      else storage.removeItem(OFF_KEY);
    } catch {
      // As above.
    }
    if (answer.enabled) {
      reading = answer.reading;
      readAt = now() - (answer.ageMs ?? 0);
      isFailed = answer.failed;
    }
    show();
  };

  const scheduleAsk = () => {
    clearTimeout(askTimer);
    if (isVisible) askTimer = setTimeout(() => void refresh(), Math.max(0, nextAskAt - now()));
  };

  async function refresh(retry = false): Promise<void> {
    const signal = running;
    if (!signal || signal.aborted) return;
    const mine = ++latest;
    const isCurrent = () => mine === latest && !signal.aborted;
    clearTimeout(askTimer);
    nextAskAt = now() + ASK_EVERY_MS;
    try {
      let answer = await ask({ wait: retry, retry }, signal);
      if (!isCurrent()) return;
      accept(answer);
      if (answer.enabled && answer.pending) {
        answer = await ask({ wait: true, retry: false }, signal);
        if (!isCurrent()) return;
        accept(answer);
      }
    } catch {
      if (!isCurrent()) return;
      // Turned off, there is nothing on screen to bring back sooner.
      nextAskAt = now() + (isOff ? ASK_EVERY_MS : ASK_AGAIN_MS);
      isAnswered = true;
      isFailed = true;
      show();
    }
    scheduleAsk();
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getView: () => view,
    /** Ask the server again now, as when the setting changed. */
    refresh: () => refresh(),
    /** Read again after a failure. With nothing to show, the chip goes back to loading. */
    retry() {
      if (reading === null) {
        isAnswered = false;
        show();
      }
      return refresh(true);
    },
    /** Run while the window is visible, until `signal` aborts. */
    start(document: Document, signal: AbortSignal) {
      if (signal.aborted) return;
      running = signal;
      // An earlier run may have stopped before its answer came.
      nextAskAt = 0;
      const onVisibility = () => {
        isVisible = document.visibilityState === "visible";
        if (!isVisible) {
          clearTimeout(askTimer);
          clearTimeout(tickTimer);
          return;
        }
        show();
        if (now() >= nextAskAt) void refresh();
        else scheduleAsk();
      };
      document.addEventListener("visibilitychange", onVisibility);
      signal.addEventListener(
        "abort",
        () => {
          document.removeEventListener("visibilitychange", onVisibility);
          clearTimeout(askTimer);
          clearTimeout(tickTimer);
          isVisible = false;
        },
        { once: true },
      );
      onVisibility();
    },
  };
}

export type ResetStore = ReturnType<typeof createResetStore>;
