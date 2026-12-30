import type {
  CodexResetContract,
  ResetAnswer,
  ResetReading,
} from "../shared/codex-reset-contract.ts";
import type { PluginRpcResult } from "@get-bb/plugin-sdk/app";
import { type Countdown, countdown, oldFrom } from "./countdown.ts";

/**
 * How often a visible window asks the bb server. The server decides when to read
 * the site, at most every 5 minutes from the end of a read. A read takes up to
 * 10 seconds, so asking 15 seconds later always finds the next one due.
 */
const ASK_EVERY_MS = 5 * 60_000 + 15_000;
/** Sooner when the bb server itself did not answer, as during its restart. */
const ASK_AGAIN_MS = 30_000;
const ASK_TIMEOUT_MS = 30_000;
/** A timer stands still while the machine sleeps, so a visible window looks at the clock this often. */
const LONGEST_TIMER_MS = 60_000;
const OFF_KEY = "usage-bar:codex-reset-off";

export type ResetView =
  | { status: "off" }
  /** No reset with a time lies ahead, as far as this window knows. */
  | { status: "none" }
  | {
      status: "countdown";
      reading: ResetReading;
      readAt: number;
      /** The time this view was made for. */
      at: number;
      countdown: Countdown;
      isOld: boolean;
      /** The latest attempt failed, so this is an earlier reading. */
      isFailed: boolean;
    };

const OFF: ResetView = { status: "off" };
const NONE: ResetView = { status: "none" };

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
 * Listeners hear in the order they subscribed.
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
    // Someone who turned the chip off should not find it in "Customize footer" first.
    isOff = storage.getItem(OFF_KEY) !== null;
  } catch {
    // Storage can be blocked; the server's answer settles it.
  }
  let view = isOff ? OFF : NONE;

  let running: AbortSignal | null = null;
  let isVisible = false;
  let askTimer: ReturnType<typeof setTimeout> | undefined;
  let tickTimer: ReturnType<typeof setTimeout> | undefined;
  let nextAskAt = 0;
  /** Only the newest question may answer. */
  let latest = 0;

  const showAt = (time: number) => {
    const wake = () => (now() >= time ? show() : showAt(time));
    tickTimer = setTimeout(wake, Math.min(time - now(), LONGEST_TIMER_MS));
  };

  const show = () => {
    clearTimeout(tickTimer);
    const at = now();
    const current = reading && countdown(reading, at);
    if (isOff || !reading || !current) {
      const absent = isOff ? OFF : NONE;
      // Most polls find nothing new: no countdown, as before.
      if (view === absent) return;
      view = absent;
    } else {
      const from = oldFrom(reading, readAt);
      const isOld = at > from;
      view = { status: "countdown", reading, readAt, at, countdown: current, isOld, isFailed };
      const next = Math.min(current.changesAt, isOld ? Infinity : from + 1);
      if (isVisible) showAt(next);
    }
    for (const listener of listeners) listener();
  };

  const accept = (answer: ResetAnswer) => {
    isOff = !answer.enabled;
    try {
      if (isOff) storage.setItem(OFF_KEY, "1");
      else storage.removeItem(OFF_KEY);
    } catch {
      // As above.
    }
    if (answer.enabled) {
      // A server that lost its reading and cannot read the site has none; this window's still holds.
      if (answer.reading) {
        reading = answer.reading;
        readAt = now() - (answer.ageMs ?? 0);
      }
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
    /** Read again after a failure. */
    retry: () => refresh(true),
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
