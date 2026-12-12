/**
 * Keeps a session's opening thoughts (the acknowledgement, sessions.ts `ack`,
 * and the routing note, `announce`) and its final activities (mirror.ts
 * `postFinal`) off the wire together. They run in separate lanes, and Linear
 * shows a session's state by its latest activity: a thought that lands after
 * a response reopens a finished session.
 *
 * In memory, per process: only a request on the wire can overtake the other.
 * An acknowledgement whose outcome is unknown (a timeout, a lost answer, a
 * 5xx, an interrupted step) may still land, so it stays "on the wire" until
 * the ack lane settles it by posting it again under the same id
 * (`settleAck`); a restart forgets it. Which one goes first is otherwise the
 * lanes' choice: a final waits for an opening in flight, and the
 * acknowledgement of a session bb started is dropped once a final exists.
 */
export interface OpeningGate {
  /** An opening thought may go now; false while a final is being posted. */
  beginOpening(sessionId: string): boolean;
  /** The opening is settled: Linear has it, or refused it. */
  endOpening(sessionId: string): void;
  /** The acknowledgement's outcome is unknown: finals keep waiting until it is settled. */
  keepUnsettled(sessionId: string): void;
  /** Whether an acknowledgement of unknown outcome must be settled first. */
  unsettled(sessionId: string): boolean;
  /** A final may go now; false while an opening thought is being posted or unsettled. */
  beginFinal(sessionId: string): boolean;
  endFinal(sessionId: string): void;
}

export function openingGate(): OpeningGate {
  const openings = new Set<string>();
  const unknown = new Set<string>();
  const finals = new Set<string>();
  return {
    beginOpening(sessionId) {
      if (finals.has(sessionId)) return false;
      openings.add(sessionId);
      return true;
    },
    endOpening(sessionId) {
      openings.delete(sessionId);
      unknown.delete(sessionId);
    },
    keepUnsettled(sessionId) {
      openings.add(sessionId);
      unknown.add(sessionId);
    },
    unsettled: (sessionId) => unknown.has(sessionId),
    beginFinal(sessionId) {
      if (openings.has(sessionId)) return false;
      finals.add(sessionId);
      return true;
    },
    endFinal(sessionId) {
      finals.delete(sessionId);
    },
  };
}
