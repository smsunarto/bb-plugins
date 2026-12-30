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
  const envelope = (await response.json()) as {
    ok?: boolean;
    result?: PluginRpcResult<MachinesContract[Method]>;
  };
  if (!response.ok || !envelope.ok || !envelope.result)
    throw new Error(`${method} failed (${response.status})`);
  return envelope.result;
}

/**
 * The window's one copy of the numbers, with its one timer, for the footer icon,
 * its panel and the page. A hidden window asks nothing; showing it again catches up.
 */
export function createStore({
  ask = (detail, signal) => call("overview", { detail }, signal),
  askRetry = (machineId, signal) => call("retry", { machineId }, signal),
  now = Date.now,
}: StoreDeps = {}) {
  const listeners = new Set<() => void>();
  let answer: Overview | null = null;
  let answeredAt = 0;
  let failed = false;
  let view: View = { machines: null, now: 0, failed: false };

  let running: AbortSignal | null = null;
  let visible = false;
  let lookers = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Only the newest question may answer. */
  let latest = 0;

  const show = () => {
    view = {
      machines: answer?.machines ?? null,
      now: answer ? answer.now + (now() - answeredAt) : 0,
      failed,
    };
    for (const listener of listeners) listener();
  };

  async function refresh(): Promise<void> {
    const signal = running;
    if (!signal || signal.aborted) return;
    const mine = ++latest;
    clearTimeout(timer);
    const detail = lookers > 0;
    try {
      const next = await ask(detail, signal);
      if (mine !== latest || signal.aborted) return;
      answer = next;
      answeredAt = now();
      failed = false;
    } catch {
      if (mine !== latest || signal.aborted) return;
      failed = true;
    }
    show();
    if (visible) timer = setTimeout(() => void refresh(), lookers > 0 ? LOOK_MS : GLANCE_MS);
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    getView: () => view,
    /** Ask for everything, and often, until the returned function is called. */
    look() {
      if (++lookers === 1 && visible) void refresh();
      let done = false;
      return () => {
        if (done) return;
        done = true;
        lookers--;
      };
    },
    /** Read one machine again. While the newest attempt has not answered, its failure is not shown. */
    async retry(machineId: string) {
      if (!running) return;
      const signal = running;
      if (answer) {
        const machines = answer.machines.map((machine) =>
          machine.id === machineId ? { ...machine, problem: null, topProblem: null } : machine,
        );
        answer = { ...answer, machines };
      }
      show();
      await askRetry(machineId, signal).catch(() => {});
      await refresh();
    },
    /** Ask bb again after it did not answer. With nothing to show, everything goes back to loading. */
    async reload() {
      failed = false;
      show();
      await refresh();
    },
    /** Run while the window is visible, until `signal` aborts. */
    start(document: Document, signal: AbortSignal) {
      if (signal.aborted) return;
      running = signal;
      const onVisibility = () => {
        visible = document.visibilityState === "visible";
        clearTimeout(timer);
        if (visible) void refresh();
      };
      document.addEventListener("visibilitychange", onVisibility);
      signal.addEventListener(
        "abort",
        () => {
          document.removeEventListener("visibilitychange", onVisibility);
          clearTimeout(timer);
          visible = false;
        },
        { once: true },
      );
      onVisibility();
    },
  };
}

export type Store = ReturnType<typeof createStore>;
