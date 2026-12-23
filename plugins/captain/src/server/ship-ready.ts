/**
 * Ship on one click, from a banner row or Ship N ready. The click may come long after the page
 * last read a change, so each is read again here and only one that still passes `shipHold` is
 * answered; the others stay open with the reason.
 */
import { asksTag } from "../contract/rpc.ts";
import { isShipApproval, SHIP_ANSWER, shipHold } from "../contract/ship.ts";
import { resolveAsk } from "./asks.ts";
import type { CommandDeps } from "./commands/deps.ts";
import { errorMessage, mapLimit } from "./deadline.ts";
import type { Captain } from "./registry.ts";

export type ShipReadyResult = {
  askId: string;
  state: "answered" | "undelivered" | "stopped";
  reason: string | null;
};

/** Live reads at once: each asks GitHub for a head and its checks. */
const READS = 6;

export async function shipReady(
  deps: CommandDeps,
  captain: Captain,
  askIds: readonly string[],
): Promise<ShipReadyResult[]> {
  const results = new Map<string, ShipReadyResult>();
  const settle = (askId: string, state: ShipReadyResult["state"], reason: string | null = null) =>
    results.set(askId, { askId, state, reason });
  const blocked = new Set(
    deps.notes
      .onBannerOf(captain.threadId, deps.now())
      .flatMap((note) => (note.kind === "blocker" && note.taskKey ? [note.taskKey] : [])),
  );
  const ids = [...new Set(askIds)];
  await mapLimit(ids, READS, async (askId) => {
    const ask = deps.store.ask(askId);
    if (ask === null || ask.captainId !== captain.threadId || ask.kind !== "ship")
      return void settle(askId, "stopped", "No longer waiting");
    // The same click sent twice, as after a lost reply.
    if (ask.answer !== null)
      return void (isShipApproval(ask.answer)
        ? settle(askId, "answered")
        : settle(askId, "stopped", "Already answered"));
    if (ask.taskKey !== null && blocked.has(ask.taskKey))
      return void settle(askId, "stopped", "Blocker");
    deps.ship.evict(askId);
    const hold = shipHold(await deps.ship.review(deps, captain, ask));
    if (hold !== null) settle(askId, "stopped", hold.reason);
  });
  // One at a time: each answer posts to its task and wakes the same Captain.
  for (const askId of ids) {
    if (results.has(askId)) continue;
    try {
      const { state, notes } = await resolveAsk(deps, askId, SHIP_ANSWER, null);
      settle(askId, state, state === "undelivered" ? notes.join("; ") : null);
    } catch (error) {
      settle(askId, "stopped", errorMessage(error));
    }
  }
  // A stopped change shows its new facts on the banner at once.
  deps.bb.rpc.experimental_invalidate([asksTag(captain.threadId)]);
  return ids.map((askId) => results.get(askId)!);
}
