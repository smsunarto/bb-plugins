/**
 * Dismiss on every banner item, and the few seconds of Undo after it.
 *
 * - The banner hides a dismissed item at once and holds the Dismiss for
 *   `DISMISS_UNDO_MS`. Undo inside that window sends nothing; only when the
 *   window passes is the Dismiss sent, once. Should the banner close first,
 *   nothing was dismissed and the item shows again.
 * - Sent, an ask closes as dismissed ("not now", never an answer) and its
 *   Captain is woken at once; a crew or health row is only hidden, and the
 *   crew thread's own form is never answered, denied or cancelled; a note is
 *   taken off the banner.
 * - A refused Dismiss brings the item back (or leaves it gone if it was
 *   answered meanwhile) and shows the server's reason.
 */
import { experimental_useRpcMutation as useRpcMutation } from "@get-bb/plugin-sdk/app";
import { CompactButton } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { surface } from "@bb-plugins/ui/surface";
import { cn } from "@bb-plugins/ui/utils";
import { useEffect, useMemo, useRef, useState } from "react";
import { DISMISS_UNDO_MS, type QueueItem } from "../contract/queue.ts";
import { captainContract } from "../contract/rpc.ts";
import { TAP, TEXT_ACTION_PRESS } from "./banner-tokens.ts";

/** How long a refused Dismiss's reason stays under the banner. */
const DISMISS_FAILURE_MS = 10_000;

/** The reads banner items come from. */
export type ItemRead = "asks" | "crew" | "notes";

/** The read a banner item comes from, by its key, so a Dismiss patches only that one. */
function readOf(key: string): ItemRead {
  if (key.startsWith("note:")) return "notes";
  if (key.startsWith("ask:") || key.startsWith("health:answer:")) return "asks";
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

/** What the Undo bar offers: every dismissed item still inside its window. */
export type Dismissed = { items: readonly QueueItem[]; label: string };

/** Dismisses the server refused: their items are back, or gone if answered meanwhile. */
export type DismissFailure = { labels: readonly string[]; reason: string };

/**
 * Dismiss and Undo for one Captain's banner. `dismiss` hides each item and
 * starts its own Undo window; when a window passes, that item's Dismiss is
 * sent. `undo` cancels every window still open and returns those items, and
 * sends nothing. `shown` is `items` without those in their window or whose
 * Dismiss is in flight; `showing` is whether the Undo bar or a refusal shows.
 * Leaving the banner drops the windows still open.
 */
export function useDismiss(
  captainId: string,
  items: readonly QueueItem[],
  {
    labelOf,
    refetch,
  }: {
    /** The Undo bar's name for one dismissed item. */
    labelOf: (item: QueueItem) => string;
    /** Read one of the banner's reads again. */
    refetch: (read: ItemRead) => void;
  },
) {
  const remove = (key: string, cache: RemoveCache) => {
    const drop = <T extends QueueItem>(list: T[]) => list.filter((item) => item.key !== key);
    const read = readOf(key);
    if (read === "asks")
      cache.update("asks", { captainId }, (c) => ({ ...c, items: drop(c.items) }));
    else if (read === "crew") {
      cache.update("crew", { captainId }, (c) => ({ ...c, items: drop(c.items) }));
    } else cache.update("notes", { captainId }, (c) => ({ ...c, items: drop(c.items) }));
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
  const [pending, setPending] = useState<readonly QueueItem[]>([]);
  const [sending, setSending] = useState<ReadonlySet<string>>(() => new Set());
  const [failure, setFailure] = useState<DismissFailure | null>(null);
  const timers = useRef(new Map<string, number>());
  // Leaving the banner inside a window sends nothing: the item shows again next time.
  useEffect(() => {
    const open = timers.current;
    return () => {
      for (const timer of open.values()) window.clearTimeout(timer);
      open.clear();
    };
  }, []);
  useEffect(() => {
    if (failure === null) return;
    const timer = window.setTimeout(() => setFailure(null), DISMISS_FAILURE_MS);
    return () => window.clearTimeout(timer);
  }, [failure]);

  const toggleSending = (key: string, on: boolean) =>
    setSending((current) => {
      const next = new Set(current);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });
  /** The window passed: send this item's Dismiss, once, with what it showed when pressed. */
  const commit = (item: QueueItem) => {
    timers.current.delete(item.key);
    setPending((current) => current.filter((each) => each.key !== item.key));
    toggleSending(item.key, true);
    const sent =
      item.kind === "note"
        ? dismissNote.mutate({ captainId, noteId: item.id })
        : dismissItem.mutate({
            captainId,
            key: item.key,
            ...(item.kind === "blocked" && item.rev !== undefined ? { rev: item.rev } : {}),
          });
    sent
      .catch((error: unknown) => {
        const reason = (error as Error).message;
        setFailure((current) => ({
          labels: [...(current?.labels ?? []), labelOf(item)],
          reason: current?.reason ?? reason,
        }));
        // A refusal carries no refresh: read again, so an item answered elsewhere stays gone.
        refetch(readOf(item.key));
      })
      .finally(() => toggleSending(item.key, false));
  };
  const dismiss = (items: readonly QueueItem[]) => {
    const fresh = items.filter((item) => !timers.current.has(item.key) && !sending.has(item.key));
    if (fresh.length === 0) return;
    setFailure(null);
    for (const item of fresh) {
      timers.current.set(
        item.key,
        window.setTimeout(() => commit(item), DISMISS_UNDO_MS),
      );
    }
    setPending((current) => [...current, ...fresh]);
  };
  /** Cancel every open window; returns the items it brought back. */
  const undo = (): readonly QueueItem[] => {
    for (const item of pending) {
      const timer = timers.current.get(item.key);
      if (timer !== undefined) window.clearTimeout(timer);
      timers.current.delete(item.key);
    }
    setPending([]);
    return pending;
  };
  const shown = useMemo(() => {
    if (pending.length === 0 && sending.size === 0) return items;
    const hidden = new Set([...pending.map((item) => item.key), ...sending]);
    return items.filter((item) => !hidden.has(item.key));
  }, [items, pending, sending]);
  const first = pending[0];
  const dismissed: Dismissed | null =
    first === undefined
      ? null
      : {
          items: pending,
          label: pending.length === 1 ? labelOf(first) : `${pending.length} items`,
        };
  const showing = dismissed !== null || failure !== null;
  return { dismiss, undo, dismissed, failure, shown, showing };
}

type RemoveCache = Parameters<
  NonNullable<Parameters<typeof useRpcMutation<typeof captainContract, "dismiss">>[0]["optimistic"]>
>[1];

/**
 * `Dismissed · Undo` while any Dismiss is inside its window, and the reason
 * when the server refused one. A status line at the banner's foot: the next
 * item shows above it at once, and Undo brings the dismissed ones back.
 */
export function UndoBar({
  dismissed,
  failure,
  onUndo,
}: {
  /** Null once every window closed. */
  dismissed: Dismissed | null;
  failure: DismissFailure | null;
  onUndo: () => void;
}) {
  if (dismissed === null && failure === null) return null;
  return (
    <>
      {failure === null ? null : <FailureLine failure={failure} />}
      {dismissed === null ? null : (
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
      )}
    </>
  );
}

/**
 * `Couldn't dismiss <item>: <reason>`, naming the items the server refused.
 * A message, so it wraps: the reason is what the user needs on a phone too.
 */
function FailureLine({ failure }: { failure: DismissFailure }) {
  const [only] = failure.labels;
  const what =
    failure.labels.length === 1 && only !== undefined ? only : `${failure.labels.length} items`;
  const text = `Couldn't dismiss ${what}: ${failure.reason}`;
  return (
    <output
      data-captain-dismiss-failed=""
      className={cn(
        surface.divider,
        "flex min-h-8 min-w-0 items-start gap-1.5 bg-popover px-3 py-2 text-xs text-destructive max-sm:px-2.5",
      )}
    >
      <Icon name="AlertTriangle" aria-hidden className="mt-px size-3.5 shrink-0" />
      <span className="min-w-0 flex-1 break-words">{text}</span>
    </output>
  );
}
