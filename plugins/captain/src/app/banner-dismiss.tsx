import { useDeckOpen } from "./triage-deck.tsx";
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
import { Alert, AlertDescription } from "@bb-plugins/ui/alert";
import { Button, CompactButton } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { surface } from "@bb-plugins/ui/surface";
import { cn } from "@bb-plugins/ui/utils";
import { experimental_useRpcMutation as useRpcMutation } from "@get-bb/plugin-sdk/app";
import { useMemo, type ComponentProps, type ReactNode } from "react";
import { DISMISS_UNDO_MS, type QueueItem } from "../contract/queue.ts";
import { captainContract } from "../contract/rpc.ts";
import { DISCLOSURE_TOGGLE, TAP, TEXT_ACTION_PRESS } from "./banner-tokens.ts";
import { receiptLabel, type AnswerFailure, type Hold } from "./triage-hold.ts";
import { createKeyedStore } from "./collapsed-storage.ts";

/** Shared touch-safe banner control surface classes (interactive + text-action press). */
export const BANNER_CONTROL = cn(TAP, surface.bannerHover);
export const BANNER_ACTION = cn(BANNER_CONTROL, TEXT_ACTION_PRESS);

/** Touch-safe Button (`type="button"`, `size="sm"`, `variant="ghost"` + `TAP` by default). */
export const TapButton = ({
  type = "button",
  size = "sm",
  variant = "ghost",
  className,
  ...rest
}: ComponentProps<typeof Button>) => (
  <Button type={type} size={size} variant={variant} className={cn(TAP, className)} {...rest} />
);

/** Touch-safe CompactButton for banner surfaces (`type="button"`, `size="xs"`, `variant="ghost"` by default). */
export const BannerButton = ({
  action = false,
  className,
  type = "button",
  size = "xs",
  variant = "ghost",
  ...rest
}: ComponentProps<typeof CompactButton> & {
  /** Include `TEXT_ACTION_PRESS` press styling in addition to `BANNER_CONTROL`. */
  action?: boolean;
}) => (
  <CompactButton
    type={type}
    size={size}
    variant={variant}
    className={cn(action ? BANNER_ACTION : BANNER_CONTROL, className)}
    {...rest}
  />
);

/** Shared `More` / `Less` plain disclosure button used by Detail and ShipTitle. */
export const DisclosureToggle = ({
  open,
  className,
  ...rest
}: Omit<ComponentProps<typeof CompactButton>, "children" | "variant" | "size" | "type"> & {
  open: boolean;
}) => (
  // Plain: an open disclosure turns its ink to foreground, never a selected fill.
  <BannerButton
    action
    variant="plain"
    hidden
    aria-expanded={open}
    className={cn(DISCLOSURE_TOGGLE, className)}
    {...rest}
  >
    {open ? "Less" : "More"}
    <Icon name={open ? "ChevronUp" : "ChevronDown"} aria-hidden className="size-3!" />
  </BannerButton>
);

/** Reduced-motion-safe skeleton placeholder shared across Captain surfaces. */
export const StillSkeleton = ({ className, ...props }: ComponentProps<typeof Skeleton>) => (
  <Skeleton {...props} className={cn("motion-reduce:animate-none", className)} />
);

/** Inline destructive alert shared across Captain surfaces. */
export const ErrorAlert = ({
  children,
  role = "none",
  className,
  descriptionClassName = "break-words",
}: {
  children: ReactNode;
  role?: "none" | "alert";
  className?: string;
  descriptionClassName?: string;
}) => (
  <Alert variant="destructive" role={role} className={className}>
    <AlertDescription className={descriptionClassName}>{children}</AlertDescription>
  </Alert>
);

/** How long a refused Dismiss's reason stays under the banner. */
const DISMISS_FAILURE_MS = 10_000;

/** One refused Dismiss: the item's name and the server's reason. */
export type DismissRefusal = { label: string; reason: string };

type DismissState = {
  pending: readonly QueueItem[];
  lastDismissal: number;
  sending: ReadonlySet<string>;
  refused: readonly DismissRefusal[];
};

type DismissSend = {
  send: (item: QueueItem) => Promise<unknown>;
  refused: (item: QueueItem) => void;
  labelOf: (item: QueueItem) => string;
};

const EMPTY_DISMISS: DismissState = {
  lastDismissal: 0,
  pending: [],
  sending: new Set(),
  refused: [],
};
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
  dismissStore.update(captainId, (s) => ({
    ...s,
    pending: s.pending.filter((each) => each.key !== item.key),
    sending: new Set([...s.sending, item.key]),
  }));
  how
    .send(item)
    .catch((error: unknown) => {
      setRefused(captainId, [
        ...dismissStore.get(captainId).refused,
        { label: how.labelOf(item), reason: (error as Error).message },
      ]);
      how.refused(item);
    })
    .finally(() =>
      dismissStore.update(captainId, (s) => {
        const sending = new Set(s.sending);
        sending.delete(item.key);
        return { ...s, sending };
      }),
    );
}

function dismissOne(captainId: string, item: QueueItem, how: DismissSend) {
  const k = timerKey(captainId, item.key);
  if (timers.has(k) || dismissStore.get(captainId).sending.has(item.key)) return;
  setRefused(captainId, []);
  timers.set(
    k,
    window.setTimeout(() => commitDismiss(captainId, item, how), DISMISS_UNDO_MS),
  );
  dismissStore.update(captainId, (cur) => ({
    ...cur,
    lastDismissal: performance.now(),
    pending: [...cur.pending, item],
  }));
}

function undoDismissals(captainId: string): readonly QueueItem[] {
  const { pending } = dismissStore.get(captainId);
  for (const item of pending) {
    const k = timerKey(captainId, item.key);
    window.clearTimeout(timers.get(k));
    timers.delete(k);
  }
  dismissStore.update(captainId, (s) => ({ ...s, pending: [] }));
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
const readOf = (key: string): ItemRead =>
  key.startsWith("note:")
    ? "notes"
    : key.startsWith("ask:") || key.startsWith("health:answer:")
      ? "asks"
      : "crew";

/**
 * The Dismiss button every banner item shows: the text action the note
 * footer has always had, so it looks and presses the same on each kind.
 */
export const DismissButton = ({
  onDismiss,
  quiet = false,
  className,
}: {
  onDismiss: () => void;
  /** Borderless, like the ship row's Later and links. */
  quiet?: boolean;
  className?: string;
}) => (
  <BannerButton
    action
    size="sm"
    variant={quiet ? "ghost" : "outline"}
    className={cn(
      "shrink-0 whitespace-nowrap text-muted-foreground hover:text-foreground max-sm:w-full max-sm:justify-center",
      className,
    )}
    title="Dismiss — take this off the banner"
    data-captain-dismiss=""
    onClick={onDismiss}
  >
    <Icon name="Check" aria-hidden data-icon="inline-start" className="size-3.5!" />
    <span>Dismiss</span>
  </BannerButton>
);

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
  // Keep `useRpcMutation` direct here rather than importing `rpc-hooks.ts`:
  // Vitest loads `banner-dismiss.tsx` via `setupFiles` before test-file `vi.mock("@get-bb/plugin-sdk/app")`.
  const dismissItem = useRpcMutation({
    contract: captainContract,
    method: "dismiss",
    optimistic: ({ key }, cache) => {
      const drop = <T extends QueueItem, C extends { items: T[] }>(c: C) => ({
        ...c,
        items: c.items.filter((item) => item.key !== key),
      });
      const read = readOf(key);
      if (read === "asks") cache.update("asks", { captainId }, drop);
      else if (read === "crew") cache.update("crew", { captainId }, drop);
      else cache.update("notes", { captainId }, drop);
    },
  });
  const state = dismissStore.use(captainId);
  const shown = useMemo(() => {
    if (state.pending.length === 0 && state.sending.size === 0) return items;
    const hidden = new Set([...state.pending.map((item) => item.key), ...state.sending]);
    return items.filter((item) => !hidden.has(item.key));
  }, [items, state.pending, state.sending]);
  const first = state.pending[0];
  const dismissed: Dismissed | null = first
    ? {
        items: state.pending,
        label: state.pending.length === 1 ? labelOf(first) : `${state.pending.length} items`,
      }
    : null;
  return {
    dismiss: (target: QueueItem) =>
      // The calls are taken at the press, so they still send once the banner is gone.
      dismissOne(captainId, target, {
        send: (item) =>
          dismissItem.mutate({
            captainId,
            key: item.key,
            ...(item.kind === "blocked" ? { threadId: item.threadId } : {}),
          }),
        refused: (item) => refetch(readOf(item.key)),
        labelOf,
      }),
    undo: () => undoDismissals(captainId),
    dismissed,
    lastDismissal: first ? state.lastDismissal : 0,
    refused: state.refused,
    shown,
    showing: dismissed !== null || state.refused.length > 0,
  };
}

const FOOT_BAR = cn("flex min-h-8 min-w-0 gap-1.5 bg-popover px-3 text-xs max-sm:px-2.5");

function showUndo(node: HTMLOutputElement | null) {
  node?.showPopover?.();
}

/**
 * `Dismissed · Undo` while any Dismiss is inside its window, and the reason
 * when the server refused one. The host clips its card, so use the top layer
 * with the frame as the anchor. Manual popovers survive outside
 * clicks while the user dismisses more items. Only the store owns expiry.
 */
const popoverProps = { popover: "manual" as const, ref: showUndo };
type UndoProps = {
  inline?: boolean;
  /** Null once every window closed. */
  dismissed: Dismissed | null;
  refused: readonly DismissRefusal[];
  onUndo: () => void;
  answers?: {
    holds: readonly Hold[];
    onUndoHold: (key: string) => void;
    failures: ReadonlyMap<string, AnswerFailure>;
    items: readonly QueueItem[];
    onJump: (key: string, review: boolean) => void;
  };
};
export function UndoBar(props: UndoProps) {
  const open = useDeckOpen();
  if (open && !props.inline) return null;
  const { answers, dismissed, refused } = props;
  if (!answers?.holds.length && !answers?.failures.size && dismissed === null && !refused.length)
    return null;
  return <UndoRows {...props} />;
}
function answerAlerts(answers: NonNullable<UndoProps["answers"]>) {
  return [...answers.failures].map(([key, { reason, undelivered, dismissed }]) => {
    if (dismissed) return null;
    const item = answers.items.find((entry) => entry.key === key);
    if (item?.kind !== "ask" || (!undelivered && item.answer !== null)) return null;
    const message = undelivered
      ? `${reason} · Answer saved for “${item.text}”`
      : `Couldn't send “${item.text}”: ${reason}`;
    return (
      <div
        role="alert"
        key={key}
        className={cn(FOOT_BAR, surface.divider, "items-center py-1 text-destructive")}
      >
        <span className="min-w-0 flex-1 truncate" title={message}>
          {message}
        </span>
        <BannerButton
          action
          onClick={() => answers.onJump(key, !undelivered)}
          className="shrink-0 whitespace-nowrap text-foreground"
        >
          {undelivered ? "Dismiss warning" : "Review ask"}
        </BannerButton>
      </div>
    );
  });
}

function UndoRows({ inline = false, dismissed, refused, onUndo, answers }: UndoProps) {
  const holds = answers?.holds ?? [];
  // One line per reason the server gave: `Couldn't dismiss <items>: <reason>`,
  // naming every item refused for it.
  const byReason = new Map<string, string[]>();
  for (const { label, reason } of refused)
    byReason.set(reason, [...(byReason.get(reason) ?? []), label]);
  return (
    <>
      {[...byReason].map(([reason, labels]) => {
        const text = `Couldn't dismiss ${labels.join(", ")}: ${reason}`;
        return (
          // A refusal line. A message, so it wraps: the reason is what the user needs on a phone too.
          <output
            key={text}
            data-captain-dismiss-failed=""
            className={cn(FOOT_BAR, surface.divider, "items-start py-2 text-destructive")}
          >
            <Icon name="AlertTriangle" aria-hidden className="mt-px size-3.5 shrink-0" />
            <span className="min-w-0 flex-1 break-words">{text}</span>
          </output>
        );
      })}
      {answers && answerAlerts(answers)}
      {!holds.length && dismissed === null ? null : (
        <output
          data-captain-undo=""
          {...(inline ? {} : popoverProps)}
          style={
            {
              "--undo-height": `${(holds.length + Number(!!dismissed)) * 56}px`,
            } as React.CSSProperties
          }
          className={
            inline
              ? cn(FOOT_BAR, surface.divider, "flex-col py-1 text-muted-foreground")
              : cn(
                  FOOT_BAR,
                  surface.edge,
                  "fixed inset-auto bottom-1/2 left-1/2 m-0 w-max max-w-[min(24rem,100vw-2rem)] -translate-x-1/2 flex-col rounded-lg py-1 text-muted-foreground shadow-md max-h-[35dvh] overflow-y-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
                  // When a swipe advances to a tall card, the composer scrolls.
                  // Follow that offset so the stack stays above the new header.
                  holds.length > 0 && "[position-anchor:--captain-banner]",
                  // A tall next ask can push the anchor offscreen. Leave room for
                  // the scrollable stack and a gap below the safe area.
                  "supports-[bottom:anchor(top)]:bottom-[clamp(1rem,anchor(--captain-banner_top,50%)_+_0.5rem,100dvh_-_env(safe-area-inset-top,0px)_-_min(35dvh,var(--undo-height)))] supports-[left:anchor(center)]:left-[anchor(--captain-banner_center,50%)]",
                )
          }
        >
          {dismissed ? (
            <UndoEntry label={`Dismissed · ${dismissed.label}`} onUndo={onUndo} />
          ) : null}
          {holds.map((hold) => (
            <UndoEntry
              key={hold.key}
              label={receiptLabel(hold, holds)}
              send={hold.send}
              onUndo={() => answers?.onUndoHold(hold.key)}
            />
          ))}
        </output>
      )}
    </>
  );
}

function UndoEntry({
  label,
  onUndo,
  send,
}: {
  label: string;
  onUndo: () => void;
  send?: () => void;
}) {
  return (
    <span className="flex min-w-0 shrink-0 items-center gap-1.5">
      <Icon name="Check" aria-hidden className="size-3.5 shrink-0" />
      <span className="min-w-0 flex-1 truncate" title={label}>
        {label}
      </span>
      <BannerButton
        action
        className="h-6 shrink-0 whitespace-nowrap px-2 font-medium text-foreground max-sm:min-h-11"
        title="Undo — put it back on the banner"
        aria-label={send ? `Undo ${label}` : undefined}
        data-captain-undo-button=""
        onClick={onUndo}
      >
        <Icon name="RotateCcw" aria-hidden data-icon="inline-start" className="size-3.5!" />
        Undo
      </BannerButton>
      {send ? (
        <BannerButton
          action
          aria-label={`Send now: ${label}`}
          className="shrink-0 whitespace-nowrap text-foreground"
          onClick={send}
        >
          Send now
        </BannerButton>
      ) : null}
    </span>
  );
}
