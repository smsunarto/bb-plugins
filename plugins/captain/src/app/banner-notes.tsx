/**
 * The banner's notes: what the Captain tells the user that needs no click (an
 * answer, a result, a blocker). Each shows Dismiss and a Jump to message link
 * in place of answer buttons. Ordering, collapse and expiry are the contract's
 * (`contract/queue.ts`).
 */
import { experimental_useRpcMutation as useRpcMutation } from "@get-bb/plugin-sdk/app";
import { CompactButton } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { surface } from "@bb-plugins/ui/surface";
import { cn } from "@bb-plugins/ui/utils";
import { useCallback, useEffect, useRef, type ReactNode } from "react";
import type { NoteItem, QueueItem } from "../contract/queue.ts";
import { captainContract } from "../contract/rpc.ts";
import { buildReviewLink } from "../contract/ship.ts";
import { TAP, TEXT_ACTION_PRESS } from "./banner-tokens.ts";
import { ReviewLinkItem } from "./ship-links-card.tsx";

/**
 * Dismiss, removing the note from the cached list before the server replies.
 * `onDismissed` runs first, so the banner can pick what shows next.
 */
export function useDismissNote(
  captainId: string,
  root: HTMLElement | null,
  setError: (value: string | null) => void,
  onDismissed?: (noteId: string) => void,
) {
  const dismiss = useRpcMutation({
    contract: captainContract,
    method: "dismissNote",
    optimistic({ noteId }, cache) {
      cache.update("notes", { captainId }, (current) => ({
        items: current.items.filter((item) => item.id !== noteId),
      }));
    },
  });
  return (noteId: string) => {
    onDismissed?.(noteId);
    if (root?.contains(document.activeElement)) root.focus();
    setError(null);
    void dismiss
      .mutate({ captainId, noteId })
      .catch((failure: unknown) => setError((failure as Error).message));
  };
}

/**
 * Tell the server once that the user saw a note, which starts its seen
 * expiry. Call it only on a real interaction: selecting the note's tab,
 * opening its detail, following its link, or focus on the banner while its
 * window has focus (`useSeeOnFocus`). A note shown on a window no one is
 * looking at is not seen. Blockers never expire, so they are never marked.
 */
export function useSeeNote(captainId: string): (item: QueueItem | undefined) => void {
  const { mutate } = useRpcMutation({ contract: captainContract, method: "seeNote" });
  const sent = useRef(new Set<string>());
  return useCallback(
    (item: QueueItem | undefined) => {
      if (item?.kind !== "note" || item.noteKind === "blocker") return;
      if (item.seenAt !== null || sent.current.has(item.id)) return;
      sent.current.add(item.id);
      void mutate({ captainId, noteId: item.id }).catch(() => sent.current.delete(item.id));
    },
    [captainId, mutate],
  );
}

/** Focus inside the banner while its window has focus counts as seeing the note on show. */
export function useSeeOnFocus(
  root: HTMLElement | null,
  item: QueueItem | undefined,
  see: (item: QueueItem | undefined) => void,
): void {
  const note =
    item?.kind === "note" && item.noteKind !== "blocker" && item.seenAt === null ? item : undefined;
  useEffect(() => {
    if (root === null || note === undefined) return;
    const check = () => {
      if (document.hasFocus() && root.contains(document.activeElement)) see(note);
    };
    check();
    root.addEventListener("focusin", check);
    return () => root.removeEventListener("focusin", check);
  }, [root, note, see]);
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
  leading,
}: {
  captainId: string;
  item: NoteItem;
  onDismiss: (noteId: string) => void;
  onJump?: () => void;
  /** A blocker's direct buttons (its link, its browser), before Dismiss; none on other notes. */
  leading?: ReactNode[];
}) {
  const link = buildReviewLink({
    captainId,
    captainProjectId: item.captainProjectId,
    messageSeq: item.messageSeq,
    taskKey: item.task,
  });
  return (
    <div
      data-captain-answer-row=""
      className={cn(
        "col-start-2 flex min-w-0 items-center gap-1.5 max-sm:col-span-2 max-sm:col-start-1 max-sm:grid max-sm:w-full max-sm:grid-cols-2 max-sm:gap-1",
        // A link or browser button takes its own row in a narrow pane; Dismiss wraps below it.
        leading !== undefined && leading.length > 0 && "sm:@max-2xl:flex-wrap",
      )}
    >
      {leading !== undefined && leading.length > 0 ? leading : null}
      <CompactButton
        type="button"
        size="sm"
        variant="outline"
        className={cn(
          TAP,
          surface.bannerHover,
          TEXT_ACTION_PRESS,
          "shrink-0 whitespace-nowrap text-muted-foreground hover:text-foreground max-sm:w-full max-sm:justify-center",
        )}
        title="Dismiss — take this off the banner"
        onClick={() => onDismiss(item.id)}
      >
        <Icon name="Check" aria-hidden data-icon="inline-start" className="size-3.5!" />
        <span>Dismiss</span>
      </CompactButton>
      {link === null ? (
        // The link's height on a phone, where it gets its own cell.
        <span aria-hidden data-note-link-slot="" className="max-sm:h-8" />
      ) : (
        <ReviewLinkItem
          review={link}
          edge="inline"
          className="max-sm:w-full max-sm:justify-center"
          label="Jump to message"
          testId={link.kind === "message" ? "note-jump-to-message" : "note-open-task"}
          title="Jump to the Captain’s message"
          onClick={onJump}
        />
      )}
    </div>
  );
}
