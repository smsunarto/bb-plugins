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
import { DISMISS_UNDO_MS, type QueueItem } from "../contract/queue.ts";
import { captainContract } from "../contract/rpc.ts";
import { TAP, TEXT_ACTION_PRESS } from "./banner-tokens.ts";
import { createKeyedStore } from "./collapsed-storage.ts";

/** How long a refused Dismiss's reason stays under the banner. */
const DISMISS_FAILURE_MS = 10_000;

/** One refused Dismiss: the item's name and the server's reason. */
export type DismissRefusal = { label: string; reason: string };

type DismissState = {
  pending: readonly QueueItem[];
  sending: ReadonlySet<string>;
  refused: readonly DismissRefusal[];
};

type DismissSend = {
  send: (item: QueueItem) => Promise<unknown>;
  refused: (item: QueueItem) => void;
  labelOf: (item: QueueItem) => string;
};

const EMPTY_DISMISS: DismissState = { pending: [], sending: new Set(), refused: [] };
const dismissStore = createKeyedStore<DismissState>(EMPTY_DISMISS);
const timers = new Map<string, number>();
const refusalTimers = new Map<string, number>();
const timerKey = (captainId: string, key: string) => `${captainId}\u0000${key}`;

function setRefused(captainId: string, refused: readonly DismissRefusal[]): void {
  window.clearTimeout(refusalTimers.get(captainId));
  refusalTimers.delete(captainId);
  dismissStore.update(captainId, (state) => ({ ...state, refused }));
  if (refused.length === 0) return;
  refusalTimers.set(
    captainId,
    window.setTimeout(() => setRefused(captainId, []), DISMISS_FAILURE_MS),
  );
}

function commitDismiss(captainId: string, item: QueueItem, how: DismissSend): void {
  timers.delete(timerKey(captainId, item.key));
  dismissStore.update(captainId, (state) => ({
    ...state,
    pending: state.pending.filter((each) => each.key !== item.key),
    sending: new Set([...state.sending, item.key]),
  }));
  how
    .send(item)
    .catch((error: unknown) => {
      const refusal = { label: how.labelOf(item), reason: (error as Error).message };
      setRefused(captainId, [...dismissStore.get(captainId).refused, refusal]);
      how.refused(item);
    })
    .finally(() =>
      dismissStore.update(captainId, (state) => {
        const sending = new Set(state.sending);
        sending.delete(item.key);
        return { ...state, sending };
      }),
    );
}

function dismissItems(captainId: string, items: readonly QueueItem[], how: DismissSend) {
  const state = dismissStore.get(captainId);
  const fresh = items.filter(
    (item) => !timers.has(timerKey(captainId, item.key)) && !state.sending.has(item.key),
  );
  if (fresh.length === 0) return;
  setRefused(captainId, []);
  for (const item of fresh) {
    timers.set(
      timerKey(captainId, item.key),
      window.setTimeout(() => commitDismiss(captainId, item, how), DISMISS_UNDO_MS),
    );
  }
  dismissStore.update(captainId, (current) => ({
    ...current,
    pending: [...current.pending, ...fresh],
  }));
}

function undoDismissals(captainId: string): readonly QueueItem[] {
  const { pending } = dismissStore.get(captainId);
  for (const item of pending) {
    window.clearTimeout(timers.get(timerKey(captainId, item.key)));
    timers.delete(timerKey(captainId, item.key));
  }
  dismissStore.update(captainId, (state) => ({ ...state, pending: [] }));
  return pending;
}

/** Drop every window and refusal without sending; for tests, between cases. */
export function resetDismissals(): void {
  for (const timer of [...timers.values(), ...refusalTimers.values()]) window.clearTimeout(timer);
  timers.clear();
  refusalTimers.clear();
  dismissStore.clear();
}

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
  const state = dismissStore.use(captainId);
  // The calls are taken at the press, so they still send once the banner is gone.
  const send = (item: QueueItem) =>
    dismissItem.mutate({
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
