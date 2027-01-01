/**
 * The crew read every RPC shares, and the retries of one that failed for a
 * reason that clears by itself.
 */
import { Effect } from "effect";
import { crewTag } from "../../contract/rpc.ts";
import { WARM_UP_MS, WARM_UP_PROBE_MS } from "../../core/warm-up.ts";
import type { CommandDeps } from "../commands/deps.ts";
import { orFail } from "../effects.ts";
import { createCrewReads, type CrewReadState, type CrewSnapshot } from "../queue.ts";

export type CrewAccess = {
  read: (captainId: string) => CrewSnapshot;
  /** Drop a read in flight, so the next call sees what changed. */
  changed: (captainId: string) => void;
  /** Whether the last read of this crew failed, whoever asked. */
  isUnread: (captainId: string) => boolean;
  /** Read the crew again to find out whether it is back; says nothing itself. */
  probe: (captainId: string) => Effect.Effect<void>;
};

export function createCrewAccess(
  deps: Pick<CommandDeps, "bb" | "fork" | "issues" | "registry">,
): CrewAccess {
  const unread = new Map<string, { state: CrewReadState; since: number }>();
  const retrying = new Set<string>();
  /**
   * Whether a crew not read is worth another try soon, which costs no Linear call: Tasks is loading,
   * which it calls a failure after a minute, or bb did not list the crew, for a minute at most.
   */
  const clearsSoon = (id: string) => {
    const { state, since = 0 } = unread.get(id) ?? {};
    return state === "loading" || (state === "unlisted" && Date.now() - since < WARM_UP_MS);
  };
  const reads = createCrewReads(deps, (id, state) => {
    const before = unread.get(id);
    const since = before && before.state !== "failed" ? before.since : Date.now();
    if (state === "read") unread.delete(id);
    else unread.set(id, { state, since });
    // Back again, or failing in another way, such as loading for too long: there is news.
    if (before && before.state !== state) deps.bb.rpc.experimental_invalidate([crewTag(id)]);
    if (!clearsSoon(id) || retrying.has(id)) return;
    retrying.add(id);
    deps.fork(
      Effect.ensuring(
        retry(id),
        Effect.sync(() => retrying.delete(id)),
      ),
    );
  });
  const probe = (id: string) =>
    Effect.suspend(() => reads.read(id).rowsError).pipe(orFail, Effect.ignore);
  /** Whoever watches. A read that a change drops reports nothing, so this goes by the last state. */
  const retry = Effect.fnUntraced(function* (id: string) {
    while (clearsSoon(id)) {
      yield* Effect.sleep(WARM_UP_PROBE_MS);
      if (deps.registry.get(id) === null) unread.delete(id);
      else if (clearsSoon(id)) yield* probe(id);
    }
  });
  return {
    read: reads.read,
    changed: (captainId) => reads.changed(captainId),
    isUnread: (captainId) => unread.has(captainId),
    probe,
  };
}
