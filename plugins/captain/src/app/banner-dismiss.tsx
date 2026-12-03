/**
 * Dismiss on every banner item, and the few seconds of Undo after it.
 *
 * - The banner hides a dismissed item at once and holds the Dismiss for
 *   `DISMISS_UNDO_MS` in `dismiss-store.ts`, which outlives the banner. Undo
 *   inside that window sends nothing; when the window passes the Dismiss is
 *   sent once, wherever the user is in the app. Closing or reloading the app
 *   first drops it: nothing was dismissed and the item shows again.
 * - Sent, an ask closes as dismissed ("not now", never an answer) and its
 *   Captain is woken at once; a crew row is hidden by its interaction id and
 *   a health row by its key, and the crew thread's own form is never
 *   answered, denied or cancelled; a note is taken off the banner.
 * - A refused Dismiss brings the item back (or leaves it gone if it was
 *   answered meanwhile) and shows each item with the server's reason.
 */
import { experimental_useRpcMutation as useRpcMutation } from "@get-bb/plugin-sdk/app";
import { CompactButton } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { surface } from "@bb-plugins/ui/surface";
import { cn } from "@bb-plugins/ui/utils";
import { useMemo } from "react";
import type { QueueItem } from "../contract/queue.ts";
import { captainContract } from "../contract/rpc.ts";
import { TAP, TEXT_ACTION_PRESS } from "./banner-tokens.ts";
import {
  dismissItems,
  undoDismissals,
  useDismissState,
  type DismissRefusal,
} from "./dismiss-store.ts";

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
  quiet = false,
  className,
}: {
  onDismiss: () => void;
  /** Borderless, like the ship row's Later and links. */
  quiet?: boolean;
  className?: string;
}) {
  return (
    <CompactButton
      type="button"
      size="sm"
      variant={quiet ? "ghost" : "outline"}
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

/**
 * Dismiss and Undo for one Captain's banner. `dismiss` hides each item and
 * starts its own Undo window in the dismiss store; when a window passes, that
 * item's Dismiss is sent, even if the banner is gone by then. `undo` cancels
 * every window still open, sends nothing and returns those items. `shown` is
 * `items` without those in their window or being sent; `showing` is whether
 * the Undo bar or a refusal shows.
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
  const state = useDismissState(captainId);
  // The calls are taken at the press, so they still send once the banner is gone.
  const send = (item: QueueItem) =>
    item.kind === "note"
      ? dismissNote.mutate({ captainId, noteId: item.id })
      : dismissItem.mutate({
          captainId,
          key: item.key,
          ...(item.kind === "blocked" ? { threadId: item.threadId } : {}),
        });
  const dismiss = (list: readonly QueueItem[]) =>
    dismissItems(captainId, list, {
      send,
      refused: (item) => refetch(readOf(item.key)),
      labelOf,
    });
  const shown = useMemo(() => {
    if (state.pending.length === 0 && state.sending.size === 0) return items;
    const hidden = new Set([...state.pending.map((item) => item.key), ...state.sending]);
    return items.filter((item) => !hidden.has(item.key));
  }, [items, state.pending, state.sending]);
  const first = state.pending[0];
  const dismissed: Dismissed | null =
    first === undefined
      ? null
      : {
          items: state.pending,
          label: state.pending.length === 1 ? labelOf(first) : `${state.pending.length} items`,
        };
  return {
    dismiss,
    undo: () => undoDismissals(captainId),
    dismissed,
    refused: state.refused,
    shown,
    showing: dismissed !== null || state.refused.length > 0,
  };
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
  refused,
  onUndo,
}: {
  /** Null once every window closed. */
  dismissed: Dismissed | null;
  refused: readonly DismissRefusal[];
  onUndo: () => void;
}) {
  if (dismissed === null && refused.length === 0) return null;
  return (
    <>
      {groupRefusals(refused).map((line) => (
        <FailureLine key={line} text={line} />
      ))}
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
 * One line per reason the server gave: `Couldn't dismiss <items>: <reason>`,
 * naming every item refused for it.
 */
function groupRefusals(refused: readonly DismissRefusal[]): string[] {
  const byReason = new Map<string, string[]>();
  for (const { label, reason } of refused)
    byReason.set(reason, [...(byReason.get(reason) ?? []), label]);
  return [...byReason].map(
    ([reason, labels]) => `Couldn't dismiss ${labels.join(", ")}: ${reason}`,
  );
}

/** A refusal line. A message, so it wraps: the reason is what the user needs on a phone too. */
function FailureLine({ text }: { text: string }) {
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
