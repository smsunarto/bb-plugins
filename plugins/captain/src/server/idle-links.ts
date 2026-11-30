import { asksTag, notesTag } from "../contract/rpc.ts";
import type { CommandDeps } from "./commands/deps.ts";
import { resolveNoteMessageFromTimeline } from "./notes.ts";
import {
  extractCompletedTimelineTurns,
  extractTimelineTurns,
  resolveShipAskMessageFromTimeline,
  type TimelineSnapshotLike,
} from "./ship-links.ts";

type IdleLinkDeps = Pick<CommandDeps, "bb" | "store" | "notes" | "ship" | "now">;

/**
 * Link a Captain's open ship asks and banner notes to their Captain messages
 * when the Captain goes idle: one timeline read and one parse for both. Passes
 * for one Captain coalesce; an idle during a pass runs one more after it.
 */
export function createIdleLinker(deps: IdleLinkDeps, signal: AbortSignal) {
  const passes = new Map<string, { again: boolean; promise: Promise<void> }>();

  const pending = (captainId: string) => ({
    shipAsks: deps.store
      .pendingAsksOf(captainId)
      .filter((ask) => ask.kind === "ship" && ask.answer === null && ask.messageSeq === null),
    notes: deps.notes.unlinkedOf(captainId, deps.now()),
  });

  const once = async (captainId: string): Promise<void> => {
    const { shipAsks, notes } = pending(captainId);
    if (shipAsks.length === 0 && notes.length === 0) return;
    let timeline: TimelineSnapshotLike;
    try {
      timeline = await deps.bb.sdk.threads.timeline({
        threadId: captainId,
        includeNestedRows: "false",
        signal,
      });
    } catch {
      return;
    }
    if (signal.aborted) return;
    const turns = extractTimelineTurns(timeline);
    const completed = extractCompletedTimelineTurns(timeline, turns);
    const linkedAsks: string[] = [];
    for (const ask of shipAsks) {
      const seq = resolveShipAskMessageFromTimeline(timeline, ask, completed);
      if (seq !== null && deps.store.setAskMessageSeqOnce(ask.id, seq) && seq >= 0) {
        linkedAsks.push(ask.id);
      }
    }
    let linkedNote = false;
    for (const note of notes) {
      const seq = resolveNoteMessageFromTimeline(timeline, note, turns);
      if (seq !== null && deps.notes.setMessageSeqOnce(note.id, seq) && seq >= 0) linkedNote = true;
    }
    for (const askId of linkedAsks) deps.ship.evict(askId);
    const tags = [
      ...(linkedAsks.length > 0 ? [asksTag(captainId)] : []),
      ...(linkedNote ? [notesTag(captainId)] : []),
    ];
    if (tags.length > 0) deps.bb.rpc.experimental_invalidate(tags);
  };

  return (captainId: string): Promise<void> => {
    if (signal.aborted) return Promise.resolve();
    const running = passes.get(captainId);
    if (running !== undefined) {
      running.again = true;
      return running.promise;
    }
    const pass = { again: false, promise: Promise.resolve() };
    pass.promise = (async () => {
      try {
        do {
          pass.again = false;
          await once(captainId);
        } while (pass.again && !signal.aborted);
      } catch {
        // Best-effort; the next idle retries what is still unlinked.
      } finally {
        if (passes.get(captainId) === pass) passes.delete(captainId);
      }
    })();
    passes.set(captainId, pass);
    return pass.promise;
  };
}
