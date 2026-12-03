/**
 * Dismiss on every banner item, and the few seconds of Undo after it.
 *
 * - An ask closes as dismissed: "not now", never an answer. Its Captain hears
 *   of it only once the undo window has passed (the server holds the wake).
 * - A crew row or health row is only hidden; the crew thread's own form is
 *   never answered, denied or cancelled.
 * - A note is taken off the banner, as before.
 *
 * Each Dismiss removes the item from the cached reads at once, and Undo puts
 * it back exactly as it was before the server confirms.
 */
import { experimental_useRpcMutation as useRpcMutation } from "@get-bb/plugin-sdk/app";
import { CompactButton } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { surface } from "@bb-plugins/ui/surface";
import { cn } from "@bb-plugins/ui/utils";
import { useCallback, useEffect, useRef, useState } from "react";
import { DISMISS_UNDO_MS, type QueueItem } from "../contract/queue.ts";
import { captainContract } from "../contract/rpc.ts";
import { TAP, TEXT_ACTION_PRESS } from "./banner-tokens.ts";

/** The read a banner item comes from, so a Dismiss and its Undo patch only that one. */
type ItemRead = "asks" | "crew" | "notes";

function readOf(item: QueueItem): ItemRead {
  if (item.kind === "note") return "notes";
  if (item.kind === "ask" || item.key.startsWith("health:answer:")) return "asks";
  return "crew";
}

/**
 * The Dismiss button every banner item shows: the text action the note
 * footer has always had, so it looks and presses the same on each kind.
 */
export function DismissButton({
  onDismiss,
  className,
}: {
  onDismiss: () => void;
  className?: string;
}) {
  return (
    <CompactButton
      type="button"
      size="sm"
      variant="outline"
      className={cn(
        TAP,
        surface.bannerHover,
        TEXT_ACTION_PRESS,
        "shrink-0 whitespace-nowrap text-muted-foreground hover:text-foreground max-sm:w-full max-sm:justify-center",
        className,
      )}
      title="Dismiss — take this off the banner"
      data-captain-dismiss=""
      onClick={onDismiss}
    >
      <Icon name="Check" aria-hidden data-icon="inline-start" className="size-3.5!" />
      <span>Dismiss</span>
    </CompactButton>
  );
}

/** What the Undo bar offers: the items one Dismiss (or Dismiss all) took away. */
export type Dismissed = { items: readonly QueueItem[]; label: string };

/**
 * Dismiss and Undo for one Captain's banner. `dismiss` takes one or more
 * items off at once (Dismiss all passes every informing note) and opens the
 * Undo window for that batch; a newer Dismiss replaces the window. `undo`
 * restores the batch and closes the window.
 */
export function useDismiss(
  captainId: string,
  {
    setError,
    labelOf,
    onRestored,
  }: {
    setError: (value: string | null) => void;
    /** The Undo bar's name for one dismissed item. */
    labelOf: (item: QueueItem) => string;
    /** The batch is back on the banner; show its first item. */
    onRestored?: (items: readonly QueueItem[]) => void;
  },
) {
  const remove = (key: string, cache: RemoveCache) => {
    const drop = <T extends QueueItem>(list: T[]) => list.filter((item) => item.key !== key);
    cache.update("asks", { captainId }, (current) => ({ ...current, items: drop(current.items) }));
    cache.update("crew", { captainId }, (current) => ({ ...current, items: drop(current.items) }));
    cache.update("notes", { captainId }, (current) => ({ ...current, items: drop(current.items) }));
  };
  const dismissItem = useRpcMutation({
    contract: captainContract,
    method: "dismiss",
    optimistic: ({ key }, cache) => remove(key, cache),
  });
  const dismissNote = useRpcMutation({
    contract: captainContract,
    method: "dismissNote",
    optimistic: ({ noteId }, cache) => remove(`note:${noteId}`, cache),
  });
  const restoring = useRef(new Map<string, QueueItem>());
  const undismiss = useRpcMutation({
    contract: captainContract,
    method: "undismiss",
    optimistic({ key }, cache) {
      const item = restoring.current.get(key);
      if (item === undefined) return;
      const read = readOf(item);
      // Put it back only when it is gone, so a refetch that already holds it keeps one copy.
      const back = <T extends QueueItem>(list: T[]): T[] =>
        list.some((each) => each.key === key) ? list : [...list, item as T];
      if (read === "asks") {
        cache.update("asks", { captainId }, (c) => ({ ...c, items: back(c.items) }));
      } else if (read === "crew") {
        cache.update("crew", { captainId }, (c) => ({ ...c, items: back(c.items) }));
      } else {
        cache.update("notes", { captainId }, (c) => ({ ...c, items: back(c.items) }));
      }
    },
  });
  const [dismissed, setDismissed] = useState<Dismissed | null>(null);
  // The window closes on its own a few seconds after the Dismiss that opened it.
  useEffect(() => {
    if (dismissed === null) return;
    const timer = window.setTimeout(() => setDismissed(null), DISMISS_UNDO_MS);
    return () => window.clearTimeout(timer);
  }, [dismissed]);

  const fail = useCallback((failure: unknown) => setError((failure as Error).message), [setError]);
  const dismiss = (items: readonly QueueItem[]) => {
    if (items.length === 0) return;
    setError(null);
    for (const item of items) {
      const sent =
        item.kind === "note"
          ? dismissNote.mutate({ captainId, noteId: item.id })
          : dismissItem.mutate({
              captainId,
              key: item.key,
              ...(item.kind === "blocked" && item.rev !== undefined ? { rev: item.rev } : {}),
            });
      void sent.catch(fail);
    }
    const first = items[0];
    setDismissed({
      items,
      label: items.length === 1 && first !== undefined ? labelOf(first) : `${items.length} items`,
    });
  };
  const undo = () => {
    if (dismissed === null) return;
    setDismissed(null);
    setError(null);
    for (const item of dismissed.items) {
      restoring.current.set(item.key, item);
      void undismiss
        .mutate({ captainId, key: item.key })
        .catch(fail)
        .finally(() => restoring.current.delete(item.key));
    }
    onRestored?.(dismissed.items);
  };
  return { dismiss, undo, dismissed };
}

type RemoveCache = Parameters<
  NonNullable<Parameters<typeof useRpcMutation<typeof captainContract, "dismiss">>[0]["optimistic"]>
>[1];

/**
 * `Dismissed · Undo`, for `DISMISS_UNDO_MS` after a Dismiss. A status line at
 * the banner's foot: the next item shows above it at once, and Undo brings
 * the dismissed one back.
 */
export function UndoBar({
  dismissed,
  onUndo,
}: {
  /** Null once the window closed, and then the bar renders nothing. */
  dismissed: Dismissed | null;
  onUndo: () => void;
}) {
  if (dismissed === null) return null;
  return (
    <output
      data-captain-undo=""
      className={cn(
        surface.divider,
        "flex min-h-8 min-w-0 items-center gap-1.5 bg-popover px-3 py-1 text-xs text-muted-foreground max-sm:px-2.5",
      )}
    >
      <Icon name="Check" aria-hidden className="size-3.5 shrink-0" />
      <span className="min-w-0 flex-1 truncate" title={`Dismissed · ${dismissed.label}`}>
        Dismissed
        <span className="text-muted-foreground/80"> · {dismissed.label}</span>
      </span>
      <CompactButton
        type="button"
        size="xs"
        variant="ghost"
        className={cn(
          TAP,
          surface.bannerHover,
          TEXT_ACTION_PRESS,
          "h-6 shrink-0 px-2 font-medium text-foreground",
        )}
        title="Undo — put it back on the banner"
        data-captain-undo-button=""
        onClick={onUndo}
      >
        <Icon name="RotateCcw" aria-hidden data-icon="inline-start" className="size-3.5!" />
        Undo
      </CompactButton>
    </output>
  );
}
