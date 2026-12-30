import type { MachinesContract, Overview } from "../shared/contract.ts";
import type { PluginRpcResult } from "@get-bb/plugin-sdk/app";

/** While only the footer shows. The server reads each machine this often by itself. */
const GLANCE_MS = 30_000;
/** While the panel or the page is open. */
const LOOK_MS = 5_000;
const ASK_TIMEOUT_MS = 20_000;

export interface View {
  /** Null until bb first answers. */
  machines: Overview["machines"] | null;
  /** The server's clock, carried forward from its last answer. */
  now: number;
  /** The newest request failed; `machines` is what bb said before. */
  failed: boolean;
}

export interface StoreDeps {
  ask?: (detail: boolean, signal: AbortSignal) => Promise<Overview>;
  askRetry?: (machineId: string, signal: AbortSignal) => Promise<unknown>;
  now?: () => number;
}

/** An icon and a content script have no plugin context for `useRpc`, so this posts what it posts. */
async function call<Method extends keyof MachinesContract & string>(
  method: Method,
  input: object,
  signal: AbortSignal,
): Promise<PluginRpcResult<MachinesContract[Method]>> {
  const response = await fetch(`/api/v1/plugins/machines/rpc/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
    signal: AbortSignal.any([signal, AbortSignal.timeout(ASK_TIMEOUT_MS)]),
  });
  // What stands in front of bb answers with a page of its own when bb is away.
  if (!response.ok) throw new Error(`${method} failed (${response.status})`);
  const envelope = (await response.json()) as {
    ok?: boolean;
    result?: PluginRpcResult<MachinesContract[Method]>;
  };
  if (!envelope.ok || !envelope.result) throw new Error(`${method} failed`);
  return envelope.result;
}

/**
 * The window's one copy of the numbers, with its one timer, for the footer icon,
 * its panel and the page. It asks only while one of them is on screen in a visible
 * window that is connected to bb, and at once when that becomes true again.
 */
export function createStore({
  ask = (detail, signal) => call("overview", { detail }, signal),
  askRetry = (machineId, signal) => call("retry", { machineId }, signal),
  now = () => Date.now(),
}: StoreDeps = {}) {
  const listeners = new Set<() => void>();
  let answer: Overview | null = null;
  let answeredAt = 0;
  let failed = false;
  let view: View = { machines: null, now: 0, failed: false };
  /**
   * Machines being read again, with the number of the first question whose answer
   * can hold the outcome. Until then an answer only repeats the old failure.
   */
  const retrying = new Map<string, number>();

  let running: AbortSignal | null = null;
  let visible = false;
  /** Surfaces on screen, and those of them that show everything. */
  let watchers = 0;
  let lookers = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Surfaces on screen while bb is away, and the one timer they share. */
  let agers = 0;
  let aging: ReturnType<typeof setInterval> | undefined;
  /** Only the newest question may answer. */
  let latest = 0;
  const isPolling = () => running !== null && visible && watchers > 0;

  const show = () => {
    const machines = answer?.machines.map((machine) =>
      retrying.has(machine.id) ? { ...machine, problem: null, topProblem: null } : machine,
    );
    view = {
      machines: machines ?? null,
      now: answer ? answer.now + (now() - answeredAt) : 0,
      failed,
    };
    for (const listener of listeners) listener();
  };

  /** Numbers from before must not pass for current ones until bb answers. */
  const growOlder = () => {
    if (running && visible && answer) show();
  };

  async function refresh(): Promise<void> {
    const signal = running;
    if (!signal) return;
    const mine = ++latest;
    clearTimeout(timer);
    const detail = lookers > 0;
    const next = await ask(detail, signal).catch(() => null);
    if (mine !== latest || signal.aborted) return;
    failed = next === null;
    if (next) {
      answer = next;
      answeredAt = now();
    }
    for (const [machineId, first] of retrying) if (mine >= first) retrying.delete(machineId);
    show();
    if (isPolling()) timer = setTimeout(() => void refresh(), lookers > 0 ? LOOK_MS : GLANCE_MS);
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    getView: () => view,
    /** Keep the numbers fresh until the returned function is called. `detail` asks for everything, and often. */
    watch(detail: boolean) {
      watchers++;
      if (detail) lookers++;
      if (isPolling() && (watchers === 1 || (detail && lookers === 1))) {
        growOlder();
        void refresh();
      }
      let done = false;
      return () => {
        if (done) return;
        done = true;
        watchers--;
        if (detail) lookers--;
        if (watchers === 0) clearTimeout(timer);
      };
    },
    /** Ask nothing, as while bb is away, but let the numbers grow old, until the returned function is called. */
    age() {
      growOlder();
      if (agers++ === 0 && running) aging = setInterval(growOlder, GLANCE_MS);
      let done = false;
      return () => {
        if (done) return;
        done = true;
        if (--agers === 0) clearInterval(aging);
      };
    },
    /** Read one machine again. Until that is answered, its row shows no failure, whatever else is asked. */
    async retry(machineId: string) {
      const signal = running;
      if (!signal || retrying.has(machineId)) return;
      retrying.set(machineId, Infinity);
      show();
      await askRetry(machineId, signal).catch(() => {});
      if (signal.aborted) return;
      retrying.set(machineId, latest + 1);
      await refresh();
    },
    /** Ask bb again after it did not answer. With nothing to show, everything goes back to loading. */
    async reload() {
      if (!running) return;
      failed = false;
      show();
      await refresh();
    },
    /** Run until `signal` aborts. Nothing changes after that. */
    start(document: Document, signal: AbortSignal) {
      if (signal.aborted) return;
      running = signal;
      const onVisibility = () => {
        visible = document.visibilityState === "visible";
        clearTimeout(timer);
        growOlder();
        if (isPolling()) void refresh();
      };
      document.addEventListener("visibilitychange", onVisibility);
      signal.addEventListener(
        "abort",
        () => {
          document.removeEventListener("visibilitychange", onVisibility);
          clearTimeout(timer);
          clearInterval(aging);
          running = null;
          retrying.clear();
        },
        { once: true },
      );
      onVisibility();
    },
  };
}

export type Store = ReturnType<typeof createStore>;
