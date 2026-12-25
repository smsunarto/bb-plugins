/**
 * Notes: what the Captain tells the user that needs no click (an answer, a result, a blocker).
 * Ordering and expiry are the contract's (`contract/queue.ts`).
 */
import { useCallback, useRef } from "react";
import type { NoteItem, QueueItem } from "../contract/queue.ts";
import { buildReviewLink } from "../contract/ship.ts";
import { DismissButton, type Press } from "./banner-dismiss.tsx";
import { useCaptainMutation } from "./rpc-hooks.ts";
import { ReviewLinkItem } from "./ship-links-card.tsx";

/**
 * Tell the server once that the user saw these notes, which starts their seen
 * expiry. Call it only when the user opens the notes or follows one's link.
 * Blockers never expire, so they are never marked.
 */
export function useSeeNote(captainId: string): (...items: (QueueItem | undefined)[]) => void {
  const { mutate } = useCaptainMutation("seeNote");
  const sent = useRef(new Set<string>());
  return useCallback(
    (...items: (QueueItem | undefined)[]) => {
      const noteIds = items.flatMap((item) =>
        item?.kind === "note" &&
        item.noteKind !== "blocker" &&
        item.seenAt === null &&
        !sent.current.has(item.id)
          ? [item.id]
          : [],
      );
      if (noteIds.length === 0) return;
      for (const id of noteIds) sent.current.add(id);
      void mutate({ captainId, noteIds }).catch(() => {
        for (const id of noteIds) sent.current.delete(id);
      });
    },
    [captainId, mutate],
  );
}

/**
 * Dismiss, then Jump to message (or Open <task> until a message is known).
 * Dismiss comes first and keeps its place, so it never moves when the link
 * arrives; on a phone the link's cell is reserved from the start.
 */
export function NoteFooter({
  captainId,
  item,
  onDismiss,
  onJump,
}: {
  captainId: string;
  item: NoteItem;
  onDismiss: (noteId: string, press: Press) => void;
  onJump?: () => void;
}) {
  const link = buildReviewLink({
    captainId,
    captainProjectId: item.captainProjectId,
    messageSeq: item.messageSeq,
    taskKey: item.task,
    taskUrl: item.taskUrl,
  });
  return (
    <div
      data-captain-answer-row=""
      className="flex min-w-0 items-center gap-1.5 max-sm:grid max-sm:w-full max-sm:grid-cols-2 max-sm:gap-1"
    >
      <DismissButton
        of={item.text}
        className="h-7 max-sm:w-full"
        onDismiss={(press) => onDismiss(item.id, press)}
      />
      {link === null ? (
        // The link's height on a phone, where it gets its own cell.
        <span aria-hidden data-note-link-slot="" className="max-sm:h-8" />
      ) : (
        <ReviewLinkItem
          review={link}
          label="Jump to message"
          testId={link.kind === "message" ? "note-jump-to-message" : "note-open-task"}
          title="Jump to the Captain’s message"
          onClick={onJump}
        />
      )}
    </div>
  );
}
