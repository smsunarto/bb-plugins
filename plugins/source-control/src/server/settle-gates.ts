/**
 * One checkout's settles at a time, with a back-off while its host is away:
 * the findings and drafts of every Change a checkout has move to a new head
 * through one range read at once, and try again in the background.
 */
import { Effect } from "effect";
import type { ChangeKey } from "../core/ids.ts";
import { boundedCache } from "./bounded-cache.ts";

/**
 * A settle whose change between heads could not be read for now (its host
 * away or too slow) leaves that checkout's settles waiting this long, then
 * tries again in the background, doubling each time up to
 * SETTLE_BACKOFF_MAX_MS. A settle that reads from the host resets it.
 */
export const SETTLE_BACKOFF_MS = 60_000;
export const SETTLE_BACKOFF_MAX_MS = 16 * 60_000;
/** Checkouts whose settle back-off is kept; the oldest is forgotten past it. */
const BACKOFF_MAX = 256;

/** The set's oldest member, or undefined when it is empty. */
const first = <T>(set: ReadonlySet<T>): T | undefined => set.values().next().value;

/** What one settle did: read the change between heads, needed none, or found the host away. */
export type SettleOutcome = "away" | "read" | "moved";

/**
 * Each checkout's settles, by `backoffScope`: one at a time, so a
 * checkout's Changes ask its host for one change between heads at once.
 * Keys asked for meanwhile wait their turn; while the host is away they
 * wait for the back-off, then try again in the background.
 */
export function createSettleGates(deps: {
  now: () => number;
  fork: (work: Effect.Effect<void>) => void;
  settle: (key: ChangeKey) => Effect.Effect<SettleOutcome, unknown>;
}) {
  type Gate = {
    waiting: Set<ChangeKey>;
    busy: boolean;
    retrying: boolean;
    until: number;
    delayMs: number;
  };
  const gates = boundedCache<string, Gate>(BACKOFF_MAX);
  const gateOf = (scope: string): Gate => {
    const found = gates.get(scope);
    if (found) return found;
    const gate: Gate = { waiting: new Set(), busy: false, retrying: false, until: 0, delayMs: 0 };
    gates.set(scope, gate);
    return gate;
  };

  /** One wave that finds the host away doubles the wait once, however many keys wait. */
  const backOff = (gate: Gate) => {
    gate.delayMs = gate.delayMs
      ? Math.min(gate.delayMs * 2, SETTLE_BACKOFF_MAX_MS)
      : SETTLE_BACKOFF_MS;
    gate.until = deps.now() + gate.delayMs;
    retryLater(gate);
  };

  /** The gate's waiting keys, one after another, until they are all settled or the host is away. */
  const drain = (gate: Gate) =>
    Effect.gen(function* () {
      for (let key = first(gate.waiting); key; key = first(gate.waiting)) {
        gate.waiting.delete(key);
        const outcome = yield* deps.settle(key).pipe(Effect.orElseSucceed(() => "moved" as const));
        if (outcome === "away") {
          gate.waiting.add(key);
          return backOff(gate);
        }
        if (outcome === "read") {
          gate.delayMs = 0;
          gate.until = 0;
        }
      }
    }).pipe(Effect.ensuring(Effect.sync(() => (gate.busy = false))));

  /** Run the gate's waiting keys, unless one runs already; unless `now`, not before its back-off ends. */
  function run(gate: Gate, now: boolean): void {
    if (gate.busy || gate.waiting.size === 0) return;
    if (!now && deps.now() < gate.until) return retryLater(gate);
    gate.busy = true;
    deps.fork(drain(gate));
  }

  /** Once the back-off ends, the waiting keys try again, with no reader asking. */
  function retryLater(gate: Gate): void {
    if (gate.retrying) return;
    gate.retrying = true;
    deps.fork(
      Effect.sleep(Math.max(0, gate.until - deps.now())).pipe(
        Effect.ensuring(Effect.sync(() => (gate.retrying = false))),
        Effect.andThen(Effect.sync(() => run(gate, false))),
      ),
    );
  }

  return {
    /** Settle the key in its checkout's turn; unless `now`, once the checkout's back-off ends. */
    ask(scope: string, key: ChangeKey, now: boolean): void {
      const gate = gateOf(scope);
      gate.waiting.add(key);
      run(gate, now);
    },
    /** The checkout's back-off starts over. */
    reset(scope: string): void {
      const gate = gates.get(scope);
      if (!gate) return;
      gate.delayMs = 0;
      gate.until = 0;
    },
  };
}
