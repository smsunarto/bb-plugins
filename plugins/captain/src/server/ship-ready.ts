/**
 * Ship, wherever the user presses it. The press may come long after the page last read a change, so
 * each is read again here, and this alone decides: one that nothing speaks against is answered, and
 * so is one with just the reason the user had read. The others stay open and say why.
 */
import { Effect } from "effect";
import { asksTag } from "../contract/rpc.ts";
import { isShipApproval, SHIP_ANSWER, shipHold, type ShipHold } from "../core/ship.ts";
import { resolveAsk } from "./asks.ts";
import type { CommandDeps } from "./commands/deps.ts";
import { errorMessage } from "../core/errors.ts";
import { call, orFail } from "./effects.ts";
import type { Captain } from "./registry.ts";

export type ShipReadyResult = Omit<ShipHold, "reason"> & {
  askId: string;
  state: "answered" | "undelivered" | "stopped";
  reason: string | null;
  at: number;
};

/** Live reads at once: each asks GitHub for a head and its checks. */
const READS = 6;
/** The longest reason the page may send back as read. */
const SEEN_MAX = 64;

export const shipReady = Effect.fnUntraced(function* (
  deps: CommandDeps,
  captain: Captain,
  askIds: readonly string[],
  seen?: string,
) {
  const isBlocked = (taskKey: string | null) =>
    deps.notes
      .onBannerOf(captain.threadId, deps.now())
      .some((note) => note.kind === "blocker" && note.taskKey === taskKey && taskKey !== null);
  const ids = [...new Set(askIds)];
  // It was read about one change, and says nothing of another.
  const read = ids.length === 1 ? seen : undefined;
  /** The question if it still waits for an answer, or else what became of it. */
  const waiting = (askId: string) => {
    const ask = deps.store.ask(askId);
    if (ask === null || ask.captainId !== captain.threadId || ask.kind !== "ship")
      return { reason: "No longer waiting" };
    // The same press sent twice, as after a lost reply, is no reason.
    if (ask.answer !== null)
      return { reason: isShipApproval(ask.answer) ? null : "Already answered" };
    // Remind me later was pressed after Ship, while this read the change.
    return (ask.snoozedUntil ?? 0) > deps.now() ? { reason: "Put off until later" } : ask;
  };
  const reads = new Map(
    yield* Effect.forEach(
      ids,
      Effect.fnUntraced(function* (askId) {
        const ask = waiting(askId);
        if ("reason" in ask) return [askId, undefined] as const;
        deps.ship.evict(askId);
        return [askId, yield* deps.ship.review(deps, captain, ask)] as const;
      }),
      { concurrency: READS },
    ),
  );
  const ship = Effect.fnUntraced(function* (askId: string): Effect.fn.Return<ShipReadyResult> {
    const stopped = (hold: ShipHold, at = deps.now()) =>
      ({ askId, state: "stopped", ...hold, at }) as const;
    // Again, as the answers before this one took their time.
    const ask = waiting(askId);
    const review = reads.get(askId);
    if ("reason" in ask || !review) {
      const reason = "reason" in ask ? ask.reason : "No longer waiting";
      if (reason === null) return { askId, state: "answered", reason, at: deps.now() };
      return stopped({ reason });
    }
    const hold = shipHold(review, isBlocked(ask.taskKey));
    if (hold !== null && (hold.over || hold.reason !== read)) return stopped(hold, review.readAt);
    return yield* call(() => resolveAsk(deps, askId, SHIP_ANSWER, null)).pipe(
      Effect.map(({ state, notes }): ShipReadyResult => {
        const reason = state === "undelivered" ? notes.join("; ") : null;
        return { askId, state, reason, at: deps.now() };
      }),
      orFail,
      Effect.catch((error) =>
        Effect.succeed(
          stopped({ reason: `Not recorded: ${errorMessage(error)}`.slice(0, SEEN_MAX) }),
        ),
      ),
    );
  });
  // One at a time: each answer posts to its task and wakes the same Captain.
  const results: ShipReadyResult[] = [];
  for (const askId of ids) results.push(yield* ship(askId));
  // A stopped change shows its new facts on the banner at once.
  deps.bb.rpc.experimental_invalidate([asksTag(captain.threadId)]);
  return results;
});
