/**
 * The banner's notes: what the Captain tells the user that needs no click (an
 * answer, a result, a blocker). Each shows a Jump to message link and Dismiss
 * in place of answer buttons. Ordering, collapse and expiry are the contract's
 * (`contract/queue.ts`).
 */
import { UrlLink, experimental_useRpcMutation as useRpcMutation } from "@get-bb/plugin-sdk/app";
import { surface } from "@bb-plugins/ui/surface";
import { useEffect, useRef } from "react";
import type { NoteItem, QueueItem } from "../contract/queue.ts";
import { captainContract } from "../contract/rpc.ts";
import { buildReviewLink, threadMessageUrl } from "../contract/ship.ts";
import { TAP } from "./banner-tokens.ts";
import { CompactButton } from "./components/ui/button.tsx";
import { Icon } from "./components/ui/icon.tsx";
import { cn } from "./lib/utils.ts";

const LINK =
  "-ml-1.5 inline-flex shrink-0 items-center gap-1 rounded px-2 py-1 text-xs font-medium text-muted-foreground no-underline transition-colors hover:text-foreground focus-visible:outline-1 max-sm:-ml-0 max-sm:justify-center max-sm:py-2";

/** Dismiss, removing the note from the cached list before the server replies. */
export function useDismissNote(
  captainId: string,
  root: HTMLElement | null,
  setError: (value: string | null) => void,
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
    if (root?.contains(document.activeElement)) root.focus();
    setError(null);
    void dismiss
      .mutate({ captainId, noteId })
      .catch((failure: unknown) => setError((failure as Error).message));
  };
}

/**
 * Tell the server once that the user has this note open on a visible page,
 * which starts its seen expiry. A hidden page waits until it is shown.
 */
export function useSeeNote(captainId: string, item: QueueItem | undefined): void {
  const see = useRpcMutation({ contract: captainContract, method: "seeNote" });
  const sent = useRef(new Set<string>());
  const noteId = item?.kind === "note" && item.seenAt === null ? item.id : null;
  const mutate = see.mutate;
  useEffect(() => {
    if (noteId === null || sent.current.has(noteId)) return;
    const send = () => {
      if (document.visibilityState === "hidden" || sent.current.has(noteId)) return;
      sent.current.add(noteId);
      void mutate({ captainId, noteId }).catch(() => sent.current.delete(noteId));
    };
    send();
    document.addEventListener("visibilitychange", send);
    return () => document.removeEventListener("visibilitychange", send);
  }, [captainId, noteId, mutate]);
}

/** Jump to the Captain's message (or the task, when none was found) and Dismiss. */
export function NoteFooter({
  captainId,
  item,
  onDismiss,
}: {
  captainId: string;
  item: NoteItem;
  onDismiss: (noteId: string) => void;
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
      className="col-start-2 flex min-w-0 items-center gap-1.5 max-sm:col-span-2 max-sm:col-start-1 max-sm:grid max-sm:w-full max-sm:grid-cols-2 max-sm:gap-1"
    >
      {link?.kind === "message" ? (
        <UrlLink
          href={threadMessageUrl(link.projectId, link.threadId, link.seq)}
          data-testid="note-jump-to-message"
          title="Jump to the Captain’s message"
          className={cn(TAP, surface.bannerHover, LINK)}
        >
          <Icon name="MessageSquare" aria-hidden className="size-3.5 shrink-0" />
          <span>Jump to message</span>
        </UrlLink>
      ) : link?.kind === "task" ? (
        <UrlLink
          href={link.href}
          data-testid="note-open-task"
          title={`Open ${link.taskKey} in Tasks`}
          className={cn(TAP, surface.bannerHover, LINK)}
        >
          <Icon name="FileText" aria-hidden className="size-3.5 shrink-0" />
          <span>{`Open ${link.taskKey}`}</span>
        </UrlLink>
      ) : null}
      <CompactButton
        type="button"
        size="sm"
        variant="outline"
        className={cn(
          TAP,
          surface.bannerHover,
          "shrink-0 whitespace-nowrap text-muted-foreground hover:text-foreground max-sm:w-full max-sm:justify-center",
          link === null && "max-sm:col-span-full",
        )}
        title="Dismiss — take this off the banner"
        onClick={() => onDismiss(item.id)}
      >
        <Icon name="Check" aria-hidden data-icon="inline-start" className="size-3.5!" />
        <span>Dismiss</span>
      </CompactButton>
    </div>
  );
}
